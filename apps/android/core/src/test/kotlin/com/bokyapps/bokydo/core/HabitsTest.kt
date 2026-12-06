package com.bokyapps.bokydo.core

import java.io.IOException
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.*
import org.junit.Test

private const val HABIT = "00000000-0000-4000-8000-000000000001"
private const val DAY = "2026-11-06"

private class HabitMemory : HabitStore {
    var account = "one"
    var cache: HabitsResponse? = habitsFixture()
    val queue = mutableListOf<HabitCheckIn>()
    var error: String? = null
    override fun cachedHabits(owner: String) = cache.takeIf { owner == account }
    override fun saveHabits(owner: String, response: HabitsResponse) { if (owner == account) cache = response }
    override fun pendingHabits(owner: String) = if (owner == account) queue.toList() else emptyList()
    override fun enqueueHabit(owner: String, change: HabitCheckIn) { if (owner == account) queue.add(change) }
    override fun acknowledgeHabit(owner: String, uuid: String) { if (owner == account) queue.removeAll { it.uuid == uuid } }
    override fun clearHabitPending(owner: String, habitId: String) { if (owner == account) queue.removeAll { it.habitId == habitId } }
    override fun habitError(owner: String) = error.takeIf { owner == account }
    override fun setHabitError(owner: String, message: String?) { if (owner == account) error = message }
}

private fun habitsFixture(done: Boolean = false) = HabitsResponse(DAY, listOf(Habit(
    HABIT, "Pushups", "day", 1, done, HabitProgress(if (done) 1 else 0, 1, DAY, DAY), listOf(HabitDay(DAY, done)),
)))
private fun asJson(response: HabitsResponse): JsonElement = Json.encodeToJsonElement(HabitsResponse.serializer(), response)

class HabitsTest {
    @Test fun checkInSurvivesNetworkFailureAndProcessRestart() = runBlocking {
        val store = HabitMemory()
        val first = HabitSync(store, { store.account }) { _, _, _ -> throw IOException("offline") }
        first.checkIn("one", HABIT, DAY, true)
        val uuid = store.queue.single().uuid
        try { first.sync(); fail() } catch (_: IOException) { }
        assertEquals(uuid, store.queue.single().uuid)
        assertTrue(habitRows(store.cache, store.queue, DAY, "monday").single().completed)
        var puts = 0
        val restarted = HabitSync(store, { store.account }) { method, path, body ->
            if (method == "PUT") {
                puts++
                assertEquals("/api/v1/habits/$HABIT/check-ins/$DAY", path)
                assertTrue(body!!.getValue("completed").jsonPrimitive.boolean)
            }
            asJson(habitsFixture(true))
        }
        restarted.sync()
        assertEquals(1, puts)
        assertTrue(store.queue.isEmpty())
        assertTrue(store.cache!!.habits.single().todayCompleted)
    }

    @Test fun successfulPutKeepsTheCheckboxWhenTheFollowingGetFails() = runBlocking {
        val store = HabitMemory()
        val sync = HabitSync(store, { store.account }) { method, _, _ ->
            if (method == "GET") throw IOException("connection lost after PUT")
            asJson(habitsFixture(true))
        }
        sync.checkIn("one", HABIT, DAY, true)
        try { sync.sync(); fail() } catch (_: IOException) { }
        assertEquals(1, store.queue.size)
        assertTrue(habitRows(store.cache, store.queue, DAY, "monday").single().completed)
    }

    @Test fun acknowledgementPreservesAToggleQueuedDuringTheRequest() = runBlocking {
        val store = HabitMemory()
        lateinit var sync: HabitSync
        val desired = mutableListOf<Boolean>()
        sync = HabitSync(store, { store.account }) { method, _, body ->
            if (method == "PUT") {
                desired += body!!.getValue("completed").jsonPrimitive.boolean
                if (desired.size == 1) sync.checkIn("one", HABIT, DAY, false)
            }
            asJson(habitsFixture(desired.lastOrNull() ?: false))
        }
        sync.checkIn("one", HABIT, DAY, true)
        sync.sync()
        assertEquals(1, store.queue.size)
        assertFalse(habitRows(store.cache, store.queue, DAY, "monday").single().completed)
        sync.sync()
        assertEquals(listOf(true, false), desired)
        assertTrue(store.queue.isEmpty())
        assertFalse(store.cache!!.habits.single().todayCompleted)
    }

    @Test fun permanentRefusalRollsBackAndExposesAnError() = runBlocking {
        val store = HabitMemory()
        val sync = HabitSync(store, { store.account }) { method, _, _ ->
            if (method == "PUT") throw ServerException(404, "not_found")
            asJson(HabitsResponse(DAY, emptyList()))
        }
        sync.checkIn("one", HABIT, DAY, true)
        sync.sync()
        assertTrue(store.queue.isEmpty())
        assertTrue(store.cache!!.habits.isEmpty())
        assertNotNull(store.error)
    }

    @Test fun serverFailureRetainsTheDesiredState() = runBlocking {
        val store = HabitMemory()
        val sync = HabitSync(store, { store.account }) { _, _, _ -> throw ServerException(503, null) }
        sync.checkIn("one", HABIT, DAY, true)
        try { sync.sync(); fail() } catch (_: ServerException) { }
        assertEquals(1, store.queue.size)
    }

    @Test fun staleWidgetActionsAndResponsesCannotCrossAccounts() = runBlocking {
        val store = HabitMemory()
        val sync = HabitSync(store, { store.account }) { _, _, _ ->
            store.account = "two"
            store.cache = HabitsResponse(DAY, emptyList())
            asJson(habitsFixture(true))
        }
        sync.checkIn("old-account", HABIT, DAY, true)
        assertTrue(store.queue.isEmpty())
        sync.sync()
        assertTrue(store.cache!!.habits.isEmpty())
    }

    @Test fun midnightResetsTodayWithoutChangingTheQueuedDate() {
        val response = habitsFixture(true)
        val next = habitRows(response, emptyList(), "2026-11-07", "monday").single()
        assertFalse(next.completed)
        assertEquals(0, next.progress)
        val pending = listOf(HabitCheckIn("q", HABIT, DAY, true))
        assertFalse(habitRows(response, pending, "2026-11-07", "monday").single().completed)
        assertEquals(DAY, pending.single().date)
    }

    @Test fun weeklyProgressUsesTheAccountWeekStartAndDesiredState() {
        val weekly = habitsFixture().habits.single().copy(period = "week", target = 3,
            history = listOf(HabitDay("2026-11-01", true), HabitDay("2026-11-02", true), HabitDay("2026-11-06", false)))
        val response = HabitsResponse(DAY, listOf(weekly))
        val queued = listOf(HabitCheckIn("q", HABIT, DAY, true))
        assertEquals(3, habitRows(response, queued, DAY, "sunday").single().progress)
        assertEquals(2, habitRows(response, queued, DAY, "monday").single().progress)
        assertTrue(habitRows(response, queued, DAY, "sunday").single().pending)
    }

    @Test fun streaksBeyondFourteenDaysArePreservedAndUpdatedOptimistically() {
        val day = java.time.LocalDate.parse(DAY)
        val history = (13 downTo 1).map { HabitDay(day.minusDays(it.toLong()).toString(), true) } + HabitDay(DAY, false)
        val longHabit = habitsFixture(false).habits.single().copy(
            history = history,
            streak = HabitStreak(30, "day"),
        )
        val resp = HabitsResponse(DAY, listOf(longHabit))
        val unchanged = habitRows(resp, emptyList(), DAY, "monday").single()
        assertEquals(30, unchanged.streak)
        assertEquals(14, unchanged.history.size)

        val checkedToday = habitRows(resp, listOf(HabitCheckIn("q1", HABIT, DAY, true)), DAY, "monday").single()
        assertEquals(31, checkedToday.streak)
        assertTrue(checkedToday.history.last().completed)
    }

    @Test fun createUpdateAndDeleteHabitUpdateCacheAndClearPendingCheckIns() = runBlocking {
        val store = HabitMemory()
        var current = habitsFixture().habits.single()
        val sync = HabitSync(store, { store.account }) { method, path, body ->
            when {
                method == "POST" && path == "/api/v1/habits" -> {
                    current = Habit(
                        body!!.getValue("id").jsonPrimitive.content,
                        body.getValue("name").jsonPrimitive.content,
                        body.getValue("period").jsonPrimitive.content,
                        body.getValue("target").jsonPrimitive.content.toInt(),
                        false,
                        HabitProgress(0, body.getValue("target").jsonPrimitive.content.toInt(), DAY, DAY),
                        emptyList(),
                    )
                    Json.parseToJsonElement("""{"habit":${Json.encodeToString(Habit.serializer(), current)}}""")
                }
                method == "PATCH" && path.startsWith("/api/v1/habits/") -> {
                    current = current.copy(name = body!!.getValue("name").jsonPrimitive.content)
                    Json.parseToJsonElement("""{"habit":${Json.encodeToString(Habit.serializer(), current)}}""")
                }
                method == "DELETE" && path.startsWith("/api/v1/habits/") -> {
                    store.cache = HabitsResponse(DAY, emptyList())
                    null
                }
                method == "GET" && path == "/api/v1/habits" -> {
                    asJson(if (store.cache!!.habits.isEmpty()) HabitsResponse(DAY, emptyList()) else HabitsResponse(DAY, listOf(current)))
                }
                else -> error("unexpected $method $path")
            }
        }
        val created = sync.createHabit("Meditate", "day", 1)
        assertEquals("Meditate", created.name)
        assertEquals(created.id, store.cache!!.habits.single().id)

        val updated = sync.updateHabit(created.id, "Deep breath", "day", 1)
        assertEquals("Deep breath", updated.name)

        sync.checkIn("one", created.id, DAY, true)
        assertEquals(1, store.queue.size)
        sync.deleteHabit(created.id)
        assertTrue(store.queue.isEmpty())
        assertTrue(store.cache!!.habits.isEmpty())
    }

    @Test fun decodingAcceptsServerMetadataAndEmptyLists() {
        val decoded = Json.decodeFromString(HabitsResponse.serializer(), """{"today":"$DAY","habits":[],"extra":"future"}""")
        assertTrue(decoded.habits.isEmpty())
    }
}
