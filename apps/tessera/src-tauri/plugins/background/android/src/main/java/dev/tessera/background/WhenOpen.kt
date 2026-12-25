package dev.tessera.background

/**
 * Something that needs an unlocked phone. Android brings the app back while the lock screen is still on its way out
 * (half a second, on some phones more): asked only then, whether it is open would be a no, and nobody would ask again.
 */
internal class WhenOpen(
  private val open: () -> Boolean,
  private val later: (Runnable, Long) -> Unit,
  private val act: () -> Unit
) : Runnable {
  override fun run() = if (open()) act() else later(this, 200)
}
