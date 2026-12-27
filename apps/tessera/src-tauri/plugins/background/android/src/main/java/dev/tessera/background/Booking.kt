package dev.tessera.background

/** The check at the end of a visit, booked with Android the moment the app is left. An app whose
 *  place others took is frozen within seconds, or taken away: then no clock of its own runs, and
 *  what happened since would wait for the next check a quarter of an hour later. */
internal class Booking(private val book: (Long) -> Unit, private val callOff: () -> Unit) {
  private var at: Long? = null

  fun until(deadline: Long) {
    if (at == deadline) return
    at = deadline
    book(deadline)
  }

  /** Back on screen: its own connection brings everything. */
  fun back() {
    if (at != null) callOff()
    at = null
  }
}
