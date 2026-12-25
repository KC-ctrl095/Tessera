package dev.tessera.background

/** A background visit has one fixed budget. Server events cannot extend it. */
internal object BackgroundBudget {
  const val BUSY_MS = 5 * 60 * 1000L
  /** Finding a password or a mail takes a while; as long as OpenAI's codes are good. */
  const val SIGN_IN_MS = 15 * 60 * 1000L
  const val IDLE_MS = 30 * 1000L
  const val WINDOW_MS = 10 * 60 * 1000L
  const val TEST_GRACE_MS = 24 * 60 * 60 * 1000L

  fun due(at: Long, now: Long): Boolean = now >= at
  fun deadline(leftAt: Long, busy: Boolean, signingIn: Boolean = false): Long =
    leftAt + if (busy && signingIn) SIGN_IN_MS else if (busy) BUSY_MS else IDLE_MS
  fun canPull(enabled: Boolean, testUntil: Long, now: Long): Boolean = enabled || testUntil > now
  fun nextWake(at: Long, now: Long): Long = maxOf(at, now) + 3_000L

  fun testRetry(testAt: Long, testUntil: Long, now: Long): Long? {
    if (testAt <= 0 || testUntil <= now + 3_000L) return null
    val next = if (testAt > now) testAt else now + 15 * 60 * 1000L
    return minOf(next, testUntil - 3_001L)
  }
}
