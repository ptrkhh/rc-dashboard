package dev.cdash.watch

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat
import org.json.JSONObject

// What the background service and a push both show.

const val THIS_DEVICE = "This device"

/** Posts the note in `json` (Note::payload in the agent), which came from the computer `from`. */
fun Context.postNote(json: String, from: String) {
    val o = runCatching { JSONObject(json) }.getOrNull() ?: return
    val s = o.optString("s")
    val p = o.optString("p", s)
    val k = o.optString("k")
    val text = textFor(k) ?: return
    if (s.isEmpty()) return
    showNote(s, channelFor(k), p, text, from) {
        putExtra(EXTRA_CHAT, s)
        putExtra(EXTRA_TITLE, p)
    }
}

/** Posts a notification under `tag` (one per tag); a tap opens the app with `extras`. */
fun Context.showNote(tag: String, channel: String, title: String, text: String, from: String, extras: Intent.() -> Unit) {
    channels()
    val open = packageManager.getLaunchIntentForPackage(packageName)?.apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        extras()
    }
    val note = NotificationCompat.Builder(this, channel)
        .setSmallIcon(applicationInfo.icon)
        .setContentTitle(title)
        .setContentText(text)
        .setSubText(from)
        .setAutoCancel(true)
    if (open != null) {
        // One request code per tag: intents differing only in extras would otherwise share one PendingIntent.
        note.setContentIntent(
            PendingIntent.getActivity(
                this, tag.hashCode(), open, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
            )
        )
    }
    getSystemService(NotificationManager::class.java).notify(tag, NOTE_ID, note.build())
}

fun Context.channels() {
    if (Build.VERSION.SDK_INT < 26) return
    getSystemService(NotificationManager::class.java).createNotificationChannels(
        listOf(
            NotificationChannel(CHANNEL_BACKGROUND, "Background", NotificationManager.IMPORTANCE_MIN),
            NotificationChannel(CHANNEL_REPLIES, "Replies", NotificationManager.IMPORTANCE_HIGH),
            NotificationChannel(CHANNEL_DONE, "Finished turns", NotificationManager.IMPORTANCE_DEFAULT),
        )
    )
}
