// Local notifications: the channels, showing one, and the alarm that
// rings the next reminder. See docs/native-bridge.md.

package am.resonator.client.android

import android.Manifest
import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build

object Notifications {
    const val ACTION_OPEN = "am.resonator.client.android.OPEN_ROUTE"
    const val EXTRA_ROUTE = "route"

    private const val CHANNEL_REMINDERS = "reminders"
    private const val CHANNEL_MESSAGES = "messages"
    private const val ID_REMINDER = 1
    private const val ID_NOTICE = 2

    private fun manager(context: Context): NotificationManager =
        context.getSystemService(NotificationManager::class.java)

    /** Makes the channels; making one that exists changes nothing. */
    fun ensureChannels(context: Context) {
        val manager = manager(context)
        manager.createNotificationChannel(
            NotificationChannel(
                CHANNEL_REMINDERS, context.getString(R.string.channel_reminders), NotificationManager.IMPORTANCE_HIGH,
            )
        )
        manager.createNotificationChannel(
            NotificationChannel(
                CHANNEL_MESSAGES, context.getString(R.string.channel_messages), NotificationManager.IMPORTANCE_DEFAULT,
            )
        )
    }

    /** Whether Android lets the app post notifications right now. */
    fun allowed(context: Context): Boolean {
        if (Build.VERSION.SDK_INT >= 33 &&
            context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            return false
        }
        return manager(context).areNotificationsEnabled()
    }

    fun showReminder(context: Context, reminder: Reminder) = show(context, reminder, CHANNEL_REMINDERS, ID_REMINDER)

    fun showNotice(context: Context, notice: Reminder) = show(context, notice, CHANNEL_MESSAGES, ID_NOTICE)

    /** Shows it; returns false if Android does not let the app. */
    private fun show(context: Context, item: Reminder, channel: String, kind: Int): Boolean {
        if (!allowed(context)) return false
        ensureChannels(context)
        // The data makes the intents of two notifications differ; the
        // activity reads only the route.
        val open = Intent(context, MainActivity::class.java)
            .setAction(ACTION_OPEN)
            .setData(Uri.fromParts("resonator-notification", "$kind/${item.id}", null))
            .putExtra(EXTRA_ROUTE, item.route)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val tap = PendingIntent.getActivity(
            context, 0, open, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val builder = Notification.Builder(context, channel)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(item.title.ifEmpty { context.getString(R.string.app_name) })
            .setAutoCancel(true)
            .setContentIntent(tap)
            .setCategory(if (kind == ID_REMINDER) Notification.CATEGORY_REMINDER else Notification.CATEGORY_MESSAGE)
        if (item.body.isNotEmpty()) {
            builder.setContentText(item.body).setStyle(Notification.BigTextStyle().bigText(item.body))
        }
        if (item.at > 0) builder.setWhen(item.at).setShowWhen(true)
        manager(context).notify(item.id, kind, builder.build())
        return true
    }

    /** The route of a tapped notification, if `intent` is one. */
    fun routeOf(intent: Intent?): String? {
        if (intent?.action != ACTION_OPEN) return null
        return Reminder.route(intent.getStringExtra(EXTRA_ROUTE))
    }
}

/**
 * The alarm for the next reminder. One alarm at a time: when it rings,
 * the receiver shows what is due and sets the alarm for the one after.
 *
 * Exact alarms are used where Android allows them without asking the
 * person: always before Android 12, and later only if the app holds an
 * exact-alarm permission (it declares none today). Otherwise two inexact
 * alarms are set for the same time: one that Android delivers within ten
 * minutes while the phone is awake, and one that may ring while the phone
 * dozes. The first to ring shows the reminder.
 */
object ReminderAlarms {
    const val ACTION_RING = "am.resonator.client.android.RING"
    const val ACTION_RING_WINDOW = "am.resonator.client.android.RING_WINDOW"

    /** Android delivers a window alarm within its window; ten minutes is the shortest it honours. */
    private const val WINDOW_MS = 10 * 60 * 1000L

    private fun intent(context: Context, action: String): PendingIntent =
        PendingIntent.getBroadcast(
            context, 0, Intent(context, ReminderReceiver::class.java).setAction(action),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

    /** Sets the alarm for the next reminder of the schedule, or none. */
    fun arm(context: Context, store: ReminderStore = ReminderStore(context)) {
        val alarms = context.getSystemService(AlarmManager::class.java) ?: return
        val ring = intent(context, ACTION_RING)
        val window = intent(context, ACTION_RING_WINDOW)
        val at = store.nextAt()
        if (at == null) {
            alarms.cancel(ring)
            alarms.cancel(window)
            return
        }
        val exact = Build.VERSION.SDK_INT < 31 || alarms.canScheduleExactAlarms()
        if (exact) {
            try {
                alarms.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, ring)
                alarms.cancel(window)
                return
            } catch (_: SecurityException) {
                // The permission went away in between; the inexact pair below.
            }
        }
        alarms.setWindow(AlarmManager.RTC_WAKEUP, at, WINDOW_MS, window)
        alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, ring)
    }

    /** Shows the reminders that are due and sets the alarm for the next. */
    fun ringDue(context: Context, now: Long = System.currentTimeMillis()) {
        val store = ReminderStore(context)
        store.takeDue(now).forEach { Notifications.showReminder(context, it) }
        arm(context, store)
    }
}

/**
 * Rings reminders: the alarm, and the events after which alarms must be
 * set again (the phone restarted, the app was updated, the exact-alarm
 * permission changed).
 */
class ReminderReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        ReminderAlarms.ringDue(context.applicationContext)
    }
}
