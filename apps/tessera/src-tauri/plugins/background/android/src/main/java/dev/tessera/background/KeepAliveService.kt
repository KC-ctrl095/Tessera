package dev.tessera.background

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.SystemClock
import android.util.Log
import androidx.core.content.ContextCompat

/**
 * Keeps the app process (and so its server connection) out of the cached
 * state while work is in progress. It does no work of its own: the Rust side
 * holds the socket and decides when this runs.
 *
 * Type remoteMessaging: the connection relays a conversation with the agent
 * to this device. Unlike dataSync it has no daily time limit on Android 15+;
 * onTimeout still stops it cleanly if a future release adds one.
 */
class KeepAliveService : Service() {
  companion object {
    const val ACTION_DISCONNECT = "dev.tessera.background.DISCONNECT"
    private const val EXTRA_ALWAYS = "always"
    private const val EXTRA_OFFLINE = "offline"
    private const val EXTRA_UNSENT = "unsent"
    private const val EXTRA_SAVING = "saving"
    private const val EXTRA_SIGNING_IN = "signingIn"
    private const val EXTRA_UPDATING = "updating"
    private const val TAG = "TesseraKeepAlive"

    @Volatile
    var running = false
      private set
    private val beginning = Beginning()

    /** Null on success, else why Android refused (e.g. started from the background). */
    internal fun start(ctx: Context, keeping: Keeping): String? {
      beginning.asked()
      return try {
        ContextCompat.startForegroundService(
          ctx,
          Intent(ctx, KeepAliveService::class.java).putExtra(EXTRA_ALWAYS, keeping.always)
            .putExtra(EXTRA_OFFLINE, keeping.offline).putExtra(EXTRA_UNSENT, keeping.unsent)
            .putExtra(EXTRA_SAVING, keeping.saving).putExtra(EXTRA_SIGNING_IN, keeping.signingIn).putExtra(EXTRA_UPDATING, keeping.updating)
        )
        null
      } catch (e: Exception) {
        beginning.refused()
        Log.w(TAG, "not started: $e")
        e.message ?: e.javaClass.simpleName
      }
    }

    fun stop(ctx: Context) {
      if (beginning.callOff()) ctx.stopService(Intent(ctx, KeepAliveService::class.java))
    }
  }

  private var expired = false
  private var began = 0L
  private val expiry by lazy { ElapsedDeadline(this) {
    expired = true
    BackgroundPlugin.instance?.disconnectRequested()
    PullJob.runSoon(this)
    halt()
  } }

  override fun onCreate() {
    super.onCreate()
    began = SystemClock.elapsedRealtime()
    expiry.arm(BackgroundBudget.deadline(began, true), true)
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent?.action == ACTION_DISCONNECT) {
      BackgroundPlugin.instance?.disconnectRequested()
      halt()
      return START_NOT_STICKY
    }
    val signingIn = intent?.getBooleanExtra(EXTRA_SIGNING_IN, false) == true
    if (signingIn) expiry.arm(BackgroundBudget.deadline(began, true, true), true)
    val notification = Notifications.keepAlive(this, Keeping(
      intent?.getBooleanExtra(EXTRA_ALWAYS, false) == true,
      intent?.getBooleanExtra(EXTRA_OFFLINE, false) == true,
      intent?.getIntExtra(EXTRA_UNSENT, 0) ?: 0,
      intent?.getBooleanExtra(EXTRA_SAVING, false) == true,
      signingIn,
      intent?.getBooleanExtra(EXTRA_UPDATING, false) == true
    ))
    try {
      if (Build.VERSION.SDK_INT >= 34) {
        startForeground(
          Notifications.ID_KEEP_ALIVE,
          notification,
          ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING
        )
      } else {
        startForeground(Notifications.ID_KEEP_ALIVE, notification)
      }
      running = true
      expiry.check()
      if (!beginning.begun() || expired) halt()
    } catch (e: Exception) {
      // Not allowed right now (app in the background, type refused...).
      beginning.begun()
      Log.w(TAG, "startForeground refused: $e")
      halt()
    }
    // Without the app's Rust side a restarted service would hold nothing.
    return START_NOT_STICKY
  }

  // Android 15+: a time-limited type ran out. Stop within the grace period.
  override fun onTimeout(startId: Int, fgsType: Int) {
    halt()
  }

  // Android 14: the same for shortService.
  @Deprecated("superseded by onTimeout(startId, fgsType) on Android 15")
  override fun onTimeout(startId: Int) {
    halt()
  }

  override fun onDestroy() {
    expiry.cancel()
    running = false
    super.onDestroy()
  }

  private fun halt() {
    running = false
    stopForeground(STOP_FOREGROUND_REMOVE)
    stopSelf()
  }
}
