package dev.cdash.watch

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.webkit.CookieManager
import androidx.core.app.NotificationCompat
import java.net.HttpURLConnection
import java.net.URL

/** The service's own notification uses id 1 with no tag; each note uses id 1 tagged with its session. */
const val NOTE_ID = 1
/** The tag of "Open <name> to reconnect". */
private const val RECONNECT = "reconnect"
const val CHANNEL_BACKGROUND = "background"

/**
 * Holds `<base>/api/notify` open and posts each note. The base is this device's
 * agent, or the computer being viewed when there is a name. Started by the
 * switch, never at boot; Android restarts it (START_STICKY) with a null intent,
 * so the base and name also live in the preferences.
 */
class WatchService : Service() {
    @Volatile private var reader: Thread? = null
    @Volatile private var conn: HttpURLConnection? = null
    private var base: String? = null
    private var name: String? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        channels()
        val own = NotificationCompat.Builder(this, CHANNEL_BACKGROUND)
            .setSmallIcon(applicationInfo.icon)
            .setContentText("Watching for replies" + (Push.failed?.let { " (push failed: $it)" } ?: ""))
            .setOngoing(true)
            .build()
        try {
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(NOTE_ID, own, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
            } else {
                startForeground(NOTE_ID, own)
            }
        } catch (_: IllegalStateException) {
            // ForegroundServiceStartNotAllowedException (31+): a sticky restart in the
            // background without the battery exemption. Give up until the app starts it again.
            stopSelf()
            return START_NOT_STICKY
        }
        val prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val next = intent?.getStringExtra(PREF_BASE) ?: prefs.getString(PREF_BASE, null)
        // The plugin writes both before it starts the service, so a missing extra is a missing name.
        val nextName = intent?.getStringExtra(PREF_NAME) ?: prefs.getString(PREF_NAME, null)
        if (next == null) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (next != base || nextName != name || reader == null) {
            halt()
            base = next
            name = nextName
            // Assigned before it runs: `watch` loops only while it is the current reader.
            Thread({ watch(next, nextName) }, "cdash-watch").also { reader = it }.start()
        }
        return START_STICKY
    }

    override fun onDestroy() {
        halt()
        super.onDestroy()
    }

    // ponytail: no wake lock; incoming data wakes the phone — add a partial wake lock if notes arrive late with the screen off.
    private fun watch(base: String, name: String?) {
        val me = Thread.currentThread()
        var delay = FIRST_DELAY_MS
        // Answered 200 since this watch began; before that, "ended" is the sign-in that opening the computer starts.
        var live = false
        while (reader === me) {
            var c: HttpURLConnection? = null
            try {
                c = URL("$base/api/notify").openConnection() as HttpURLConnection
                conn = c
                if (reader !== me) break // halted while connecting; finally disconnects
                c.connectTimeout = 10_000
                c.readTimeout = 60_000 // the agent sends a comment every 25 s
                // A redirect is an answer here, and following one would carry the cookies to another host.
                c.instanceFollowRedirects = false
                if (name != null) CookieManager.getInstance().getCookie(base)?.let { c.setRequestProperty("Cookie", it) }
                when (outcomeOf(c.responseCode)) {
                    Outcome.OK -> {
                        delay = FIRST_DELAY_MS
                        live = true
                        c.inputStream.bufferedReader().useLines { lines ->
                            lines.takeWhile { reader === me }.forEach { line -> dataOf(line)?.let { postNote(it, name ?: THIS_DEVICE) } }
                        }
                    }
                    Outcome.ENDED -> if (live && name != null) {
                        live = false
                        showNote(RECONNECT, CHANNEL_REPLIES, "Session ended", reconnectText(name), name) { putExtra(EXTRA_RECONNECT, true) }
                    }
                    Outcome.RETRY -> {}
                }
            } catch (_: Exception) {
            } finally {
                c?.disconnect()
            }
            try {
                Thread.sleep(delay)
            } catch (_: InterruptedException) {
                return
            }
            delay = nextDelay(delay)
        }
    }

    /** Stops the reader: a blocked read ends when its connection closes, a sleep on the interrupt. */
    private fun halt() {
        val t = reader ?: return
        reader = null
        t.interrupt()
        runCatching { conn?.disconnect() }
    }
}
