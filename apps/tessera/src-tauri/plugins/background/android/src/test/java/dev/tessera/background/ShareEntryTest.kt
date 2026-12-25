package dev.tessera.background

import java.io.IOException
import java.io.InputStream
import org.junit.Assert.*
import org.junit.Test

class ShareEntryTest {
  private val send = "android.intent.action.SEND"
  private val several = "android.intent.action.SEND_MULTIPLE"
  private val app = "dev.tessera.app"
  /** Whose provider answers for an address, as Android tells it. Android minds capitals. */
  private val owners = mapOf("media" to "com.android.providers.media", "$app.fileprovider" to app, "odd.name" to app)

  private fun entry() = ShareEntry<String>(app) { owners[it] }
  private fun file(authority: String?, scheme: String? = "content", name: String? = "a.png") =
    ShareEntry.Address("$scheme://$authority/$name", scheme, authority, name)
  private fun files(n: Int) = (1..n).map { file("media", name = "$it.png") }
  private fun ShareEntry<String>.taken() = take(visible = true, locked = false)

  @Test fun onlyTheTwoShareActionsAreAccepted() {
    val entry = entry()
    for (other in listOf(null, "", "android.intent.action.VIEW", "android.intent.action.ASSIST", "SEND"))
      assertFalse(entry.offer(other, false, "hello", files(1)))
    assertNull(entry.taken())
    assertTrue(entry.offer(send, false, "hello", emptyList()))
    assertEquals("hello", entry.taken()!!.text)
    assertTrue(entry.offer(several, false, null, files(2)))
    assertEquals(listOf("content://media/1.png", "content://media/2.png"), entry.taken()!!.files)
  }

  @Test fun anIntentAndroidShowsAgainIsNoNewShare() {
    val entry = entry()
    assertFalse(entry.offer(send, true, "from Recents", files(1)))
    assertFalse(entry.isWaiting())
    entry.offer(send, false, "new", emptyList())
    // It doesn't replace one that waits either.
    entry.offer(send, true, "from Recents", emptyList())
    assertEquals("new", entry.taken()!!.text)
  }

  @Test fun aShareIsTakenOnce() {
    val entry = entry()
    entry.offer(send, false, "once", files(1))
    assertTrue(entry.isWaiting())
    assertNotNull(entry.taken())
    assertFalse(entry.isWaiting())
    assertNull(entry.taken())
  }

  @Test fun aNewerShareReplacesOneThatWaits() {
    val entry = entry()
    entry.offer(send, false, "first", files(3))
    entry.offer(send, false, "second", files(1))
    val share = entry.taken()!!
    assertEquals("second", share.text)
    assertEquals(1, share.files.size)
    assertNull(entry.taken())
  }

  @Test fun aNewerShareLeavesTheOneThePageReadsAlone() {
    val entry = entry()
    entry.offer(send, false, null, files(2))
    val first = entry.taken()!!.id
    entry.offer(send, false, null, files(1))
    assertEquals("content://media/1.png", entry.file(first, 0))
    val second = entry.taken()!!.id
    assertNotEquals(first, second)
    assertEquals("content://media/2.png", entry.file(first, 1))
    assertEquals("content://media/1.png", entry.file(second, 0))
  }

  @Test fun lockedOrHiddenItGoesOnWaiting() {
    val entry = entry()
    entry.offer(send, false, "private", files(1))
    assertNull(entry.take(visible = true, locked = true))
    assertNull(entry.take(visible = false, locked = false))
    assertNull(entry.take(visible = false, locked = true))
    assertEquals("private", entry.taken()!!.text)
  }

  @Test fun aFileIsReadOnceAndOnlyFromATakenShare() {
    val entry = entry()
    entry.offer(send, false, null, files(2))
    assertNull(entry.file(1, 0))
    val id = entry.taken()!!.id
    assertEquals("content://media/1.png", entry.file(id, 0))
    assertNull(entry.file(id, 0))
    assertNull(entry.file(id, 2))
    assertNull(entry.file(id, -1))
    assertNull(entry.file(id + 1, 1))
    entry.drop(id)
    assertNull(entry.file(id, 1))
  }

  @Test fun closingTheAppForgetsEverything() {
    val entry = entry()
    entry.offer(send, false, null, files(1))
    val id = entry.taken()!!.id
    entry.offer(send, false, "waits", emptyList())
    entry.clear()
    assertNull(entry.file(id, 0))
    assertNull(entry.taken())
  }

  @Test fun onlyContentAddressesOfOtherApps() {
    val turnedDown = listOf(
      file("media", scheme = "file"), file("", scheme = "file", name = "/data/data/$app/files/a.png"),
      file("media", scheme = "Content"), file("media", scheme = "http"), file("media", scheme = null),
      file(null), file(""), file("0@"),
      // Tessera's own, however it is written.
      file("$app.fileprovider"), file("0@$app.fileprovider"), file("10@$app.fileprovider"),
      file("media@$app.fileprovider"), file("a@b@$app.fileprovider"),
      file("DEV.Tessera.App.FileProvider"), file("0@DEV.TESSERA.APP.FILEPROVIDER"),
      file(app), file("$app.startup"),
      // Tessera's by Android's word, whatever its name.
      file("odd.name"), file("0@odd.name"),
    )
    for (address in turnedDown) {
      val entry = entry()
      entry.offer(send, false, null, listOf(address))
      val share = entry.taken()!!
      assertEquals("${address.uri} must be turned down", emptyList<String>(), share.files)
      assertEquals(listOf(ShareEntry.safeName(address.name)), share.refused)
    }
    // Others are taken, also ones Android won't tell about (it hides most apps from each other).
    for (authority in listOf("media", "0@media", "org.example.files", "dev.tessera.application", "dev.tessera.app@media")) {
      val entry = entry()
      entry.offer(send, false, null, listOf(file(authority)))
      assertEquals(authority, 1, entry.taken()!!.files.size)
    }
  }

  @Test fun theRestOfAShareWithARefusedAddressIsTaken() {
    val entry = entry()
    entry.offer(several, false, "text", listOf(file("media"), file("$app.fileprovider", name = "camera/keys.json"), file("media", name = "b.png")))
    val share = entry.taken()!!
    assertEquals(listOf("content://media/a.png", "content://media/b.png"), share.files)
    assertEquals(listOf("keys.json"), share.refused)
    assertEquals("text", share.text)
  }

  @Test fun tenFilesAtMost() {
    val entry = entry()
    entry.offer(several, false, null, files(10))
    assertFalse(entry.taken()!!.filesCut)
    entry.offer(several, false, null, files(11))
    val share = entry.taken()!!
    assertEquals(10, share.files.size)
    assertTrue(share.filesCut)
  }

  @Test fun longTextIsCutBetweenTwoCharacters() {
    val entry = entry()
    entry.offer(send, false, "a".repeat(200_000), emptyList())
    entry.taken()!!.let { assertEquals(200_000, it.text.length); assertFalse(it.textCut) }
    // The last one allowed is the first half of a pair.
    entry.offer(send, false, "a".repeat(199_999) + "\uD83D\uDE00" + "b", emptyList())
    entry.taken()!!.let { assertEquals("a".repeat(199_999), it.text); assertTrue(it.textCut) }
    // Half a pair on its own would garble all others on the way to the page.
    entry.offer(send, false, "x\uD83Dy \uD83D\uDE00", emptyList())
    assertEquals("x?y \uD83D\uDE00", entry.taken()!!.text)
  }

  @Test fun namesAreTheLastPartOfAPathWithoutHiddenMarks() {
    assertEquals("a.png", ShareEntry.safeName("a.png"))
    assertEquals("c.txt", ShareEntry.safeName("/data/../b/c.txt"))
    assertEquals("c.txt", ShareEntry.safeName("C:\\b\\c.txt"))
    assertEquals("photogpj.exe", ShareEntry.safeName("photo\u202Egpj.exe"))
    assertEquals("ab.png", ShareEntry.safeName(" a\u0000\n\r\u2066\u200Fb\u2028.png\t"))
    assertEquals("Größe 😀.pdf", ShareEntry.safeName("Größe 😀.pdf"))
    for (none in listOf(null, "", " ", ".", "..", "a/", "a/..", "\u202E")) assertEquals("", ShareEntry.safeName(none))
  }

  @Test fun aLongNameKeepsItsEnding() {
    val name = ShareEntry.safeName("n".repeat(300) + ".jpeg")
    assertEquals(120, name.length)
    assertTrue(name.endsWith("n.jpeg"))
    assertEquals(120, ShareEntry.safeName("n".repeat(300)).length)
    assertEquals(120, ShareEntry.safeName("n." + "e".repeat(300)).length)
    // The last place before the ending would hold half of a pair: it stays empty.
    assertEquals("a" + "😀".repeat(57) + ".png", ShareEntry.safeName("a" + "😀".repeat(100) + ".png"))
  }

  @Test fun typesAreCheckedToo() {
    assertEquals("image/png", ShareEntry.safeType("image/png"))
    assertEquals("text/plain", ShareEntry.safeType(" Text/Plain; charset=utf-8"))
    assertEquals("application/vnd.ms-excel", ShareEntry.safeType("application/vnd.ms-excel"))
    for (odd in listOf(null, "", "*/*", "image/*", "png", "a/b/c", "text/html\"><b>", "x/" + "y".repeat(200)))
      assertEquals("application/octet-stream", ShareEntry.safeType(odd))
  }

  /** Gives [size] bytes, a few at a time; more than that when it never ends. */
  private class Source(private val size: Long) : InputStream() {
    var given = 0L
    override fun read(): Int = throw IOException("read in pieces")
    override fun read(to: ByteArray, at: Int, length: Int): Int {
      if (given >= size) return -1
      val n = minOf(length.toLong(), 70_000, size - given).toInt()
      for (i in at until at + n) to[i] = (given++ % 251).toByte()
      return n
    }
  }

  @Test fun aFileComesInPieces() {
    val size = 2L * SharePieces.PIECE + 5
    val pieces = SharePieces(Source(size))
    val got = generateSequence { pieces.next().takeIf { it.isNotEmpty() } }.toList()
    assertEquals(listOf(SharePieces.PIECE, SharePieces.PIECE, 5), got.map { it.size })
    var at = 0L
    for (piece in got) for (byte in piece) assertEquals((at++ % 251).toByte(), byte)
    assertEquals(0, pieces.next().size)
    assertFalse(pieces.tooLarge)
  }

  @Test fun readingStopsAtTheLimitWhateverTheAppSaid() {
    val fits = SharePieces(Source(ShareEntry.MAX_BYTES))
    var sum = 0L
    while (true) { val n = fits.next().size; if (n == 0) break; sum += n }
    assertEquals(25L * 1024 * 1024, sum)

    val endless = Source(Long.MAX_VALUE)
    val pieces = SharePieces(endless)
    assertThrows(IOException::class.java) { while (true) pieces.next() }
    assertTrue(pieces.tooLarge)
    assertEquals(ShareEntry.MAX_BYTES + 1, endless.given)
  }

  @Test fun aFailureIsNotCalledTooLarge() {
    val pieces = SharePieces(object : InputStream() {
      override fun read(): Int = throw IOException("gone")
      override fun read(to: ByteArray, at: Int, length: Int): Int = throw IOException("gone")
    })
    assertThrows(IOException::class.java) { pieces.next() }
    assertFalse(pieces.tooLarge)
  }
}
