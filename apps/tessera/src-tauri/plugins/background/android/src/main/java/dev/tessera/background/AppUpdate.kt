package dev.tessera.background

import android.annotation.SuppressLint
import android.app.Activity
import android.app.AppOpsManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.net.Uri
import android.os.Build
import android.os.UserManager
import android.os.storage.StorageManager
import android.provider.Settings
import app.tauri.annotation.InvokeArg
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import java.io.File
import java.security.MessageDigest

@InvokeArg
class UpdateArgs {
  lateinit var path: String
  lateinit var version: String
}

/**
 * This app's own new version, handed to Android's installer. The Rust side has
 * proven the package (`self_update/android.rs`); Android itself takes it only
 * if it is signed as this app is. Whether it asks the person is Android's
 * decision: from 12 on it needn't for an app that updates itself.
 */
internal object AppUpdate {
  private const val PREFS = "dev.tessera.background.update"
  /** Told of an update this old, the phone was off in between: too late to say it. */
  private const val FRESH_MS = 30 * 60 * 1000L

  /** Whoever waits for the end of the installation. */
  private var waiting: Invoke? = null
  /** Android's own question, until the app is on screen to show it. */
  private var question: Intent? = null

  /** What the Rust side compares before it downloads anything. */
  fun ready(ctx: Context): JSObject {
    val out = JSObject()
    out.put("certificates", JSArray().apply { certificates(ctx).forEach { put(it) } })
    out.put("allowed", allowed(ctx))
    out.put("blocked", blocked(ctx))
    out.put("free", free(ctx))
    return out
  }

  fun allowed(ctx: Context): Boolean =
    // Before Android 8 one switch counts for all apps; its installer leads there by itself.
    Build.VERSION.SDK_INT < 26 || ctx.packageManager.canRequestPackageInstalls()

  /** Whoever looks after this phone forbids it. */
  private fun blocked(ctx: Context): Boolean {
    val users = ctx.getSystemService(Context.USER_SERVICE) as? UserManager ?: return false
    val not = mutableListOf(UserManager.DISALLOW_INSTALL_APPS, UserManager.DISALLOW_INSTALL_UNKNOWN_SOURCES)
    if (Build.VERSION.SDK_INT >= 29) not.add(UserManager.DISALLOW_INSTALL_UNKNOWN_SOURCES_GLOBALLY)
    return not.any { users.hasUserRestriction(it) }
  }

  private fun certificates(ctx: Context): List<String> = try {
    val pm = ctx.packageManager
    val signed: Array<Signature>? = if (Build.VERSION.SDK_INT >= 28) {
      pm.getPackageInfo(ctx.packageName, PackageManager.GET_SIGNING_CERTIFICATES).signingInfo?.apkContentsSigners
    } else {
      @Suppress("DEPRECATION")
      pm.getPackageInfo(ctx.packageName, PackageManager.GET_SIGNATURES).signatures
    }
    signed.orEmpty().map { s ->
      MessageDigest.getInstance("SHA-256").digest(s.toByteArray()).joinToString("") { "%02x".format(it) }
    }
  } catch (e: PackageManager.NameNotFoundException) {
    emptyList()
  }

  private fun free(ctx: Context): Long {
    if (Build.VERSION.SDK_INT >= 26) {
      try {
        val storage = ctx.getSystemService(StorageManager::class.java)
        return storage.getAllocatableBytes(storage.getUuidForPath(ctx.cacheDir))
      } catch (_: Exception) {
        // The plain number then.
      }
    }
    return ctx.cacheDir.usableSpace
  }

  /** Android's page with the switch for this app. */
  @SuppressLint("InlinedApi")
  fun askToAllow(ctx: Context) = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + ctx.packageName))

  /** Once the switch is on, that page has done its work: the app comes back over it by itself. */
  @SuppressLint("InlinedApi")
  fun comeBack(activity: Activity): () -> Unit {
    val ops = activity.getSystemService(Context.APP_OPS_SERVICE) as? AppOpsManager ?: return {}
    val listener = AppOpsManager.OnOpChangedListener { _, _ ->
      activity.runOnUiThread {
        if (allowed(activity) && !BackgroundPlugin.inFront && !activity.isFinishing) {
          activity.startActivity(
            Intent(activity, activity.javaClass).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
          )
        }
      }
    }
    try {
      ops.startWatchingMode("android:request_install_packages", activity.packageName, listener)
    } catch (_: Exception) {
      return {} // The person comes back with the back gesture.
    }
    return { ops.stopWatchingMode(listener) }
  }

  /** Not on the main thread: it copies the whole package. Answers through [answered]. */
  fun install(ctx: Context, args: UpdateArgs, invoke: Invoke) {
    val installer = ctx.packageManager.packageInstaller
    var id = -1
    try {
      val apk = File(args.path).canonicalFile
      require(apk.startsWith(ctx.cacheDir.canonicalFile) && apk.isFile) { "not a finished download" }
      // One that was cut short holds its copy until it is given up.
      for (old in installer.mySessions) try { installer.abandonSession(old.sessionId) } catch (_: Exception) {}
      val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
      params.setAppPackageName(ctx.packageName)
      params.setSize(apk.length())
      if (Build.VERSION.SDK_INT >= 26) params.setInstallReason(PackageManager.INSTALL_REASON_USER)
      if (Build.VERSION.SDK_INT >= 31) params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
      id = installer.createSession(params)
      installer.openSession(id).use { session ->
        session.openWrite("tessera.apk", 0, apk.length()).use { out ->
          apk.inputStream().use { it.copyTo(out, 1 shl 16) }
          session.fsync(out)
        }
        apk.delete()
        synchronized(this) { waiting = invoke; question = null }
        // The new version says it once it is there.
        prefs(ctx).edit().putString("version", args.version).putLong("at", System.currentTimeMillis()).commit()
        session.commit(answerTo(ctx, id).intentSender)
      }
    } catch (e: Exception) {
      if (id >= 0) try { installer.abandonSession(id) } catch (_: Exception) {}
      forget(ctx)
      synchronized(this) { waiting = null }
      invoke.reject(UpdateWords.refused(e.message))
    }
  }

  private fun answerTo(ctx: Context, session: Int): PendingIntent {
    // Android writes its answer into it, so it can't be immutable: it names this app's own receiver, which nobody else can reach.
    val mutable = if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0
    return PendingIntent.getBroadcast(
      ctx, session, Intent(ctx, UpdateReceiver::class.java).setAction(UpdateReceiver.ACTION_ANSWER),
      PendingIntent.FLAG_UPDATE_CURRENT or mutable
    )
  }

  fun answered(ctx: Context, intent: Intent) {
    val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
    if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
      @Suppress("DEPRECATION")
      val ask = intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)
      synchronized(this) { question = ask }
      BackgroundPlugin.instance?.showUpdateQuestion()
      return
    }
    val invoke = synchronized(this) { question = null; waiting.also { waiting = null } }
    if (status == PackageInstaller.STATUS_SUCCESS) {
      // Usually this app is gone by now, and the new one has nobody waiting.
      invoke?.resolve()
      return
    }
    forget(ctx)
    invoke?.reject(UpdateWords.failed(status, intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)))
  }

  /** The app is on screen and unlocked: Android's question, if it has one. */
  fun ask(activity: Activity) {
    val ask = synchronized(this) { question.also { question = null } } ?: return
    try {
      activity.startActivity(ask)
    } catch (e: Exception) {
      forget(activity)
      synchronized(this) { waiting.also { waiting = null } }?.reject(UpdateWords.refused(e.message))
    }
  }

  /** The new version is in place, and Android closed the app the person was in. */
  fun done(ctx: Context) {
    val prefs = prefs(ctx)
    val version = prefs.getString("version", null)
    val age = System.currentTimeMillis() - prefs.getLong("at", 0)
    forget(ctx)
    if (version != null && age in 0..FRESH_MS) Notifications.updated(ctx, version)
  }

  private fun forget(ctx: Context) { prefs(ctx).edit().clear().commit() }

  private fun prefs(ctx: Context) = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
}

/** Not exported: only Android itself, through this app's own intent, and its word that this app was replaced. */
class UpdateReceiver : BroadcastReceiver() {
  companion object { const val ACTION_ANSWER = "dev.tessera.background.UPDATE_ANSWER" }

  override fun onReceive(ctx: Context, intent: Intent) {
    when (intent.action) {
      ACTION_ANSWER -> AppUpdate.answered(ctx, intent)
      Intent.ACTION_MY_PACKAGE_REPLACED -> {
        AppUpdate.done(ctx)
        PullJob.keepChecking(ctx, true)
      }
    }
  }
}
