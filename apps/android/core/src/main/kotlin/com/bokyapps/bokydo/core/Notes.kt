package com.bokyapps.bokydo.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.util.UUID

const val NOTE_TITLE_MAX = 200
const val NOTE_BODY_MAX_BYTES = 512 * 1024
const val NOTE_TAG_MAX_LENGTH = 50
const val NOTE_TAGS_MAX = 20
const val CENSOR_PLACEHOLDER = "█████"

@Serializable
data class NoteBacklink(val id: String, val title: String)

@Serializable
data class NoteLinkedTask(
    val id: String,
    val content: String,
    val projectId: String,
    val completed: Boolean,
    val sources: List<String> = emptyList(),
)

@Serializable
data class NoteFileSummary(
    val id: String,
    val filename: String,
    val contentType: String,
    val size: Long,
)

@Serializable
data class NoteSummary(
    val id: String,
    val title: String,
    val snippet: String,
    val tags: List<String> = emptyList(),
    val state: String,
    val pinned: Boolean,
    val createdAt: String,
    val updatedAt: String,
)

@Serializable
data class NoteDetail(
    val id: String,
    val title: String,
    val snippet: String,
    val body: String,
    val tags: List<String> = emptyList(),
    val state: String,
    val pinned: Boolean,
    val createdAt: String,
    val updatedAt: String,
    val trashedAt: String? = null,
    val backlinks: List<NoteBacklink> = emptyList(),
    val linkedTasks: List<NoteLinkedTask> = emptyList(),
    val files: List<NoteFileSummary> = emptyList(),
) {
    val displayState: String
        get() = if (trashedAt != null) "trashed" else state

    fun toSummary(): NoteSummary = NoteSummary(
        id = id,
        title = title,
        snippet = snippet,
        tags = tags,
        state = displayState,
        pinned = pinned,
        createdAt = createdAt,
        updatedAt = updatedAt,
    )
}

@Serializable
data class NoteListResponse(val notes: List<NoteSummary>, val nextCursor: String? = null)

@Serializable
data class NoteSingleResponse(val note: NoteDetail)

/** UTF-8 byte count matching the server's `octet_length` and `NOTE_BODY_MAX_BYTES` (512 KiB). */
fun utf8ByteLength(value: String): Int = value.toByteArray(StandardCharsets.UTF_8).size

private fun matchesCensorWord(text: String, start: Int): Boolean {
    val word = "censored"
    if (start + word.length > text.length) return false
    for (i in word.indices) {
        if (text[start + i].lowercaseChar() != word[i]) return false
    }
    return true
}

/** True when [text] contains any `{{censored...` span (valid or malformed), matching `redactCensored`. */
fun containsCensoredSpan(text: String): Boolean {
    var search = 0
    while (search < text.length) {
        val open = text.indexOf("{{", search)
        if (open == -1) return false
        var name = open + 2
        while (name < text.length && text[name].isWhitespace()) name++
        if (matchesCensorWord(text, name)) return true
        search = open + 1
    }
    return false
}

/** Linear-time replacement of any `{{censored...}}` (or unclosed) span with `█████`. */
fun redactCensored(text: String): String {
    val firstOpen = text.indexOf("{{")
    if (firstOpen == -1) return text
    val out = StringBuilder(text.length)
    var copied = 0
    var search = firstOpen
    while (search < text.length) {
        val open = text.indexOf("{{", search)
        if (open == -1) break
        var name = open + 2
        while (name < text.length && text[name].isWhitespace()) name++
        if (!matchesCensorWord(text, name)) {
            search = open + 1
            continue
        }
        val after = name + "censored".length
        val close = text.indexOf("}}", after)
        out.append(text, copied, open)
        out.append(CENSOR_PLACEHOLDER)
        if (close == -1) return out.toString()
        copied = close + 2
        search = copied
    }
    if (copied == 0) return text
    out.append(text, copied, text.length)
    return out.toString()
}

/** Normalize tags matching `@bokydo/shared` `normaliseNoteTags`; returns null if invalid. */
fun normalizeNoteTags(input: List<String>): List<String>? {
    val out = mutableListOf<String>()
    val seen = mutableSetOf<String>()
    for (raw in input) {
        val trimmed = raw.trim()
        if (trimmed.any { it.isWhitespace() || it == '#' || it == ',' || it.code in 0..31 || it.code == 127 }) {
            return null
        }
        val tag = trimmed.lowercase()
        if (tag.isEmpty()) continue
        if (tag.length > NOTE_TAG_MAX_LENGTH) return null
        if (seen.add(tag)) out += tag
    }
    return if (out.size > NOTE_TAGS_MAX) null else out
}

/** Account-bound notes cache; callers must ignore an owner no longer matching the active epoch. */
interface NoteStore {
    fun cachedNotes(owner: String, state: String): List<NoteSummary>?
    fun saveNotes(owner: String, state: String, notes: List<NoteSummary>)
    fun cachedNoteDetail(owner: String, noteId: String): NoteDetail?
    fun saveNoteDetail(owner: String, note: NoteDetail)
    fun deleteCachedNote(owner: String, noteId: String)
    fun noteError(owner: String): String?
    fun setNoteError(owner: String, message: String?)
}

/** Synchronizes and mutates `/api/v1/notes` endpoints with offline caching and conflict detection. */
class NoteSync(
    private val store: NoteStore,
    private val owner: () -> String?,
    private val call: suspend (String, String, JsonObject?) -> JsonElement?,
) {
    private val mutex = Mutex()

    sealed interface SaveResult {
        data class Saved(val note: NoteDetail) : SaveResult
        data class Conflict(val serverNote: NoteDetail?) : SaveResult
        data class Error(val message: String) : SaveResult
    }

    suspend fun sync(state: String = "active") = mutex.withLock {
        val account = owner() ?: return@withLock
        require(state in STATES)
        val collected = mutableListOf<NoteSummary>()
        var cursor: String? = null
        try {
            for (page in 0 until 5) {
                val path = buildString {
                    append("/api/v1/notes?state=")
                    append(URLEncoder.encode(state, "UTF-8"))
                    append("&limit=100")
                    if (cursor != null) {
                        append("&cursor=")
                        append(URLEncoder.encode(cursor, "UTF-8"))
                    }
                }
                val el = call("GET", path, null) ?: throw ProtocolException("Missing notes")
                val res = Json.decodeFromJsonElement(NoteListResponse.serializer(), el)
                collected += res.notes
                cursor = res.nextCursor
                if (cursor == null) break
            }
        } catch (e: ServerException) {
            if (e.status == 404) {
                // Older BokyDo server without /api/v1/notes: stay silent and avoid breaking task sync.
                return@withLock
            }
            throw e
        }
        if (owner() == account) {
            store.saveNotes(account, state, collected.distinctBy { it.id })
            store.setNoteError(account, null)
        }
    }

    suspend fun fetchDetail(id: String): NoteDetail? = mutex.withLock {
        requireUuid(id)
        val account = owner() ?: return@withLock null
        return@withLock try {
            val el = call("GET", "/api/v1/notes/$id", null) ?: throw ProtocolException("Missing note")
            val res = Json.decodeFromJsonElement(NoteSingleResponse.serializer(), el)
            if (owner() == account) cacheDetailAndSummaryLocked(account, res.note)
            res.note
        } catch (e: ServerException) {
            if (e.status == 404 && owner() == account) {
                store.deleteCachedNote(account, id)
                return@withLock null
            }
            throw e
        }
    }

    suspend fun createNote(
        title: String,
        body: String,
        tags: List<String> = emptyList(),
        pinned: Boolean = false,
    ): NoteDetail = mutex.withLock {
        val account = owner() ?: throw SignedOutException()
        val cleanTitle = title.take(NOTE_TITLE_MAX)
        require(utf8ByteLength(body) <= NOTE_BODY_MAX_BYTES) { "Note exceeds 512 KiB limit" }
        val cleanTags = normalizeNoteTags(tags) ?: throw IllegalArgumentException("Invalid note tags")
        val id = Ids.newId()
        val payload = buildJsonObject {
            put("id", id)
            put("title", cleanTitle)
            put("body", body)
            putJsonArray("tags") { cleanTags.forEach { add(it) } }
            put("pinned", pinned)
        }
        val el = call("POST", "/api/v1/notes", payload) ?: throw ProtocolException("Missing note")
        val note = Json.decodeFromJsonElement(NoteSingleResponse.serializer(), el).note
        if (owner() == account) cacheDetailAndSummaryLocked(account, note)
        note
    }

    suspend fun saveNote(
        id: String,
        title: String,
        body: String,
        tags: List<String>,
        pinned: Boolean,
        expectedUpdatedAt: String?,
    ): SaveResult = mutex.withLock {
        requireUuid(id)
        val account = owner() ?: return@withLock SaveResult.Error("Signed out.")
        val cleanTitle = title.take(NOTE_TITLE_MAX)
        if (utf8ByteLength(body) > NOTE_BODY_MAX_BYTES) {
            return@withLock SaveResult.Error("Note body exceeds 512 KiB UTF-8 limit.")
        }
        val cleanTags = normalizeNoteTags(tags)
            ?: return@withLock SaveResult.Error("Tags cannot contain spaces, # or , and max 20 tags.")
        val payload = buildJsonObject {
            put("title", cleanTitle)
            put("body", body)
            putJsonArray("tags") { cleanTags.forEach { add(it) } }
            put("pinned", pinned)
            if (expectedUpdatedAt != null) put("expectedUpdatedAt", expectedUpdatedAt)
        }
        try {
            val el = call("PATCH", "/api/v1/notes/$id", payload) ?: throw ProtocolException("Missing note")
            val note = Json.decodeFromJsonElement(NoteSingleResponse.serializer(), el).note
            if (owner() == account) cacheDetailAndSummaryLocked(account, note)
            SaveResult.Saved(note)
        } catch (e: ServerException) {
            if (e.status == 409 && (e.error == "stale_revision" || e.error == null)) {
                val latest = try {
                    val el = call("GET", "/api/v1/notes/$id", null)
                    el?.let { Json.decodeFromJsonElement(NoteSingleResponse.serializer(), it).note }
                        ?.also { if (owner() == account) cacheDetailAndSummaryLocked(account, it) }
                } catch (_: Exception) {
                    null
                }
                SaveResult.Conflict(latest)
            } else {
                SaveResult.Error(e.error ?: "Save failed (${e.status})")
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: SignedOutException) {
            throw e
        } catch (_: Exception) {
            SaveResult.Error("Couldn't reach server to save note.")
        }
    }

    suspend fun setNoteState(
        id: String,
        state: String? = null,
        trashed: Boolean? = null,
        pinned: Boolean? = null,
    ): NoteDetail = mutex.withLock {
        requireUuid(id)
        val account = owner() ?: throw SignedOutException()
        val payload = buildJsonObject {
            if (state != null) put("state", state)
            if (trashed != null) put("trashed", trashed)
            if (pinned != null) put("pinned", pinned)
        }
        val el = call("PATCH", "/api/v1/notes/$id", payload) ?: throw ProtocolException("Missing note")
        val note = Json.decodeFromJsonElement(NoteSingleResponse.serializer(), el).note
        if (owner() == account) cacheDetailAndSummaryLocked(account, note)
        note
    }

    suspend fun deleteNotePermanently(id: String) = mutex.withLock {
        requireUuid(id)
        val account = owner() ?: throw SignedOutException()
        call("DELETE", "/api/v1/notes/$id", null)
        if (owner() == account) store.deleteCachedNote(account, id)
    }

    private fun cacheDetailAndSummaryLocked(account: String, note: NoteDetail) {
        store.saveNoteDetail(account, note)
        val targetState = note.displayState
        val summary = note.toSummary()
        for (bucket in STATES) {
            val cached = store.cachedNotes(account, bucket) ?: continue
            val without = cached.filterNot { it.id == note.id }
            val next = if (bucket == targetState) listOf(summary) + without else without
            store.saveNotes(account, bucket, next)
        }
    }

    companion object {
        val STATES = setOf("active", "archived", "trashed")

        private fun requireUuid(id: String) {
            require(UUID.fromString(id).toString() == id.lowercase()) { "Invalid note id" }
        }
    }
}
