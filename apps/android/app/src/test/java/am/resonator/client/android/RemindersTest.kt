package am.resonator.client.android

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class RemindersTest {
    private val now = 1_800_000_000_000L

    private fun reminder(id: String, minutes: Int) =
        Reminder(id, now + minutes * 60_000L, "Title $id", "Body", "~agenda")

    @Test
    fun scheduleKeepsTheSoonestStillToCome() {
        val many = (1..100).map { reminder("r$it", 101 - it) } + reminder("past", -1) + reminder("now", 0)
        val kept = Reminder.schedule(many, now)
        assertEquals(Reminder.MAX_PENDING, kept.size)
        assertEquals("r100", kept.first().id)
        assertEquals("r37", kept.last().id)
        assertEquals(kept.sortedBy { it.at }, kept)
    }

    @Test
    fun scheduleKeepsOneReminderPerId() {
        val kept = Reminder.schedule(listOf(reminder("a", 5), reminder("b", 2), reminder("a", 1)), now)
        assertEquals(listOf("a", "b"), kept.map { it.id })
        assertEquals(now + 60_000L, kept.first().at)
    }

    @Test
    fun readsWhatTheClientSends() {
        val json = JSONArray()
            .put(JSONObject().put("id", "a").put("at", now + 1).put("title", "T").put("body", "B").put("route", "#~agenda"))
            .put(JSONObject().put("at", now + 1))
            .put("not an object")
            .put(JSONObject().put("id", "long").put("at", now + 2).put("title", "t".repeat(1000)))
        val list = Reminder.listFrom(json)
        assertEquals(2, list.size)
        assertEquals(Reminder("a", now + 1, "T", "B", "~agenda"), list[0])
        assertEquals(200, list[1].title.length)
        assertEquals("", list[1].route)
        assertEquals(emptyList<Reminder>(), Reminder.listFrom(null))
    }

    @Test
    fun survivesTheRoundTripToDisk() {
        val one = reminder("a", 1)
        assertEquals(one, Reminder.from(JSONObject(one.toJson().toString())))
    }

    @Test
    fun routesAreFragmentsWithoutControlCharacters() {
        assertEquals("~agenda:example.com/w+abc", Reminder.route("#~agenda:example.com/w+abc"))
        assertEquals("", Reminder.route(""))
        assertNull(Reminder.route(null))
        assertNull(Reminder.route("a\nb"))
        assertNull(Reminder.route("x".repeat(2001)))
    }
}
