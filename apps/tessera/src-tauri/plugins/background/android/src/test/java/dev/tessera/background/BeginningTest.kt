package dev.tessera.background

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class BeginningTest {
  @Test fun one_that_runs_can_be_stopped() {
    val service = Beginning()
    assertTrue(service.callOff())
    service.asked()
    assertTrue(service.begun())
    assertTrue(service.callOff())
  }

  @Test fun called_off_before_it_began_it_begins_and_ends_itself() {
    val service = Beginning()
    service.asked()
    assertFalse(service.callOff())
    assertFalse(service.callOff())
    assertFalse(service.begun())
    // From then on it is like any other.
    assertTrue(service.callOff())
  }

  @Test fun asked_for_again_it_stays() {
    val service = Beginning()
    service.asked()
    assertFalse(service.callOff())
    service.asked()
    assertTrue(service.begun())
  }

  @Test fun a_refused_one_holds_nothing_up() {
    val service = Beginning()
    service.asked()
    service.refused()
    assertTrue(service.callOff())
  }
}
