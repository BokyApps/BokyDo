package com.bokyapps.bokydo.core

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonElement
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private const val NOTE_ID = "00000000-0000-4000-8000-0000000000aa"

private class MemoryNoteStore : NoteStore {
    var account = "one"
    val lists = mutableMapOf<Pair<String, String>, List<NoteSummary>>()
    val details = mutableMapOf<Pair<String, String>, NoteDetail>()
    var error: String? = null

    override fun cachedNotes(owner: String, state: String) = if (owner == account) lists[owner to state] else null
    override fun saveNotes(owner: String, state: String, notes: List<NoteSummary>) {
        if (owner == account) lists[owner to state] = notes
    }

    override fun cachedNoteDetail(owner: String, noteId: String) = if (owner == account) details[owner to noteId] else null
    override fun saveNoteDetail(owner: String, note: NoteDetail) {
        if (owner == account) details[owner to note.id] = note
    }

    override fun deleteCachedNote(owner: String, noteId: String) {
        if (owner != account) return
        details.remove(owner to noteId)
        for ((k, v) in lists.toMap()) {
            if (k.first == owner) lists[k] = v.filterNot { it.id == noteId }
        }
    }

    override fun noteError(owner: String) = if (owner == account) error else null
    override fun setNoteError(owner: String, message: String?) {
        if (owner == account) error = message
    }
}

private fun noteFixture(
    id: String = NOTE_ID,
    title: String = "Roadmap",
    body: String = "Hello world",
    updatedAt: String = "2026-11-20T10:00:00.000Z",
) = NoteDetail(
    id = id,
    title = title,
    snippet = body.take(100),
    body = body,
    tags = listOf("work"),
    state = "active",
    pinned = false,
    createdAt = "2026-11-20T09:00:00.000Z",
    updatedAt = updatedAt,
)

private fun wrap(note: NoteDetail): JsonElement =
    Json.encodeToJsonElement(NoteSingleResponse.serializer(), NoteSingleResponse(note))

class NotesTest {
    @Test
    fun utf8ByteLengthCountsEncodedBytesRatherThanCharacters() {
        val emoji = "😀"
        assertEquals(2, emoji.length)
        assertEquals(4, utf8ByteLength(emoji))
        val cjk = "漢字"
        assertEquals(2, cjk.length)
        assertEquals(6, utf8ByteLength(cjk))
    }

    @Test
    fun censoredSpanDetectionAndRedactionCoverMalformedSpans() {
        assertFalse(containsCensoredSpan("plain {{other}} text"))
        assertTrue(containsCensoredSpan("secret {{censored:v1:abc:def:ghi}} end"))
        assertTrue(containsCensoredSpan("malformed {{  CeNsOrEd unclosed"))

        assertEquals(
            "a $CENSOR_PLACEHOLDER b",
            redactCensored("a {{censored:v1:salt:iv:cipher}} b"),
        )
        assertEquals(
            "a $CENSOR_PLACEHOLDER",
            redactCensored("a {{  censored unclosed tail"),
        )
    }

    @Test
    fun normalizeNoteTagsMatchesServerRules() {
        assertEquals(listOf("work", "inbox"), normalizeNoteTags(listOf(" Work ", "work", "", "Inbox")))
        assertNull(normalizeNoteTags(listOf("bad tag")))
        assertNull(normalizeNoteTags(listOf("#hash")))
        assertNull(normalizeNoteTags(listOf("a".repeat(51))))
        assertNull(normalizeNoteTags((1..21).map { "t$it" }))
    }

    @Test
    fun syncTolerates404FromOlderServers() = runBlocking {
        val store = MemoryNoteStore()
        val sync = NoteSync(store, { store.account }) { _, _, _ -> throw ServerException(404, "not_found") }
        sync.sync("active")
        assertNull(store.cachedNotes("one", "active"))
        assertNull(store.error)
    }

    @Test
    fun saveNoteDetects409StaleRevisionAndFetchesLatest() = runBlocking {
        val store = MemoryNoteStore()
        val initial = noteFixture(updatedAt = "2026-11-20T10:00:00.000Z")
        val newer = noteFixture(title = "Remote edit", body = "Server text", updatedAt = "2026-11-20T10:05:00.000Z")
        store.saveNoteDetail("one", initial)

        val sync = NoteSync(store, { store.account }) { method, path, _ ->
            when {
                method == "PATCH" && path == "/api/v1/notes/$NOTE_ID" ->
                    throw ServerException(409, "stale_revision")
                method == "GET" && path == "/api/v1/notes/$NOTE_ID" ->
                    wrap(newer)
                else -> error("unexpected $method $path")
            }
        }

        val result = sync.saveNote(NOTE_ID, "Local", "Local body", listOf("work"), false, initial.updatedAt)
        result as NoteSync.SaveResult.Conflict
        assertEquals("Remote edit", result.serverNote?.title)
        assertEquals("Server text", store.cachedNoteDetail("one", NOTE_ID)?.body)
    }

    @Test
    fun saveNoteRejectsOver512KiBInUtf8BeforeCallingServer() = runBlocking {
        val store = MemoryNoteStore()
        var called = false
        val sync = NoteSync(store, { store.account }) { _, _, _ ->
            called = true
            null
        }
        val hugeMultiByte = "😀".repeat((NOTE_BODY_MAX_BYTES / 4) + 1)
        val result = sync.saveNote(NOTE_ID, "Title", hugeMultiByte, emptyList(), false, null)
        assertTrue(result is NoteSync.SaveResult.Error)
        assertFalse(called)
    }

    @Test
    fun accountEpochChangeDropsWritesAndReads() = runBlocking {
        val store = MemoryNoteStore()
        store.saveNotes("one", "active", listOf(noteFixture().toSummary()))
        val sync = NoteSync(store, { store.account }) { _, _, _ ->
            store.account = "two"
            Json.encodeToJsonElement(
                NoteListResponse.serializer(),
                NoteListResponse(listOf(noteFixture(title = "Leaked").toSummary())),
            )
        }
        sync.sync("active")
        assertNull(store.cachedNotes("two", "active"))
    }
}
