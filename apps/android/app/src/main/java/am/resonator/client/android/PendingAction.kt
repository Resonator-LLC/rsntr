// One action that waits for something that is being started (the node).
// It is kept in memory only, never written anywhere and never logged: it
// may hold a pairing link or a recovery phrase. Not thread-safe: use it on
// one thread.

package am.resonator.client.android

class PendingAction<T> {
    private var action: ((T) -> Unit)? = null

    /** Whether an action waits. */
    val waiting: Boolean
        get() = action != null

    /** Keeps `next` in place of what waited before: the newest one counts. */
    fun set(next: (T) -> Unit) {
        action = next
    }

    /** Hands out the action and forgets it, so that it runs at most once. */
    fun take(): ((T) -> Unit)? {
        val taken = action
        action = null
        return taken
    }

    /** Forgets the action without running it. */
    fun clear() {
        action = null
    }
}
