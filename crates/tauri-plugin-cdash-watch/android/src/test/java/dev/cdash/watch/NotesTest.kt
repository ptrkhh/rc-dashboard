package dev.cdash.watch

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Test

class NotesTest {
    @Test fun backoffDoublesToFiveMinutes() {
        assertEquals(5_000L, FIRST_DELAY_MS); assertEquals(10_000L, nextDelay(5_000)); assertEquals(300_000L, nextDelay(200_000))
    }
    @Test fun onlyDataLinesCarryNotes() {
        assertEquals("{\"s\":\"cdash-a\"}", dataOf("data: {\"s\":\"cdash-a\"}")); assertNull(dataOf(": keep")); assertNull(dataOf(""))
    }
    @Test fun textsAndChannels() {
        assertEquals("Finished", textFor("done")); assertEquals("Stopped with an error", textFor("error"))
        assertEquals("Needs your answer", textFor("ask")); assertNull(textFor("later"))
        assertEquals(CHANNEL_REPLIES, channelFor("ask")); assertEquals(CHANNEL_REPLIES, channelFor("error")); assertEquals(CHANNEL_DONE, channelFor("done"))
    }
    @Test fun tagsKeepComputersApart() {
        val a = "https://aaaaaaaaaa.relay.test"; val b = "https://bbbbbbbbbb.relay.test"
        assertEquals(tagOf(a, "cdash-x"), tagOf(a, "cdash-x"))
        assertNotEquals(tagOf(a, "cdash-x"), tagOf(b, "cdash-x")); assertNotEquals(tagOf(a, "cdash-x"), tagOf(a, "cdash-y"))
    }
    @Test fun answersMeanOpenEndedOrTryAgain() {
        assertEquals(Outcome.OK, outcomeOf(200))
        listOf(302, 307, 401, 403).forEach { assertEquals(Outcome.ENDED, outcomeOf(it)) }
        listOf(404, 500, 502, 503).forEach { assertEquals(Outcome.RETRY, outcomeOf(it)) }
        assertEquals("Open Workstation to reconnect", reconnectText("Workstation"))
    }
}
