package dev.tessera.background

import android.app.AlarmManager
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.SystemClock

/** Becomes due in real elapsed time, also when the phone slept meanwhile. */
internal class ElapsedDeadline(private val phone: Phone, private val expired: () -> Unit) {
  constructor(ctx: Context, expired: () -> Unit) : this(AndroidPhone(ctx), expired)

  /** What this needs of the phone. */
  interface Phone {
    /** Goes on while the phone sleeps. */
    fun now(): Long
    /** Calls back after so much time awake: it stands still while the phone sleeps. */
    fun later(ms: Long, look: () -> Unit)
    /** Calls back at that time and wakes the phone for it. False: Android refuses that. */
    fun wake(at: Long, look: () -> Unit): Boolean
    /** Calls back some time after, when Android finds it convenient. */
    fun remind(at: Long, look: () -> Unit)
    /** Nothing of all that any more. */
    fun forget()
  }

  private var at: Long? = null
  private var wakes = false

  /** [wake]: a connection is kept open until then, and each sign of life on it wakes the phone.
   *  One alarm that does the same ends that on time. Without it a sleeping phone is let sleep. */
  fun arm(deadline: Long, wake: Boolean) {
    if (at != deadline) {
      cancel()
      at = deadline
      wakes = wake && phone.wake(deadline) { check() }
      if (!wakes) phone.remind(deadline) { check() }
    }
    check()
  }

  fun check(): Boolean {
    val deadline = at ?: return false
    val now = phone.now()
    if (BackgroundBudget.due(deadline, now)) {
      cancel()
      expired()
      return true
    }
    phone.later(BackgroundBudget.nextLook(deadline, now, wakes)) { check() }
    return false
  }

  fun cancel() {
    at = null
    phone.forget()
  }
}

private class AndroidPhone(ctx: Context) : ElapsedDeadline.Phone {
  private companion object { const val TAG = "Tessera background deadline" }

  private val alarms = ctx.getSystemService(AlarmManager::class.java)
  private val handler = Handler(Looper.getMainLooper())
  private var look: (() -> Unit)? = null
  private val again = Runnable { look?.invoke() }
  private val alarm = AlarmManager.OnAlarmListener { look?.invoke() }

  override fun now() = SystemClock.elapsedRealtime()

  override fun later(ms: Long, look: () -> Unit) {
    this.look = look
    handler.removeCallbacks(again)
    handler.postDelayed(again, ms)
  }

  // With a listener this needs no permission.
  override fun wake(at: Long, look: () -> Unit): Boolean {
    this.look = look
    return try {
      alarms?.setExact(AlarmManager.ELAPSED_REALTIME_WAKEUP, at, TAG, alarm, handler)
      alarms != null
    } catch (_: SecurityException) { false }
  }

  override fun remind(at: Long, look: () -> Unit) {
    this.look = look
    alarms?.set(AlarmManager.ELAPSED_REALTIME, at, TAG, alarm, handler)
  }

  override fun forget() {
    look = null
    alarms?.cancel(alarm)
    handler.removeCallbacks(again)
  }
}
