package am.resonator.client.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PendingActionTest {
    @Test
    fun anActionRunsOnce() {
        val pending = PendingAction<String>()
        val ran = mutableListOf<String>()
        pending.set { ran += it }
        assertTrue(pending.waiting)
        pending.take()?.invoke("node")
        assertFalse(pending.waiting)
        assertNull(pending.take())
        assertEquals(listOf("node"), ran)
    }

    @Test
    fun theNewestActionCounts() {
        val pending = PendingAction<String>()
        val ran = mutableListOf<String>()
        pending.set { ran += "first $it" }
        pending.set { ran += "second $it" }
        pending.take()?.invoke("node")
        assertEquals(listOf("second node"), ran)
    }

    @Test
    fun aClearedActionDoesNotRun() {
        val pending = PendingAction<String>()
        pending.set { throw AssertionError("must not run") }
        pending.clear()
        assertFalse(pending.waiting)
        assertNull(pending.take())
    }

    @Test
    fun anActionSetWhileOneRunsWaitsForTheNextTake() {
        val pending = PendingAction<String>()
        val ran = mutableListOf<String>()
        pending.set {
            ran += "first"
            pending.set { ran += "second" }
        }
        pending.take()?.invoke("node")
        assertEquals(listOf("first"), ran)
        assertTrue(pending.waiting)
    }
}
