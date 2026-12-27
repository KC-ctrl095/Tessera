package dev.tessera.background

import org.junit.Assert.*
import org.junit.Test

/** A phone that sleeps: its own clock goes on, a handler's stands still, and an alarm that doesn't
 *  wake it is held back for minutes while the screen is off, exact or not. */
private class SleepyPhone(private val refuses: Boolean = false) : ElapsedDeadline.Phone {
  var now = 1_000L
  var looks = 0
  private var awakeLeft: Long? = null
  private var wakeAt: Long? = null
  private var look: (() -> Unit)? = null

  override fun now(): Long { looks++; return now }
  override fun later(ms: Long, look: () -> Unit) { awakeLeft = ms; this.look = look }
  override fun wake(at: Long, look: () -> Unit): Boolean { if (refuses) return false; wakeAt = at; this.look = look; return true }
  override fun remind(at: Long, look: () -> Unit) { this.look = look }
  override fun forget() { awakeLeft = null; wakeAt = null; look = null }

  private fun ring() { val then = look; then?.invoke() }

  fun awake(ms: Long) = repeat((ms / 10).toInt()) {
    now += 10
    awakeLeft = awakeLeft?.minus(10)
    if (awakeLeft?.let { it <= 0 } == true || wakeAt?.let { now >= it } == true) { awakeLeft = null; if (wakeAt?.let { now >= it } == true) wakeAt = null; ring() }
  }

  /** True: an alarm woke it. */
  fun asleep(ms: Long): Boolean {
    val end = now + ms
    val at = wakeAt
    if (at == null || at > end) { now = end; return false }
    now = maxOf(now, at); wakeAt = null; ring()
    return true
  }
}

class ElapsedDeadlineTest {
  private fun visit(phone: SleepyPhone, busy: Boolean, over: () -> Unit): ElapsedDeadline {
    val end = ElapsedDeadline(phone, over)
    end.arm(BackgroundBudget.deadline(phone.now, busy), busy)
    phone.looks = 0
    return end
  }

  /** What came meanwhile is asked for when the visit ends: any short waking is enough for that. */
  @Test fun aVisitEndsWithinASecondOfWakingOnAPhoneThatSlept() {
    val phone = SleepyPhone()
    var over: Long? = null
    visit(phone, false) { over = phone.now }
    phone.awake(5_000)
    phone.asleep(40_000)
    assertNull(over)
    phone.awake(1_000)
    assertNotNull("noticed only " + (phone.now - 31_000L) + " ms after the end, or later", over)
  }

  @Test fun aVisitWithAChatAtWorkEndsOnTimeAlthoughThePhoneSleeps() {
    val phone = SleepyPhone()
    var over: Long? = null
    visit(phone, true) { over = phone.now }
    phone.awake(20_000)
    assertTrue(phone.asleep(3_600_000L))
    assertEquals(301_000L, over)
    // Two looks at the clock at most, not one every second.
    assertTrue("${phone.looks} looks", phone.looks <= 2)
  }

  @Test fun whereAndroidRefusesTheAlarmItLooksEverySecondInstead() {
    val phone = SleepyPhone(refuses = true)
    var over: Long? = null
    visit(phone, true) { over = phone.now }
    phone.asleep(400_000)
    phone.awake(1_000)
    assertNotNull(over)
  }

  @Test fun armingTheSameEndAgainChangesNothingAndACanceledOneNeverComes() {
    val phone = SleepyPhone()
    var over = 0
    val end = visit(phone, true) { over++ }
    repeat(50) { phone.awake(1_000); end.arm(301_000L, true) }
    phone.asleep(3_600_000L)
    assertEquals(1, over)
    end.arm(phone.now + 30_000, false)
    end.cancel()
    phone.awake(60_000)
    assertEquals(1, over)
  }
}
