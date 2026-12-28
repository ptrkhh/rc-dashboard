package dev.cdash.watch

import android.content.Context
import android.content.Intent
import android.util.Log
import android.webkit.CookieManager
import androidx.core.content.ContextCompat
import org.json.JSONObject
import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.PushService
import org.unifiedpush.android.connector.UnifiedPush
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage
import java.net.HttpURLConnection
import java.net.URL

private const val TAG = "cdash-push"

/**
 * Notes through Google Play services: each computer sends them as Web Push, encrypted for this app, so nothing has
 * to run here. One registration per server, named by its base; [NAMES] keeps what each is called.
 *
 * PROOF: this first version shows on each note that it came as a push and how old it was, and what failed otherwise.
 */
class Push : PushService() {
    override fun onNewEndpoint(endpoint: PushEndpoint, instance: String) {
        val keys = endpoint.pubKeySet ?: return fall(this, "no keys")
        background(this) {
            val sub = JSONObject().put("endpoint", endpoint.url)
                .put("keys", JSONObject().put("p256dh", keys.pubKey).put("auth", keys.auth))
            http("$instance/api/push/subscribe", sub)
            failed = null
            stopService(Intent(this, WatchService::class.java))
        }
    }

    override fun onMessage(message: PushMessage, instance: String) {
        if (!message.decrypted) return
        val name = names(this).getString(instance, null) ?: return
        val json = String(message.content)
        val age = System.currentTimeMillis() / 1000 - (runCatching { JSONObject(json).getLong("t") }.getOrNull() ?: return)
        postNote(json, "$name · push, $age s")
    }

    override fun onRegistrationFailed(reason: FailedReason, instance: String) = fall(this, reason.name)

    override fun onUnregistered(instance: String) = names(this).edit().remove(instance).apply()

    companion object {
        private const val NAMES = "cdash-push"

        /** Why the last registration failed; the background service runs instead. */
        @Volatile var failed: String? = null

        private fun names(context: Context) = context.getSharedPreferences(NAMES, Context.MODE_PRIVATE)

        /** Whether this phone has Google Play services. */
        fun available(context: Context) = context.packageName in UnifiedPush.getDistributors(context)

        /** Asks Google for an address for `base`'s notes, which [onNewEndpoint] gives to `base`. */
        fun start(context: Context, base: String, name: String?) = background(context) {
            val key = JSONObject(http("$base/api/push/key")).getString("key")
            names(context).edit().putString(base, name ?: THIS_DEVICE).apply()
            UnifiedPush.saveDistributor(context, context.packageName)
            UnifiedPush.register(context, base, vapid = key)
        }

        /** Google forgets every address, and a computer drops one that answers "gone". */
        fun stop(context: Context) {
            names(context).all.keys.forEach { UnifiedPush.unregister(context, it) }
            names(context).edit().clear().apply()
        }

        private fun fall(context: Context, why: String) {
            Log.w(TAG, why)
            failed = why
            // Refused when the app has left the screen meanwhile; its next page load tries again.
            runCatching { ContextCompat.startForegroundService(context, Intent(context, WatchService::class.java)) }
        }

        private fun background(context: Context, work: () -> Unit) {
            Thread({
                try {
                    work()
                } catch (e: Exception) {
                    fall(context.applicationContext, e.message ?: e.toString())
                }
            }, TAG).start()
        }

        /** Calls the agent as its page does: with the cookies the WebView has for it. */
        private fun http(url: String, body: JSONObject? = null): String {
            val c = URL(url).openConnection() as HttpURLConnection
            try {
                c.connectTimeout = 10_000
                c.readTimeout = 10_000
                c.instanceFollowRedirects = false
                CookieManager.getInstance().getCookie(url)?.let { c.setRequestProperty("Cookie", it) }
                if (body != null) {
                    c.doOutput = true
                    c.setRequestProperty("Content-Type", "application/json")
                    c.outputStream.use { it.write(body.toString().toByteArray()) }
                }
                if (c.responseCode != 200) throw java.io.IOException("the computer answered ${c.responseCode}")
                return c.inputStream.bufferedReader().readText()
            } finally {
                c.disconnect()
            }
        }
    }
}
