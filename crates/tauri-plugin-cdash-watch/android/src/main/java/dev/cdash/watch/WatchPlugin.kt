package dev.cdash.watch

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import android.webkit.CookieManager
import android.webkit.WebView
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import app.tauri.PermissionState
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

const val PREFS = "cdash-watch"
const val PREF_BASE = "base"
const val PREF_NAME = "name"
private const val PREF_HOME = "home"
const val EXTRA_RECONNECT = "cdash_reconnect"
const val EXTRA_CHAT = "cdash_chat"
const val EXTRA_TITLE = "cdash_title"
/** The base of the server the note came from. */
const val EXTRA_BASE = "cdash_base"
private const val NOTIFICATIONS = "notifications"

@InvokeArg
class StartArgs {
    lateinit var base: String
    /** The computer's name; none for this device's agent. */
    var name: String? = null
    /** The app's own page. */
    var home: String? = null
}

@InvokeArg
class ClearArgs {
    lateinit var base: String
    lateinit var session: String
}

@InvokeArg
class BarsArgs {
    var dark: Boolean = false
}

/** The chat a notification tap asks for: its session, title and server. */
class Tap(val session: String, val title: String, val base: String?)

/** A relaunch from Recents repeats an old tap, so it asks for none. */
fun openOf(intent: Intent?): Tap? {
    if (intent == null || intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return null
    val s = intent.getStringExtra(EXTRA_CHAT) ?: return null
    return Tap(s, intent.getStringExtra(EXTRA_TITLE) ?: s, intent.getStringExtra(EXTRA_BASE))
}

@TauriPlugin(permissions = [Permission(strings = [Manifest.permission.POST_NOTIFICATIONS], alias = NOTIFICATIONS)])
class WatchPlugin(private val activity: Activity) : Plugin(activity) {
    private var webView: WebView? = null
    private var pending: Tap? = null

    private fun prefs() = activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    override fun load(webView: WebView) {
        super.load(webView)
        this.webView = webView
        synchronized(this) { pending = openOf(activity.intent) }
        // Until the page reports its own theme, the phone's is the best guess.
        val night = activity.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
        activity.runOnUiThread { paintBars(night) }
    }

    /**
     * The page draws behind the system bars, so they take the page's theme, not the phone's: no scrim over the
     * navigation buttons, icons that contrast with the page, and the page's canvas colour wherever the WebView
     * has not painted (first frame, overscroll). The colours are style.css's --bg.
     */
    @Suppress("DEPRECATION")
    private fun paintBars(dark: Boolean) {
        val window = activity.window
        val canvas = Color.parseColor(if (dark) "#1a1917" else "#f2f0e9")
        // No-ops from Android 15, where the bars are always transparent.
        window.statusBarColor = Color.TRANSPARENT
        window.navigationBarColor = Color.TRANSPARENT
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isStatusBarContrastEnforced = false
            window.isNavigationBarContrastEnforced = false
        }
        window.decorView.setBackgroundColor(canvas)
        webView?.setBackgroundColor(canvas)
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = !dark
            isAppearanceLightNavigationBars = !dark
        }
    }

    @Command
    fun bars(invoke: Invoke) {
        val dark = invoke.parseArgs(BarsArgs::class.java).dark
        activity.runOnUiThread { paintBars(dark) }
        invoke.resolve()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        // "Open <name> to reconnect": the app's own page opens the computer being viewed again, signing in on the way.
        // A launch by the tap loads that page anyway.
        if (intent.getBooleanExtra(EXTRA_RECONNECT, false)) {
            val home = prefs().getString(PREF_HOME, null) ?: return
            activity.runOnUiThread { webView?.loadUrl(home) }
            return
        }
        val tap = openOf(intent) ?: return
        synchronized(this) { pending = tap }
        // The page asks for it, as every page does when it loads; the app opens the right computer first if it is another's.
        activity.runOnUiThread {
            webView?.evaluateJavascript(
                "window.__TAURI__?.core?.invoke('notify_take_open')?.then(o => o && window.cdashOpenChat?.(o.s, o.p)).catch(() => {})", null
            )
        }
    }

    @Command
    fun start(invoke: Invoke) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            getPermissionState(NOTIFICATIONS) != PermissionState.GRANTED
        ) {
            requestPermissionForAlias(NOTIFICATIONS, invoke, "permissionAnswered")
        } else {
            granted(invoke)
        }
    }

    /** A push needs nothing more. The background service, for when there is none, does. */
    private fun granted(invoke: Invoke) = if (Push.available(activity) && !Push.failed) begin(invoke) else askBattery(invoke)

    @PermissionCallback
    private fun permissionAnswered(invoke: Invoke) {
        if (getPermissionState(NOTIFICATIONS) == PermissionState.GRANTED) granted(invoke)
        else invoke.reject("notifications are blocked for this app")
    }

    /** Without the exemption Android drops the connection in Doze; ask once per start, then go on either way. */
    private fun askBattery(invoke: Invoke) {
        val power = activity.getSystemService(Context.POWER_SERVICE) as PowerManager
        if (power.isIgnoringBatteryOptimizations(activity.packageName)) return begin(invoke)
        activity.runOnUiThread {
            AlertDialog.Builder(activity)
                .setTitle("Keep watching while the phone sleeps")
                .setMessage("Without this, Android cuts the connection when the phone sleeps and notifications stop.")
                .setPositiveButton("Continue") { _, _ ->
                    runCatching {
                        activity.startActivity(
                            Intent(
                                Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                                Uri.parse("package:${activity.packageName}")
                            )
                        )
                    }
                }
                .setOnDismissListener { begin(invoke) }
                .show()
        }
    }

    private fun begin(invoke: Invoke) {
        val args = invoke.parseArgs(StartArgs::class.java)
        try {
            // A null name removes the key: this device's agent.
            prefs().edit().putString(PREF_BASE, args.base).putString(PREF_NAME, args.name).putString(PREF_HOME, args.home).apply()
            if (Push.available(activity)) Push.start(activity.applicationContext, args.base, args.name)
            else ContextCompat.startForegroundService(
                activity, Intent(activity, WatchService::class.java).putExtra(PREF_BASE, args.base).putExtra(PREF_NAME, args.name)
            )
            invoke.resolve()
        } catch (e: Exception) {
            invoke.reject(e.message ?: e.toString())
        }
    }

    /** Another server is being viewed: point a running watch at it, with no dialogs. */
    @Command
    fun retarget(invoke: Invoke) {
        // With a push the page does it, once it is signed in.
        if (prefs().getString(PREF_BASE, null) == null || Push.available(activity)) invoke.resolve() else begin(invoke)
    }

    /**
     * The service reads a computer's cookies from the WebView's store, which keeps them in memory for a while.
     * Written out when the app leaves the screen, they are there for the service after Android restarts it.
     */
    @Suppress("OVERRIDE_DEPRECATION") // the replacement takes an AppCompatActivity, a library this plugin does not link
    override fun onStop() {
        CookieManager.getInstance().flush()
    }

    @Command
    fun stop(invoke: Invoke) {
        prefs().edit().remove(PREF_BASE).apply()
        Push.keep(activity.applicationContext, emptyMap())
        activity.stopService(Intent(activity, WatchService::class.java))
        invoke.resolve()
    }

    /** The app's list of servers changed: one that is no longer in it sends no more notes. */
    @Command
    fun keep(invoke: Invoke) {
        val given = invoke.getArgs().getJSONObject("servers")
        val servers = given.keys().asSequence().associateWith { given.getString(it) }
        Push.keep(activity.applicationContext, servers)
        if (prefs().getString(PREF_BASE, null) !in servers) activity.stopService(Intent(activity, WatchService::class.java))
        invoke.resolve()
    }

    @Command
    fun clear(invoke: Invoke) {
        val args = invoke.parseArgs(ClearArgs::class.java)
        (activity.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).cancel(tagOf(args.base, args.session), NOTE_ID)
        invoke.resolve()
    }

    @Command
    fun takeOpen(invoke: Invoke) {
        val o = JSObject()
        synchronized(this) {
            pending?.let { o.put("s", it.session); o.put("p", it.title); o.put("base", it.base) }
            pending = null
        }
        invoke.resolve(o)
    }
}
