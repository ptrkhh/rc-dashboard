package dev.cdash.watch

import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ConcurrentHashMap

// The pure rules of the watch, kept apart so a JVM unit test can pin them.

const val FIRST_DELAY_MS = 5_000L
private const val MAX_DELAY_MS = 300_000L

const val CHANNEL_REPLIES = "replies"
const val CHANNEL_DONE = "done"

/** The wait before the next reconnect: double the last one, at most 5 minutes. */
fun nextDelay(ms: Long): Long = minOf(ms * 2, MAX_DELAY_MS)

/** The JSON of a `data:` line of the event stream; comments and blank lines carry none. */
fun dataOf(line: String): String? =
    if (line.startsWith("data:")) line.removePrefix("data:").trim() else null

fun textFor(kind: String): String? = when (kind) {
    "done" -> "Finished"
    "error" -> "Stopped with an error"
    "ask" -> "Needs your answer"
    "missed" -> "Scheduled run skipped"
    else -> null
}

/** What an answer from `/api/notify` means. */
enum class Outcome { OK, ENDED, RETRY }

/**
 * 200 streams; a redirect (to the relay's sign-in), 401 or 403 means the session on the computer ended; anything
 * else (the relay's "not connected" page is a 5xx) waits for the backoff.
 */
fun outcomeOf(code: Int): Outcome = when (code) {
    200 -> Outcome.OK
    in 300..399, 401, 403 -> Outcome.ENDED
    else -> Outcome.RETRY
}

fun reconnectText(name: String) = "Open $name to reconnect"

/** Two computers can have a session of the same name, and each keeps its own notification. */
fun tagOf(base: String, session: String) = "$base $session"

private val told = ConcurrentHashMap<String, String>()

/**
 * Whether the note is not the one last shown under `tag`: an agent sends recent ones again to every stream that opens.
 * `at` is 0 when unknown.
 */
fun isNew(tag: String, kind: String, at: Long): Boolean = at <= 0 || "$kind $at".let { told.put(tag, it) != it }

/** Android sets importance per channel: only finished turns do not interrupt. */
fun channelFor(kind: String): String = if (kind == "done") CHANNEL_DONE else CHANNEL_REPLIES

/**
 * Calls the server at `base` as its page does, with the cookies the WebView has for it. An [IOException] means that it is
 * not reachable or not signed in now; any other exception, that it refused.
 */
fun call(base: String, path: String, cookie: String?, body: String?): String {
    val c = URL(base + path).openConnection() as HttpURLConnection
    try {
        c.connectTimeout = 10_000
        c.readTimeout = 10_000
        c.instanceFollowRedirects = false
        if (cookie != null) c.setRequestProperty("Cookie", cookie)
        if (body != null) {
            c.doOutput = true
            c.setRequestProperty("Content-Type", "application/json")
            // A linked computer takes changes only from its own page.
            c.setRequestProperty("Origin", base)
            c.outputStream.use { it.write(body.toByteArray()) }
        }
        val code = c.responseCode
        if (code == 401 || code >= 500) throw IOException("the computer answered $code")
        check(code == 200) { "the computer answered $code" }
        return c.inputStream.bufferedReader().readText()
    } finally {
        c.disconnect()
    }
}
