package dev.tessera.background

import android.app.AlarmManager
import android.app.PendingIntent
import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.util.Log
import org.json.JSONObject

/**
 * The background check for agents' messages while Tessera is closed or
 * asleep. No third-party push service: about every 15 minutes (Android's
 * shortest period, batched with other apps' work and paused in deep sleep),
 * and when a scheduled message is due, this job asks the app's Rust side
 * (through JNI, [Native.pull]) to connect to the server, fetch what this
 * device missed and say what to show. It runs only with a network and
 * never while the app is on screen (its own connection brings everything).
 */
class PullJob : JobService() {
  companion object {
    private const val TAG = "TesseraPull"
    private const val PERIODIC = 7300
    private const val NOW = 7301
    private const val DUE = 7302
    private const val PERIOD_MS = 15 * 60 * 1000L
    private const val SOON_MS = 30 * 1000L
    private const val PREFS = "dev.tessera.background.pull"

    private fun prefs(ctx: Context) = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun previews(ctx: Context): Boolean = synchronized(NotificationPrivacy.policyLock) {
      try {
        val dir = prefs(ctx).getString("dir", null)
        dir != null && JSONObject(java.io.File(dir, "notifications.json").readText()).optBoolean("previews", false)
      } catch (_: Exception) { false }
    }

    /** The file predates the scheduler preference. Read it even on upgrade,
     *  before an activity has had a chance to call configure. */
    private fun enabled(ctx: Context): Boolean = synchronized(NotificationPrivacy.policyLock) {
      val p = prefs(ctx)
      val dir = p.getString("dir", null) ?: return@synchronized false
      BackgroundBudget.alertsOn(java.io.File(dir, "notifications.json"), p.getBoolean("enabled", false)) {
        JSONObject(it).optBoolean("enabled", true)
      }
    }

    private fun allowed(ctx: Context): Boolean = BackgroundBudget.canPull(
      enabled(ctx), prefs(ctx).getLong("testUntil", 0), System.currentTimeMillis()
    )

    fun testComplete(ctx: Context, at: Long) {
      val p = prefs(ctx)
      if (at <= 0 || p.getLong("testAt", 0) != at) return
      p.edit().remove("testAt").remove("testUntil").remove("wakeAt").apply()
      if (!enabled(ctx)) ctx.getSystemService(JobScheduler::class.java)?.let {
        it.cancel(NOW)
        it.cancel(DUE)
      }
    }

    /** Only one pending test job, never a periodic opt-in. */
    private fun retryTest(ctx: Context) {
      val p = prefs(ctx)
      val now = System.currentTimeMillis()
      val next = BackgroundBudget.testRetry(p.getLong("testAt", 0), p.getLong("testUntil", 0), now) ?: return
      if (!enabled(ctx)) scheduleDue(ctx, next)
    }

    /** Turn the check on (with the app's data directory) or off. */
    fun configure(ctx: Context, dir: String?, enabled: Boolean) {
      val on = enabled && !dir.isNullOrEmpty()
      prefs(ctx).edit().putString("dir", dir).putBoolean("enabled", on).apply()
      // Remove a pre-upgrade allow-while-idle alarm. Jobs now own scheduling.
      wakeIntent(ctx)?.let { alarms(ctx)?.cancel(it); it.cancel() }
      val js = ctx.getSystemService(JobScheduler::class.java) ?: return
      if (!on) {
        js.cancel(PERIODIC)
        js.cancel(NOW)
        js.cancel(DUE)
        val p = prefs(ctx)
        val testAt = p.getLong("testAt", 0)
        p.edit().remove("wakeAt").apply()
        if (testAt > 0 && p.getLong("testUntil", 0) > System.currentTimeMillis()) {
          wakeAt(ctx, testAt, true)
        } else {
          p.edit().remove("testAt").remove("testUntil").apply()
        }
        return
      }
      prefs(ctx).edit().remove("testAt").remove("testUntil").apply()
      keepChecking(ctx)
    }

    /** The quarter-hourly check is on Android's list, if it is wanted. [anew]: a new version of the
     *  app is in place. The one before may have taken it off, or left it hours from its next turn,
     *  and nobody may open the app for days. */
    fun keepChecking(ctx: Context, anew: Boolean = false) {
      val js = ctx.getSystemService(JobScheduler::class.java) ?: return
      if (!enabled(ctx) || !anew && js.allPendingJobs.any { it.id == PERIODIC }) return
      val job = JobInfo.Builder(PERIODIC, ComponentName(ctx, PullJob::class.java))
        .setPeriodic(PERIOD_MS)
        .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
        .setPersisted(true)
        .build()
      if (js.schedule(job) != JobScheduler.RESULT_SUCCESS) Log.w(TAG, "periodic check not scheduled")
    }

    /** Check right away, as soon as there is a network. */
    fun runSoon(ctx: Context) = runIn(ctx, 0)

    /** Check some time after [delay] ms, whatever becomes of this process until then. There is one
     *  such check: asking again moves it. */
    fun runIn(ctx: Context, delay: Long) {
      if (!allowed(ctx) || !Notifications.canPost(ctx)) return
      val js = ctx.getSystemService(JobScheduler::class.java) ?: return
      val job = JobInfo.Builder(NOW, ComponentName(ctx, PullJob::class.java))
        .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
        .setOverrideDeadline(delay + BackgroundBudget.WINDOW_MS)
        .setBackoffCriteria(60_000, JobInfo.BACKOFF_POLICY_EXPONENTIAL)
      if (delay > 0) job.setMinimumLatency(delay)
      js.schedule(job.build())
    }

    fun callOff(ctx: Context) {
      ctx.getSystemService(JobScheduler::class.java)?.cancel(NOW)
    }

    /** An inexact network job, deferred to a maintenance window in Doze.
     *  Only an explicit pending test can temporarily run with alerts Off. */
    fun wakeAt(ctx: Context, at: Long, test: Boolean = false) {
      val p = prefs(ctx)
      val on = enabled(ctx)
      if (at <= 0 || (!on && !test)) return
      val now = System.currentTimeMillis()
      val current = p.getLong("wakeAt", 0)
      if (test && !on && p.getLong("testAt", 0) != at) p.edit()
        .putLong("testAt", at)
        .putLong("testUntil", at + BackgroundBudget.TEST_GRACE_MS).apply()
      if (current in (now + 1) until at) return
      p.edit().putLong("wakeAt", at).apply()
      scheduleDue(ctx, at)
    }

    private fun scheduleDue(ctx: Context, at: Long) {
      val now = System.currentTimeMillis()
      val delay = BackgroundBudget.nextWake(at, now) - now
      val job = JobInfo.Builder(DUE, ComponentName(ctx, PullJob::class.java))
        .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
        .setMinimumLatency(delay)
        .setOverrideDeadline(delay + BackgroundBudget.WINDOW_MS)
        .setBackoffCriteria(60_000, JobInfo.BACKOFF_POLICY_EXPONENTIAL)
        .build()
      ctx.getSystemService(JobScheduler::class.java)?.schedule(job)
    }

    private fun alarms(ctx: Context) = ctx.getSystemService(AlarmManager::class.java)

    private fun wakeIntent(ctx: Context): PendingIntent? = PendingIntent.getBroadcast(
      ctx,
      0,
      Intent(ctx, WakeReceiver::class.java),
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_NO_CREATE
    )

    /** Do what the Rust side decided. */
    fun apply(ctx: Context, json: String?): Boolean {
      if (json.isNullOrEmpty()) return false
      val o = try {
        JSONObject(json)
      } catch (e: Exception) {
        return false
      }
      o.optString("error").takeIf { it.isNotEmpty() }?.let { Log.i(TAG, "check failed: $it") }
      o.optJSONArray("withdraw")?.let { a ->
        for (i in 0 until a.length()) Notifications.withdraw(ctx, a.optString(i))
      }
      var success = o.optString("error").isEmpty()
      val accepted = org.json.JSONArray()
      val delivered = org.json.JSONArray()
      o.optJSONArray("suppressed")?.let { a -> for (i in 0 until a.length()) accepted.put(a.getLong(i)) }
      synchronized(NotificationPrivacy.policyLock) {
        o.optJSONArray("posts")?.let { a ->
          for (i in 0 until a.length()) {
            val p = a.optJSONObject(i) ?: continue
            val args = PostArgs()
            args.tag = p.optString("tag")
            args.notificationId = if (p.has("notificationId") && !p.isNull("notificationId")) p.getLong("notificationId") else null
            args.sessionId = p.optString("sessionId").takeIf { it.isNotEmpty() && !p.isNull("sessionId") }
            args.urgent = p.optBoolean("urgent")
            args.title = p.optString("title")
            args.body = p.optString("body")
            args.publicBody = p.optString("publicBody")
            args.agent = p.optBoolean("agent")
            args.silent = p.optBoolean("silent")
            args.private = p.optBoolean("private")
            args.sub = p.optString("sub").takeIf { it.isNotEmpty() }
            args.`when` = p.optLong("when", 0)
            if (Notifications.post(ctx, args)) {
              if (p.has("notificationId")) {
                accepted.put(p.getLong("notificationId"))
                delivered.put(p.getLong("notificationId"))
              }
              if (p.optBoolean("test")) testComplete(ctx, args.`when`)
            } else success = false
          }
        }
      }
      val dir = prefs(ctx).getString("dir", null)
      if (dir != null && accepted.length() > 0 && o.has("ackServer") && o.has("ackKey")) {
        Native.ack(dir, JSONObject().put("server", o.getString("ackServer")).put("key", o.getString("ackKey")).put("ids", accepted).put("delivered", delivered).toString())
      }
      val wake = o.optLong("wakeAt", 0)
      if (wake > 0) wakeAt(ctx, wake)
      o.optJSONArray("completedTests")?.let { a -> for (i in 0 until a.length()) testComplete(ctx, a.getLong(i)) }
      return success
    }
  }

  @Volatile
  private var worker: Thread? = null

  override fun onStartJob(params: JobParameters): Boolean {
    val p = prefs(this)
    val dir = p.getString("dir", null)
    if (!enabled(this)) getSystemService(JobScheduler::class.java)?.cancel(PERIODIC)
    if (dir.isNullOrEmpty() || !allowed(this)) return false
    // Without the person's permission nothing could be shown: that is no check that failed. The
    // quarter-hourly one stays on the list for the day it is given.
    if (BackgroundPlugin.inFront || !Notifications.canPost(this)) {
      retryTest(this)
      return false
    }
    if (params.jobId == DUE) p.edit().remove("wakeAt").apply()
    val ctx = applicationContext
    worker = Thread {
      val success = try { apply(ctx, Native.pull(dir)) } catch (e: Exception) {
        Log.w(TAG, "check failed", e)
        false
      }
      jobFinished(params, !success && again(params))
      if (success) retryTest(ctx)
    }.also { it.start() }
    return true
  }

  // Stopped early (network gone, time up): try again later.
  override fun onStopJob(params: JobParameters): Boolean = again(params)

  /** Whether Android is to repeat this check. */
  private fun again(params: JobParameters): Boolean {
    val ctx = applicationContext
    val waiting = ctx.getSystemService(JobScheduler::class.java)?.allPendingJobs?.any { it.id == NOW } == true
    val again = BackgroundBudget.again(params.jobId == PERIODIC, allowed(ctx), waiting)
    if (again.soon) runIn(ctx, SOON_MS)
    return again.repeat
  }
}

/** The alarm for a scheduled message: check as soon as there is a network. */
class WakeReceiver : BroadcastReceiver() {
  override fun onReceive(ctx: Context, intent: Intent) {
    PullJob.runSoon(ctx)
  }
}

/** The app's Rust side (`notify/pull.rs`), loaded on first use. */
internal object Native {
  @Volatile
  private var loaded = false

  fun pull(dir: String): String? {
    return try {
      if (!loaded) {
        System.loadLibrary("tessera_app_lib")
        loaded = true
      }
      pullNative(dir)
    } catch (e: Throwable) {
      Log.w("TesseraPull", "check unavailable: $e")
      null
    }
  }

  fun ack(dir: String, json: String) {
    try { if (loaded) ackNative(dir, json) } catch (_: Throwable) { }
  }

  @JvmStatic
  private external fun ackNative(dir: String, json: String)

  @JvmStatic
  private external fun pullNative(dir: String): String
}
