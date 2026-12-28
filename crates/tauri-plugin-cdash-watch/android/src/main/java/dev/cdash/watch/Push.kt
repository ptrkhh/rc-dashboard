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
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ConcurrentHashMap

private const val TAG = "cdash-push"

/**
 * Notes through Google Play services: each server's agent sends them as Web Push, encrypted for this app, so nothing
 * has to run here. One registration per server, named by its base: this device's agent, or a computer's origin.
 */
class Push : PushService() {
    override fun onNewEndpoint(endpoint: PushEndpoint, instance: String) {
        val app = applicationContext
        val name = nameOf(app, instance) ?: return // switched off meanwhile
        background(app, instance) {
            val keys = endpoint.pubKeySet ?: throw IOException("no keys")
            val sub = JSONObject().put("endpoint", endpoint.url)
                .put("keys", JSONObject().put("p256dh", keys.pubKey).put("auth", keys.auth))
            http("$instance/api/push/subscribe", sub)
            if (nameOf(app, instance) == null) return@background
            names(app).edit().putString(instance, name).apply()
            asked.remove(instance)
            failed = false
            app.stopService(Intent(app, WatchService::class.java))
        }
    }

    override fun onMessage(message: PushMessage, instance: String) {
        val name = nameOf(this, instance) ?: return
        if (message.decrypted) postNote(String(message.content), instance, name)
    }

    override fun onRegistrationFailed(reason: FailedReason, instance: String) = fall(applicationContext, instance, reason.name)

    override fun onUnregistered(instance: String) = names(this).edit().remove(instance).apply()

    companion object {
        /** What the servers being registered are called, until their agents have the address. */
        private val asked: MutableMap<String, String> = ConcurrentHashMap()

        /** Whether the last registration failed, so that the background service may be needed. */
        @Volatile var failed = false
            private set

        /** The registered servers: base to name. */
        private fun names(context: Context) = context.getSharedPreferences("cdash-push", Context.MODE_PRIVATE)

        private fun nameOf(context: Context, base: String) = asked[base] ?: names(context).getString(base, null)

        /** Whether this phone has Google Play services. */
        fun available(context: Context) = context.packageName in UnifiedPush.getDistributors(context)

        /** Asks Google for an address for the notes of `base`, which [onNewEndpoint] gives to its agent. */
        fun start(context: Context, base: String, name: String?) {
            asked[base] = name ?: THIS_DEVICE
            background(context, base) {
                val key = JSONObject(http("$base/api/push/key")).getString("key")
                if (base !in asked) return@background // switched off meanwhile
                UnifiedPush.saveDistributor(context, context.packageName)
                UnifiedPush.register(context, base, vapid = key)
            }
        }

        /** Only the servers in `servers` (base to name) may still send notes. */
        fun keep(context: Context, servers: Map<String, String>) {
            for (base in names(context).all.keys + asked.keys) {
                val name = servers[base]
                if (name == null) forget(context, base)
                else if (names(context).contains(base)) names(context).edit().putString(base, name).apply()
            }
        }

        /** Google drops the address, and the agent drops one that answers "gone". */
        private fun forget(context: Context, base: String) {
            asked.remove(base)
            names(context).edit().remove(base).apply()
            UnifiedPush.unregister(context, base)
        }

        /** The background service takes over, unless an earlier registration of `base` still works. */
        private fun fall(context: Context, base: String, why: String) {
            Log.w(TAG, "$base: $why")
            if (base !in asked || names(context).contains(base)) return
            failed = true
            // Refused when the app has left the screen meanwhile; its next page load tries again.
            runCatching { ContextCompat.startForegroundService(context, Intent(context, WatchService::class.java)) }
        }

        private fun background(context: Context, base: String, work: () -> Unit) {
            Thread({
                try {
                    work()
                } catch (e: Exception) {
                    fall(context, base, e.toString())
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
                if (c.responseCode != 200) throw IOException("the computer answered ${c.responseCode}")
                return c.inputStream.bufferedReader().readText()
            } finally {
                c.disconnect()
            }
        }
    }
}
