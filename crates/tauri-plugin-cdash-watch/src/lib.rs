//! The Android side of notifications: a push from each server the app has opened, or,
//! on a phone where that does not work, a foreground service that holds the
//! `/api/notify` stream of the server being viewed open; and the tap that opens its chat. It also themes the system bars the page draws behind. Rust
//! only starts, stops and asks it; nothing is exposed to JavaScript. Elsewhere
//! the plugin registers nothing.

use tauri::plugin::{Builder, TauriPlugin};
use tauri::Runtime;

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("cdash-watch")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            {
                use tauri::Manager;
                let handle = _api.register_android_plugin("dev.cdash.watch", "WatchPlugin")?;
                _app.manage(Watch(handle));
            }
            Ok(())
        })
        .build()
}

#[cfg(target_os = "android")]
pub use android::*;

#[cfg(target_os = "android")]
mod android {
    use serde_json::{json, Value};
    use tauri::plugin::PluginHandle;
    use tauri::{Manager, Runtime};

    pub struct Watch<R: Runtime>(pub(crate) PluginHandle<R>);

    impl<R: Runtime> Watch<R> {
        fn run(&self, command: &str, args: Value) -> Result<Value, String> {
            self.0.run_mobile_plugin(command, args).map_err(|e| e.to_string())
        }

        /// Asks for what notifications need (permission, for the service the battery exemption),
        /// then registers with, or starts the service on, `base`: a computer called `name`, or this device's agent
        /// when there is no name. `home` is the app's own page, where a tap on
        /// "Open <name> to reconnect" goes.
        pub fn start(&self, base: &str, name: Option<&str>, home: &str) -> Result<(), String> {
            self.run("start", json!({ "base": base, "name": name, "home": home })).map(drop)
        }

        /// Points a running service at another server; does nothing when it is off.
        pub fn retarget(&self, base: &str, name: Option<&str>, home: &str) -> Result<(), String> {
            self.run("retarget", json!({ "base": base, "name": name, "home": home })).map(drop)
        }

        pub fn stop(&self) -> Result<(), String> {
            self.run("stop", json!({})).map(drop)
        }

        /// Removes the notification of the session on the server at `base`.
        pub fn clear(&self, base: &str, session: &str) -> Result<(), String> {
            self.run("clear", json!({ "base": base, "session": session })).map(drop)
        }

        /// Ends the notes of every server that is not in `servers` (base to name).
        pub fn keep(&self, servers: &std::collections::BTreeMap<String, String>) -> Result<(), String> {
            self.run("keep", json!({ "servers": servers })).map(drop)
        }

        /// Makes the status and navigation bars match the page's theme.
        pub fn bars(&self, dark: bool) -> Result<(), String> {
            self.run("bars", json!({ "dark": dark })).map(drop)
        }

        /// The `{s, p, base}` of the last tap, once.
        pub fn take_open(&self) -> Result<Option<Value>, String> {
            let v = self.run("takeOpen", json!({}))?;
            Ok(v.get("s").is_some().then_some(v))
        }
    }

    pub trait WatchExt<R: Runtime> {
        fn watch(&self) -> &Watch<R>;
    }

    impl<R: Runtime, T: Manager<R>> WatchExt<R> for T {
        fn watch(&self) -> &Watch<R> {
            self.state::<Watch<R>>().inner()
        }
    }
}
