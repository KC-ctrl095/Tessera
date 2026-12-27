package dev.tessera.background

import java.io.File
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
    // Shorter: Android refuses it (JobInfo, "Time window too short"). Half a minute longer: held back.
    assertEquals(900_000L, BackgroundBudget.WINDOW_MS)
    assertTrue(BackgroundBudget.TEST_GRACE_MS <= 24 * 60 * 60 * 1000L)
  }

  @Test fun sleepCountsEvenWhenUptimeDoesNotAdvance() {
    val left = 1_000L
    val frozenUptime = 2_000L
    assertFalse(BackgroundBudget.due(BackgroundBudget.deadline(left, true), frozenUptime))
    assertTrue(BackgroundBudget.due(BackgroundBudget.deadline(left, true), 302_000L))
    assertTrue(BackgroundBudget.due(BackgroundBudget.deadline(left, false), 32_000L))
  }

  private fun looks(end: Long, from: Long, alarm: Boolean): Int {
    var now = from
    var looks = 0
    while (!BackgroundBudget.due(end, now)) {
      now += BackgroundBudget.nextLook(end, now, alarm)
      looks++
    }
    assertEquals(end, now)
    return looks
  }

  @Test fun aVisitWithAnAlarmLooksAtTheClockOnceNotEverySecond() {
    assertEquals(1, looks(BackgroundBudget.deadline(1_000L, true), 1_000L, true))
    assertEquals(1, looks(BackgroundBudget.deadline(1_000L, true, true), 1_000L, true))
    assertEquals(0L, BackgroundBudget.nextLook(31_000L, 36_000L, true))
  }

  /** A handler's second is one the phone was awake: after a sleep it looks within one of those. */
  @Test fun withoutAnAlarmTheEndIsNoticedWithinASecondOfWaking() {
    val end = BackgroundBudget.deadline(1_000L, false)
    assertEquals(30, looks(end, 1_000L, false))
    for (now in 0L..end step 250) assertTrue(BackgroundBudget.nextLook(end, now, false) <= 1_000L)
    assertEquals(0L, BackgroundBudget.nextLook(end, end + 5_000, false))
  }

  @Test fun whoNeverChangedASettingGetsTheBackgroundCheckToo() {
    val settings = File.createTempFile("notifications", ".json")
    val on: (String) -> Boolean = { if (it == "broken") error(it) else it == "on" }
    settings.writeText("on")
    assertTrue(BackgroundBudget.alertsOn(settings, false, on))
    settings.writeText("off")
    assertFalse(BackgroundBudget.alertsOn(settings, true, on))
    settings.writeText("broken")
    assertFalse(BackgroundBudget.alertsOn(settings, true, on))
    settings.delete()
    assertTrue(BackgroundBudget.alertsOn(settings, true, on))
    assertFalse(BackgroundBudget.alertsOn(settings, false, on))
  }

  /** A night without the server, and the check still comes every quarter of an hour. */
  @Test fun aFailedCheckNeverLeavesItsQuarterOfAnHour() {
    assertEquals(BackgroundBudget.Again(repeat = false, soon = true), BackgroundBudget.again(periodic = true, allowed = true, waiting = false))
    // One soon is enough.
    assertEquals(BackgroundBudget.Again(repeat = false, soon = false), BackgroundBudget.again(periodic = true, allowed = true, waiting = true))
    assertEquals(BackgroundBudget.Again(repeat = true, soon = false), BackgroundBudget.again(periodic = false, allowed = true, waiting = false))
    for (periodic in listOf(true, false)) {
      assertEquals(BackgroundBudget.Again(repeat = false, soon = false), BackgroundBudget.again(periodic, allowed = false, waiting = false))
    }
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
