package dev.tessera.background

import org.junit.Assert.assertEquals
import org.junit.Test

class BookingTest {
  private val asked = mutableListOf<String>()
  private val booking = Booking({ asked += "at $it" }, { asked += "off" })

  @Test fun theCheckIsBookedOnceAndMovesWithTheEndOfTheVisit() {
    repeat(100) { booking.until(31_000L) }
    assertEquals(listOf("at 31000"), asked)
    // A chat began to work while the app was away.
    booking.until(301_000L)
    assertEquals(listOf("at 31000", "at 301000"), asked)
  }

  @Test fun whoComesBackNeedsNoCheckAndWhoLeavesAgainGetsANewOne() {
    booking.back()
    assertEquals(emptyList<String>(), asked)
    booking.until(31_000L)
    booking.back()
    booking.back()
    booking.until(91_000L)
    assertEquals(listOf("at 31000", "off", "at 91000"), asked)
  }
}
