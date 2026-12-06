package com.bokyapps.bokydo

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedCard
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.bokyapps.bokydo.core.AppState
import com.bokyapps.bokydo.core.HabitDay
import com.bokyapps.bokydo.core.HabitRow
import com.bokyapps.bokydo.core.habitRows
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.time.LocalDate

private data class HabitSnapshot(val account: String?, val rows: List<HabitRow>?, val error: String? = null)

/** One account-bound cache/queue feeds the tracker and both task-list overviews. */
@Composable
private fun rememberHabitSnapshot(state: AppState, today: String): HabitSnapshot {
    val app = LocalContext.current.app
    val version by app.store.version.collectAsState()
    val account = app.accountEpoch()
    val weekStart = state.user?.prefs?.weekStart ?: "monday"
    val snapshot by produceState(HabitSnapshot(null, null), version, today, account, weekStart) {
        value = withContext(Dispatchers.IO) {
            if (account == null) HabitSnapshot(null, null) else {
                val cached = app.store.cachedHabits(account)
                HabitSnapshot(
                    account,
                    cached?.let { habitRows(it, app.store.pendingHabits(account), today, weekStart) },
                    app.store.habitError(account),
                )
            }
        }
    }
    return if (snapshot.account == account) snapshot else HabitSnapshot(account, null)
}

@Composable
private fun HabitCheckInRow(
    row: HabitRow,
    account: String?,
    today: String,
    showHistory: Boolean = false,
    onEdit: (() -> Unit)? = null,
    onDelete: (() -> Unit)? = null,
) {
    val app = LocalContext.current.app
    val scope = rememberCoroutineScope()
    val streakLabel = if (row.streak > 0) {
        " · ${row.streak} ${row.streakUnit}${if (row.streak == 1) "" else "s"} streak"
    } else {
        ""
    }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Checkbox(
                checked = row.completed,
                enabled = account != null,
                modifier = Modifier.semantics { contentDescription = "Today: ${row.name}" },
                onCheckedChange = { completed ->
                    account?.let { owner ->
                        scope.launch(Dispatchers.IO) { app.checkInHabit(owner, row.id, today, completed) }
                    }
                },
            )
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(row.name, style = MaterialTheme.typography.titleMedium)
                Text(
                    "${row.progress}/${row.target} ${if (row.period == "day") "today" else "this week"}$streakLabel${if (row.pending) " · waiting to sync" else ""}",
                    style = MaterialTheme.typography.bodySmall,
                )
                LinearProgressIndicator(
                    progress = { (row.progress.toFloat() / row.target.coerceAtLeast(1)).coerceIn(0f, 1f) },
                    modifier = Modifier.fillMaxWidth(),
                )
            }
            if (onEdit != null) {
                IconButton(onClick = onEdit) {
                    Icon(Icons.Filled.Edit, contentDescription = "Edit ${row.name}")
                }
            }
            if (onDelete != null) {
                IconButton(onClick = onDelete) {
                    Icon(Icons.Filled.Delete, contentDescription = "Delete ${row.name}")
                }
            }
        }
        if (showHistory && row.history.isNotEmpty()) {
            HabitHistoryStrip(row.history, enabled = account != null) { day ->
                account?.let { owner ->
                    scope.launch(Dispatchers.IO) { app.checkInHabit(owner, row.id, day.date, !day.completed) }
                }
            }
        }
    }
}

@Composable
private fun HabitHistoryStrip(
    history: List<HabitDay>,
    enabled: Boolean,
    onToggleDay: (HabitDay) -> Unit,
) {
    // Show the 14-day window as two 7-day rows so touch targets remain comfortable on narrow screens.
    Column(verticalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.fillMaxWidth().padding(start = 8.dp)) {
        for (chunk in history.chunked(7)) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                for (day in chunk) {
                    val dayNum = runCatching { LocalDate.parse(day.date).dayOfMonth.toString() }.getOrDefault(day.date.takeLast(2))
                    val shape = RoundedCornerShape(6.dp)
                    Box(
                        contentAlignment = Alignment.Center,
                        modifier = Modifier
                            .weight(1f)
                            .size(width = 32.dp, height = 30.dp)
                            .clip(shape)
                            .background(
                                if (day.completed) MaterialTheme.colorScheme.primary
                                else MaterialTheme.colorScheme.surfaceVariant,
                            )
                            .border(1.dp, MaterialTheme.colorScheme.outlineVariant, shape)
                            .clickable(enabled = enabled) { onToggleDay(day) }
                            .semantics {
                                contentDescription = "${day.date}: ${if (day.completed) "completed" else "incomplete"}"
                            },
                    ) {
                        Text(
                            dayNum,
                            style = MaterialTheme.typography.labelSmall,
                            color = if (day.completed) MaterialTheme.colorScheme.onPrimary else MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
                repeat(7 - chunk.size) {
                    Spacer(Modifier.weight(1f))
                }
            }
        }
    }
}

/** A separate tinted section, even when the task list is empty. Hiding is local to each view. */
@Composable
fun HabitOverview(state: AppState, today: String, view: String, onOpen: () -> Unit) {
    val app = LocalContext.current.app
    val owner = "${app.sessions.load()?.origin}|${state.user?.id}"
    var visible by remember(owner, view) { mutableStateOf(app.device.habitOverviewVisible(owner, view)) }
    fun setVisible(on: Boolean) {
        app.device.setHabitOverviewVisible(owner, view, on)
        visible = on
    }
    if (!visible) {
        TextButton(onClick = { setVisible(true) }, modifier = Modifier.padding(16.dp)) { Text("Show habits") }
        return
    }
    val snapshot = rememberHabitSnapshot(state, today)
    val syncError by app.syncError.collectAsState()
    OutlinedCard(
        modifier = Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, top = 20.dp, bottom = 16.dp),
        colors = CardDefaults.outlinedCardColors(containerColor = MaterialTheme.colorScheme.secondaryContainer.copy(alpha = 0.35f)),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.primary.copy(alpha = 0.4f)),
    ) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                Text("↻ Habits", style = MaterialTheme.typography.titleMedium, modifier = Modifier.semantics { heading() })
                TextButton(onClick = { setVisible(false) }) { Text("Hide habits") }
            }
            (snapshot.error ?: syncError)?.let {
                Text(it, color = MaterialTheme.colorScheme.error)
                OutlinedButton(onClick = { app.syncNow() }) { Text("Retry habits sync") }
            }
            if (snapshot.rows == null) Text("Loading habits…")
            if (snapshot.rows?.isEmpty() == true) Text("No habits yet. Open Manage habits to start tracking.")
            for (row in snapshot.rows.orEmpty()) HabitCheckInRow(row, snapshot.account, today)
            TextButton(onClick = onOpen, modifier = Modifier.align(Alignment.End)) { Text("Manage habits") }
        }
    }
}

@Composable
fun HabitsScreen(state: AppState, today: String) {
    val app = LocalContext.current.app
    val scope = rememberCoroutineScope()
    val snapshot = rememberHabitSnapshot(state, today)
    val syncError by app.syncError.collectAsState()
    var adding by remember { mutableStateOf(false) }
    var editing by remember { mutableStateOf<HabitRow?>(null) }
    var deleting by remember { mutableStateOf<HabitRow?>(null) }
    var actionError by remember { mutableStateOf<String?>(null) }

    LazyColumn(
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        item {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                Text(today, style = MaterialTheme.typography.bodyMedium)
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(onClick = { app.syncNow() }) { Text("Refresh") }
                    Button(onClick = { actionError = null; adding = true }) {
                        Icon(Icons.Filled.Add, contentDescription = null, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.size(4.dp))
                        Text("Add habit")
                    }
                }
            }
        }
        syncError?.let { message -> item { Text(message, color = MaterialTheme.colorScheme.error) } }
        snapshot.error?.let { message -> item { Text(message, color = MaterialTheme.colorScheme.error) } }
        actionError?.let { message -> item { Text(message, color = MaterialTheme.colorScheme.error) } }
        if (snapshot.rows == null) item { Text("Loading habits…") }
        if (snapshot.rows?.isEmpty() == true) {
            item { Text("No habits yet. Tap Add habit to start tracking.") }
        }
        items(snapshot.rows.orEmpty(), key = { it.id }) { row ->
            OutlinedCard(Modifier.fillMaxWidth()) {
                Column(Modifier.padding(12.dp)) {
                    HabitCheckInRow(
                        row = row,
                        account = snapshot.account,
                        today = today,
                        showHistory = true,
                        onEdit = { actionError = null; editing = row },
                        onDelete = { actionError = null; deleting = row },
                    )
                }
            }
        }
    }

    if (adding || editing != null) {
        HabitDialog(
            initial = editing,
            onDismiss = { adding = false; editing = null },
            onSave = { name, period, target ->
                val cur = editing
                if (cur == null) app.habits.createHabit(name, period, target)
                else app.habits.updateHabit(cur.id, name, period, target)
                adding = false
                editing = null
            },
        )
    }

    deleting?.let { row ->
        var busy by remember { mutableStateOf(false) }
        AlertDialog(
            onDismissRequest = { if (!busy) deleting = null },
            title = { Text("Delete habit?") },
            text = { Text("“${row.name}” and its check-in history will be deleted.") },
            confirmButton = {
                TextButton(
                    enabled = !busy,
                    onClick = {
                        busy = true
                        scope.launch {
                            try {
                                withContext(Dispatchers.IO) { app.habits.deleteHabit(row.id) }
                                deleting = null
                            } catch (e: Exception) {
                                busy = false
                                actionError = e.message ?: "Could not delete habit."
                                deleting = null
                            }
                        }
                    },
                ) { Text("Delete") }
            },
            dismissButton = {
                TextButton(enabled = !busy, onClick = { deleting = null }) { Text("Cancel") }
            },
        )
    }
}

@Composable
private fun HabitDialog(
    initial: HabitRow?,
    onDismiss: () -> Unit,
    onSave: suspend (name: String, period: String, target: Int) -> Unit,
) {
    val scope = rememberCoroutineScope()
    var name by remember(initial?.id) { mutableStateOf(initial?.name ?: "") }
    var period by remember(initial?.id) { mutableStateOf(initial?.period ?: "day") }
    var target by remember(initial?.id) { mutableStateOf(initial?.target ?: 1) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    val clean = name.trim()
    val valid = clean.isNotEmpty() && clean.length <= 100

    AlertDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        title = { Text(if (initial == null) "Add habit" else "Edit habit") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                OutlinedTextField(
                    value = name,
                    onValueChange = { name = it.take(100); error = null },
                    label = { Text("Habit name") },
                    singleLine = true,
                    enabled = !busy,
                    modifier = Modifier.fillMaxWidth(),
                )
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (period == "day") {
                        Button(onClick = {}, enabled = !busy) { Text("Daily") }
                        OutlinedButton(onClick = { period = "week"; target = target.coerceIn(1, 7) }, enabled = !busy) { Text("Weekly") }
                    } else {
                        OutlinedButton(onClick = { period = "day"; target = 1 }, enabled = !busy) { Text("Daily") }
                        Button(onClick = {}, enabled = !busy) { Text("Weekly") }
                    }
                }
                if (period == "week") {
                    Text("Times per week: $target", style = MaterialTheme.typography.bodyMedium)
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        for (n in 1..7) {
                            val selected = n == target
                            if (selected) {
                                Button(
                                    onClick = {},
                                    enabled = !busy,
                                    contentPadding = PaddingValues(0.dp),
                                    modifier = Modifier.weight(1f),
                                ) { Text("$n") }
                            } else {
                                OutlinedButton(
                                    onClick = { target = n },
                                    enabled = !busy,
                                    contentPadding = PaddingValues(0.dp),
                                    modifier = Modifier.weight(1f),
                                ) { Text("$n") }
                            }
                        }
                    }
                }
                error?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error) }
            }
        },
        confirmButton = {
            TextButton(
                enabled = valid && !busy,
                onClick = {
                    busy = true
                    error = null
                    scope.launch {
                        try {
                            withContext(Dispatchers.IO) {
                                onSave(clean, period, if (period == "day") 1 else target.coerceIn(1, 7))
                            }
                        } catch (e: Exception) {
                            busy = false
                            error = e.message ?: "Could not save habit."
                        }
                    }
                },
            ) { Text(if (busy) "Saving…" else if (initial == null) "Add" else "Save") }
        },
        dismissButton = {
            TextButton(enabled = !busy, onClick = onDismiss) { Text("Cancel") }
        },
    )
}
