package dev.tessera.background

import java.io.File

/** A background visit has one fixed budget. Server events cannot extend it. */
internal object BackgroundBudget {
  const val BUSY_MS = 5 * 60 * 1000L
  /** Finding a password or a mail takes a while; as long as OpenAI's codes are good. */
  const val SIGN_IN_MS = 15 * 60 * 1000L
  const val IDLE_MS = 30 * 1000L
  /** How long after its time a job may still wait for a network. Android holds one that names no
   *  end back for half an hour, to run it with others, as soon as its app rests; one that names an
   *  end within a quarter of an hour it runs at once. A shorter window it may refuse altogether. */
  const val WINDOW_MS = 15 * 60 * 1000L
  const val TEST_GRACE_MS = 24 * 60 * 60 * 1000L

  fun due(at: Long, now: Long): Boolean = now >= at
  /** How long until the clock is looked at again: once, at the end, if an alarm wakes the phone for
   *  it. Otherwise every second, for a handler's time stands still while the phone sleeps. */
  fun nextLook(at: Long, now: Long, alarm: Boolean): Long = (at - now).coerceIn(0, if (alarm) Long.MAX_VALUE else 1_000L)
  fun deadline(leftAt: Long, busy: Boolean, signingIn: Boolean = false): Long =
    leftAt + if (busy && signingIn) SIGN_IN_MS else if (busy) BUSY_MS else IDLE_MS
  /** The app writes its notification settings when one is changed. Until then
   *  what it said last counts, or whoever never changed one gets no check. */
  fun alertsOn(settings: File, said: Boolean, on: (String) -> Boolean): Boolean =
    try { if (settings.exists()) on(settings.readText()) else said } catch (_: Exception) { false }
  fun canPull(enabled: Boolean, testUntil: Long, now: Long): Boolean = enabled || testUntil > now
  fun nextWake(at: Long, now: Long): Long = maxOf(at, now) + 3_000L

  /** What is asked of Android after a check that failed or was stopped: to repeat this one (with
   *  pauses that double, up to five hours), or a new one of its own soon. */
  data class Again(val repeat: Boolean, val soon: Boolean)

  /** Never a repeat of the quarter-hourly check: that would take it off its period, and only one
   *  that succeeds would bring it back. */
  fun again(periodic: Boolean, allowed: Boolean, waiting: Boolean): Again =
    Again(repeat = allowed && !periodic, soon = allowed && periodic && !waiting)

  fun testRetry(testAt: Long, testUntil: Long, now: Long): Long? {
    if (testAt <= 0 || testUntil <= now + 3_000L) return null
    val next = if (testAt > now) testAt else now + 15 * 60 * 1000L
    return minOf(next, testUntil - 3_001L)
  }
}
