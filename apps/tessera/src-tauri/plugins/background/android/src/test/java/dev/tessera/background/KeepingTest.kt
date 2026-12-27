package dev.tessera.background

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class KeepingTest {
  @Test fun it_only_says_connected_when_it_is() {
    assertEquals("Tessera is connected", Keeping().title())
    assertEquals("Can't reach your server", Keeping(offline = true).title())
    for (away in listOf(Keeping(offline = true), Keeping(offline = true, unsent = 1), Keeping(always = true, offline = true))) {
      assertFalse(away.toString(), Regex("(is|Staying) connected").containsMatchIn("${away.title()} ${away.text()}"))
    }
  }

  @Test fun a_message_that_waits_comes_first() {
    val one = Keeping(offline = true, unsent = 1)
    assertEquals("Message not sent yet", one.title())
    assertEquals("Goes out by itself once connected", one.text())
    assertEquals("3 messages not sent yet", Keeping(unsent = 3).title())
    assertEquals("They go out once connected", Keeping(unsent = 3).text())
  }

  @Test fun a_file_being_saved_is_said_unless_its_server_is_away() {
    val saves = Keeping(saving = true)
    assertEquals("Saving to Downloads", saves.title())
    assertEquals("Goes on while you do other things", saves.text())
    assertEquals("Can't reach your server", saves.copy(offline = true).title())
  }

  @Test fun a_sign_in_says_where_it_goes_on() {
    val signs = Keeping(signingIn = true, saving = true)
    assertEquals("Signing in to ChatGPT", signs.title())
    assertEquals("Finish it in the browser", signs.text())
    assertEquals("Can't reach your server", signs.copy(offline = true).title())
  }

  @Test fun an_update_is_said_and_needs_no_server() {
    val updates = Keeping(offline = true, updating = true)
    assertEquals("Updating Tessera", updates.title())
    assertEquals("Goes on while you do other things", updates.text())
    assertEquals("Tessera isn't updated yet" to "Open Tessera to try again", updates.left())
    assertEquals("Message not sent yet", updates.copy(unsent = 1).title())
  }

  @Test fun what_was_not_finished_is_left_behind_in_words() {
    assertEquals(null, Keeping(offline = true).left())
    assertEquals("Message not sent yet" to "Open Tessera to send it", Keeping(offline = true, unsent = 1, saving = true).left())
    assertEquals("2 messages not sent yet" to "Open Tessera to send them", Keeping(unsent = 2).left())
    assertEquals("Not saved to Downloads yet" to "Open Tessera to go on with it", Keeping(offline = true, saving = true).left())
  }

  @Test fun nothing_is_cut_off_on_a_narrow_phone() {
    for (always in listOf(false, true)) for (offline in listOf(false, true)) for (unsent in listOf(0, 1, 12)) for (saving in listOf(false, true)) for (signs in listOf(false, true)) for (updating in listOf(false, true)) {
      val keeping = Keeping(always, offline, unsent, saving, signs, updating)
      val lines = listOf(keeping.title(), keeping.text()) + (keeping.left()?.toList() ?: emptyList())
      assertTrue(keeping.toString(), lines.all { it.length <= 36 })
    }
  }
}
