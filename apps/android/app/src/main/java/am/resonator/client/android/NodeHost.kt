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
         * last one was refused.
         */
        data class Choosing(
            val server: String,
            val recent: List<String>,
            val checking: Boolean = false,
            val error: String? = null,
        ) : State()
    }

    var state: State = State.Starting
        private set

    private var node: ResonatorNode? = null
    private var starting = false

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
    fun choose(server: String?, error: String? = null) {
        home = null
        val recent = recent().map(::displayServer)
        val fill = server ?: prefs.getString(KEY_SERVER, null)?.let(::displayServer) ?: DEFAULT_SERVER
        publish(State.Choosing(fill, recent, error = error))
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
        if (node != null) showStartPage() else startNode()
    }

    /** "Sign in" or "Register" on a server: checks it, keeps it, opens it. */
    fun useServer(input: String, register: Boolean) {
        val choosing = state as? State.Choosing ?: return
        publish(choosing.copy(server = input, checking = true, error = null))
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
                        publish(choosing.copy(server = input, error = sentence(describe(it))))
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

    private fun startNode() {
        if (node != null || starting) return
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
                result.fold(
                    onSuccess = {
                        node = it
                        showStartPage()
                    },
                    onFailure = { publish(State.Failed("The node did not start: ${describe(it)}")) },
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
        val node = node ?: return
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

    companion object {
        private const val TAG = "resonator"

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
