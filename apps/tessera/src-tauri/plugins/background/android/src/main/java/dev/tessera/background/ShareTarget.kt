package dev.tessera.background

import android.app.Activity
import android.content.ContentResolver
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.CancellationSignal
import android.os.SystemClock
import android.provider.OpenableColumns
import android.util.Base64
import android.webkit.MimeTypeMap
import androidx.core.content.IntentCompat
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import java.io.FileNotFoundException
import java.lang.ref.WeakReference
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit

/**
 * Tessera in Android's Share menu: takes what another app shared out of the intent, then reads its
 * files for the page, one at a time and in pieces. [ShareEntry] has the rules. The other app may
 * hang, throw or be gone: it is asked on other threads, within a time limit, and nothing about what
 * it shares is ever logged.
 */
object ShareTarget {
  /** For all names, types and sizes; a file whose app says nothing by then is listed without them. */
  private const val ASK_MS = 3_000L
  /** The other app's time for one file. */
  private const val READ_MS = 60_000L

  private var entry: ShareEntry<Uri>? = null
  private lateinit var resolver: ContentResolver
  private var from = WeakReference<Activity>(null)
  private val open = HashMap<Pair<Int, Int>, Reading>()
  private val threads = Executors.newCachedThreadPool()

  /**
   * Called with every intent before anything else sees it. A share is taken out of it for good: an
   * activity Android builds anew must not bring it back, and the window library (tao) reads what
   * other apps send without care and logs addresses it can't make out.
   */
  fun receive(activity: Activity, intent: Intent?, recreated: Boolean) {
    if (intent == null || !ShareEntry.isShare(intent.action)) return
    val app = activity.applicationContext
    resolver = app.contentResolver
    val shares = entry ?: ShareEntry<Uri>(app.packageName) { authority ->
      // Should Android not say whose it is, it counts as Tessera's own.
      @Suppress("DEPRECATION")
      runCatching { app.packageManager.resolveContentProvider(authority, 0)?.packageName }.getOrDefault(app.packageName)
    }.also { entry = it }
    // Built anew after Android stopped the app, or reopened from Recents: not a new share.
    val old = recreated || intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0
    if (shares.offer(intent.action, old, text(intent), addresses(intent))) from = WeakReference(activity)
    intent.action = null
    intent.clipData = null
    intent.replaceExtras(null as Bundle?)
  }

  /** Another app's extras can be anything, also something that can't be unpacked. */
  private fun text(intent: Intent): CharSequence? = runCatching {
    intent.getCharSequenceExtra(Intent.EXTRA_TEXT)
      ?: intent.getCharSequenceArrayListExtra(Intent.EXTRA_TEXT)?.joinToString("\n")
  }.getOrNull()

  /** Not what else hangs on the intent: browsers add a small picture to a link, for the Share menu to show. */
  private fun addresses(intent: Intent): List<ShareEntry.Address<Uri>> = runCatching {
    val found = when (intent.action) {
      Intent.ACTION_SEND_MULTIPLE -> IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)
      else -> IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)?.let { listOf(it) }
    }
    // One more than allowed tells that there were more.
    found.orEmpty().take(ShareEntry.MAX_FILES + 1).map {
      // Read anew from its text: the parts an app packed into an address need not match each other.
      val uri = Uri.parse(it.toString())
      ShareEntry.Address(uri, uri.scheme, uri.authority, uri.lastPathSegment)
    }
  }.getOrDefault(emptyList())

  internal fun isWaiting() = entry?.isWaiting() == true

  /** What was shared: its text and its files by name, type and size; nothing when none waits. */
  internal fun take(invoke: Invoke, visible: Boolean, locked: Boolean) {
    val share = entry?.take(visible, locked) ?: return invoke.resolve()
    threads.execute {
      try {
        val until = SystemClock.elapsedRealtime() + ASK_MS
        val asked = share.files.map { uri -> threads.submit(Callable { describe(uri) }) }
        val files = JSArray()
        asked.forEach { files.put(within(it, until) ?: described(null, null, 0)) }
        val out = JSObject()
        out.put("id", share.id)
        out.put("text", share.text)
        out.put("textCut", share.textCut)
        out.put("filesCut", share.filesCut)
        out.put("files", files)
        out.put("refused", JSArray().apply { share.refused.forEach { put(it.ifEmpty { NAMELESS }) } })
        invoke.resolve(out)
      } catch (_: Throwable) {
        invoke.reject("unreadable")
      }
    }
  }

  private const val NAMELESS = "Shared file"

  private fun describe(uri: Uri): JSObject =
    (resolver.acquireUnstableContentProviderClient(uri) ?: throw FileNotFoundException()).use { app ->
      var name: String? = null
      var size = 0L
      runCatching {
        app.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { row ->
          if (row.moveToFirst()) {
            row.getColumnIndex(OpenableColumns.DISPLAY_NAME).let { if (it >= 0) name = row.getString(it) }
            row.getColumnIndex(OpenableColumns.SIZE).let { if (it >= 0) size = row.getLong(it) }
          }
        }
      }
      described(name, runCatching { app.getType(uri) }.getOrNull(), size)
    }

  private fun described(name: String?, type: String?, size: Long): JSObject {
    val safeType = ShareEntry.safeType(type)
    val out = JSObject()
    out.put("name", ShareEntry.safeName(name).ifEmpty {
      MimeTypeMap.getSingleton().getExtensionFromMimeType(safeType)?.let { "$NAMELESS.$it" } ?: NAMELESS
    })
    out.put("type", safeType)
    // Only what the app says, for the list: reading counts for itself.
    out.put("size", maxOf(size, 0))
    return out
  }

  /** What another app answers by [until], or null: it hung or failed. */
  private fun <T> within(answer: Future<T>, until: Long): T? = try {
    answer.get(maxOf(until - SystemClock.elapsedRealtime(), 0), TimeUnit.MILLISECONDS)
  } catch (_: Exception) {
    answer.cancel(true)
    null
  }

  /** The next piece of a file (base64), empty at its end. Afterwards the file can't be read again. */
  internal fun read(invoke: Invoke, share: Int, file: Int) {
    val key = share to file
    val reading = synchronized(open) {
      open[key] ?: entry?.file(share, file)?.let { uri -> Reading(uri).also { open[key] = it } }
    } ?: return invoke.reject("unreadable")
    threads.execute {
      try {
        val piece = reading.next()
        if (piece == null || piece.isEmpty()) end(key)
        val out = JSObject()
        if (piece != null) out.put("data", Base64.encodeToString(piece, Base64.NO_WRAP))
        else if (reading.tooLarge) out.put("tooLarge", true)
        else return@execute invoke.reject("unreadable")
        invoke.resolve(out)
      } catch (_: Throwable) {
        end(key)
        invoke.reject("unreadable")
      }
    }
  }

  private fun end(key: Pair<Int, Int>) {
    synchronized(open) { open.remove(key) }?.close()
  }

  internal fun drop(share: Int) {
    entry?.drop(share)
    synchronized(open) { open.keys.filter { it.first == share } }.forEach { end(it) }
  }

  /** The activity that brought it is closed for good, and with it goes Android's permission to read the files. */
  internal fun closed(activity: Activity) {
    if (from.get() !== activity) return
    entry?.clear()
    synchronized(open) { open.keys.toList() }.forEach { end(it) }
  }

  /** One file on its way to the page. */
  private class Reading(private val uri: Uri) {
    private val stop = CancellationSignal()
    private val held = ArrayList<AutoCloseable>()
    private var ended = false
    @Volatile
    private var pieces: SharePieces? = null
    private var left = READ_MS
    val tooLarge get() = pieces?.tooLarge == true

    /** Only the other app's own time counts, not the page's between two pieces. */
    @Synchronized fun next(): ByteArray? {
      val since = SystemClock.elapsedRealtime()
      val piece = within(threads.submit(Callable { (pieces ?: start()).next() }), since + left)
      left -= SystemClock.elapsedRealtime() - since
      return piece
    }

    private fun start(): SharePieces {
      // "Unstable": should the other app crash while it is read, Android doesn't end Tessera with it.
      val app = hold(resolver.acquireUnstableContentProviderClient(uri))
      val file = hold(app.openTypedAssetFileDescriptor(uri, "*/*", null, stop))
      return SharePieces(hold(file.createInputStream())).also { pieces = it }
    }

    /** Closed with the rest, or at once when the app only answers after its time was up. */
    private fun <C : AutoCloseable> hold(opened: C?): C {
      if (opened == null) throw FileNotFoundException()
      synchronized(held) {
        if (!ended) return opened.also { held.add(it) }
      }
      opened.close()
      throw FileNotFoundException()
    }

    /** Also from another thread while a read hangs: closing the file ends that. */
    fun close() {
      val all = synchronized(held) { ended = true; held.toList().asReversed().also { held.clear() } }
      runCatching { stop.cancel() }
      all.forEach { runCatching { it.close() } }
    }
  }
}
