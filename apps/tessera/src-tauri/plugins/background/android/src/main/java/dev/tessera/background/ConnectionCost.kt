package dev.tessera.background

/**
 * Whether the connection costs money per byte, for a page that sends pictures.
 * Android says something about the network every few seconds, mostly how strong
 * it is. The page hears what is new to it, and while nobody sees it, nobody
 * listens. Everything here runs on the main thread.
 */
class ConnectionCost(
  /** Null: not known, or no network. */
  private val metered: () -> Boolean?,
  /** Start or stop hearing of changes; each one ends in [changed]. */
  private val listen: (Boolean) -> Unit
) {
  private var page: ((String) -> Unit)? = null
  private var told: String? = null
  private var onScreen = false
  private var listening = false

  /** A page asks. It hears the answer, and every other one from then on. */
  fun ask(page: (String) -> Unit) {
    this.page = page
    told = null
    update()
  }

  fun shown(onScreen: Boolean) {
    this.onScreen = onScreen
    update()
  }

  fun changed() {
    val page = page ?: return
    if (!onScreen) return
    val now = metered()?.toString() ?: "unknown"
    if (now == told) return
    told = now
    page(now)
  }

  private fun update() {
    changed()
    val wanted = onScreen && page != null
    if (wanted == listening) return
    listening = wanted
    listen(wanted)
  }
}
