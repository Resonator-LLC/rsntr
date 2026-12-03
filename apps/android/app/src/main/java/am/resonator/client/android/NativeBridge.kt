// The bridge between the client's page and the app: reminders as local
// notifications, notices, and "opened from a notification". The protocol
// is in docs/native-bridge.md; the client's side is
// client/src/platform/native.ts.
//
// The page reaches the app through a WebMessageListener, which the
// WebView gives only to the origin named here (the node's, or the chosen
// server's) and which tells the frame of every message. Other origins
// and frames inside the page never see the object.

package am.resonator.client.android

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.net.URL
import org.json.JSONObject

class NativeBridge(
    private val activity: MainActivity,
    /** Whether a page of this origin is the node's or the chosen server's. */
    private val isHome: (String) -> Boolean,
) : WebViewCompat.WebMessageListener {

    private val store = ReminderStore(activity)
    private val prefs = activity.getSharedPreferences("app", Context.MODE_PRIVATE)

    /** The page that said hello, for events; null while none has. */
    private var page: JavaScriptReplyProxy? = null

    /** The route of a tapped notification that no page has taken yet. */
    private var pendingRoute: String? = null

    /** The origin the listener is installed for, on which WebView. */
    private var installed: Pair<WebView, String>? = null

    /**
     * Gives the bridge to the pages of `url`'s origin, and to no other.
     * Call it before the page loads. A WebView too old for message
     * listeners gets no bridge: the client then reports "not available".
     */
    @SuppressLint("RequiresFeature")
    fun allow(webView: WebView, url: String) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
        val origin = originOf(url) ?: return
        if (installed?.first === webView && installed?.second == origin) return
        runCatching { WebViewCompat.removeWebMessageListener(webView, NAME) }
        installed = null
        page = null
        runCatching {
            WebViewCompat.addWebMessageListener(webView, NAME, setOf(origin), this)
            installed = webView to origin
        }
    }

    /** Another page loads: events wait until it says hello. */
    fun pageStarted() {
        page = null
    }

    /** A notification was tapped: tells the page, now or when it says hello. */
    fun opened(route: String) {
        val page = page
        if (page == null) {
            pendingRoute = route
            return
        }
        post(page, JSONObject().put("v", VERSION).put("event", "opened").put("route", route))
    }

    override fun onPostMessage(
        view: WebView,
        message: WebMessageCompat,
        sourceOrigin: Uri,
        isMainFrame: Boolean,
        replyProxy: JavaScriptReplyProxy,
    ) {
        if (!isMainFrame || !isHome(sourceOrigin.toString())) return
        val request = runCatching { JSONObject(message.data ?: return) }.getOrNull() ?: return
        // Without an id there is nothing to answer.
        val id = request.opt("id") as? Number ?: return
        fun reply(fields: JSONObject) = post(replyProxy, fields.put("v", VERSION).put("re", id))
        fun refuse(error: String) = reply(JSONObject().put("ok", false).put("error", error))
        if (request.optInt("v", 0) != VERSION) return refuse("version")
        when (request.optString("type")) {
            "hello" -> {
                page = replyProxy
                val opened = pendingRoute
                pendingRoute = null
                reply(
                    JSONObject().put("ok", true).put("platform", "android")
                        .put("maxPending", Reminder.MAX_PENDING)
                        .put("opened", opened ?: JSONObject.NULL)
                )
            }
            "permissionStatus" -> reply(JSONObject().put("ok", true).put("permission", permission()))
            "requestPermission" -> requestPermission {
                reply(JSONObject().put("ok", true).put("permission", it))
            }
            "schedule" -> {
                val reminders = Reminder.schedule(
                    Reminder.listFrom(request.optJSONArray("reminders")), System.currentTimeMillis(),
                )
                store.replace(reminders)
                ReminderAlarms.arm(activity.applicationContext, store)
                reply(JSONObject().put("ok", true).put("scheduled", reminders.size))
            }
            "cancel" -> {
                store.remove(request.optString("reminderId"))
                ReminderAlarms.arm(activity.applicationContext, store)
                reply(JSONObject().put("ok", true))
            }
            "notify" -> {
                val notice = Reminder.from(request.optJSONObject("notice"))?.copy(at = 0)
                // Only while the app is not in front: there the page shows it.
                val shown = notice != null && !activity.inFront &&
                    Notifications.showNotice(activity.applicationContext, notice)
                reply(JSONObject().put("ok", true).put("shown", shown))
            }
            else -> refuse("unknown")
        }
    }

    @SuppressLint("RequiresFeature")
    private fun post(to: JavaScriptReplyProxy, message: JSONObject) {
        // The page may be gone by now.
        runCatching { to.postMessage(message.toString()) }
    }

    /** `granted`, `denied`, or `default` while the person can still be asked. */
    private fun permission(): String {
        if (Notifications.allowed(activity)) return "granted"
        if (Build.VERSION.SDK_INT < 33) return "denied"
        if (activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) {
            // Granted, but turned off in the system settings.
            return "denied"
        }
        val asked = prefs.getBoolean(KEY_ASKED, false)
        val mayAskAgain = activity.shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS)
        return if (asked && !mayAskAgain) "denied" else "default"
    }

    /** Asks the person where Android has a question to ask (13 and later). */
    private fun requestPermission(done: (String) -> Unit) {
        Notifications.ensureChannels(activity)
        if (Build.VERSION.SDK_INT < 33 || permission() != "default") return done(permission())
        prefs.edit().putBoolean(KEY_ASKED, true).apply()
        activity.askNotificationPermission { done(permission()) }
    }

    private companion object {
        const val NAME = "resonatorNative"
        const val VERSION = 1
        const val KEY_ASKED = "askedNotifications"

        /** `scheme://host[:port]`, as an allowed origin rule; null for what has no origin. */
        fun originOf(url: String): String? = runCatching {
            val parsed = URL(url)
            if (parsed.protocol != "http" && parsed.protocol != "https") return null
            if (parsed.host.isNullOrEmpty()) return null
            val port = if (parsed.port == -1 || parsed.port == parsed.defaultPort) "" else ":${parsed.port}"
            "${parsed.protocol}://${parsed.host}$port"
        }.getOrNull()
    }
}
