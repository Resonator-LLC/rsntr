// The client in a WebView: the node's pages (or the server's, in client
// mode) stay here, other links open in the browser, file inputs open the
// system picker. Before the first start it asks where Resonator runs:
// on this phone, as one more device of the person, or on a server.

package am.resonator.client.android

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.webkit.GeolocationPermissions
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView

class MainActivity : Activity() {

    private lateinit var host: NodeHost
    private lateinit var root: FrameLayout
    private lateinit var webView: WebView
    private lateinit var overlay: LinearLayout
    private lateinit var message: TextView
    private lateinit var spinner: ProgressBar
    private lateinit var retry: Button
    private lateinit var change: Button
    private lateinit var chooser: View
    private lateinit var serverField: EditText
    private lateinit var serverError: TextView
    private lateinit var joinField: EditText
    private lateinit var phraseField: EditText
    private lateinit var revokeBox: CheckBox
    private lateinit var joinError: TextView
    private lateinit var chooserInputs: List<View>
    private lateinit var bridge: NativeBridge
    /** Whether the activity is shown (between onStart and onStop). */
    var inFront = false
        private set
    /** Called with Android's answer to the notification question. */
    private var notificationAsked: (() -> Unit)? = null
    private var loadedUrl: String? = null
    /** Set when another start page loads: Back must not lead to the old one. */
    private var clearHistory = false
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    /** A page's request for the microphone, waiting for the system's answer. */
    private var mediaRequest: PermissionRequest? = null
    /** A page's request for the position, waiting for the system's answer. */
    private var locationRequest: LocationRequest? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        buildViews()
        bridge = NativeBridge(this) { host.isNodeUrl(it) }
        host = NodeHost(applicationContext) { render(it) }
        host.start()
        // Not again when Android brings the activity back from the recents.
        val replayed = savedInstanceState != null ||
            ((intent?.flags ?: 0) and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0
        handle(intent, fresh = !replayed)
    }

    /**
     * A tapped notification opens its route; a `resonator:` link goes to the
     * host. Only a `fresh` intent acts: one that Android hands over again
     * was acted on before, and a pairing link works once.
     */
    private fun handle(intent: Intent?, fresh: Boolean) {
        if (!fresh) return
        if (intent?.action == Notifications.ACTION_OPEN) {
            Notifications.routeOf(intent)?.let { bridge.opened(it) }
        } else {
            intent?.data?.let { host.open(it.toString()) }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun buildViews() {
        root = FrameLayout(this)
        // Keep the page out from under the status and navigation bars. The
        // insets stop here: passed on, the WebView would give them to the page
        // as safe-area insets and the page would leave the same room again.
        root.setOnApplyWindowInsetsListener { view, insets ->
            @Suppress("DEPRECATION")
            view.setPadding(
                insets.systemWindowInsetLeft, insets.systemWindowInsetTop,
                insets.systemWindowInsetRight, insets.systemWindowInsetBottom,
            )
            @Suppress("DEPRECATION")
            insets.consumeSystemWindowInsets()
        }
        webView = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.mediaPlaybackRequiresUserGesture = true
            settings.allowFileAccess = false
            settings.allowContentAccess = true
            // The page may ask; Chrome() below decides who gets an answer.
            settings.setGeolocationEnabled(true)
            // The page scales its whole layout with the system font size
            // (--system-text-scale, below), not only the text.
            settings.textZoom = 100
            // The client shows its "Change server" links to the app.
            settings.userAgentString = "${settings.userAgentString} ResonatorApp/${BuildConfig.VERSION_NAME}"
            webViewClient = Client()
            webChromeClient = Chrome()
            visibility = View.INVISIBLE
        }
        root.addView(webView, FrameLayout.LayoutParams(MATCH, MATCH))

        spinner = ProgressBar(this)
        message = TextView(this).apply {
            gravity = Gravity.CENTER
            setPadding(0, 32, 0, 32)
        }
        retry = Button(this).apply {
            text = getString(R.string.try_again)
            setOnClickListener { host.retry() }
        }
        change = Button(this).apply {
            text = getString(R.string.change_server)
            setOnClickListener { host.choose(null) }
        }
        overlay = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(64, 64, 64, 64)
            addView(spinner)
            addView(message)
            addView(retry)
            addView(change)
        }
        root.addView(overlay, FrameLayout.LayoutParams(MATCH, MATCH))
        chooser = buildChooser()
        root.addView(chooser, FrameLayout.LayoutParams(MATCH, MATCH))
        setContentView(root)
    }

    /**
     * Where Resonator runs: on this phone with a key of its own, on this
     * phone as one more device of the person, or on a server.
     */
    private fun buildChooser(): View {
        val density = resources.displayMetrics.density
        fun px(dp: Int) = (dp * density).toInt()
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(px(24), px(32), px(24), px(32))
        }
        fun text(id: Int, style: Int, top: Int = 0) = TextView(this).apply {
            text = getString(id)
            setTextAppearance(style)
            setPadding(0, px(top), 0, px(8))
        }
        fun label(id: Int, field: View) = TextView(this).apply {
            text = getString(id)
            labelFor = field.id
            setTextAppearance(android.R.style.TextAppearance_Material_Caption)
        }
        fun error() = TextView(this).apply {
            setTextAppearance(android.R.style.TextAppearance_Material_Body1)
            setTextColor(getColor(android.R.color.holo_red_light))
            accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        }
        fun button(id: Int, action: () -> Unit) = Button(this).apply {
            text = getString(id)
            setOnClickListener { action() }
        }
        val title = android.R.style.TextAppearance_Material_Title
        val body = android.R.style.TextAppearance_Material_Body1
        column.addView(text(R.string.choose_title, android.R.style.TextAppearance_Material_Headline).apply {
            isFocusable = true
            heading()
        })
        column.addView(text(R.string.choose_hint, body))

        // 1. Start on this phone.
        column.addView(text(R.string.on_this_phone, title, top = 24).apply { heading() })
        column.addView(text(R.string.on_this_phone_hint, body))
        val device = button(R.string.use_this_phone) { host.useDevice() }
        column.addView(device, LinearLayout.LayoutParams(WRAP, WRAP))

        // 2. Join my other device: a QR code, a code or link, or the recovery phrase.
        column.addView(text(R.string.join_title, title, top = 32).apply { heading() })
        column.addView(text(R.string.join_hint, body))
        val scan = button(R.string.join_scan) { scan() }
        column.addView(scan, LinearLayout.LayoutParams(WRAP, WRAP))
        joinField = EditText(this).apply {
            id = View.generateViewId()
            isSingleLine = true
            // Nothing typed here is for the keyboard to learn.
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            imeOptions = EditorInfo.IME_ACTION_GO
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
            setOnEditorActionListener { _, action, _ ->
                if (action == EditorInfo.IME_ACTION_GO) {
                    join()
                    true
                } else {
                    false
                }
            }
        }
        column.addView(label(R.string.join_code, joinField))
        column.addView(joinField, LinearLayout.LayoutParams(MATCH, WRAP))
        val join = button(R.string.join_button) { join() }
        column.addView(join, LinearLayout.LayoutParams(WRAP, WRAP))
        column.addView(text(R.string.recover_hint, body, top = 16))
        phraseField = EditText(this).apply {
            id = View.generateViewId()
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or
                InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            minLines = 3
            gravity = Gravity.TOP
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
        }
        column.addView(label(R.string.recover_phrase, phraseField))
        column.addView(phraseField, LinearLayout.LayoutParams(MATCH, WRAP))
        revokeBox = CheckBox(this).apply {
            text = getString(R.string.recover_revoke)
            isChecked = true
        }
        column.addView(revokeBox)
        val recover = button(R.string.recover_button) { recover() }
        column.addView(recover, LinearLayout.LayoutParams(WRAP, WRAP))
        joinError = error()
        column.addView(joinError)

        // 3. Use a server.
        column.addView(text(R.string.on_a_server, title, top = 32).apply { heading() })
        column.addView(text(R.string.on_a_server_hint, body))
        serverField = EditText(this).apply {
            id = View.generateViewId()
            isSingleLine = true
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            imeOptions = EditorInfo.IME_ACTION_GO
            hint = "rsntr.net"
            setOnEditorActionListener { _, action, event ->
                // Go on the keyboard, or Enter on a hardware one.
                val enter = event?.keyCode == android.view.KeyEvent.KEYCODE_ENTER &&
                    event.action == android.view.KeyEvent.ACTION_DOWN
                if (action == EditorInfo.IME_ACTION_GO || enter) {
                    submit(register = false)
                    true
                } else {
                    false
                }
            }
        }
        column.addView(label(R.string.server_address, serverField))
        column.addView(serverField, LinearLayout.LayoutParams(MATCH, WRAP))
        serverError = error()
        column.addView(serverError)
        val signIn = button(R.string.sign_in) { submit(register = false) }
        val register = button(R.string.register) { submit(register = true) }
        column.addView(LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            addView(signIn)
            addView(register)
        })
        chooserInputs = listOf(
            device, scan, joinField, join, phraseField, revokeBox, recover, serverField, signIn, register,
        )
        return ScrollView(this).apply {
            isFillViewport = true
            visibility = View.GONE
            addView(column)
        }
    }

    /** Marks a title for screen readers (Android 9 and later). */
    private fun View.heading() {
        if (android.os.Build.VERSION.SDK_INT >= 28) setAccessibilityHeading(true)
    }

    private fun hideKeyboard(field: View) {
        getSystemService(InputMethodManager::class.java)?.hideSoftInputFromWindow(field.windowToken, 0)
    }

    private fun submit(register: Boolean) {
        hideKeyboard(serverField)
        host.useServer(serverField.text.toString(), register)
    }

    /** Opens the camera for the pairing QR code of the other device. */
    private fun scan() {
        @Suppress("DEPRECATION")
        startActivityForResult(Intent(this, ScanActivity::class.java), SCAN)
    }

    private fun join() {
        hideKeyboard(joinField)
        val code = joinField.text.toString()
        joinField.setText("")
        host.join(code)
    }

    private fun recover() {
        hideKeyboard(phraseField)
        val phrase = phraseField.text.toString()
        // The phrase does not stay on the screen.
        phraseField.setText("")
        host.recover(phrase, revokeBox.isChecked)
    }

    private fun render(state: NodeHost.State) {
        val wasChoosing = chooser.visibility == View.VISIBLE
        chooser.visibility = if (state is NodeHost.State.Choosing) View.VISIBLE else View.GONE
        when (state) {
            is NodeHost.State.Ready -> {
                overlay.visibility = View.GONE
                webView.visibility = View.VISIBLE
                if (state.url != loadedUrl) {
                    loadedUrl = state.url
                    clearHistory = true
                    // Only this origin gets the bridge, from this load on.
                    bridge.allow(webView, state.url)
                    webView.loadUrl(state.url)
                }
            }
            is NodeHost.State.Choosing -> {
                overlay.visibility = View.GONE
                webView.visibility = View.INVISIBLE
                loadedUrl = null
                if (!wasChoosing) serverField.setText(state.server)
                serverError.text = if (state.checking) getString(R.string.checking) else state.error ?: ""
                joinError.text = state.joinError ?: ""
                chooserInputs.forEach { it.isEnabled = !state.checking }
            }
            is NodeHost.State.Starting -> waiting(getString(R.string.starting))
            is NodeHost.State.Busy -> waiting(state.text)
            is NodeHost.State.Failed -> {
                overlay.visibility = View.VISIBLE
                webView.visibility = View.INVISIBLE
                spinner.visibility = View.GONE
                message.text = state.text
                retry.visibility = View.VISIBLE
                change.visibility = View.VISIBLE
                loadedUrl = null
            }
        }
    }

    private fun waiting(text: String) {
        overlay.visibility = View.VISIBLE
        webView.visibility = View.INVISIBLE
        spinner.visibility = View.VISIBLE
        message.text = text
        retry.visibility = View.GONE
        change.visibility = View.GONE
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handle(intent, fresh = true)
    }

    override fun onStart() {
        super.onStart()
        inFront = true
        host.foreground()
    }

    override fun onStop() {
        super.onStop()
        inFront = false
        host.background()
    }

    /** Asks for the notification permission (Android 13 and later); `done` runs after the answer. */
    fun askNotificationPermission(done: () -> Unit) {
        if (Build.VERSION.SDK_INT < 33) return done()
        notificationAsked?.invoke()
        notificationAsked = done
        requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), NOTIFICATIONS)
    }

    override fun onDestroy() {
        if (isFinishing) host.stop()
        webView.destroy()
        super.onDestroy()
    }

    // Called because the manifest sets enableOnBackInvokedCallback to false;
    // from API 36 the system no longer calls it without that.
    @Deprecated("Activity's own back handling; fine on every supported version")
    override fun onBackPressed() {
        if (host.leaveChoice()) return
        if (webView.visibility == View.VISIBLE && webView.canGoBack()) {
            webView.goBack()
        } else {
            @Suppress("DEPRECATION")
            super.onBackPressed()
        }
    }

    @Deprecated("Platform Activity result API")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode == PICK_FILES) {
            fileCallback?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data))
            fileCallback = null
            return
        }
        if (requestCode == SCAN) {
            // Never logged: the link lets a device in.
            val link = data?.getStringExtra(ScanActivity.EXTRA_LINK)
            if (resultCode == RESULT_OK && link != null) host.join(link)
            return
        }
        @Suppress("DEPRECATION")
        super.onActivityResult(requestCode, resultCode, data)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<String>, results: IntArray) {
        if (requestCode == MEDIA_CAPTURE) {
            val request = mediaRequest ?: return
            mediaRequest = null
            grantAllowed(request)
            return
        }
        if (requestCode == LOCATION) {
            val request = locationRequest ?: return
            locationRequest = null
            request.answer(hasLocationPermission())
            return
        }
        if (requestCode == NOTIFICATIONS) {
            val done = notificationAsked
            notificationAsked = null
            done?.invoke()
            return
        }
        super.onRequestPermissionsResult(requestCode, permissions, results)
    }

    /** The system font size, for the page's "As the system" text size. */
    private fun applyTextScale(view: WebView) {
        val scale = resources.configuration.fontScale.coerceIn(0.5f, 3f)
        view.evaluateJavascript(
            "document.documentElement.style.setProperty('--system-text-scale','$scale')", null,
        )
    }

    private inner class Client : WebViewClient() {
        override fun onPageCommitVisible(view: WebView, url: String) = applyTextScale(view)

        override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
            bridge.pageStarted()
        }

        override fun onPageFinished(view: WebView, url: String) {
            applyTextScale(view)
            if (clearHistory) {
                clearHistory = false
                view.clearHistory()
            }
        }

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val url = request.url.toString()
            if (host.isNodeUrl(url)) return false
            if (url.startsWith("resonator:")) {
                host.open(url)
                return true
            }
            try {
                startActivity(Intent(Intent.ACTION_VIEW, request.url))
            } catch (_: ActivityNotFoundException) {
            }
            return true
        }

        override fun onRenderProcessGone(view: WebView, detail: android.webkit.RenderProcessGoneDetail): Boolean {
            // The page's process died; load it again in a fresh WebView.
            root.removeView(webView)
            webView.destroy()
            loadedUrl = null
            root.removeAllViews()
            buildViews()
            render(host.state)
            return true
        }
    }

    /** Grants what Android allows of the page's media request, or denies it. */
    private fun grantAllowed(request: PermissionRequest) {
        val allowed = request.resources.filter { resource ->
            MEDIA_PERMISSIONS[resource]?.let { checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED } ?: false
        }
        if (allowed.isEmpty()) {
            request.deny()
        } else {
            request.grant(allowed.toTypedArray())
        }
    }

    /** Whether Android lets the app read the position, roughly or exactly. */
    private fun hasLocationPermission(): Boolean = LOCATION_PERMISSIONS.any {
        checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED
    }

    /** A page's question for the position: its origin and where the answer goes. */
    private class LocationRequest(val origin: String, val callback: GeolocationPermissions.Callback) {
        /** Answers for this request only: the WebView asks again the next time. */
        fun answer(allow: Boolean) = callback.invoke(origin, allow, false)
    }

    private inner class Chrome : WebChromeClient() {
        // The node's pages (or the chosen server's) may learn where the
        // phone is, for the map's "Where I am" and an item's "Here", once
        // Android allows it. Android is asked only when the page asks.
        // Nothing else may: the same origin rule as the bridge.
        override fun onGeolocationPermissionsShowPrompt(origin: String, callback: GeolocationPermissions.Callback) {
            val request = LocationRequest(origin, callback)
            if (!LocationRule.mayAsk(origin) { host.isNodeUrl(it) }) return request.answer(false)
            if (hasLocationPermission()) return request.answer(true)
            locationRequest?.answer(false)
            locationRequest = request
            requestPermissions(LOCATION_PERMISSIONS, LOCATION)
        }

        override fun onGeolocationPermissionsHidePrompt() {
            // The page went away or took its question back.
            locationRequest = null
        }

        // The node's pages may use the microphone and camera (a wave
        // app's Mic and camera buttons), once Android allows them; nothing
        // else may.
        override fun onPermissionRequest(request: PermissionRequest) {
            val wanted = request.resources.filter { it in MEDIA_PERMISSIONS }
            if (wanted.isEmpty() || !host.isNodeUrl(request.origin.toString())) {
                request.deny()
                return
            }
            val missing = wanted.map { MEDIA_PERMISSIONS.getValue(it) }
                .filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
            if (missing.isEmpty()) {
                grantAllowed(request)
                return
            }
            mediaRequest?.deny()
            mediaRequest = request
            requestPermissions(missing.toTypedArray(), MEDIA_CAPTURE)
        }

        override fun onShowFileChooser(
            view: WebView,
            callback: ValueCallback<Array<Uri>>,
            params: FileChooserParams,
        ): Boolean {
            fileCallback?.onReceiveValue(null)
            fileCallback = callback
            return try {
                @Suppress("DEPRECATION")
                startActivityForResult(params.createIntent(), PICK_FILES)
                true
            } catch (_: ActivityNotFoundException) {
                fileCallback = null
                false
            }
        }
    }

    companion object {
        private const val MATCH = ViewGroup.LayoutParams.MATCH_PARENT
        private const val WRAP = ViewGroup.LayoutParams.WRAP_CONTENT
        private const val PICK_FILES = 1
        private const val MEDIA_CAPTURE = 2
        private const val NOTIFICATIONS = 3
        private const val SCAN = 4
        private const val LOCATION = 5

        /** Either is enough for the page; the person chooses which to give. */
        private val LOCATION_PERMISSIONS = arrayOf(
            Manifest.permission.ACCESS_FINE_LOCATION,
            Manifest.permission.ACCESS_COARSE_LOCATION,
        )

        /** The page's media resources and the Android permission each needs. */
        private val MEDIA_PERMISSIONS = mapOf(
            PermissionRequest.RESOURCE_AUDIO_CAPTURE to Manifest.permission.RECORD_AUDIO,
            PermissionRequest.RESOURCE_VIDEO_CAPTURE to Manifest.permission.CAMERA,
        )
    }
}
