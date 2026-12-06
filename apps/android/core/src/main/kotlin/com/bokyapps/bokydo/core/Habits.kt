package com.bokyapps.bokydo.core

import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.time.DayOfWeek
import java.time.LocalDate
import java.time.temporal.TemporalAdjusters
import java.util.UUID

@Serializable
data class HabitDay(val date: String, val completed: Boolean)

@Serializable
data class HabitProgress(val completed: Int, val target: Int, val start: String, val end: String)

@Serializable
data class HabitStreak(val current: Int, val unit: String)

@Serializable
data class Habit(
    val id: String,
    val name: String,
    val period: String,
    val target: Int,
    val todayCompleted: Boolean,
    val progress: HabitProgress,
    val history: List<HabitDay>,
    val streak: HabitStreak = HabitStreak(0, "day"),
)

@Serializable
data class HabitsResponse(val today: String, val habits: List<Habit>)

/** Desired state for a specific day, never a toggle: replaying a PUT is idempotent. */
@Serializable
data class HabitCheckIn(val uuid: String, val habitId: String, val date: String, val completed: Boolean)

data class HabitRow(
    val id: String,
    val name: String,
    val completed: Boolean,
    val progress: Int,
    val target: Int,
    val period: String,
    val pending: Boolean,
    val streak: Int = 0,
    val streakUnit: String = "day",
    val history: List<HabitDay> = emptyList(),
)

/** Account-bound operations must ignore an owner that no longer matches the local account. */
interface HabitStore {
    fun cachedHabits(owner: String): HabitsResponse?
    fun saveHabits(owner: String, response: HabitsResponse)
    fun pendingHabits(owner: String): List<HabitCheckIn>
    fun enqueueHabit(owner: String, change: HabitCheckIn)
    fun acknowledgeHabit(owner: String, uuid: String)
    fun clearHabitPending(owner: String, habitId: String) {}
    fun habitError(owner: String): String?
    fun setHabitError(owner: String, message: String?)
}

/** REST habits have their own durable cache/queue, independent of the task sync protocol. */
class HabitSync(
    private val store: HabitStore,
    private val owner: () -> String?,
    private val call: suspend (String, String, JsonObject?) -> kotlinx.serialization.json.JsonElement?,
) {
    private val mutex = Mutex()

    fun checkIn(account: String, habitId: String, date: String, completed: Boolean) {
        if (owner() != account) return
        require(UUID.fromString(habitId).toString() == habitId.lowercase())
        LocalDate.parse(date)
        if (store.cachedHabits(account)?.habits?.none { it.id == habitId } != false) return
        store.enqueueHabit(account, HabitCheckIn(UUID.randomUUID().toString(), habitId, date, completed))
        store.setHabitError(account, null)
    }

    suspend fun createHabit(name: String, period: String, target: Int): Habit = mutex.withLock {
        val account = owner() ?: throw SignedOutException()
        val cleanName = validateFields(name, period, target)
        val id = Ids.newId()
        val body = buildJsonObject {
            put("id", id)
            put("name", cleanName)
            put("period", period)
            put("target", target)
        }
        val el = call("POST", "/api/v1/habits", body) ?: throw ProtocolException("Missing habit")
        val created = extractHabit(el)
        refreshCacheLocked(account)
        created
    }

    suspend fun updateHabit(id: String, name: String, period: String, target: Int): Habit = mutex.withLock {
        require(UUID.fromString(id).toString() == id.lowercase())
        val account = owner() ?: throw SignedOutException()
        val cleanName = validateFields(name, period, target)
        val body = buildJsonObject {
            put("name", cleanName)
            put("period", period)
            put("target", target)
        }
        val el = call("PATCH", "/api/v1/habits/$id", body) ?: throw ProtocolException("Missing habit")
        val updated = extractHabit(el)
        refreshCacheLocked(account)
        updated
    }

    suspend fun deleteHabit(id: String) = mutex.withLock {
        require(UUID.fromString(id).toString() == id.lowercase())
        val account = owner() ?: throw SignedOutException()
        call("DELETE", "/api/v1/habits/$id", null)
        if (owner() == account) store.clearHabitPending(account, id)
        refreshCacheLocked(account)
    }

    suspend fun sync() = mutex.withLock {
        val account = owner() ?: return@withLock
        val confirmed = mutableListOf<String>()
        for (change in store.pendingHabits(account)) {
            if (owner() != account) return@withLock
            try {
                call("PUT", "/api/v1/habits/${change.habitId}/check-ins/${change.date}", buildJsonObject { put("completed", change.completed) })
                confirmed += change.uuid
            } catch (error: ServerException) {
                // Refused/deleted habits cannot succeed on retry. Keep transport/server failures queued.
                if (error.status !in listOf(400, 403, 404, 409, 422)) throw error
                store.setHabitError(account, "A habit check-in could not be saved. Review the current habit and try again.")
                store.acknowledgeHabit(account, change.uuid)
            }
            if (owner() != account) return@withLock
        }
        if (owner() != account) return@withLock
        val decoded = refreshCacheLocked(account)
        if (decoded != null && owner() == account) {
            // Retain desired states until their confirmed snapshot is durable, even when GET fails.
            for (uuid in confirmed) store.acknowledgeHabit(account, uuid)
        }
    }

    private suspend fun refreshCacheLocked(account: String): HabitsResponse? {
        val response = call("GET", "/api/v1/habits", null) ?: throw ProtocolException("Missing habits")
        val decoded = Json.decodeFromJsonElement(HabitsResponse.serializer(), response)
        if (owner() == account) store.saveHabits(account, decoded)
        return decoded
    }

    private fun extractHabit(el: kotlinx.serialization.json.JsonElement): Habit {
        val obj = (el as? JsonObject)?.get("habit") ?: el
        return Json.decodeFromJsonElement(Habit.serializer(), obj)
    }

    private fun validateFields(name: String, period: String, target: Int): String {
        val clean = name.trim()
        require(clean.isNotEmpty() && clean.length <= 100) { "Habit name must be 1..100 characters" }
        require(period == "day" || period == "week") { "Invalid habit period" }
        if (period == "day") require(target == 1) { "Daily habit target must be 1" }
        else require(target in 1..7) { "Weekly habit target must be 1..7" }
        return clean
    }
}

private fun trailingDailyStreak(days: Set<String>, end: LocalDate, stopBefore: LocalDate): Int {
    var count = 0
    var cursor = end
    while (!cursor.isBefore(stopBefore) && cursor.toString() in days) {
        count++
        cursor = cursor.minusDays(1)
    }
    return count
}

private fun optimisticStreak(
    habit: Habit,
    serverToday: String,
    today: String,
    todayDate: LocalDate,
    firstDayOfWeek: DayOfWeek,
    days: Set<String>,
    changes: List<HabitCheckIn>,
): Int {
    if (changes.isEmpty() && serverToday == today) return habit.streak.current
    val baseDays = habit.history.filter { it.completed }.mapTo(mutableSetOf()) { it.date }
    if (habit.period == "day") {
        // Common fast path: server snapshot matches today and only today's checkbox flipped offline.
        if (serverToday == today && changes.all { it.date == today }) {
            val optToday = today in days
            return when {
                !habit.todayCompleted && optToday -> habit.streak.current + 1
                habit.todayCompleted && !optToday -> (habit.streak.current - 1).coerceAtLeast(0)
                else -> habit.streak.current
            }
        }
        val oldestBase = habit.history.minOfOrNull { it.date }?.let { LocalDate.parse(it) } ?: todayDate.minusDays(13)
        val stopBefore = minOf(todayDate.minusDays(13), oldestBase)
        val serverEnd = runCatching { LocalDate.parse(serverToday) }.getOrNull()
        val serverStart = if (serverEnd != null) {
            if (habit.todayCompleted) serverEnd else serverEnd.minusDays(1)
        } else {
            todayDate.minusDays(1)
        }
        val baseTrailing = if (serverEnd != null) trailingDailyStreak(baseDays, serverStart, oldestBase) else 0
        val excessAboveWindow = (habit.streak.current - baseTrailing).coerceAtLeast(0)

        val optStart = if (today in days) todayDate else todayDate.minusDays(1)
        val optStreak = trailingDailyStreak(days, optStart, stopBefore)
        // Only preserve excess days beyond the 14-day history window when the unbroken run reaches oldestBase.
        val reachedBoundary = !optStart.minusDays(optStreak.toLong()).isAfter(oldestBase)
        return if (reachedBoundary && optStreak > 0) optStreak + excessAboveWindow else optStreak
    }

    // Weekly habit streak: adjust optimistically off server baseline when changes are in current week.
    val curStart = todayDate.with(TemporalAdjusters.previousOrSame(firstDayOfWeek))
    val curEnd = curStart.plusDays(6)
    val startStr = curStart.toString()
    val endStr = curEnd.toString()
    val baseWeekCount = baseDays.count { it in startStr..endStr && it <= today }
    val optWeekCount = days.count { it in startStr..endStr && it <= today }
    val onlyCurrentWeek = changes.all { it.date in startStr..endStr }
    if (onlyCurrentWeek && serverToday in startStr..endStr) {
        val wasMet = baseWeekCount >= habit.target
        val nowMet = optWeekCount >= habit.target
        return when {
            !wasMet && nowMet -> habit.streak.current + 1
            wasMet && !nowMet -> (habit.streak.current - 1).coerceAtLeast(0)
            else -> habit.streak.current
        }
    }
    var weekStart = if (optWeekCount >= habit.target) curStart else curStart.minusWeeks(1)
    var weeks = 0
    val oldest = todayDate.minusDays(13)
    while (!weekStart.plusDays(6).isBefore(oldest)) {
        val ws = weekStart.toString()
        val we = weekStart.plusDays(6).toString()
        val count = days.count { it in ws..we && it <= today }
        if (count < habit.target) break
        weeks++
        weekStart = weekStart.minusWeeks(1)
    }
    val tailMet = weekStart.isBefore(oldest)
    return if (tailMet && weeks > 0) maxOf(weeks, habit.streak.current) else weeks
}

/** Compute today's checkboxes from dated history, so cached 'today' never leaks across midnight. */
fun habitRows(response: HabitsResponse?, pending: List<HabitCheckIn>, today: String, weekStart: String): List<HabitRow> {
    val date = LocalDate.parse(today)
    val first = when (weekStart) {
        "sunday" -> DayOfWeek.SUNDAY
        "saturday" -> DayOfWeek.SATURDAY
        else -> DayOfWeek.MONDAY
    }
    return response?.habits.orEmpty().map { habit ->
        val days = habit.history.filter { it.completed }.map { it.date }.toMutableSet()
        val changes = pending.filter { it.habitId == habit.id }
        for (change in changes) {
            if (change.completed) days.add(change.date) else days.remove(change.date)
        }
        val start = if (habit.period == "day") date else date.with(TemporalAdjusters.previousOrSame(first))
        val end = if (habit.period == "day") date else start.plusDays(6)
        val progress = days.count { it >= start.toString() && it <= end.toString() && it <= today }
        val streak = optimisticStreak(habit, response?.today ?: today, today, date, first, days, changes)
        val history14 = (13 downTo 0).map { offset ->
            val d = date.minusDays(offset.toLong()).toString()
            HabitDay(d, d in days)
        }
        HabitRow(
            id = habit.id,
            name = habit.name,
            completed = today in days,
            progress = progress,
            target = habit.target,
            period = habit.period,
            pending = changes.isNotEmpty(),
            streak = streak,
            streakUnit = habit.streak.unit,
            history = history14,
        )
    }
}
