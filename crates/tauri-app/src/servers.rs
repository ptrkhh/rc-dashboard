//! The servers the app can show: this device and the account's computers.

use crate::account::{Account, Computer};
use serde::{de::DeserializeOwned, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::ipc::CapabilityBuilder;
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Manager, Runtime, Url};

/// Everything about servers the app remembers, in `servers.json`.
const STORE: &str = "servers.json";
/// Whether "This device" is in the list (Android and Windows; always on Linux and macOS).
const LOCAL: &str = "local";
/// This device's relay label, as its agent reports it, to find the account's
/// own entry for this machine (`String`).
const OWN: &str = "own";
/// The account's computers as last listed (`Vec<account::Computer>`).
pub const COMPUTERS: &str = "computers";
/// The server being viewed: a computer's id, or [`THIS_DEVICE`].
const CURRENT: &str = "current";
const THIS_DEVICE: &str = "local";
/// Whether notifications are on (`bool`), the same for every server's page.
pub const NOTIFY: &str = "notify";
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

/// Remembers this device's relay label from its agent, so the tabs show this
/// machine once, as This device, even when its own account entry is in the list.
pub async fn own_refresh<R: Runtime>(app: AppHandle<R>) {
    let Ok(base) = crate::device_base(&app.state::<crate::ServerState>()) else { return };
    let Ok(answer) = app
        .state::<crate::ReqwestState>()
        .0
        .get(format!("{base}/api/remote"))
        .timeout(Duration::from_secs(2))
        .send()
        .await
    else {
        return;
    };
    let Ok(v) = answer.json::<serde_json::Value>().await else { return };
    // The agent answers `<label>.<relay-domain>`; servers.js takes the label the same way.
    let label: Option<String> = v["address"].as_str().and_then(|a| a.split('.').next()).map(str::to_owned);
    let _ = set(&app, OWN, label.as_ref());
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
    /// The computers as last listed.
    computers: Vec<Computer>,
    /// The server last opened: a computer's id or `"local"`.
    current: Option<String>,
    /// Why the app came back to the list, said once.
    notice: Option<String>,
}

/// A sentence for the list the next time it asks.
#[derive(Default)]
pub struct Notice(Mutex<Option<String>>);

#[tauri::command]
pub async fn servers_state<R: Runtime>(
    app: AppHandle<R>,
    http: tauri::State<'_, crate::ReqwestState>,
) -> Result<ServersState, String> {
    let acct = app.state::<Account>();
    let current = get(&app, CURRENT);
    // A tap on a notification goes before the computer viewed last, so that the page does not open both.
    #[cfg(target_os = "android")]
    let current = tapped(&app).await.unwrap_or(current);
    Ok(ServersState {
        available: acct.service.is_some(),
        local: local_enabled(&app, &http.0).await,
        inproc: cfg!(inproc_agent),
        email: acct.email().await,
        computers: crate::account::computers(&app),
        current,
        notice: app.state::<Notice>().0.lock().unwrap().take(),
    })
}

/// "Use this device" on the first-run screen or in the list: it is in the
/// list from now on, and the one being viewed.
#[tauri::command]
pub fn local_choose(app: AppHandle) -> Result<(), String> {
    set(&app, LOCAL, Some(&true))?;
    set(&app, CURRENT, Some(&THIS_DEVICE))?;
    crate::notify_follow(&app);
    Ok(())
}

/// The computer being viewed, as its origin and name; `None` for this device.
pub fn viewed<R: Runtime>(app: &AppHandle<R>) -> Option<(String, String)> {
    let c = crate::account::known(app, &get::<R, String>(app, CURRENT)?).ok()?;
    Some((origin_of(&c.address, &relay_domain(app)?)?, c.name))
}

/// Removes "This device" from the list; not where the app runs the agent itself.
#[tauri::command]
pub fn local_remove<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    if cfg!(inproc_agent) {
        return Err("this device runs the agent itself and stays in the list".into());
    }
    set(&app, LOCAL, Some(&false))?;
    crate::notify_keep(&app);
    Ok(())
}

/// Keeps the account's computers as just listed (`None`: signed out).
pub fn set_computers<R: Runtime>(app: &AppHandle<R>, list: Option<&Vec<Computer>>) -> Result<(), String> {
    set(app, COMPUTERS, list)?;
    crate::notify_keep(app);
    Ok(())
}

/// The servers that may send this phone notifications, by base, with their names: this device's agent at `local`,
/// when it is in the list, and the account's computers. This machine's `own` entry there would send each one twice.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn alerting(local: Option<String>, computers: &[Computer], own: Option<&str>, domain: Option<&str>) -> BTreeMap<String, String> {
    let own = own.filter(|_| local.is_some());
    let local = local.map(|base| (base, "This device".to_string()));
    let listed = computers.iter().filter(|c| own != Some(c.address.as_str()));
    let listed = listed.filter_map(|c| Some((origin_of(&c.address, domain?)?, c.name.clone())));
    local.into_iter().chain(listed).collect()
}

/// This device's agent, when it is in the list.
#[cfg(target_os = "android")]
fn local_base<R: Runtime>(app: &AppHandle<R>) -> Option<String> {
    crate::device_base(&app.state::<crate::ServerState>()).ok().filter(|_| get(app, LOCAL).unwrap_or(true))
}

#[cfg(target_os = "android")]
pub fn alerting_now<R: Runtime>(app: &AppHandle<R>) -> BTreeMap<String, String> {
    let own: Option<String> = get(app, OWN);
    alerting(local_base(app), &crate::account::computers(app), own.as_deref(), relay_domain(app).as_deref())
}

/// The base that sends the alerts of the server at `base`: This device, for this machine's own entry among the computers.
#[cfg(target_os = "android")]
pub fn alert_base<R: Runtime>(app: &AppHandle<R>, base: String) -> String {
    let own = get::<R, String>(app, OWN).and_then(|a| origin_of(&a, &relay_domain(app)?));
    local_base(app).filter(|_| own.as_ref() == Some(&base)).unwrap_or(base)
}

/// The base that sends the alerts of the page on screen. The app's own page shows this device, also over a computer
/// that is being viewed.
#[cfg(target_os = "android")]
pub fn page_base(app: &AppHandle) -> Option<String> {
    let page = app.get_webview_window("main")?.url().ok()?;
    if same_origin(&page, &bundled(app)) {
        return crate::device_base(&app.state::<crate::ServerState>()).ok();
    }
    Some(alert_base(app, page.origin().ascii_serialization()))
}

/// All a computer's own page may call. Never `api_request`, `agent_base` or
/// anything that reaches the local agent or the account.
pub const REMOTE_COMMANDS: &[&str] = &[
    "allow-notify-get",
    "allow-notify-set",
    "allow-notify-clear",
    "allow-notify-take-open",
    "allow-open-external",
    "allow-servers-open",
    "allow-host-platform",
];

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

fn relay_domain<R: Runtime>(app: &AppHandle<R>) -> Option<String> {
    Some(app.try_state::<Account>()?.service.as_ref()?.cfg.relay_domain.clone())
}

/// Grants every cached computer; one that cannot be granted is skipped.
pub fn grant_all<R: Runtime>(app: &AppHandle<R>) {
    let Some(domain) = relay_domain(app) else { return };
    for c in crate::account::computers(app) {
        let done = origin_of(&c.address, &domain).ok_or_else(|| format!("not an address: {:?}", c.address)).and_then(|o| grant(app, &o));
        if let Err(e) = done {
            eprintln!("cdash: computer {} gets no app commands: {e}", c.id);
        }
    }
}


/// Where the bundled page is served from: Tauri's own `protocol::origin`,
/// which it does not export.
pub fn bundled<R: Runtime>(app: &AppHandle<R>) -> Url {
    let https = app.config().app.windows.first().is_some_and(|w| w.use_https_scheme);
    let url = if cfg!(any(windows, target_os = "android")) {
        format!("{}://tauri.localhost/", if https { "https" } else { "http" })
    } else {
        "tauri://localhost/".into()
    };
    url.parse().expect("a fixed URL parses")
}

fn at<R: Runtime>(app: &AppHandle<R>, fragment: &str) -> Url {
    let mut u = bundled(app);
    u.set_fragment(Some(fragment));
    u
}

/// `Url::origin` is opaque, so never equal, for `tauri://`.
fn same_origin(a: &Url, b: &Url) -> bool {
    (a.scheme(), a.host_str(), a.port_or_known_default()) == (b.scheme(), b.host_str(), b.port_or_known_default())
}

pub fn go<R: Runtime>(app: &AppHandle<R>, to: Url) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.navigate(to);
    }
}

/// The cached computer whose page this is.
fn on_computer<'a>(page: &Url, computers: &'a [Computer], domain: Option<&str>) -> Option<&'a Computer> {
    computers.iter().find(|c| {
        let origin = domain.and_then(|d| origin_of(&c.address, d)?.parse().ok());
        origin.is_some_and(|o| same_origin(page, &o))
    })
}

/// The window's title: the app's name, and the computer whose page it shows.
fn title(app_name: &str, page: &Url, computers: &[Computer], domain: Option<&str>) -> String {
    match on_computer(page, computers, domain) {
        Some(c) => format!("{app_name} - {}", c.name),
        None => app_name.into(),
    }
}

/// The strip's data: the bundled page's URL, the server tabs, and the one on
/// screen. A page that is neither the app's own nor a cached computer's gets
/// no tabs; fewer than two servers get no tabs either.
fn strip_data(page: &Url, home: &Url, local: bool, computers: Vec<Computer>, own: Option<&str>, domain: Option<&str>) -> serde_json::Value {
    let on_home = same_origin(page, home);
    let on_computer = on_computer(page, &computers, domain).map(|c| &c.id);
    let mut tabs = Vec::new();
    if on_home || on_computer.is_some() {
        if local {
            tabs.push(serde_json::json!({ "id": THIS_DEVICE, "name": "This device" }));
        }
        for c in &computers {
            // This machine is listed once, as This device.
            if local && own == Some(c.address.as_str()) {
                continue;
            }
            tabs.push(serde_json::json!({ "id": c.id, "name": c.name }));
        }
        if tabs.len() < 2 {
            tabs.clear();
        }
    }
    let current = if on_home {
        local.then(|| serde_json::Value::from(THIS_DEVICE))
    } else {
        on_computer
            .filter(|id| tabs.iter().any(|t| t["id"].as_str() == Some(id.as_str())))
            .map(|id| serde_json::Value::from(id.as_str()))
    };
    serde_json::json!({ "bundled": home.as_str(), "tabs": tabs, "current": current })
}

/// The strip script with the server data put in.
fn strip(data: &serde_json::Value) -> String {
    include_str!("strip.js").replace("__CDASH__", &data.to_string())
}

/// The relay page's `safeNext`: a path on the computer itself, else `/`.
fn safe_next(n: Option<&str>) -> &str {
    match n {
        Some(p) if p.starts_with('/') && !p.starts_with("//") && !p.chars().any(|c| c == '\\' || c.is_control()) => p,
        _ => "/",
    }
}

#[derive(Debug, PartialEq)]
enum Relay {
    /// Not the relay: let it load.
    Not,
    /// A computer sent an unsigned visitor to the relay to sign in.
    Open { id: String, next: String },
    /// Any other relay page, which the app never shows.
    Other,
}

fn relay_nav(url: &Url, relay_domain: &str) -> Relay {
    if !url.host_str().is_some_and(|h| h.eq_ignore_ascii_case(relay_domain)) {
        return Relay::Not;
    }
    let q = |k: &str| url.query_pairs().find(|(n, _)| n == k).map(|(_, v)| v.into_owned());
    match q("host") {
        Some(id) if url.path() == "/open" => Relay::Open { id, next: safe_next(q("next").as_deref()).to_string() },
        _ => Relay::Other,
    }
}

fn signin_url(origin: &str, code: &str, next: &str) -> Result<Url, String> {
    Url::parse_with_params(&format!("{origin}/auth/account"), [("code", code), ("next", next)]).map_err(|e| e.to_string())
}

/// What the relay's page does for `/open`, without showing it: a one-time
/// code for the computer, then the computer's own sign-in.
async fn signin<R: Runtime>(app: &AppHandle<R>, id: &str, next: &str) -> Result<Url, String> {
    let c = crate::account::known(app, id)?;
    let v = crate::account::call(app, reqwest::Method::POST, "rpc/issue_signin_code", Some(serde_json::json!({ "computer": c.id }))).await?;
    let domain = relay_domain(app).ok_or_else(|| crate::account::refusal(""))?;
    let origin = v["address"].as_str().and_then(|a| origin_of(a, &domain)).ok_or_else(|| crate::account::refusal(""))?;
    let code = v["code"].as_str().ok_or_else(|| crate::account::refusal(""))?;
    grant(app, &origin)?;
    signin_url(&origin, code, next)
}

async fn open_signed_in<R: Runtime>(app: AppHandle<R>, id: String, next: String) {
    let to = match signin(&app, &id, &next).await {
        Ok(url) => url,
        Err(_) if app.state::<Account>().email().await.is_none() => at(&app, "signin"),
        Err(why) => {
            *app.state::<Notice>().0.lock().unwrap() = Some(why);
            at(&app, "servers")
        }
    };
    go(&app, to);
}

/// Keeps the relay's page out of the main window, puts the server tabs on
/// every page the main window loads and names its computer in the titlebar.
pub fn plugin<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("servers")
        .on_navigation(|webview, url| {
            let app = webview.app_handle().clone();
            let Some(domain) = relay_domain(&app).filter(|_| webview.label() == "main") else { return true };
            // Navigating from inside this callback can deadlock, so it happens on a task.
            match relay_nav(url, &domain) {
                Relay::Not => return true,
                Relay::Open { id, next } => drop(tauri::async_runtime::spawn(open_signed_in(app, id, next))),
                Relay::Other => drop(tauri::async_runtime::spawn(async move { go(&app, at(&app, "servers")) })),
            }
            false
        })
        .on_page_load(|webview, payload| {
            if webview.label() != "main" || payload.event() != PageLoadEvent::Finished {
                return;
            }
            // On Android this runs on the UI thread, and the store waits on the UI thread for its path: reading it here hangs the app.
            let (webview, url) = (webview.clone(), payload.url().clone());
            drop(tauri::async_runtime::spawn(async move {
                let app = webview.app_handle();
                let home = bundled(app);
                let own: Option<String> = get(app, OWN);
                let (computers, domain) = (crate::account::computers(app), relay_domain(app));
                let title = title(&app.package_info().name, &url, &computers, domain.as_deref());
                let data = strip_data(
                    &url,
                    &home,
                    cfg!(inproc_agent) || get(app, LOCAL).unwrap_or(false),
                    computers,
                    own.as_deref(),
                    domain.as_deref(),
                );
                // The names stay off a page of another origin the window moved to meanwhile.
                if webview.url().is_ok_and(|now| same_origin(&now, &url)) {
                    let _ = webview.window().set_title(&title);
                    let _ = webview.eval(strip(&data));
                }
            }));
        })
        .build()
}

const PROBE: Duration = Duration::from_secs(5);

/// Whether the computer answers its own health check: a 200, not a redirect.
async fn reachable(http: &reqwest::Client, origin: &str, wait: Duration) -> bool {
    http.get(format!("{origin}/api/health")).timeout(wait).send().await.is_ok_and(|r| r.status() == 200)
}

/// Counts the computers being opened: only the newest goes on after its probe. A tap on a notification can start the
/// app, which opens the computer viewed last at the same time.
#[derive(Default)]
pub struct Openings(AtomicU64);

impl Openings {
    fn begin(&self) -> u64 {
        self.0.fetch_add(1, Ordering::Relaxed) + 1
    }

    fn newest(&self, n: u64) -> bool {
        self.0.load(Ordering::Relaxed) == n
    }
}

/// Opens a computer in the main window when it answers, and makes it the one
/// being viewed. Signing in to it happens on the way, through the relay redirect.
#[tauri::command]
pub async fn computer_open(app: AppHandle, http: tauri::State<'_, crate::ReqwestState>, id: String) -> Result<(), String> {
    let mine = app.state::<Openings>().begin();
    let c = crate::account::known(&app, &id)?;
    let domain = relay_domain(&app).ok_or_else(|| crate::account::refusal(""))?;
    let origin = origin_of(&c.address, &domain).ok_or_else(|| crate::account::refusal(""))?;
    if !reachable(&http.0, &origin, PROBE).await {
        return Err(format!("Can't reach {}.", c.name));
    }
    if !app.state::<Openings>().newest(mine) {
        return Ok(());
    }
    grant(&app, &origin)?;
    set(&app, CURRENT, Some(&c.id))?;
    crate::notify_follow(&app);
    go(&app, Url::parse(&format!("{origin}/")).map_err(|e| e.to_string())?);
    Ok(())
}

/// The tap on a notification whose chat no page has opened yet, and how often its server was opened for it (Android).
#[derive(Default)]
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub struct Tap(Mutex<Option<(serde_json::Value, u8)>>);

/// What a page that asks for the tap gets.
#[derive(Debug, PartialEq)]
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
enum Tapped {
    /// The tap, `{s, p, base}`: it is this page's.
    Here(serde_json::Value),
    /// Nothing yet: the server at this base has to be opened first.
    Open(String),
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
impl Tap {
    /// Takes over what `new` answers, a newer tap or none. The lock is held meanwhile, so that no page asks in between.
    fn renew(&self, new: impl FnOnce() -> Option<serde_json::Value>) {
        let mut held = self.0.lock().unwrap();
        if let Some(tap) = new() {
            *held = Some((tap, 0));
        }
    }

    /// The server the tap is for.
    fn base(&self) -> Option<String> {
        self.0.lock().unwrap().as_ref()?.0["base"].as_str().map(str::to_owned)
    }

    /// The tap for the page that asks, which is `here` for some bases. It is given up when opening its server twice did
    /// not bring that server's page.
    fn next(&self, here: impl Fn(&str) -> bool) -> Option<Tapped> {
        let mut held = self.0.lock().unwrap();
        let (tap, tries) = held.take()?;
        // A notification from before the app was updated names no server.
        let Some(base) = tap["base"].as_str().filter(|b| !here(b)).map(str::to_owned) else { return Some(Tapped::Here(tap)) };
        if tries == 2 {
            return None;
        }
        *held = Some((tap, tries + 1));
        Some(Tapped::Open(base))
    }

    fn give_up(&self) {
        *self.0.lock().unwrap() = None;
    }
}

/// Whether `page` shows the server at `base`: a computer's own page, or for this device's agent the app's own.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn for_page(page: &Url, home: &Url, base: &str) -> bool {
    if base.starts_with("https://") {
        base.parse().is_ok_and(|b| same_origin(page, &b))
    } else {
        same_origin(page, home)
    }
}

/// Answers the page that asks for a tap: the tap when it is this page's; else the app opens its server, whose page asks
/// again.
#[cfg(target_os = "android")]
pub async fn take_tap(app: &AppHandle) -> Option<serde_json::Value> {
    renew_tap(app).await;
    let (page, home) = (app.get_webview_window("main")?.url().ok()?, bundled(app));
    // The app's own page also shows the server list, over a computer that is being viewed.
    let own = viewed(app).is_none();
    let here = |base: &str| for_page(&page, &home, base) && (own || !same_origin(&page, &home));
    let base = match app.state::<Tap>().next(here)? {
        Tapped::Here(tap) => return Some(tap),
        Tapped::Open(base) => base,
    };
    if let Err(why) = open_base(app, &base).await {
        app.state::<Tap>().give_up();
        let w = app.get_webview_window("main")?;
        if w.url().is_ok_and(|page| same_origin(&page, &home)) {
            // Going to `#servers` would not load this page again.
            let _ = w.eval(format!("cdashServers.open({})", serde_json::json!(why)));
        } else {
            *app.state::<Notice>().0.lock().unwrap() = Some(why);
            go(app, at(app, "servers"));
        }
    }
    None
}

#[cfg(target_os = "android")]
async fn renew_tap<R: Runtime>(app: &AppHandle<R>) {
    let held = app.clone();
    let _ = crate::on_watch(app.clone(), move |w| {
        held.state::<Tap>().renew(|| w.take_open().ok().flatten());
        Ok(())
    })
    .await;
}

/// The server a tap is waiting for, as [`CURRENT`] names it, or `None` inside when it is no longer in the list.
#[cfg(target_os = "android")]
async fn tapped<R: Runtime>(app: &AppHandle<R>) -> Option<Option<String>> {
    renew_tap(app).await;
    let base = app.state::<Tap>().base()?;
    if !base.starts_with("https://") {
        return Some(Some(THIS_DEVICE.into()));
    }
    Some(computer_at(app, &base).map(|c| c.id))
}

#[cfg(target_os = "android")]
fn computer_at<R: Runtime>(app: &AppHandle<R>, base: &str) -> Option<Computer> {
    let domain = relay_domain(app)?;
    crate::account::computers(app).into_iter().find(|c| origin_of(&c.address, &domain).as_deref() == Some(base))
}

#[cfg(target_os = "android")]
async fn open_base(app: &AppHandle, base: &str) -> Result<(), String> {
    if !base.starts_with("https://") {
        app.state::<Openings>().begin();
        set(app, CURRENT, Some(&THIS_DEVICE))?;
        crate::notify_follow(app);
        go(app, bundled(app));
        return Ok(());
    }
    computer_open(app.clone(), app.state(), computer_at(app, base).ok_or_else(|| crate::account::refusal("not_yours"))?.id).await
}

/// Back to the server list, from any page.
#[tauri::command]
pub fn servers_open<R: Runtime>(app: AppHandle<R>) {
    go(&app, at(&app, "servers"));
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
        assert!(call(&w, "host_platform", &format!("{mine}/")), "says where a site may be framed");
        assert!(!call(&w, "api_request", &format!("{mine}/")));
        assert!(!call(&w, "notify_take_open", "https://zzzzzzzzzz.relay.test/"));
        assert!(!call(&w, "notify_take_open", &format!("{mine}:8443/")));
        assert!(!call(&w, "notify_take_open", "http://abcdefghij.relay.test/"));
        // A framed site asks under its own origin, and gets nothing.
        for site in ["https://abcdefghij-8888.relay.test/", "http://8888.localhost:23274/", "http://localhost:8888/"] {
            assert!(!call(&w, "host_platform", site), "{site}");
            assert!(!call(&w, "api_request", site), "{site}");
        }
        assert!(super::grant(&app, "https://exa mple.test").is_err());
        assert!(!app.state::<super::Granted>().0.lock().unwrap().contains("https://exa mple.test"));
    }

    /// A framed site could load the app's page inside itself and put it under the user's pointer.
    #[test]
    fn nothing_frames_the_apps_own_page() {
        let app = mock_builder().build(tauri::generate_context!()).unwrap();
        let page = app.asset_resolver().get("index.html".into()).unwrap();
        assert_eq!(page.csp_header(), Some("frame-ancestors 'none'"));
    }

    #[test]
    fn a_tap_is_for_the_page_of_its_own_computer() {
        let is = |page: &str, base: &str| super::for_page(&page.parse().unwrap(), &"http://tauri.localhost/".parse().unwrap(), base);
        let (a, b, device) = ("https://aaaaaaaaaa.relay.test", "https://bbbbbbbbbb.relay.test", "http://127.0.0.1:8787");
        assert!(is("https://aaaaaaaaaa.relay.test/x?y=1#z", a));
        assert!(!is("https://aaaaaaaaaa.relay.test/", b));
        assert!(!is("https://aaaaaaaaaa.relay.test/", device));
        assert!(is("http://tauri.localhost/#servers", device));
        assert!(!is("http://tauri.localhost/", a));
    }

    #[test]
    fn a_tap_waits_for_its_page_and_is_given_up_after_two_tries() {
        use super::{Tap, Tapped};
        let note = |base: &str| serde_json::json!({ "s": "cdash-x", "p": "proj", "base": base });
        let open = |base: &str| Some(Tapped::Open(base.into()));
        let tap = Tap::default();
        let tapped = |base: &str| tap.renew(|| Some(note(base)));
        assert_eq!((tap.next(|_| false), tap.base()), (None, None), "nobody tapped");

        tapped("b");
        assert_eq!(tap.next(|_| false), open("b"));
        tap.renew(|| None);
        assert_eq!(tap.base().as_deref(), Some("b"), "still waiting");
        assert_eq!(tap.next(|base| base == "b"), Some(Tapped::Here(note("b"))), "its page takes it");
        assert_eq!(tap.next(|_| true), None, "once");

        tapped("b");
        assert_eq!(tap.next(|_| false), open("b"));
        assert_eq!(tap.next(|_| false), open("b"));
        assert_eq!(tap.next(|_| false), None, "no third time");
        assert_eq!(tap.next(|_| true), None);

        tapped("b");
        assert_eq!(tap.next(|_| false), open("b"));
        tapped("c");
        assert_eq!(tap.next(|_| false), open("c"), "a newer tap replaces it");
        tap.give_up();
        assert_eq!(tap.next(|_| true), None);

        let old = serde_json::json!({ "s": "cdash-x", "p": "proj" });
        tap.renew(|| Some(old.clone()));
        assert_eq!(tap.next(|_| false), Some(Tapped::Here(old)), "from before the update");
    }

    #[test]
    fn the_newest_opening_wins() {
        let o = super::Openings::default();
        let (first, second) = (o.begin(), o.begin());
        assert!(!o.newest(first) && o.newest(second));
    }

    #[test]
    fn only_listed_servers_may_alert() {
        let c = |name: &str, address: &str| super::Computer { id: name.into(), name: name.into(), address: address.into() };
        let list = [c("Workstation", "aaaaaaaaaa"), c("Broken", "not an address"), c("Phone", "cccccccccc")];
        let of = |local: Option<&str>, domain| super::alerting(local.map(String::from), &list, Some("cccccccccc"), domain).into_iter().collect::<Vec<_>>();
        let (device, desk) = (("http://127.0.0.1:8787".to_string(), "This device".to_string()), ("https://aaaaaaaaaa.relay.test".to_string(), "Workstation".to_string()));
        assert_eq!(of(Some("http://127.0.0.1:8787"), Some("relay.test")), [device.clone(), desk.clone()]);
        let phone = ("https://cccccccccc.relay.test".to_string(), "Phone".to_string());
        assert_eq!(of(None, Some("relay.test")), [desk, phone], "its own entry counts only without This device");
        assert_eq!(of(Some("http://127.0.0.1:8787"), None), [device], "a build without a relay");
    }

    #[test]
    fn only_the_relays_own_open_becomes_a_sign_in() {
        use super::{relay_nav, Relay};
        let nav = |u: &str| relay_nav(&u.parse().unwrap(), "relay.test");
        let id = "0b7c4d8e-1f2a-4b3c-9d8e-7f6a5b4c3d2e";
        assert_eq!(nav(&format!("https://relay.test/open?host={id}&next=%2Fx%3Fy%3D1")), Relay::Open { id: id.into(), next: "/x?y=1".into() });
        assert_eq!(nav(&format!("https://RELAY.test/open?host={id}")), Relay::Open { id: id.into(), next: "/".into() });
        assert_eq!(nav(&format!("https://relay.test/open?host={id}&next=%2F%2Fevil.test")), Relay::Open { id: id.into(), next: "/".into() });
        assert_eq!(nav("https://relay.test/open"), Relay::Other);
        assert_eq!(nav(&format!("https://relay.test/other?host={id}")), Relay::Other);
        assert_eq!(nav("https://relay.test/"), Relay::Other);
        for not in ["https://abcdefghij.relay.test/open?host=x", "https://evilrelay.test/open?host=x", "https://relay.test.evil/open?host=x", "tauri://localhost/"] {
            assert_eq!(nav(not), Relay::Not, "{not}");
        }
    }

    #[test]
    fn next_is_a_path_on_the_computer_or_slash() {
        use super::safe_next;
        for ok in ["/", "/a?b=1#c", "/chat/x"] {
            assert_eq!(safe_next(Some(ok)), ok);
        }
        for bad in [None, Some(""), Some("//evil.test"), Some("/\\evil.test"), Some("/a\\b"), Some("/a\nb"), Some("/a\u{85}"), Some("https://evil.test/"), Some("a")] {
            assert_eq!(safe_next(bad), "/", "{bad:?}");
        }
        assert_eq!(
            super::signin_url("https://abcdefghij.relay.test", "c 1&x", "/x?y=1").unwrap().as_str(),
            "https://abcdefghij.relay.test/auth/account?code=c+1%26x&next=%2Fx%3Fy%3D1"
        );
    }

    #[test]
    fn the_strip_gets_the_tabs_of_known_pages_and_the_one_on_screen() {
        use crate::account::Computer;
        let home: tauri::Url = "tauri://localhost/".parse().unwrap();
        let pc = |id: &str, name: &str, address: &str| Computer { id: id.into(), name: name.into(), address: address.into() };
        let two = || vec![pc("A", "Laptop", "aaaaaaaaaa"), pc("B", "Work PC", "bbbbbbbbbb")];
        let data = |page: &str, local: bool, list: Vec<Computer>, own: Option<&str>| {
            super::strip_data(&page.parse().unwrap(), &home, local, list, own, Some("relay.test"))
        };
        let names = |v: &serde_json::Value| -> Vec<String> {
            v["tabs"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap().to_string()).collect()
        };

        let v = data("tauri://localhost/#servers", true, two(), None);
        assert_eq!(names(&v), ["This device", "Laptop", "Work PC"]);
        assert_eq!((v["tabs"][0]["id"].as_str(), v["tabs"][1]["id"].as_str()), (Some("local"), Some("A")));
        assert_eq!(v["current"], "local");
        assert_eq!(v["bundled"], "tauri://localhost/");
        assert!(!v.to_string().contains("aaaaaaaaaa"), "addresses stay out of the page");
        assert_eq!(data("https://bbbbbbbbbb.relay.test/chat/x?y=1", true, two(), None)["current"], "B");
        let phone = data("tauri://localhost/", false, two(), None);
        assert_eq!(names(&phone), ["Laptop", "Work PC"]);
        assert!(phone["current"].is_null());

        // This machine's own account entry goes, but only while This device is in the list.
        assert_eq!(names(&data("tauri://localhost/", true, two(), Some("aaaaaaaaaa"))), ["This device", "Work PC"]);
        assert_eq!(names(&data("https://bbbbbbbbbb.relay.test/", false, two(), Some("aaaaaaaaaa"))), ["Laptop", "Work PC"]);

        // One server: no tabs.
        assert!(names(&data("tauri://localhost/", true, vec![pc("A", "Laptop", "aaaaaaaaaa")], Some("aaaaaaaaaa"))).is_empty());
        assert!(names(&data("https://aaaaaaaaaa.relay.test/", false, vec![pc("A", "Laptop", "aaaaaaaaaa")], None)).is_empty());

        // A page that is not the person's gets no names.
        for other in ["https://evil.test/", "https://aaaaaaaaaa.relay.test.evil/", "http://aaaaaaaaaa.relay.test/", "about:blank"] {
            let v = data(other, true, two(), None);
            assert!(names(&v).is_empty() && v["current"].is_null(), "{other}");
        }

        let s = super::strip(&v);
        assert!(!s.contains("__CDASH__") && s.ends_with(&format!("}})({v});\n")), "{s}");
        let same = |a: &str, b: &str| super::same_origin(&a.parse().unwrap(), &b.parse().unwrap());
        assert!(same("tauri://localhost/", "tauri://localhost/#servers"));
        assert!(same("http://tauri.localhost/", "http://tauri.localhost/index.html"));
        assert!(!same("http://tauri.localhost/", "https://tauri.localhost/"));
        assert!(!same("tauri://localhost/", "https://abcdefghij.relay.test/"));
    }

    #[test]
    fn the_title_names_the_computer_on_screen() {
        let pc = |name: &str, address: &str| super::Computer { id: name.into(), name: name.into(), address: address.into() };
        let list = [pc("Laptop", "aaaaaaaaaa"), pc("Work PC", "bbbbbbbbbb")];
        let title = |page: &str| super::title("RC Dashboard", &page.parse().unwrap(), &list, Some("relay.test"));
        assert_eq!(title("https://bbbbbbbbbb.relay.test/chat/x?y=1"), "RC Dashboard - Work PC");
        for other in ["tauri://localhost/", "tauri://localhost/#servers", "https://cccccccccc.relay.test/", "https://bbbbbbbbbb.relay.test.evil/"] {
            assert_eq!(title(other), "RC Dashboard", "{other}");
        }
    }

    #[tokio::test]
    async fn only_a_200_from_the_computer_counts_as_reachable() {
        use axum::http::StatusCode;
        use axum::routing::get;
        let app = axum::Router::new()
            .route("/ok/api/health", get(|| async { "ok" }))
            .route("/down/api/health", get(|| async { StatusCode::SERVICE_UNAVAILABLE }))
            .route("/moved/api/health", get(|| async { (StatusCode::FOUND, [("location", "/ok/api/health")]) }))
            .route("/slow/api/health", get(|| async { tokio::time::sleep(std::time::Duration::from_secs(3)).await; "ok" }));
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(l, app).await });
        let http = crate::http::builder().build().unwrap();
        let wait = std::time::Duration::from_millis(300);
        let at = |p: &str| format!("{base}/{p}");
        assert!(super::reachable(&http, &at("ok"), wait).await);
        assert!(!super::reachable(&http, &at("down"), wait).await);
        assert!(!super::reachable(&http, &at("moved"), wait).await);
        assert!(!super::reachable(&http, &at("slow"), wait).await);
        assert!(!super::reachable(&http, "http://127.0.0.1:1", wait).await);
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
