package dev.tessera.background

import android.content.pm.PackageInstaller
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class UpdateWordsTest {
  @Test fun every_answer_of_the_installer_has_words() {
    for (status in 1..12) {
      val said = UpdateWords.failed(status, "INSTALL_FAILED_X")
      assertTrue(said, said.endsWith(".") && said.length > 20)
    }
    assertEquals("Android couldn't install the update.", UpdateWords.failed(PackageInstaller.STATUS_FAILURE, null))
  }

  @Test fun a_no_is_told_from_a_check_that_failed() {
    val no = PackageInstaller.STATUS_FAILURE_ABORTED
    assertEquals("The update was cancelled. Tessera is as it was.", UpdateWords.failed(no, "User rejected permissions"))
    assertTrue(UpdateWords.failed(no, "INSTALL_FAILED_VERIFICATION_FAILURE").contains("app check"))
  }

  @Test fun another_key_comes_with_the_way_out() {
    assertTrue(UpdateWords.failed(PackageInstaller.STATUS_FAILURE_CONFLICT, null).contains("release page"))
  }
}
