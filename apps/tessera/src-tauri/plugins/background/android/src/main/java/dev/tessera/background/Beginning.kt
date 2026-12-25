package dev.tessera.background

/**
 * A foreground service between being asked for and showing its notification. Stopped in that moment, Android ends the
 * whole app. A phone that is folded, or left for a blink, asks for one and calls it off within milliseconds: it then
 * begins, and ends itself at once.
 */
internal class Beginning {
  private var pending = false
  private var off = false

  @Synchronized fun asked() { pending = true; off = false }

  /** It was refused: none will come. */
  @Synchronized fun refused() { pending = false }

  /** Nobody wants it any more. Whether it can be stopped now; if not, [begun] says so. */
  @Synchronized fun callOff(): Boolean {
    off = pending
    return !pending
  }

  /** Its notification is there. Whether it is still wanted. */
  @Synchronized fun begun(): Boolean {
    pending = false
    return !off
  }
}
