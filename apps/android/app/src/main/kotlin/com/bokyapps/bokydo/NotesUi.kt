package com.bokyapps.bokydo

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.AssistChip
import androidx.compose.material3.Button
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedCard
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.bokyapps.bokydo.core.NOTE_BODY_MAX_BYTES
import com.bokyapps.bokydo.core.NOTE_TITLE_MAX
import com.bokyapps.bokydo.core.NoteDetail
import com.bokyapps.bokydo.core.NoteSummary
import com.bokyapps.bokydo.core.NoteSync
import com.bokyapps.bokydo.core.containsCensoredSpan
import com.bokyapps.bokydo.core.normalizeNoteTags
import com.bokyapps.bokydo.core.redactCensored
import com.bokyapps.bokydo.core.utf8ByteLength
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@Composable
fun NotesScreen(onOpenNote: (String) -> Unit) {
    val app = LocalContext.current.app
    val scope = rememberCoroutineScope()
    val version by app.store.version.collectAsState()
    val account = app.accountEpoch()

    var bucket by remember { mutableStateOf("active") }
    var search by remember { mutableStateOf("") }
    var selectedTag by remember { mutableStateOf<String?>(null) }
    var creating by remember { mutableStateOf(false) }
    var refreshing by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    val cached by produceState<List<NoteSummary>?>(null, version, account, bucket) {
        value = withContext(Dispatchers.IO) {
            account?.let { app.store.cachedNotes(it, bucket) }
        }
    }

    LaunchedEffect(account, bucket) {
        if (account == null) return@LaunchedEffect
        refreshing = true
        error = null
        try {
            withContext(Dispatchers.IO) { app.notes.sync(bucket) }
        } catch (e: Exception) {
            error = e.message ?: "Couldn't load notes."
        } finally {
            refreshing = false
        }
    }

    val allTags = remember(cached) {
        cached.orEmpty().flatMap { it.tags }.distinct().sorted()
    }
    val visible = remember(cached, search, selectedTag) {
        val q = search.trim().lowercase()
        cached.orEmpty()
            .filter { n ->
                val matchesTag = selectedTag == null || selectedTag in n.tags
                val matchesQ = q.isEmpty() ||
                    n.title.lowercase().contains(q) ||
                    n.snippet.lowercase().contains(q) ||
                    n.tags.any { it.contains(q) }
                matchesTag && matchesQ
            }
            .sortedWith(compareByDescending<NoteSummary> { it.pinned }.thenByDescending { it.updatedAt })
    }

    Column(Modifier.fillMaxSize()) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            listOf("active" to "Active", "archived" to "Archived", "trashed" to "Trash").forEach { (key, label) ->
                FilterChip(
                    selected = bucket == key,
                    onClick = { bucket = key; selectedTag = null },
                    label = { Text(label) },
                )
            }
            Spacer(Modifier.weight(1f))
            Button(
                enabled = !creating && account != null,
                onClick = {
                    creating = true
                    error = null
                    scope.launch {
                        try {
                            val created = withContext(Dispatchers.IO) {
                                app.notes.createNote(title = "", body = "")
                            }
                            creating = false
                            onOpenNote(created.id)
                        } catch (e: Exception) {
                            creating = false
                            error = e.message ?: "Need connection to create note."
                        }
                    }
                },
            ) {
                Icon(Icons.Filled.Add, contentDescription = null, modifier = Modifier.size(18.dp))
                Spacer(Modifier.size(4.dp))
                Text(if (creating) "Adding…" else "New")
            }
        }

        OutlinedTextField(
            value = search,
            onValueChange = { search = it.take(200) },
            label = { Text("Search notes and tags") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
        )

        if (allTags.isNotEmpty()) {
            Row(
                Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 6.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                for (tag in allTags) {
                    FilterChip(
                        selected = selectedTag == tag,
                        onClick = { selectedTag = if (selectedTag == tag) null else tag },
                        label = { Text("#$tag") },
                    )
                }
            }
        }

        error?.let {
            Text(it, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp))
        }

        LazyColumn(
            contentPadding = PaddingValues(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
            modifier = Modifier.fillMaxSize(),
        ) {
            if (cached == null && refreshing) {
                item { Text("Loading notes…") }
            } else if (visible.isEmpty()) {
                item {
                    val emptyLabel = if (search.isNotBlank() || selectedTag != null) {
                        "No notes match that filter."
                    } else {
                        when (bucket) {
                            "archived" -> "No archived notes."
                            "trashed" -> "Trash is empty."
                            else -> "No notes yet. Tap New to write one."
                        }
                    }
                    Text(emptyLabel, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
            items(visible, key = { it.id }) { note ->
                OutlinedCard(
                    modifier = Modifier.fillMaxWidth().clickable { onOpenNote(note.id) },
                ) {
                    Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Text(
                                note.title.ifBlank { "Untitled note" },
                                style = MaterialTheme.typography.titleMedium,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f),
                            )
                            if (note.pinned) {
                                Text("Pinned", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary)
                            }
                        }
                        if (note.snippet.isNotBlank()) {
                            Text(
                                note.snippet,
                                style = MaterialTheme.typography.bodySmall,
                                maxLines = 3,
                                overflow = TextOverflow.Ellipsis,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                        if (note.tags.isNotEmpty()) {
                            Text(
                                note.tags.joinToString(" ") { "#$it" },
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.primary,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
fun NoteDetailScreen(
    noteId: String,
    onOpenNote: (String) -> Unit,
    onOpenTask: (String) -> Unit,
    onBack: () -> Unit,
) {
    val app = LocalContext.current.app
    val scope = rememberCoroutineScope()
    val version by app.store.version.collectAsState()
    val account = app.accountEpoch()

    var serverNote by remember(noteId) { mutableStateOf<NoteDetail?>(null) }
    var loading by remember(noteId) { mutableStateOf(true) }
    var missing by remember(noteId) { mutableStateOf(false) }

    var loadedRevision by remember(noteId) { mutableStateOf<String?>(null) }
    var title by remember(noteId) { mutableStateOf("") }
    var body by remember(noteId) { mutableStateOf("") }
    var tagsInput by remember(noteId) { mutableStateOf("") }
    var pinned by remember(noteId) { mutableStateOf(false) }
    var expectedUpdatedAt by remember(noteId) { mutableStateOf<String?>(null) }

    var saving by remember(noteId) { mutableStateOf(false) }
    var error by remember(noteId) { mutableStateOf<String?>(null) }
    var status by remember(noteId) { mutableStateOf<String?>(null) }
    var conflictServerNote by remember(noteId) { mutableStateOf<NoteDetail?>(null) }
    var confirmDelete by remember(noteId) { mutableStateOf(false) }

    fun hydrateFrom(note: NoteDetail) {
        serverNote = note
        loadedRevision = note.updatedAt
        title = note.title
        body = note.body
        tagsInput = note.tags.joinToString(", ")
        pinned = note.pinned
        expectedUpdatedAt = note.updatedAt
        conflictServerNote = null
    }

    val cached by produceState<NoteDetail?>(null, version, account, noteId) {
        value = withContext(Dispatchers.IO) {
            account?.let { app.store.cachedNoteDetail(it, noteId) }
        }
    }

    val isDirty = serverNote?.let {
        title != it.title ||
            body != it.body ||
            (normalizeNoteTags(tagsInput.split(',')) ?: emptyList()) != it.tags ||
            pinned != it.pinned
    } ?: false

    LaunchedEffect(cached) {
        val c = cached ?: return@LaunchedEffect
        if (loadedRevision == null || (!isDirty && c.updatedAt != loadedRevision)) {
            hydrateFrom(c)
        } else {
            // Always update read-only metadata like backlinks / linkedTasks even while editing.
            serverNote = c.copy(title = serverNote?.title ?: c.title, body = serverNote?.body ?: c.body)
        }
        loading = false
    }

    LaunchedEffect(noteId, account) {
        if (account == null) return@LaunchedEffect
        try {
            val fresh = withContext(Dispatchers.IO) { app.notes.fetchDetail(noteId) }
            if (fresh == null) {
                missing = true
            } else {
                missing = false
                if (loadedRevision == null || (!isDirty && fresh.updatedAt != loadedRevision)) {
                    hydrateFrom(fresh)
                } else {
                    serverNote = fresh
                }
            }
        } catch (e: Exception) {
            if (cached == null && serverNote == null) error = e.message ?: "Failed to load note."
        } finally {
            loading = false
        }
    }

    if (missing) {
        Column(Modifier.fillMaxWidth().padding(24.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text("This note is gone or deleted.")
            Button(onClick = onBack) { Text("Back") }
        }
        return
    }

    val note = serverNote ?: cached
    if (note == null && loading) {
        Column(Modifier.fillMaxWidth().padding(24.dp)) { Text("Loading note…") }
        return
    }
    if (note == null) {
        Column(Modifier.fillMaxWidth().padding(24.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(error ?: "Note not available offline.")
            Button(onClick = onBack) { Text("Back") }
        }
        return
    }

    val censoredLocked = containsCensoredSpan(note.body)
    val bodyBytes = utf8ByteLength(body)
    val overBytes = bodyBytes > NOTE_BODY_MAX_BYTES
    val parsedTags = normalizeNoteTags(tagsInput.split(','))
    val tagsInvalid = parsedTags == null

    fun performSave(revisionToMatch: String?) {
        val cleanTags = parsedTags ?: return
        saving = true
        error = null
        status = null
        scope.launch {
            val res = withContext(Dispatchers.IO) {
                app.notes.saveNote(note.id, title, body, cleanTags, pinned, revisionToMatch)
            }
            saving = false
            when (res) {
                is NoteSync.SaveResult.Saved -> {
                    hydrateFrom(res.note)
                    status = "Saved."
                }
                is NoteSync.SaveResult.Conflict -> {
                    conflictServerNote = res.serverNote
                    res.serverNote?.let { expectedUpdatedAt = it.updatedAt }
                    error = "Note changed on another device before saving."
                }
                is NoteSync.SaveResult.Error -> error = res.message
            }
        }
    }

    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp).imePadding(),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (censoredLocked) {
            OutlinedCard(
                colors = CardDefaults.outlinedCardColors(containerColor = MaterialTheme.colorScheme.secondaryContainer.copy(alpha = 0.45f)),
                border = BorderStroke(1.dp, MaterialTheme.colorScheme.primary),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text("Contains password-censored text", style = MaterialTheme.typography.titleSmall)
                    Text(
                        "Editing on Android is locked to prevent corrupting encrypted spans. Edit this note in the web app.",
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
            }
        }

        if (conflictServerNote != null || (error != null && conflictServerNote != null)) {
            OutlinedCard(
                colors = CardDefaults.outlinedCardColors(containerColor = MaterialTheme.colorScheme.errorContainer.copy(alpha = 0.35f)),
                border = BorderStroke(1.dp, MaterialTheme.colorScheme.error),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("Revision conflict", style = MaterialTheme.typography.titleSmall, color = MaterialTheme.colorScheme.error)
                    Text("Another device updated this note while you were editing.", style = MaterialTheme.typography.bodySmall)
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        conflictServerNote?.let { latest ->
                            OutlinedButton(onClick = {
                                hydrateFrom(latest)
                                error = null
                                status = "Loaded latest server copy."
                            }) { Text("Keep server copy") }
                        }
                        Button(
                            enabled = !saving && !overBytes && !tagsInvalid && !censoredLocked,
                            onClick = { performSave(null) },
                        ) { Text("Overwrite server") }
                    }
                }
            }
        }

        if (censoredLocked) {
            Text(note.title.ifBlank { "Untitled note" }, style = MaterialTheme.typography.headlineSmall)
            if (note.tags.isNotEmpty()) {
                Text(note.tags.joinToString(" ") { "#$it" }, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.primary)
            }
            Text(redactCensored(note.body), style = MaterialTheme.typography.bodyMedium)
        } else {
            OutlinedTextField(
                value = title,
                onValueChange = { title = it.take(NOTE_TITLE_MAX); status = null },
                label = { Text("Title") },
                singleLine = true,
                enabled = !saving,
                modifier = Modifier.fillMaxWidth(),
            )
            OutlinedTextField(
                value = tagsInput,
                onValueChange = { tagsInput = it; status = null },
                label = { Text("Tags (comma separated)") },
                isError = tagsInvalid,
                supportingText = {
                    if (tagsInvalid) Text("Max 20 tags, up to 50 chars each, no spaces or #.")
                },
                singleLine = true,
                enabled = !saving,
                modifier = Modifier.fillMaxWidth(),
            )
            OutlinedTextField(
                value = body,
                onValueChange = { body = it; status = null },
                label = { Text("Markdown") },
                minLines = 8,
                isError = overBytes,
                supportingText = {
                    if (overBytes || bodyBytes > (NOTE_BODY_MAX_BYTES * 8) / 10) {
                        Text("${bodyBytes / 1024} / ${NOTE_BODY_MAX_BYTES / 1024} KiB UTF-8")
                    }
                },
                enabled = !saving,
                modifier = Modifier.fillMaxWidth(),
            )

            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                Button(
                    enabled = !saving && !overBytes && !tagsInvalid && isDirty,
                    onClick = { performSave(expectedUpdatedAt) },
                ) { Text(if (saving) "Saving…" else "Save") }
                FilterChip(
                    selected = pinned,
                    onClick = { pinned = !pinned; status = null },
                    label = { Text(if (pinned) "Pinned" else "Pin") },
                )
            }
        }

        Row(
            Modifier.horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (note.displayState == "active") {
                OutlinedButton(
                    enabled = !saving,
                    onClick = {
                        scope.launch {
                            saving = true
                            try {
                                hydrateFrom(withContext(Dispatchers.IO) { app.notes.setNoteState(note.id, state = "archived") })
                            } catch (e: Exception) {
                                error = e.message
                            } finally { saving = false }
                        }
                    },
                ) { Text("Archive") }
                OutlinedButton(
                    enabled = !saving,
                    onClick = {
                        scope.launch {
                            saving = true
                            try {
                                hydrateFrom(withContext(Dispatchers.IO) { app.notes.setNoteState(note.id, trashed = true) })
                            } catch (e: Exception) {
                                error = e.message
                            } finally { saving = false }
                        }
                    },
                ) { Text("Trash") }
            } else if (note.displayState == "archived") {
                OutlinedButton(
                    enabled = !saving,
                    onClick = {
                        scope.launch {
                            saving = true
                            try {
                                hydrateFrom(withContext(Dispatchers.IO) { app.notes.setNoteState(note.id, state = "active") })
                            } catch (e: Exception) {
                                error = e.message
                            } finally { saving = false }
                        }
                    },
                ) { Text("Unarchive") }
                OutlinedButton(
                    enabled = !saving,
                    onClick = {
                        scope.launch {
                            saving = true
                            try {
                                hydrateFrom(withContext(Dispatchers.IO) { app.notes.setNoteState(note.id, trashed = true) })
                            } catch (e: Exception) {
                                error = e.message
                            } finally { saving = false }
                        }
                    },
                ) { Text("Trash") }
            } else {
                OutlinedButton(
                    enabled = !saving,
                    onClick = {
                        scope.launch {
                            saving = true
                            try {
                                hydrateFrom(withContext(Dispatchers.IO) { app.notes.setNoteState(note.id, trashed = false) })
                            } catch (e: Exception) {
                                error = e.message
                            } finally { saving = false }
                        }
                    },
                ) { Text("Restore") }
                IconButton(enabled = !saving, onClick = { confirmDelete = true }) {
                    Icon(Icons.Filled.Delete, contentDescription = "Delete note permanently")
                }
            }
        }

        error?.takeIf { conflictServerNote == null }?.let {
            Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
        }
        status?.let {
            Text(it, color = MaterialTheme.colorScheme.primary, style = MaterialTheme.typography.bodySmall)
        }

        if (note.linkedTasks.isNotEmpty()) {
            HorizontalDivider()
            Text("Linked tasks", style = MaterialTheme.typography.titleSmall)
            for (t in note.linkedTasks) {
                AssistChip(
                    onClick = { onOpenTask(t.id) },
                    label = {
                        Text(
                            t.content,
                            textDecoration = if (t.completed) TextDecoration.LineThrough else null,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    },
                )
            }
        }

        if (note.backlinks.isNotEmpty()) {
            HorizontalDivider()
            Text("Backlinks", style = MaterialTheme.typography.titleSmall)
            for (b in note.backlinks) {
                AssistChip(
                    onClick = { onOpenNote(b.id) },
                    label = {
                        Text(b.title.ifBlank { "Untitled note" }, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    },
                )
            }
        }
    }

    if (confirmDelete) {
        AlertDialog(
            onDismissRequest = { confirmDelete = false },
            title = { Text("Delete note permanently?") },
            text = { Text("This note and its files cannot be recovered.") },
            confirmButton = {
                TextButton(onClick = {
                    confirmDelete = false
                    saving = true
                    scope.launch {
                        try {
                            withContext(Dispatchers.IO) { app.notes.deleteNotePermanently(note.id) }
                            onBack()
                        } catch (e: Exception) {
                            saving = false
                            error = e.message ?: "Could not delete note."
                        }
                    }
                }) { Text("Delete") }
            },
            dismissButton = {
                TextButton(onClick = { confirmDelete = false }) { Text("Cancel") }
            },
        )
    }
}
