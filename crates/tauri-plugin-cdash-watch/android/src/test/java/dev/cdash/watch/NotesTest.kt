package dev.cdash.watch

import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import kotlin.concurrent.thread
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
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
        assertEquals("Scheduled run skipped", textFor("missed")); assertEquals(CHANNEL_REPLIES, channelFor("missed"))
        assertEquals(CHANNEL_REPLIES, channelFor("ask")); assertEquals(CHANNEL_REPLIES, channelFor("error")); assertEquals(CHANNEL_DONE, channelFor("done"))
    }
    @Test fun tagsKeepComputersApart() {
        val a = "https://aaaaaaaaaa.relay.test"; val b = "https://bbbbbbbbbb.relay.test"
        assertEquals(tagOf(a, "cdash-x"), tagOf(a, "cdash-x"))
        assertNotEquals(tagOf(a, "cdash-x"), tagOf(b, "cdash-x")); assertNotEquals(tagOf(a, "cdash-x"), tagOf(a, "cdash-y"))
    }
    @Test fun registersAsTheComputersOwnPage() {
        System.setProperty("sun.net.http.allowRestrictedHeaders", "true") // the JDK drops Origin; Android does not
        val server = ServerSocket(0, 5, InetAddress.getByName("127.0.0.1"))
        val base = "http://127.0.0.1:${server.localPort}"
        // Answers as a linked computer does (origin_check, account_guard).
        thread(isDaemon = true) {
            while (!server.isClosed) runCatching {
                server.accept().use { c ->
                    val r = c.getInputStream().bufferedReader()
                    val head = generateSequence { r.readLine().ifEmpty { null } }.toList()
                    val post = head[0].startsWith("POST ")
                    val body = if (post) "${r.read().toChar()}${r.read().toChar()}" else "key"
                    val code = if (post && "Origin: $base" !in head) 403
                        else if ("Cookie: sid=1" !in head) 401
                        else if (" /gone " in head[0]) 404 else 200
                    c.getOutputStream().write("HTTP/1.1 $code X\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n$body".toByteArray())
                }
            }
        }
        try {
            assertEquals("key", call(base, "/x", "sid=1", null))
            assertEquals("{}", call(base, "/x", "sid=1", "{}"))
            assertThrows(IOException::class.java) { call(base, "/x", null, "{}") } // signed out: try again later
            assertThrows(IllegalStateException::class.java) { call(base, "/gone", "sid=1", null) } // refused
        } finally {
            server.close()
        }
        assertThrows(IOException::class.java) { call(base, "/x", "sid=1", null) } // off
    }
    @Test fun answersMeanOpenEndedOrTryAgain() {
        assertEquals(Outcome.OK, outcomeOf(200))
        listOf(302, 307, 401, 403).forEach { assertEquals(Outcome.ENDED, outcomeOf(it)) }
        listOf(404, 500, 502, 503).forEach { assertEquals(Outcome.RETRY, outcomeOf(it)) }
        assertEquals("Open Workstation to reconnect", reconnectText("Workstation"))
    }
    @Test fun aNoteThatComesAgainAfterAReconnectIsShownOnce() {
        assertEquals(listOf(true, true, false), listOf(isNew("a", "error", 5), isNew("b", "error", 5), isNew("a", "error", 5)))
        assertEquals(listOf(true, true), listOf(isNew("a", "ask", 5), isNew("a", "ask", 6)))
        assertEquals(listOf(true, true), listOf(isNew("c", "done", 0), isNew("c", "done", 0))) // without a time nothing tells them apart
    }
}
