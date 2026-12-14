//! The servers the app can show: this device and the account's computers.
#![cfg_attr(not(test), allow(dead_code))] // shortcut: nothing grants yet; remove when opening a computer calls `grant`

use tauri::ipc::CapabilityBuilder;
use tauri::{Manager, Runtime};

/// All a computer's own page may call. Never `api_request`, `agent_base` or
/// anything that reaches the local agent or the account.
pub const REMOTE_COMMANDS: &[&str] =
    &["allow-notify-set", "allow-notify-clear", "allow-notify-take-open", "allow-open-external"];

/// Lets the page at `origin` (`https://<address>.<relay-domain>`, every path)
/// call [`REMOTE_COMMANDS`] in the main window. `add_capability` panics on an
/// origin it cannot parse, so it is parsed here first and refused instead.
pub fn grant<R: Runtime>(app: &impl Manager<R>, origin: &str) -> Result<(), String> {
    origin
        .parse::<tauri::utils::acl::RemoteUrlPattern>()
        .map_err(|e| format!("not an origin: {origin:?}: {e}"))?;
    let cap = REMOTE_COMMANDS.iter().fold(
        CapabilityBuilder::new(format!("computer:{origin}")).remote(origin.to_string()).window("main"),
        |cap, p| cap.permission(*p),
    );
    app.add_capability(cap).map_err(|e| e.to_string())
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
        let w = tauri::WebviewWindowBuilder::new(&app, "main", Default::default()).build().unwrap();
        let mine = "https://abcdefghij.relay.test";
        super::grant(&app, mine).unwrap();

        assert!(call(&w, "host_platform", "tauri://localhost"), "the bundled page keeps its commands");
        assert!(call(&w, "notify_take_open", &format!("{mine}/")));
        assert!(call(&w, "notify_take_open", &format!("{mine}/some/path?q=1")));
        assert!(!call(&w, "host_platform", &format!("{mine}/")));
        assert!(!call(&w, "api_request", &format!("{mine}/")));
        assert!(!call(&w, "notify_take_open", "https://zzzzzzzzzz.relay.test/"));
        assert!(!call(&w, "notify_take_open", &format!("{mine}:8443/")));
        assert!(!call(&w, "notify_take_open", "http://abcdefghij.relay.test/"));
        assert!(super::grant(&app, "https://exa mple.test").is_err());
    }
}
