package am.resonator.client.android

import java.net.URL
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LocationRuleTest {
    /** The rule of NodeHost.isNodeUrl for a home page: same scheme, host and port. */
    private fun home(start: String): (String) -> Boolean = { url ->
        runCatching {
            val a = URL(url)
            val b = URL(start)
            fun URL.effectivePort() = if (port == -1) defaultPort else port
            a.protocol == b.protocol && a.host == b.host && a.effectivePort() == b.effectivePort()
        }.getOrDefault(false)
    }

    @Test
    fun theNodeOnLoopbackMayAsk() {
        val isHome = home("http://127.0.0.1:41000/?token=x")
        assertTrue(LocationRule.mayAsk("http://127.0.0.1:41000", isHome))
        assertTrue(LocationRule.mayAsk("http://127.0.0.1:41000/", isHome))
    }

    @Test
    fun theChosenServerMayAsk() {
        val isHome = home("https://rsntr.net/")
        assertTrue(LocationRule.mayAsk("https://rsntr.net", isHome))
        assertTrue(LocationRule.mayAsk("https://rsntr.net:443/", isHome))
    }

    @Test
    fun otherOriginsMayNot() {
        val isHome = home("http://127.0.0.1:41000/")
        assertFalse(LocationRule.mayAsk("http://127.0.0.1:41001", isHome))
        assertFalse(LocationRule.mayAsk("https://127.0.0.1:41000", isHome))
        assertFalse(LocationRule.mayAsk("https://example.com", isHome))
        assertFalse(LocationRule.mayAsk("http://127.0.0.1.example.com:41000", isHome))
    }

    @Test
    fun whatHasNoWebOriginMayNot() {
        // Even if the home rule were to say yes.
        assertFalse(LocationRule.mayAsk(null) { true })
        assertFalse(LocationRule.mayAsk("null") { true })
        assertFalse(LocationRule.mayAsk("file:///sdcard/page.html") { true })
        assertFalse(LocationRule.mayAsk("data:text/html,x") { true })
        assertFalse(LocationRule.mayAsk("") { true })
    }
}
