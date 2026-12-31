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

/** Posts the note in `json` (Note::payload in the agent), which the server at `base`, called `name`, sent. */
fun Context.postNote(json: String, base: String, name: String) {
    val o = runCatching { JSONObject(json) }.getOrNull() ?: return
    val s = o.optString("s")
    val p = o.optString("p", s)
    val k = o.optString("k")
    val text = textFor(k) ?: return
    val at = o.optLong("t")
    if (s.isEmpty() || !isNew(tagOf(base, s), k, at)) return
    showNote(tagOf(base, s), channelFor(k), p, text, name, at) {
        putExtra(EXTRA_BASE, base)
        putExtra(EXTRA_CHAT, s)
        putExtra(EXTRA_TITLE, p)
    }
}

/**
 * Posts a notification under `tag` (one per tag) from the computer called `name`; a tap opens the app with `extras`.
 * `at` is when it happened, in Unix seconds, if known: a push can arrive much later.
 */
fun Context.showNote(tag: String, channel: String, title: String, text: String, name: String, at: Long = 0, extras: Intent.() -> Unit) {
    channels()
    val open = packageManager.getLaunchIntentForPackage(packageName)?.apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        extras()
    }
    val note = NotificationCompat.Builder(this, channel)
        .setSmallIcon(applicationInfo.icon)
        .setContentTitle(title)
        .setContentText(text)
        .setSubText(name)
        .setWhen(if (at > 0) at * 1000 else System.currentTimeMillis())
        .setShowWhen(true)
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
