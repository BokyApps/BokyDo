package com.bokyapps.bokydo

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import com.bokyapps.bokydo.core.Command
import com.bokyapps.bokydo.core.ENTITY_TYPES
import com.bokyapps.bokydo.core.HabitCheckIn
import com.bokyapps.bokydo.core.HabitStore
import com.bokyapps.bokydo.core.HabitsResponse
import com.bokyapps.bokydo.core.Json
import com.bokyapps.bokydo.core.LocalStore
import com.bokyapps.bokydo.core.NoteDetail
import com.bokyapps.bokydo.core.NoteStore
import com.bokyapps.bokydo.core.NoteSummary
import com.bokyapps.bokydo.core.Rejection
import com.bokyapps.bokydo.core.SyncResponse
import com.bokyapps.bokydo.core.id
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject

/**
 * The device copy of the user's data, mirroring the sync model: one table of entities (by type
 * and id, stored as the server's JSON so new fields survive), the complete snapshots, the cursor,
 * and the queue of commands waiting for the server. Same merge rules as [MemoryStore] (core),
 * which the unit tests pin down. Plain SQLite rather than Room: no annotation processing in the
 * build, and screens read the state into memory like the web app does (ADR 0010).
 */
class SqliteStore(context: Context, databaseName: String = "bokydo.db") : LocalStore, HabitStore, NoteStore {
    private val helper = object : SQLiteOpenHelper(context, databaseName, null, 3) {
        private fun createHabitTables(db: SQLiteDatabase) {
            db.execSQL("create table if not exists habit_cache (owner text primary key, json text not null)")
            db.execSQL("create table if not exists habit_queue (seq integer primary key autoincrement, uuid text not null unique, owner text not null, habit_id text not null, date text not null, completed integer not null)")
        }

        private fun createNoteTables(db: SQLiteDatabase) {
            db.execSQL("create table if not exists note_list_cache (owner text not null, state text not null, json text not null, primary key (owner, state))")
            db.execSQL("create table if not exists note_detail_cache (owner text not null, id text not null, json text not null, updated_at integer not null, primary key (owner, id))")
        }

        override fun onConfigure(db: SQLiteDatabase) {
            super.onConfigure(db)
            db.enableWriteAheadLogging()
        }

        override fun onCreate(db: SQLiteDatabase) {
            createHabitTables(db)
            createNoteTables(db)
            db.execSQL("create table entities (type text not null, id text not null, json text not null, primary key (type, id))")
            db.execSQL("create table snapshots (name text primary key, json text not null)")
            db.execSQL("create table meta (key text primary key, value text not null)")
            db.execSQL("create table queue (seq integer primary key autoincrement, uuid text not null unique, type text not null, args text not null)")
            db.execSQL("create table rejections (uuid text primary key, type text not null, args text not null, error text not null, message text, at integer not null)")
        }

        override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
            if (oldVersion < 2) createHabitTables(db)
            if (oldVersion < 3) createNoteTables(db)
        }
    }

    private val _version = MutableStateFlow(0L)
    /** Bumped after every change, so screens know to re-read. */
    val version: StateFlow<Long> = _version

    private fun changed() {
        _version.update { it + 1 }
    }

    /** Run multi-table reads against one consistent WAL snapshot (never interleaved mid-apply/clear). */
    fun <T> readTransaction(block: () -> T): T {
        val db = helper.readableDatabase
        db.beginTransactionNonExclusive()
        try {
            return block()
        } finally {
            db.endTransaction()
        }
    }

    override fun cursor(): String? =
        helper.readableDatabase.rawQuery("select value from meta where key = 'cursor'", null).use {
            if (it.moveToFirst()) it.getString(0) else null
        }

    override fun pending(limit: Int): List<Command> =
        helper.readableDatabase.rawQuery("select type, uuid, args from queue order by seq limit ?", arrayOf(limit.toString())).use {
            buildList {
                while (it.moveToNext()) {
                    add(Command(it.getString(0), it.getString(1), Json.parseToJsonElement(it.getString(2)) as JsonObject))
                }
            }
        }

    override fun enqueue(command: Command) {
        helper.writableDatabase.insertOrThrow(
            "queue",
            null,
            ContentValues().apply {
                put("uuid", command.uuid)
                put("type", command.type)
                put("args", command.args.toString())
            },
        )
        changed()
    }

    override fun apply(response: SyncResponse, sent: List<Command>) {
        val db = helper.writableDatabase
        db.beginTransactionNonExclusive()
        try {
            if (response.fullSync) db.delete("entities", null, null)
            for ((type, list) in response.entities) {
                for (e in list) {
                    db.insertWithOnConflict(
                        "entities",
                        null,
                        ContentValues().apply {
                            put("type", type)
                            put("id", e.id())
                            put("json", e.toString())
                        },
                        SQLiteDatabase.CONFLICT_REPLACE,
                    )
                }
            }
            for ((type, ids) in response.removed) {
                for (id in ids) db.delete("entities", "type = ? and id = ?", arrayOf(type, id))
            }
            for ((name, value) in response.snapshots) {
                db.insertWithOnConflict(
                    "snapshots",
                    null,
                    ContentValues().apply {
                        put("name", name)
                        put("json", value.toString())
                    },
                    SQLiteDatabase.CONFLICT_REPLACE,
                )
            }
            db.insertWithOnConflict(
                "meta",
                null,
                ContentValues().apply {
                    put("key", "cursor")
                    put("value", response.cursor)
                },
                SQLiteDatabase.CONFLICT_REPLACE,
            )
            db.insertWithOnConflict(
                "meta",
                null,
                ContentValues().apply {
                    put("key", "syncedAt")
                    put("value", System.currentTimeMillis().toString())
                },
                SQLiteDatabase.CONFLICT_REPLACE,
            )
            for (c in sent) {
                val result = response.results[c.uuid] ?: continue
                db.delete("queue", "uuid = ?", arrayOf(c.uuid))
                if (!result.ok) {
                    db.insertWithOnConflict(
                        "rejections",
                        null,
                        ContentValues().apply {
                            put("uuid", c.uuid)
                            put("type", c.type)
                            put("args", c.args.toString())
                            put("error", result.error ?: "rejected")
                            put("message", result.message)
                            put("at", System.currentTimeMillis())
                        },
                        SQLiteDatabase.CONFLICT_REPLACE,
                    )
                }
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
        changed()
    }

    override fun rejected(): List<Rejection> =
        helper.readableDatabase.rawQuery("select type, uuid, args, error, message from rejections order by at", null).use {
            buildList {
                while (it.moveToNext()) {
                    val command = Command(it.getString(0), it.getString(1), Json.parseToJsonElement(it.getString(2)) as JsonObject)
                    add(Rejection(command, it.getString(3), if (it.isNull(4)) null else it.getString(4)))
                }
            }
        }

    override fun clear() {
        val db = helper.writableDatabase
        db.beginTransactionNonExclusive()
        try {
            for (t in listOf("entities", "snapshots", "meta", "queue", "rejections", "habit_cache", "habit_queue", "note_list_cache", "note_detail_cache")) {
                db.delete(t, null, null)
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
        changed()
    }

    fun count(type: String): Int {
        require(type in ENTITY_TYPES)
        return helper.readableDatabase.rawQuery("select count(*) from entities where type = ?", arrayOf(type)).use {
            it.moveToFirst()
            it.getInt(0)
        }
    }

    /** Every synced entity of a type (e.g. all reminders), as stored. */
    fun all(type: String): List<JsonObject> {
        require(type in ENTITY_TYPES)
        return helper.readableDatabase.rawQuery("select json from entities where type = ?", arrayOf(type)).use {
            buildList {
                while (it.moveToNext()) (Json.parseToJsonElement(it.getString(0)) as? JsonObject)?.let(::add)
            }
        }
    }

    fun snapshot(name: String): JsonElement =
        helper.readableDatabase.rawQuery("select json from snapshots where name = ?", arrayOf(name)).use {
            if (it.moveToFirst()) Json.parseToJsonElement(it.getString(0)) else JsonNull
        }

    fun syncedAt(): Long? =
        helper.readableDatabase.rawQuery("select value from meta where key = 'syncedAt'", null).use {
            if (it.moveToFirst()) it.getString(0).toLongOrNull() else null
        }

    fun pendingCount(): Int =
        helper.readableDatabase.rawQuery("select count(*) from queue", null).use {
            it.moveToFirst()
            it.getInt(0)
        }
    /** Stable across token refresh/process restarts; replaced for every new sign-in. */
    fun close() = helper.close()

    fun accountEpoch(): String? = helper.readableDatabase.rawQuery("select value from meta where key = 'accountEpoch'", null).use {
        if (it.moveToFirst()) it.getString(0) else null
    }

    fun ensureAccountEpoch() {
        helper.writableDatabase.execSQL("insert or ignore into meta (key,value) values ('accountEpoch',?)", arrayOf(java.util.UUID.randomUUID().toString()))
    }

    private fun accountWrite(owner: String, write: (SQLiteDatabase) -> Unit) {
        val db = helper.writableDatabase
        db.beginTransactionNonExclusive()
        try {
            if (accountEpoch() != owner) return
            write(db)
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
        changed()
    }

    fun enqueueForAccount(owner: String, command: Command) = accountWrite(owner) { db ->
        db.insertOrThrow("queue", null, ContentValues().apply {
            put("uuid", command.uuid)
            put("type", command.type)
            put("args", command.args.toString())
        })
    }

    override fun cachedHabits(owner: String): HabitsResponse? {
        if (accountEpoch() != owner) return null
        return helper.readableDatabase.rawQuery("select json from habit_cache where owner = ?", arrayOf(owner)).use {
            if (it.moveToFirst()) Json.decodeFromString(HabitsResponse.serializer(), it.getString(0)) else null
        }
    }

    override fun saveHabits(owner: String, response: HabitsResponse) = accountWrite(owner) { db ->
        db.insertWithOnConflict("habit_cache", null, ContentValues().apply {
            put("owner", owner)
            put("json", Json.encodeToString(HabitsResponse.serializer(), response))
        }, SQLiteDatabase.CONFLICT_REPLACE)
    }

    override fun pendingHabits(owner: String): List<HabitCheckIn> {
        if (accountEpoch() != owner) return emptyList()
        return helper.readableDatabase.rawQuery("select uuid,habit_id,date,completed from habit_queue where owner = ? order by seq", arrayOf(owner)).use {
            buildList { while (it.moveToNext()) add(HabitCheckIn(it.getString(0), it.getString(1), it.getString(2), it.getInt(3) != 0)) }
        }
    }

    override fun enqueueHabit(owner: String, change: HabitCheckIn) = accountWrite(owner) { db ->
        db.insertOrThrow("habit_queue", null, ContentValues().apply {
            put("uuid", change.uuid)
            put("owner", owner)
            put("habit_id", change.habitId)
            put("date", change.date)
            put("completed", if (change.completed) 1 else 0)
        })
    }

    override fun acknowledgeHabit(owner: String, uuid: String) = accountWrite(owner) { db ->
        db.delete("habit_queue", "owner = ? and uuid = ?", arrayOf(owner, uuid))
    }

    override fun clearHabitPending(owner: String, habitId: String) = accountWrite(owner) { db ->
        db.delete("habit_queue", "owner = ? and habit_id = ?", arrayOf(owner, habitId))
    }

    override fun habitError(owner: String): String? {
        if (accountEpoch() != owner) return null
        return helper.readableDatabase.rawQuery("select value from meta where key = 'habitError'", null).use {
            if (it.moveToFirst()) it.getString(0) else null
        }
    }

    override fun setHabitError(owner: String, message: String?) = accountWrite(owner) { db ->
        if (message == null) db.delete("meta", "key = 'habitError'", null)
        else db.execSQL("insert or replace into meta (key,value) values ('habitError',?)", arrayOf(message))
    }

    override fun cachedNotes(owner: String, state: String): List<NoteSummary>? {
        if (accountEpoch() != owner) return null
        return helper.readableDatabase.rawQuery(
            "select json from note_list_cache where owner = ? and state = ?",
            arrayOf(owner, state),
        ).use {
            if (it.moveToFirst()) {
                Json.decodeFromString(ListSerializer(NoteSummary.serializer()), it.getString(0))
            } else {
                null
            }
        }
    }

    override fun saveNotes(owner: String, state: String, notes: List<NoteSummary>) = accountWrite(owner) { db ->
        db.insertWithOnConflict(
            "note_list_cache",
            null,
            ContentValues().apply {
                put("owner", owner)
                put("state", state)
                put("json", Json.encodeToString(ListSerializer(NoteSummary.serializer()), notes))
            },
            SQLiteDatabase.CONFLICT_REPLACE,
        )
    }

    override fun cachedNoteDetail(owner: String, noteId: String): NoteDetail? {
        if (accountEpoch() != owner) return null
        return helper.readableDatabase.rawQuery(
            "select json from note_detail_cache where owner = ? and id = ?",
            arrayOf(owner, noteId),
        ).use {
            if (it.moveToFirst()) Json.decodeFromString(NoteDetail.serializer(), it.getString(0)) else null
        }
    }

    override fun saveNoteDetail(owner: String, note: NoteDetail) = accountWrite(owner) { db ->
        db.insertWithOnConflict(
            "note_detail_cache",
            null,
            ContentValues().apply {
                put("owner", owner)
                put("id", note.id)
                put("json", Json.encodeToString(NoteDetail.serializer(), note))
                put("updated_at", System.currentTimeMillis())
            },
            SQLiteDatabase.CONFLICT_REPLACE,
        )
    }

    override fun deleteCachedNote(owner: String, noteId: String) = accountWrite(owner) { db ->
        db.delete("note_detail_cache", "owner = ? and id = ?", arrayOf(owner, noteId))
        db.rawQuery("select state, json from note_list_cache where owner = ?", arrayOf(owner)).use { cur ->
            while (cur.moveToNext()) {
                val st = cur.getString(0)
                val list = Json.decodeFromString(ListSerializer(NoteSummary.serializer()), cur.getString(1))
                val filtered = list.filterNot { it.id == noteId }
                if (filtered.size != list.size) {
                    db.insertWithOnConflict(
                        "note_list_cache",
                        null,
                        ContentValues().apply {
                            put("owner", owner)
                            put("state", st)
                            put("json", Json.encodeToString(ListSerializer(NoteSummary.serializer()), filtered))
                        },
                        SQLiteDatabase.CONFLICT_REPLACE,
                    )
                }
            }
        }
    }

    override fun noteError(owner: String): String? {
        if (accountEpoch() != owner) return null
        return helper.readableDatabase.rawQuery("select value from meta where key = 'noteError'", null).use {
            if (it.moveToFirst()) it.getString(0) else null
        }
    }

    override fun setNoteError(owner: String, message: String?) = accountWrite(owner) { db ->
        if (message == null) db.delete("meta", "key = 'noteError'", null)
        else db.execSQL("insert or replace into meta (key,value) values ('noteError',?)", arrayOf(message))
    }
}
