package dev.tessera.background

/** What is so while the app stays in touch in the background. Its notification says this and nothing else. */
internal data class Keeping(val always: Boolean = false, val offline: Boolean = false, val unsent: Int = 0, val saving: Boolean = false, val signingIn: Boolean = false, val updating: Boolean = false) {
  fun title(): String = when {
    unsent > 0 -> notSent(unsent)
    // The new version doesn't come from the server.
    offline && !updating -> "Can't reach your server"
    signingIn -> "Signing in to ChatGPT"
    updating -> "Updating Tessera"
    saving -> "Saving to Downloads"
    else -> "Tessera is connected"
  }

  /** Short: a phone cuts this line after 36 to 43 letters. */
  fun text(): String = when {
    unsent == 1 -> "Goes out by itself once connected"
    unsent > 1 -> "They go out once connected"
    offline && !updating -> "Trying again for a few minutes"
    signingIn -> "Finish it in the browser"
    updating || saving -> "Goes on while you do other things"
    always -> "Staying connected in the background"
    else -> "Until the current work is done"
  }

  /** What stays behind when the phone may try no longer, for the person to know: title and text. */
  fun left(): Pair<String, String>? = when {
    unsent > 0 -> notSent(unsent) to if (unsent == 1) "Open Tessera to send it" else "Open Tessera to send them"
    updating -> "Tessera isn't updated yet" to "Open Tessera to try again"
    saving -> "Not saved to Downloads yet" to "Open Tessera to go on with it"
    else -> null
  }

  private fun notSent(count: Int): String = if (count == 1) "Message not sent yet" else "$count messages not sent yet"
}
