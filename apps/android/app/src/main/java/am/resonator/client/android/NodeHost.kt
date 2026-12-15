// Starts and stops the node and follows the app's life: background,
// foreground and pairing links. The Android counterpart of
// apps/ios/Resonator/NodeHost.swift.
//
// In client mode no node runs: the WebView shows the web client of a
// server (such as rsntr.net). The choice is kept in the "app" preferences;
// the client's "Change server" links (resonator:app/servers) show it again.

package am.resonator.client.android

import am.resonator.client.ffi.NodeConfig
import am.resonator.client.ffi.ResonatorException
import am.resonator.client.ffi.ResonatorNode
import am.resonator.client.ffi.probeServer
import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

class NodeHost(private val context: Context, private val onState: (State) -> Unit) {

    init {
        // Loads the node library through Android first, so that it gets the
        // app's JavaVM and Context (crates/resonator-ffi/src/android.rs);
        // JNA then uses the loaded library.
        System.loadLibrary("resonator_ffi")
    }

    sealed class State {
        object Starting : State()
        data class Ready(val url: String) : State()
        data class Busy(val text: String) : State()
        data class Failed(val text: String) : State()

        /**
         * Where Resonator runs: on this phone or on a server. `server` is
         * filled in; `checking` while a server is asked; `error` is why the
         * last one was refused; `joinError` is why joining the person's
         * other device (pairing or the recovery phrase) did not work.
         */
        data class Choosing(
            val server: String,
            val recent: List<String>,
            val checking: Boolean = false,
            val error: String? = null,
            val joinError: String? = null,
        ) : State()
    }

    var state: State = State.Starting
        private set

    private var node: ResonatorNode? = null
    private var starting = false

    /**
     * What waits for the node that is starting (a pairing link, a code, a
     * recovery phrase). Used on the main thread only.
     */
    private val pending = PendingAction<ResonatorNode>()

    /** The node that is starting is not wanted any more (a server was chosen, or the app closes). */
    private var abandoned = false

    /** The server's origin while its client is shown (client mode). */
    private var home: String? = null

    private val prefs = context.getSharedPreferences("app", Context.MODE_PRIVATE)
    private val nodeDir = File(context.filesDir, "resonator")

    /** Calls run one after another, off the main thread. */
    private val queue = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())

    private fun publish(next: State) {
        state = next
        onState(next)
    }

    /** The device's name as people know it, else its model. */
    private val deviceName: String
        get() = android.provider.Settings.Global.getString(
            context.contentResolver, android.provider.Settings.Global.DEVICE_NAME
        ) ?: Build.MODEL

    /** Opens what was chosen before, or asks. */
    fun start() {
        when (startMode()) {
            MODE_DEVICE -> if (node != null) showStartPage() else startNode()
            MODE_SERVER -> connect(prefs.getString(KEY_SERVER, null) ?: "")
            else -> choose(null)
        }
    }

    /**
     * The kept mode. An app that ran a node before client mode existed
     * keeps doing so.
     */
    private fun startMode(): String {
        val mode = prefs.getString(KEY_MODE, null)
        return when {
            mode == MODE_SERVER && prefs.getString(KEY_SERVER, null) == null -> ""
            mode == null && (nodeDir.list()?.isNotEmpty() ?: false) -> MODE_DEVICE
            else -> mode ?: ""
        }
    }

    private val inServerMode: Boolean
        get() = prefs.getString(KEY_MODE, null) == MODE_SERVER

    private fun recent(): List<String> =
        prefs.getString(KEY_RECENT, "")!!.split('\n').filter { it.isNotEmpty() }

    /** The choice, with `server` (or the last one used) filled in. */
    fun choose(server: String?, error: String? = null, joinError: String? = null) {
        home = null
        val recent = recent().map(::displayServer)
        val fill = server ?: prefs.getString(KEY_SERVER, null)?.let(::displayServer) ?: DEFAULT_SERVER
        publish(State.Choosing(fill, recent, error = error, joinError = joinError))
    }

    /** Back from the choice: what was chosen before, if anything. */
    fun leaveChoice(): Boolean {
        if (state !is State.Choosing || startMode().isEmpty()) return false
        start()
        return true
    }

    /** "On this phone". */
    fun useDevice() {
        prefs.edit().putString(KEY_MODE, MODE_DEVICE).apply()
        home = null
        pending.clear()
        if (node != null) showStartPage() else startNode()
    }

    /** "Sign in" or "Register" on a server: checks it, keeps it, opens it. */
    fun useServer(input: String, register: Boolean) {
        val choosing = state as? State.Choosing ?: return
        publish(choosing.copy(server = input, checking = true, error = null, joinError = null))
        queue.execute {
            val result = runCatching { probeServer(input, PROBE_MS) }
            main.post {
                result.fold(
                    onSuccess = { info ->
                        val recent = (listOf(info.url) + recent().filter { it != info.url }).take(RECENT)
                        prefs.edit()
                            .putString(KEY_MODE, MODE_SERVER)
                            .putString(KEY_SERVER, info.url)
                            .putString(KEY_RECENT, recent.joinToString("\n"))
                            .apply()
                        openServer(info.url, register)
                    },
                    onFailure = {
                        publish(choosing.copy(server = input, error = sentence(describe(it)), joinError = null))
                    },
                )
            }
        }
    }

    /** The kept server: checks that it answers, then opens its client. */
    private fun connect(server: String) {
        publish(State.Busy(context.getString(R.string.connecting, displayServer(server))))
        queue.execute {
            val result = runCatching { probeServer(server, PROBE_MS) }
            main.post {
                if (!inServerMode) return@post
                result.fold(
                    onSuccess = { openServer(it.url, false) },
                    onFailure = {
                        publish(State.Failed("Cannot open ${displayServer(server)}: ${describe(it)}."))
                    },
                )
            }
        }
    }

    /** Opens a server's client; the node, if one runs, stops: one at a time. */
    private fun openServer(origin: String, register: Boolean) {
        stop()
        home = origin
        publish(State.Ready(if (register) "$origin/?auth=register" else "$origin/"))
    }

    /**
     * Starts the node, then shows its client, or runs `then` with it. While
     * a start is under way `then` waits for that one; it runs once, or not
     * at all when the start fails or a server is chosen meanwhile.
     */
    private fun startNode(then: ((ResonatorNode) -> Unit)? = null) {
        val running = node
        if (running != null) {
            then?.invoke(running)
            return
        }
        abandoned = false
        if (then != null) pending.set(then)
        if (starting) return
        starting = true
        publish(State.Starting)
        val name = deviceName
        queue.execute {
            val result = runCatching {
                val dir = File(context.filesDir, "resonator").apply { mkdirs() }
                ResonatorNode.start(
                    NodeConfig(
                        dataDir = dir.path,
                        account = null,
                        deviceName = name,
                        allowRemote = false,
                        extraToml = extraToml(),
                    )
                )
            }
            main.post {
                starting = false
                val waiting = pending.take()
                if (abandoned) {
                    abandoned = false
                    result.getOrNull()?.let { started -> queue.execute { started.stop() } }
                    return@post
                }
                result.fold(
                    onSuccess = {
                        node = it
                        if (waiting != null) waiting(it) else showStartPage()
                    },
                    onFailure = {
                        val text = "The node did not start: ${describe(it)}"
                        if (waiting != null) joinFailed(text) else publish(State.Failed(text))
                    },
                )
            }
        }
    }

    fun retry() {
        if (inServerMode) start() else if (node == null) startNode() else showStartPage()
    }

    /** The node's sign-in URL (with this start's token) for the WebView. */
    private fun showStartPage() {
        val url = node?.signedInUrl()
        publish(if (url != null) State.Ready(url) else State.Failed("The node gave no address to open."))
    }

    /**
     * Whether `url` is the node's own, or the server's in client mode
     * (stays in the WebView).
     */
    fun isNodeUrl(url: String): Boolean {
        val start = home ?: (state as? State.Ready)?.url ?: return false
        return runCatching {
            val a = URL(url)
            val b = URL(start)
            a.protocol == b.protocol && a.host == b.host && a.effectivePort() == b.effectivePort()
        }.getOrDefault(false)
    }

    private fun URL.effectivePort(): Int = if (port == -1) defaultPort else port

    fun background() {
        val node = node ?: return
        queue.execute { runCatching { node.enterBackground(4_000u) } }
    }

    fun foreground() {
        // A server's client looks after itself.
        if (inServerMode || state is State.Choosing) return
        val current = node
        if (current == null) {
            start()
            return
        }
        if (!current.isRunning()) {
            node = null
            startNode()
            return
        }
        val page = (state as? State.Ready)?.url
        queue.execute {
            runCatching { current.enterForeground(10_000u) }
            // The page may have lost the node while the app was away; if it
            // does not answer, start it again (a new port, a fresh page).
            if (page != null && !answers(page)) {
                Log.i(TAG, "foreground: node does not answer /healthz; restarting it")
                current.stop()
                main.post {
                    if (node === current) {
                        node = null
                        startNode()
                    }
                }
            }
        }
    }

    fun stop() {
        // A node that is still starting is stopped when it is there.
        pending.clear()
        abandoned = starting
        val node = node ?: return
        this.node = null
        queue.execute { node.stop() }
    }

    /**
     * `resonator:app/servers` shows the choice; `resonator:pair/...` pairs
     * this device; other links are left to the client.
     */
    fun open(link: String) {
        if (link == SERVERS_LINK || link.startsWith("$SERVERS_LINK?")) {
            val server = runCatching { android.net.Uri.parse(link.replaceFirst("resonator:", "resonator://")) }
                .getOrNull()?.getQueryParameter("server")?.takeIf { it.isNotEmpty() }
            choose(server)
        } else if (link.startsWith("resonator:pair/")) {
            pair(link)
        }
    }

    private fun pair(link: String) {
        if (inServerMode) {
            choose(null, context.getString(R.string.pair_needs_phone))
            return
        }
        // No node yet (the choice is shown): start one and join with it.
        val node = node ?: return join(link)
        publish(State.Busy(context.getString(R.string.pairing)))
        val name = deviceName
        queue.execute {
            val result = runCatching { node.pairJoin(link, name, 180_000u) }
            main.post {
                result.fold(
                    // The node restarted as a device of that person, at the
                    // same address with the same token.
                    onSuccess = { showStartPage() },
                    onFailure = { publish(State.Failed("Pairing failed: ${describe(it)}")) },
                )
            }
        }
    }

    // Join my other device (the first-run screen). The code, the link and
    // the phrase are never logged and never kept.

    /** Runs `then` with the node, starting it first if none runs. */
    private fun withNode(then: (ResonatorNode) -> Unit) {
        val current = node
        if (current != null) then(current) else startNode(then)
    }

    /**
     * Back to the choice with why it did not work. A phone that had not
     * chosen before asks again at its next start, though the node has made
     * its files by now.
     */
    private fun joinFailed(text: String) {
        if (prefs.getString(KEY_MODE, null) == null) prefs.edit().putString(KEY_MODE, "").apply()
        choose(null, joinError = sentence(text))
    }

    /** The node is a device of the person now: its client, from the start. */
    private fun joined() {
        prefs.edit().putString(KEY_MODE, MODE_DEVICE).apply()
        home = null
        showStartPage()
    }

    /**
     * Makes this phone one more device of the person: by the pairing code
     * the other device shows, or its `resonator:pair/...` link (typed,
     * pasted or scanned).
     */
    fun join(codeOrLink: String) {
        val text = codeOrLink.trim()
        if (text.isEmpty()) {
            choose(null, joinError = context.getString(R.string.join_empty))
            return
        }
        val name = deviceName
        withNode { node ->
            publish(State.Busy(context.getString(R.string.pairing)))
            queue.execute {
                val result = runCatching { node.pairJoin(text, name, 180_000u) }
                main.post {
                    result.fold(
                        // The node restarted as a device of that person, at
                        // the same address with the same token.
                        onSuccess = { joined() },
                        onFailure = { joinFailed("Pairing failed: ${describe(it)}") },
                    )
                }
            }
        }
    }

    /**
     * Makes this phone the person of a recovery phrase, through the
     * node's own `POST /person/recover` on loopback (what the client's
     * Settings page calls). The node then restarts by itself.
     */
    fun recover(phrase: String, revokeOld: Boolean) {
        val words = phrase.trim().split(Regex("\\s+")).filter { it.isNotEmpty() }
        if (words.size < 12) {
            choose(null, joinError = context.getString(R.string.recover_short))
            return
        }
        withNode { node ->
            publish(State.Busy(context.getString(R.string.recovering)))
            queue.execute {
                val result = runCatching {
                    postRecover(node, words.joinToString(" "), revokeOld)
                    awaitRestart(node)
                }
                main.post {
                    result.fold(
                        onSuccess = { joined() },
                        onFailure = { joinFailed(describe(it)) },
                    )
                }
            }
        }
    }

    companion object {
        private const val TAG = "resonator"
        private const val RESTART_PAUSE_MS = 1_000L
        private const val RESTART_TRIES = 20

        /** A refusal of the node, in its own words. */
        private class Refused(text: String) : Exception(text)

        /** The node restarts at the same address after a recovery: waits for the new one. */
        private fun awaitRestart(node: ResonatorNode) {
            repeat(RESTART_TRIES) {
                Thread.sleep(RESTART_PAUSE_MS)
                val page = node.signedInUrl()
                if (page != null && node.isRunning() && answers(page)) return
            }
        }

        /**
         * Signs in on loopback with the node's token and posts the phrase.
         * Throws [Refused] with the node's words if it says no.
         */
        private fun postRecover(node: ResonatorNode, phrase: String, revokeOld: Boolean) {
            val signIn = node.signedInUrl() ?: throw Refused("the node gave no address to open")
            val entry = (URL(signIn).openConnection() as HttpURLConnection).apply {
                instanceFollowRedirects = false
                connectTimeout = 5_000
                readTimeout = 10_000
            }
            val cookies = try {
                entry.responseCode
                entry.headerFields.filterKeys { it != null && it.equals("Set-Cookie", ignoreCase = true) }
                    .values.flatten().joinToString("; ") { it.substringBefore(';') }
            } finally {
                entry.disconnect()
            }
            if (cookies.isEmpty()) throw Refused("the node did not sign this phone in")
            val body = org.json.JSONObject()
                .put("phrase", phrase).put("revoke_old", revokeOld).put("peers", org.json.JSONArray())
                .toString().toByteArray()
            val post = (URL("${node.localUrl()}/person/recover").openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                doOutput = true
                connectTimeout = 5_000
                readTimeout = 60_000
                setRequestProperty("Content-Type", "application/json")
                setRequestProperty("Cookie", cookies)
            }
            try {
                post.outputStream.use { it.write(body) }
                val status = post.responseCode
                if (status in 200..299) return
                val text = post.errorStream?.use { it.readBytes().toString(Charsets.UTF_8) } ?: ""
                val said = runCatching { org.json.JSONObject(text).optString("message") }.getOrDefault("")
                throw Refused(said.ifEmpty { "the node answered with error $status" })
            } finally {
                post.disconnect()
            }
        }

        private const val KEY_MODE = "mode"
        private const val KEY_SERVER = "server"
        private const val KEY_RECENT = "recent"
        private const val MODE_DEVICE = "device"
        private const val MODE_SERVER = "server"
        private const val DEFAULT_SERVER = "rsntr.net"
        private const val RECENT = 5
        private const val PROBE_MS: ULong = 10_000u
        private const val SERVERS_LINK = "resonator:app/servers"

        /** `https://rsntr.net` as people type it: `rsntr.net`. */
        fun displayServer(url: String): String = url.removePrefix("https://")

        private fun sentence(text: String): String =
            text.replaceFirstChar { it.uppercase() }.let { if (it.endsWith(".")) it else "$it." }

        /** What went wrong, in words (the bindings' own text is `detail=...`). */
        private fun describe(error: Throwable): String = when (error) {
            is ResonatorException.Config -> "invalid configuration: ${error.detail}"
            is ResonatorException.Node -> error.detail
            is ResonatorException.Stopped -> "the node is stopped"
            is ResonatorException.Server -> error.detail
            else -> error.message ?: error.toString()
        }

        /**
         * Settings laid over the device defaults: the iroh relay the node
         * keeps a home on and the push relay (build settings; empty leaves
         * the defaults).
         */
        fun extraToml(): String {
            val toml = StringBuilder()
            val iroh = BuildConfig.IROH_RELAY.trim()
            if (iroh.isNotEmpty() && !iroh.contains('"')) toml.append("[federation]\nrelay = \"$iroh\"\n")
            val push = BuildConfig.PUSH_RELAY.trim()
            if (push.isNotEmpty() && !push.contains('"')) toml.append("[push]\nrelay = \"$push\"\n")
            return toml.toString()
        }

        /** Whether the node at `start` answers `/healthz` (within 3 s, twice). */
        private fun answers(start: String): Boolean {
            val base = URL(start)
            val url = URL(base.protocol, base.host, base.port, "/healthz")
            repeat(2) {
                val ok = runCatching {
                    val connection = url.openConnection() as HttpURLConnection
                    connection.connectTimeout = 3_000
                    connection.readTimeout = 3_000
                    try {
                        connection.responseCode < 500
                    } finally {
                        connection.disconnect()
                    }
                }.getOrDefault(false)
                if (ok) return true
            }
            return false
        }
    }
}
