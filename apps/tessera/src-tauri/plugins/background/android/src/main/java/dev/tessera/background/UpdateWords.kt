package dev.tessera.background

import android.content.pm.PackageInstaller

/** What Android's installer says when it doesn't install, in words for the person. */
internal object UpdateWords {
  fun failed(status: Int, message: String?): String = when (status) {
    PackageInstaller.STATUS_FAILURE_ABORTED ->
      // Google's own check of apps gives up under the same number.
      if (message.orEmpty().contains("VERIFICATION")) "This phone's app check stopped the update."
      else "The update was cancelled. Tessera is as it was."
    PackageInstaller.STATUS_FAILURE_BLOCKED -> "This phone doesn't allow installing the update. Ask whoever looks after it."
    PackageInstaller.STATUS_FAILURE_CONFLICT ->
      "Android can't put the new version over this app. Remove this app, install the new one from the release page and pair it again. Your chats are on your server."
    PackageInstaller.STATUS_FAILURE_STORAGE -> "There isn't enough room on this phone for the update."
    PackageInstaller.STATUS_FAILURE_INCOMPATIBLE -> "The new version doesn't run on this phone."
    PackageInstaller.STATUS_FAILURE_INVALID -> "Android didn't accept the new version's package."
    else -> refused(message)
  }

  fun refused(message: String?): String =
    if (message.isNullOrBlank()) "Android couldn't install the update." else "Android couldn't install the update (${message.take(120)})."
}
