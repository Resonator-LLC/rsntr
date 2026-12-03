// Who may ask the WebView where the phone is: the pages of the node, or
// of the server the person chose. The same rule as the native bridge
// (docs/native-bridge.md, "Origins").

package am.resonator.client.android

object LocationRule {
    /**
     * Whether a page of `origin` may be answered. `origin` is what the
     * WebView names in its geolocation question (`scheme://host[:port]`);
     * `isHome` says whether a URL is of the node or the chosen server.
     * Only http and https origins pass: a sandboxed frame has the origin
     * "null", and a file or data page has none.
     */
    fun mayAsk(origin: String?, isHome: (String) -> Boolean): Boolean {
        if (origin == null) return false
        if (!origin.startsWith("http://") && !origin.startsWith("https://")) return false
        return isHome(origin)
    }
}
