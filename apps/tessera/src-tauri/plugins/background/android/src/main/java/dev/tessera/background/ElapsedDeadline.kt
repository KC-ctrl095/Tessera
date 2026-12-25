package dev.tessera.background

import android.app.AlarmManager
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.SystemClock

/** Does not wake a sleeping CPU. The alarm becomes due in real elapsed time,
 *  so the next wake does not have to wait out the remaining uptime delay. */
internal class ElapsedDeadline(ctx: Context, private val expired: () -> Unit) {
  private val alarms = ctx.getSystemService(AlarmManager::class.java)
  private val handler = Handler(Looper.getMainLooper())
  private var at: Long? = null
  private val check = Runnable { check() }
  private val alarm = AlarmManager.OnAlarmListener { check() }

  fun arm(deadline: Long) {
    cancel()
    at = deadline
    alarms?.set(AlarmManager.ELAPSED_REALTIME, deadline, "Tessera background deadline", alarm, handler)
    check()
  }

  fun check(): Boolean {
    val deadline = at ?: return false
    if (BackgroundBudget.due(deadline, SystemClock.elapsedRealtime())) {
      cancel()
      expired()
      return true
    }
    // Uptime callbacks do not wake the CPU. While it is awake, recheck the
    // elapsed clock so an inexact alarm's batching cannot extend residency.
    handler.removeCallbacks(check)
    handler.postDelayed(check, minOf(1_000L, maxOf(0, deadline - SystemClock.elapsedRealtime())))
    return false
  }

  fun cancel() {
    at = null
    alarms?.cancel(alarm)
    handler.removeCallbacks(check)
  }
}
