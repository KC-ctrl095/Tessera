package dev.tessera.background

import org.junit.Assert.*
import org.junit.Test

class ConnectionCostTest {
  private var metered: Boolean? = false
  private var looks = 0
  private var listening = 0
  private val heard = mutableListOf<String>()
  private val cost = ConnectionCost({ looks++; metered }, { on -> listening += if (on) 1 else -1 })

  @Test fun thePageHearsWhatIsNewToItNotEveryWordOfAndroids() {
    cost.shown(true)
    assertEquals("no page asked yet", 0, looks + listening)
    cost.ask { heard.add(it) }
    assertEquals(1, listening)
    repeat(100) { cost.changed() }
    metered = true
    repeat(100) { cost.changed() }
    metered = null
    repeat(100) { cost.changed() }
    assertEquals(listOf("false", "true", "unknown"), heard)
  }

  @Test fun nobodyListensWhileNobodySeesThePage() {
    cost.shown(true)
    cost.ask { heard.add(it) }
    cost.shown(false)
    assertEquals(0, listening)
    metered = true
    looks = 0
    repeat(100) { cost.changed() } // what was still under way
    assertEquals(0, looks)
    assertEquals(listOf("false"), heard)
    // Back again it hears at once what it missed, and only that.
    cost.shown(true)
    assertEquals(listOf("false", "true"), heard)
    assertEquals(1, listening)
    cost.shown(false)
    cost.shown(true)
    assertEquals(2, heard.size)
  }

  @Test fun aPageLoadedAnewIsTold() {
    cost.shown(true)
    cost.ask { heard.add(it) }
    cost.ask { heard.add("again $it") }
    assertEquals(listOf("false", "again false"), heard)
    assertEquals(1, listening)
  }

  @Test fun aPageThatAsksWhileTheAppIsAwayHearsWhenItIsBack() {
    cost.ask { heard.add(it) }
    assertEquals(0, listening + looks)
    cost.shown(true)
    assertEquals(listOf("false"), heard)
    assertEquals(1, listening)
  }
}
