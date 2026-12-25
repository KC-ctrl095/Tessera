package dev.tessera.background

import org.junit.Assert.*
import org.junit.Test

class BackgroundBudgetTest {
  @Test fun eventChatterDoesNotExtendTheOriginalVisit() {
    val left = 1_000L
    assertEquals(301_000L, BackgroundBudget.deadline(left, true))
    // Updating wanted while away uses this same origin, not the event's time.
    repeat(100) { assertEquals(301_000L, BackgroundBudget.deadline(left, true)) }
    assertEquals(31_000L, BackgroundBudget.deadline(left, false))
  }

  @Test fun aSignInInTheBrowserHasTimeToFindAPassword() {
    assertEquals(901_000L, BackgroundBudget.deadline(1_000L, true, true))
    assertTrue(BackgroundBudget.SIGN_IN_MS >= 10 * 60 * 1000L)
    // Done, or called off: nothing of it is left.
    assertEquals(31_000L, BackgroundBudget.deadline(1_000L, false, true))
  }

  @Test fun alertsOffRequiresAnUnexpiredExplicitTest() {
    assertFalse(BackgroundBudget.canPull(false, 0, 1_000))
    assertTrue(BackgroundBudget.canPull(false, 2_000, 1_000))
    assertFalse(BackgroundBudget.canPull(false, 2_000, 2_000))
    assertTrue(BackgroundBudget.canPull(true, 0, 1_000))
  }

  @Test fun dueCheckRunsAfterTheServerAndHasAWindow() {
    assertEquals(8_000L, BackgroundBudget.nextWake(5_000, 1_000))
    assertEquals(8_000L, BackgroundBudget.nextWake(1_000, 5_000))
    assertEquals(600_000L, BackgroundBudget.WINDOW_MS)
    assertTrue(BackgroundBudget.TEST_GRACE_MS <= 24 * 60 * 60 * 1000L)
  }

  @Test fun sleepCountsEvenWhenUptimeDoesNotAdvance() {
    val left = 1_000L
    val frozenUptime = 2_000L
    assertFalse(BackgroundBudget.due(BackgroundBudget.deadline(left, true), frozenUptime))
    assertTrue(BackgroundBudget.due(BackgroundBudget.deadline(left, true), 302_000L))
    assertTrue(BackgroundBudget.due(BackgroundBudget.deadline(left, false), 32_000L))
  }

  @Test fun pendingTestRetriesBeforeTheOriginalExpiryOnly() {
    val due = 60_000L
    val until = due + BackgroundBudget.TEST_GRACE_MS
    assertNull(BackgroundBudget.testRetry(0, until, due))
    assertEquals(due, BackgroundBudget.testRetry(due, until, 1_000L))
    assertEquals(960_000L, BackgroundBudget.testRetry(due, until, due))
    assertTrue(BackgroundBudget.testRetry(due, until, until - 10_000)!! < until - 3_000)
    assertNull(BackgroundBudget.testRetry(due, until, until))
    assertNull(BackgroundBudget.testRetry(due, until, until - 3_000))
  }
}
