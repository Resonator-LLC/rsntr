// The reminders the client handed over (docs/native-bridge.md): kept in
// the app's own preferences so that they ring with the app closed and
// after a restart of the phone. Nothing of them leaves the phone.

package am.resonator.client.android

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

/** A reminder, or a notice to show at once (`at` is then 0). */
data class Reminder(
    val id: String,
    /** When to ring: milliseconds since the epoch. */
    val at: Long,
    val title: String,
    val body: String,
    /** Where a tap leads: a fragment of the client, without `#`. */
    val route: String,
) {
    fun toJson(): JSONObject = JSONObject()
        .put("id", id).put("at", at).put("title", title).put("body", body).put("route", route)

    companion object {
        /** As many as iOS holds, so that both apps behave alike. */
        const val MAX_PENDING = 64
        private const val ID_MAX = 200
        private const val TITLE_MAX = 200
        private const val BODY_MAX = 500
        private const val ROUTE_MAX = 2000

        /** A route as the client sends it, without `#`; null if it is too odd to keep. */
        fun route(text: String?): String? {
            val route = text?.removePrefix("#") ?: return null
            return if (route.length > ROUTE_MAX || route.any { it.isISOControl() }) null else route
        }

        /** Null for what is not a reminder. */
        fun from(json: JSONObject?): Reminder? {
            if (json == null) return null
            val id = json.optString("id")
            if (id.isEmpty() || id.length > ID_MAX) return null
            return Reminder(
                id = id,
                at = json.optLong("at", 0),
                title = json.optString("title").take(TITLE_MAX),
                body = json.optString("body").take(BODY_MAX),
                route = route(json.optString("route")) ?: "",
            )
        }

        fun listFrom(array: JSONArray?): List<Reminder> {
            if (array == null) return emptyList()
            return (0 until array.length()).mapNotNull { from(array.optJSONObject(it)) }
        }

        /**
         * A new schedule: those still to come, one per id (the last
         * wins), the soonest `max`, soonest first.
         */
        fun schedule(reminders: List<Reminder>, now: Long, max: Int = MAX_PENDING): List<Reminder> =
            reminders.filter { it.at > now }
                .associateBy { it.id }.values
                .sortedWith(compareBy<Reminder> { it.at }.thenBy { it.id })
                .take(max)
    }
}

/** The schedule on disk. Every call reads or writes the whole of it. */
class ReminderStore(context: Context) {
    private val prefs = context.applicationContext.getSharedPreferences("reminders", Context.MODE_PRIVATE)

    fun all(): List<Reminder> = synchronized(LOCK) {
        runCatching { Reminder.listFrom(JSONArray(prefs.getString(KEY, "[]"))) }.getOrDefault(emptyList())
    }

    fun replace(reminders: List<Reminder>) = synchronized(LOCK) {
        val array = JSONArray()
        reminders.forEach { array.put(it.toJson()) }
        // commit: the alarm that follows must find it, in this process or the next.
        prefs.edit().putString(KEY, array.toString()).commit()
        Unit
    }

    fun remove(id: String) = synchronized(LOCK) { replace(all().filter { it.id != id }) }

    /** Takes those due at `now` out of the schedule and returns them. */
    fun takeDue(now: Long): List<Reminder> = synchronized(LOCK) {
        val (due, later) = all().partition { it.at <= now }
        if (due.isNotEmpty()) replace(later)
        due
    }

    /** When the next one rings; null if none is left. */
    fun nextAt(): Long? = all().minOfOrNull { it.at }

    private companion object {
        const val KEY = "schedule"
        val LOCK = Any()
    }
}
