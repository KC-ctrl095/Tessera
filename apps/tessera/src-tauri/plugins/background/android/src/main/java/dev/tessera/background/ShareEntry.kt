package dev.tessera.background

import java.io.IOException
import java.io.InputStream
import java.util.Locale

/**
 * What another app shared, kept in memory until the page takes it. Any app on the phone can start a
 * share, so nothing in it is believed: only other apps' `content://` addresses are kept ([T] is one),
 * within fixed limits, and nothing in it chooses what happens next.
 */
internal class ShareEntry<T>(private val pkg: String, private val ownerOf: (String) -> String?) {
  /** An address in the parts Android opens it by. */
  class Address<T>(val uri: T, val scheme: String?, val authority: String?, val name: String?)

  class Share<T>(
    val id: Int,
    val text: String,
    /** There was more text, or more files, than the limits allow. */
    val textCut: Boolean,
    val filesCut: Boolean,
    val files: List<T>,
    /** The names of addresses that were turned down. */
    val refused: List<String>,
  ) {
    internal val opened = HashSet<Int>()
  }

  private var ids = 0
  private var waiting: Share<T>? = null
  private val taken = HashMap<Int, Share<T>>()

  /** Keeps a share for the page, in place of one still waiting. [old]: Android only shows its intent again. */
  @Synchronized fun offer(action: String?, old: Boolean, text: CharSequence?, addresses: List<Address<T>>): Boolean {
    if (!isShare(action) || old) return false
    val (good, bad) = addresses.take(MAX_FILES).partition { allowed(it.scheme, it.authority) }
    waiting = Share(
      ++ids,
      cut(text?.toString().orEmpty(), MAX_TEXT),
      (text?.length ?: 0) > MAX_TEXT,
      addresses.size > MAX_FILES,
      good.map { it.uri },
      bad.map { safeName(it.name) },
    )
    return true
  }

  /**
   * Another app's `content://`, never Tessera's own: a share could otherwise point at Tessera's
   * private files and have the user send them. Android ignores what stands before the last `@`
   * (a user's number), so that is no way around it, and neither are capitals.
   */
  private fun allowed(scheme: String?, authority: String?): Boolean {
    if (scheme != "content") return false
    val name = authority.orEmpty().substringAfterLast('@')
    val low = name.lowercase(Locale.ROOT)
    return name.isNotEmpty() && low != pkg && !low.startsWith("$pkg.") && ownerOf(name) != pkg
  }

  @Synchronized fun isWaiting() = waiting != null

  /** Handed out once, to a page the user can see: behind the lock screen it goes on waiting. */
  @Synchronized fun take(visible: Boolean, locked: Boolean): Share<T>? {
    if (!visible || locked) return null
    val share = waiting ?: return null
    waiting = null
    taken[share.id] = share
    return share
  }

  /** One file of a share the page took, once. */
  @Synchronized fun file(share: Int, index: Int): T? {
    val from = taken[share] ?: return null
    return if (from.opened.add(index)) from.files.getOrNull(index) else null
  }

  @Synchronized fun drop(share: Int) { taken.remove(share) }

  @Synchronized fun clear() { waiting = null; taken.clear() }

  companion object {
    /** As many and as large as the paper clip takes (`MAX_FILES`, `MAX_FILE_BYTES` in lib/images.ts). */
    const val MAX_FILES = 10
    const val MAX_BYTES = 25L shl 20
    const val MAX_TEXT = 200_000
    const val MAX_NAME = 120

    private const val NO_TYPE = "application/octet-stream"
    private val TYPE = Regex("[a-z0-9][a-z0-9!#&^_.+-]{0,63}/[a-z0-9][a-z0-9!#&^_.+-]{0,127}")
    /** Marks that turn the reading direction or the line, and so can disguise a name. */
    private const val TURNS = "\u061C\u200E\u200F\u2028\u2029\u202A\u202B\u202C\u202D\u202E\u2066\u2067\u2068\u2069"

    fun isShare(action: String?) =
      action == "android.intent.action.SEND" || action == "android.intent.action.SEND_MULTIPLE"

    /** The last part of a path, without invisible marks, at most [MAX_NAME] long; empty: no name. */
    fun safeName(name: String?): String {
      val plain = name.orEmpty().substringAfterLast('/').substringAfterLast('\\')
        .filterNot { it.isISOControl() || it in TURNS }.trim()
      if (plain == "." || plain == "..") return ""
      // The ending stays: it says what kind of file this is.
      val end = plain.substringAfterLast('.', "").let { if (it.length in 1..10) ".$it" else "" }
      return if (plain.length <= MAX_NAME) cut(plain, MAX_NAME) else cut(plain, MAX_NAME - end.length) + end
    }

    fun safeType(type: String?): String =
      type?.substringBefore(';')?.trim()?.lowercase(Locale.ROOT)?.takeIf { TYPE.matches(it) } ?: NO_TYPE

    /** At most [max] characters, never half of one that takes two (that would garble the rest). */
    private fun cut(text: String, max: Int): String {
      val short = text.take(max)
      val whole = if (text.length > max && short.last().isHighSurrogate()) short.dropLast(1) else short
      return whole.encodeToByteArray().decodeToString()
    }
  }
}

/** A shared file in pieces, never read past [limit], whatever its app says its size is. */
internal class SharePieces(private val from: InputStream, private val limit: Long = ShareEntry.MAX_BYTES) {
  private var total = 0L

  /** It has more than [limit] bytes. */
  @Volatile
  var tooLarge = false
    private set

  /** The next piece, empty at the end. */
  fun next(): ByteArray {
    // One byte past the limit tells a file that is too large from one that just fits.
    val piece = ByteArray(minOf(PIECE.toLong(), limit + 1 - total).toInt())
    var length = 0
    while (length < piece.size) {
      val got = from.read(piece, length, piece.size - length)
      if (got < 0) break
      length += got
    }
    total += length
    if (total > limit) {
      tooLarge = true
      throw IOException()
    }
    return piece.copyOf(length)
  }

  companion object {
    /** Small enough that ten large files never need much memory at once. */
    const val PIECE = 1 shl 20
  }
}
