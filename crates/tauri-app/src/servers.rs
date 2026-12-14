//! The servers the app can show: this device and the account's computers.

use serde::{de::DeserializeOwned, Serialize};
use std::collections::HashSet;
use std::sync::Mutex;
use tauri::ipc::CapabilityBuilder;
use tauri::{AppHandle, Manager, Runtime};

/// Everything about servers the app remembers, in `servers.json`.
const STORE: &str = "servers.json";
/// Whether "This device" is in the list (Android and Windows; always on Linux and macOS).
const LOCAL: &str = "local";
/// The account's computers as last listed (`Vec<account::Computer>`).
pub const COMPUTERS: &str = "computers";
pub fn get<R: Runtime, T: DeserializeOwned>(app: &AppHandle<R>, key: &str) -> Option<T> {
    use tauri_plugin_store::StoreExt;
    serde_json::from_value(app.store(STORE).ok()?.get(key)?).ok()
}

/// Stores `value` under `key` (`None` removes it) and writes the file.
pub fn set<R: Runtime, T: Serialize>(app: &AppHandle<R>, key: &str, value: Option<&T>) -> Result<(), String> {
    use tauri_plugin_store::StoreExt;
    let store = app.store(STORE).map_err(|e| format!("store unavailable: {e}"))?;
    match value {
        Some(v) => store.set(key, serde_json::to_value(v).map_err(|e| e.to_string())?),
        None => drop(store.delete(key)),
    }
    store.save().map_err(|e| format!("cannot save {STORE}: {e}"))
}

/// Whether "This device" is in the list. On a thin client that never chose,
/// an agent already answering on this device decides, so people who used one
/// before this version are not sent to the first-run screen.
pub async fn local_enabled<R: Runtime>(app: &AppHandle<R>, http: &reqwest::Client) -> bool {
    if cfg!(inproc_agent) {
        return true;
    }
    if let Some(on) = get(app, LOCAL) {
        return on;
    }
    let url = format!("{}/api/health", crate::local_agent_base());
    let on = http.get(url).timeout(std::time::Duration::from_secs(1)).send().await.is_ok();
    let _ = set(app, LOCAL, Some(&on));
    on
}

/// What the server list shows.
#[derive(Serialize)]
pub struct ServersState {
    /// Whether this build can sign in to an account.
    available: bool,
    /// Whether "This device" is in the list.
    local: bool,
    /// Whether this device runs the agent inside the app (Linux, macOS), so it cannot be removed.
    inproc: bool,
    /// The signed-in account's email; `None` when signed out.
    email: Option<String>,
}

#[tauri::command]
pub async fn servers_state<R: Runtime>(
    app: AppHandle<R>,
    http: tauri::State<'_, crate::ReqwestState>,
) -> Result<ServersState, String> {
    let acct = app.state::<crate::account::Account>();
    Ok(ServersState {
        available: acct.service.is_some(),
        local: local_enabled(&app, &http.0).await,
        inproc: cfg!(inproc_agent),
        email: acct.email().await,
    })
}

/// "Use this device" on the first-run screen or in the list.
#[tauri::command]
pub fn local_choose<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    set(&app, LOCAL, Some(&true))
}

/// Removes "This device" from the list; not where the app runs the agent itself.
#[tauri::command]
pub fn local_remove<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    if cfg!(inproc_agent) {
        return Err("this device runs the agent itself and stays in the list".into());
    }
    set(&app, LOCAL, Some(&false))
}

/// All a computer's own page may call. Never `api_request`, `agent_base` or
/// anything that reaches the local agent or the account.
pub const REMOTE_COMMANDS: &[&str] =
    &["allow-notify-set", "allow-notify-clear", "allow-notify-take-open", "allow-open-external"];

/// A computer's page, when `address` keeps the relay page's rule
/// (crates/relay/page/state.js `LABEL`: 10 of a-z and 0-9).
pub fn origin_of(address: &str, relay_domain: &str) -> Option<String> {
    (address.len() == 10 && address.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()))
        .then(|| format!("https://{address}.{relay_domain}"))
}

/// The origins already granted: Tauri adds a capability again each time it is given one.
// shortcut: a removed computer keeps its grant until the app restarts (Tauri cannot take one back); fine while the commands are this harmless.
#[derive(Default)]
pub struct Granted(Mutex<HashSet<String>>);

/// Lets the page at `origin` (`https://<address>.<relay-domain>`, every path)
/// call [`REMOTE_COMMANDS`] in the main window, once. `add_capability` panics
/// on an origin it cannot parse, so it is parsed here first and refused instead.
pub fn grant<R: Runtime>(app: &impl Manager<R>, origin: &str) -> Result<(), String> {
    let granted = app.state::<Granted>();
    let mut granted = granted.0.lock().unwrap();
    if granted.contains(origin) {
        return Ok(());
    }
    origin
        .parse::<tauri::utils::acl::RemoteUrlPattern>()
        .map_err(|e| format!("not an origin: {origin:?}: {e}"))?;
    let cap = REMOTE_COMMANDS.iter().fold(
        CapabilityBuilder::new(format!("computer:{origin}")).remote(origin.to_string()).window("main"),
        |cap, p| cap.permission(*p),
    );
    app.add_capability(cap).map_err(|e| e.to_string())?;
    granted.insert(origin.to_string());
    Ok(())
}

/// Grants every cached computer; one that cannot be granted is skipped.
pub fn grant_all<R: Runtime>(app: &AppHandle<R>) {
    let acct = app.state::<crate::account::Account>();
    let Some(svc) = acct.service.as_ref() else { return };
    for c in crate::account::computers(app) {
        let done = origin_of(&c.address, &svc.cfg.relay_domain).ok_or_else(|| format!("not an address: {:?}", c.address)).and_then(|o| grant(app, &o));
        if let Err(e) = done {
            eprintln!("cdash: computer {} gets no app commands: {e}", c.id);
        }
    }
}

#[cfg(test)]
mod tests {
    use tauri::ipc::{CallbackFn, InvokeBody};
    use tauri::test::{get_ipc_response, mock_builder, INVOKE_KEY};
    use tauri::webview::InvokeRequest;

    fn call(w: &tauri::WebviewWindow<tauri::test::MockRuntime>, cmd: &str, url: &str) -> bool {
        let req = InvokeRequest {
            cmd: cmd.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: url.parse().unwrap(),
            body: InvokeBody::default(),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.to_string(),
        };
        get_ipc_response(w, req).is_ok()
    }

    // Stand-ins: the ACL only looks at the name, and the real ones take a Wry `AppHandle`.
    #[tauri::command]
    fn notify_take_open() {}
    #[tauri::command]
    fn api_request() {}

    #[test]
    fn a_computer_page_gets_only_the_remote_commands_and_only_on_its_origin() {
        let app = mock_builder()
            .invoke_handler(tauri::generate_handler![crate::host_platform, notify_take_open, api_request])
            .build(tauri::generate_context!())
            .unwrap();
        use tauri::Manager;
        app.manage(super::Granted::default());
        let w = tauri::WebviewWindowBuilder::new(&app, "main", Default::default()).build().unwrap();
        let mine = "https://abcdefghij.relay.test";
        super::grant(&app, mine).unwrap();
        super::grant(&app, mine).unwrap();
        assert_eq!(app.state::<super::Granted>().0.lock().unwrap().len(), 1, "granted once");

        assert!(call(&w, "host_platform", "tauri://localhost"), "the bundled page keeps its commands");
        assert!(call(&w, "notify_take_open", &format!("{mine}/")));
        assert!(call(&w, "notify_take_open", &format!("{mine}/some/path?q=1")));
        assert!(!call(&w, "host_platform", &format!("{mine}/")));
        assert!(!call(&w, "api_request", &format!("{mine}/")));
        assert!(!call(&w, "notify_take_open", "https://zzzzzzzzzz.relay.test/"));
        assert!(!call(&w, "notify_take_open", &format!("{mine}:8443/")));
        assert!(!call(&w, "notify_take_open", "http://abcdefghij.relay.test/"));
        assert!(super::grant(&app, "https://exa mple.test").is_err());
        assert!(!app.state::<super::Granted>().0.lock().unwrap().contains("https://exa mple.test"));
    }

    #[test]
    fn only_a_labelled_address_makes_an_origin() {
        use super::origin_of;
        assert_eq!(origin_of("abc123xyz0", "relay.test").as_deref(), Some("https://abc123xyz0.relay.test"));
        for bad in ["", "abc123xyz", "abc123xyz01", "ABC123XYZ0", "abc.23xyz0", "abc/23xyz0", "ab\u{e9}23xyz0", "abc123xyz0.evil.test/x"] {
            assert_eq!(origin_of(bad, "relay.test"), None, "{bad:?}");
        }
    }
}
