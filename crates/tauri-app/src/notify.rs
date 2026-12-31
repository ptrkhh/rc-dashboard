//! Desktop notifications. The page asks for them (`notify_set`); a watcher task
//! then reads `/api/notify` from the server being viewed (this device's agent or
//! a computer) and shows each note as a system notification, whose tap opens
//! that chat in the main window.

use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Manager, Url};
use tauri_plugin_notification::NotificationExt;

pub const FIRST_BACKOFF: Duration = Duration::from_secs(5);
const MAX_BACKOFF: Duration = Duration::from_secs(300);
/// A line is at most this long (the agent's own limit on a socket line).
const LINE_MAX: usize = 64 * 1024;

#[derive(Deserialize, PartialEq, Debug)]
pub struct WireNote {
    pub s: String,
    pub p: String,
    pub k: String,
    /// When it happened, in Unix seconds; 0 when unknown.
    #[serde(default)]
    pub t: u64,
}

/// Splits the event stream into notes: `data: {json}` lines, across chunk
/// boundaries; comments, blank lines and lines that do not parse are dropped.
#[derive(Default)]
pub struct Lines(Vec<u8>);

impl Lines {
    pub fn push(&mut self, chunk: &[u8]) -> Vec<WireNote> {
        self.0.extend_from_slice(chunk);
        let mut notes = Vec::new();
        while let Some(i) = self.0.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = self.0.drain(..=i).collect();
            let line = String::from_utf8_lossy(&line);
            if let Some(json) = line.trim_end_matches(['\r', '\n']).strip_prefix("data:") {
                if let Ok(n) = serde_json::from_str(json.trim_start()) {
                    notes.push(n);
                }
            }
        }
        if self.0.len() > LINE_MAX {
            self.0.clear();
        }
        notes
    }
}

pub fn text_for(kind: &str) -> Option<&'static str> {
    match kind {
        "done" => Some("Finished"),
        "error" => Some("Stopped with an error"),
        "ask" => Some("Needs your answer"),
        "missed" => Some("Scheduled run skipped"),
        _ => None,
    }
}

pub fn next_backoff(d: Duration) -> Duration {
    (d * 2).min(MAX_BACKOFF)
}

/// What an answer from `/api/notify` means.
#[derive(Debug, PartialEq)]
pub enum Outcome {
    /// 200: the stream is open.
    Ok,
    /// A redirect (to the relay's sign-in), 401 or 403: the session on the computer ended.
    Ended,
    /// Anything else (the relay's "not connected" page is a 5xx), or no answer: the backoff.
    Retry,
}

pub fn classify(status: u16) -> Outcome {
    match status {
        200 => Outcome::Ok,
        300..=399 | 401 | 403 => Outcome::Ended,
        _ => Outcome::Retry,
    }
}

/// The `Cookie` header a page would send with `cookies`; none when there are none.
pub fn cookie_header(cookies: &[tauri::webview::Cookie<'_>]) -> Option<String> {
    let pairs: Vec<String> = cookies.iter().map(|c| format!("{}={}", c.name(), c.value())).collect();
    (!pairs.is_empty()).then(|| pairs.join("; "))
}

/// Whether to say "Open <name> to reconnect" now: when `base` answers "ended"
/// after a 200, once until the next 200. `live` is the base that last answered
/// 200; before its first one, "ended" is the sign-in that opening it starts.
pub fn tell(live: &mut Option<String>, base: &str, outcome: &Outcome) -> bool {
    match outcome {
        Outcome::Ok => *live = Some(base.to_owned()),
        Outcome::Ended if live.as_deref() == Some(base) => {
            *live = None;
            return true;
        }
        _ => {}
    }
    false
}

/// A stable positive id per session, so a new note replaces the old one.
pub fn note_id(session: &str) -> i32 {
    let h = Sha256::digest(session.as_bytes());
    (u32::from_be_bytes([h[0], h[1], h[2], h[3]]) & 0x7fff_ffff) as i32
}

/// The `reg.exe` calls that teach Windows the app's toast identity, or forget it.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn aumid_commands(on: bool, icon: &str) -> Vec<Vec<String>> {
    let key = r"HKCU\Software\Classes\AppUserModelId\dev.cdash.app";
    let args = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
    if !on {
        return vec![args(&["delete", key, "/f"])];
    }
    let add = |name: &str, value: &str| args(&["add", key, "/v", name, "/t", "REG_SZ", "/d", value, "/f"]);
    vec![add("DisplayName", "RC Dashboard"), add("IconUri", icon)]
}

#[cfg(windows)]
#[allow(clippy::disallowed_types)] // reg.exe on the Windows client, which links no agent and so has no Runner
pub fn register_aumid(app: &AppHandle, on: bool) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut icon = String::new();
    if on {
        let path = app.path().app_data_dir().map_err(|e| e.to_string())?.join("notify-icon.png");
        std::fs::create_dir_all(path.parent().unwrap_or(&path)).map_err(|e| e.to_string())?;
        std::fs::write(&path, include_bytes!("../icons/icon.png")).map_err(|e| e.to_string())?;
        icon = path.to_string_lossy().into_owned();
    }
    let reg = std::path::PathBuf::from(std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into()))
        .join(r"System32\reg.exe");
    for args in aumid_commands(on, &icon) {
        let ok = std::process::Command::new(&reg)
            .args(&args)
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| e.to_string())?
            .status
            .success();
        // ponytail: any failed delete counts as "key not found" (reg.exe's message is localised)
        if !ok && on {
            return Err("cannot register the app for notifications".into());
        }
    }
    Ok(())
}

#[derive(Default)]
struct Inner {
    watcher: Option<tauri::async_runtime::JoinHandle<()>>,
    shown: HashMap<i32, (String, String)>,
    latest: Option<(String, String)>,
    /// Kind and time of the last note of each id: an agent sends recent ones again to every stream that opens.
    told: HashMap<i32, (String, u64)>,
}

#[derive(Default)]
pub struct NotifyState(Mutex<Inner>);

impl NotifyState {
    fn inner(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Which chat a tap means: the notification's own extras, else its id, else the latest note.
    fn pick(&self, extra: Option<(String, String)>, id: Option<i32>) -> Option<(String, String)> {
        let g = self.inner();
        extra.or_else(|| id.and_then(|i| g.shown.get(&i).cloned())).or_else(|| g.latest.clone())
    }

    /// False for a note that was shown already.
    fn record(&self, id: i32, n: &WireNote) -> bool {
        let mut g = self.inner();
        let this = (n.k.clone(), n.t);
        if n.t > 0 && g.told.insert(id, this.clone()) == Some(this) {
            return false;
        }
        g.shown.insert(id, (n.s.clone(), n.p.clone()));
        g.latest = Some((n.s.clone(), n.p.clone()));
        true
    }

    pub fn clear(&self, id: i32) {
        self.inner().shown.remove(&id);
    }

    pub fn stop(&self) {
        if let Some(h) = self.inner().watcher.take() {
            h.abort();
        }
    }

    /// Restarts the watcher if one is running (the server being viewed changed).
    pub fn restart(&self, app: AppHandle) {
        if self.inner().watcher.is_some() {
            self.start(app);
        }
    }

    pub fn start(&self, app: AppHandle) {
        let mut g = self.inner();
        if let Some(h) = g.watcher.take() {
            h.abort();
        }
        g.watcher = Some(tauri::async_runtime::spawn(watch(app)));
    }
}

/// Raises the main window and hands the chat to the page.
fn open_chat(app: &AppHandle, s: &str, p: &str) {
    let Some(w) = app.get_webview_window("main") else { return };
    let _ = w.unminimize();
    let _ = w.show();
    let _ = w.set_focus();
    let _ = w.eval(format!("window.cdashOpenChat&&window.cdashOpenChat({},{})", serde_json::json!(s), serde_json::json!(p)));
}

/// Raises the main window on the app's own page, which opens the computer
/// being viewed again and so signs in to it on the way.
fn reopen(app: &AppHandle) {
    let Some(w) = app.get_webview_window("main") else { return };
    let _ = w.unminimize();
    let _ = w.show();
    let _ = w.set_focus();
    crate::servers::go(app, crate::servers::bundled(app));
}

/// Call once from `setup`: a tap on a notification opens its chat, or the
/// computer whose session ended.
pub fn on_tap(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.notification().on_action(move |a| {
        if a.action_id() != "tap" {
            return;
        }
        let n = a.notification();
        if n.is_some_and(|n| n.extra().contains_key(RECONNECT)) {
            return reopen(&handle);
        }
        let text = |k: &str| n.and_then(|n| n.extra().get(k)).and_then(|v| v.as_str()).map(str::to_owned);
        let extra = text("s").map(|s| (s, text("p").unwrap_or_default()));
        if let Some((s, p)) = handle.state::<NotifyState>().pick(extra, n.map(|n| n.id())) {
            open_chat(&handle, &s, &p);
        }
    });
}

fn show(app: &AppHandle, n: &WireNote) {
    let Some(body) = text_for(&n.k) else { return };
    let id = note_id(&n.s);
    if !app.state::<NotifyState>().record(id, n) {
        return;
    }
    let nt = app.notification();
    let _ = nt.remove_active(vec![id]); // replaces the old note on Linux; a no-op elsewhere
    let _ = nt.builder().id(id).title(&n.p).body(body).extra("s", &n.s).extra("p", &n.p).show();
}

/// The extra that marks the "reconnect" notification, and its id.
const RECONNECT: &str = "reconnect";

fn reconnect(app: &AppHandle, name: &str) {
    let body = format!("Open {name} to reconnect");
    let _ = app.notification().builder().id(note_id(RECONNECT)).title("Session ended").body(body).extra(RECONNECT, true).show();
}

/// Reads one `/api/notify` stream from `base` to its end; for a computer, with
/// the cookies its page has, so as that page.
async fn read(app: &AppHandle, client: &reqwest::Client, base: &str, computer: bool) -> Outcome {
    let mut req = client.get(format!("{base}/api/notify"));
    if computer {
        // From this task only: on the main thread it deadlocks on Windows.
        let cookies = Url::parse(base).ok().and_then(|u| app.get_webview_window("main")?.cookies_for_url(u).ok());
        if let Some(h) = cookies.as_deref().and_then(cookie_header) {
            req = req.header(reqwest::header::COOKIE, h);
        }
    }
    let Ok(mut res) = req.send().await else { return Outcome::Retry };
    let outcome = classify(res.status().as_u16());
    if outcome == Outcome::Ok {
        let mut lines = Lines::default();
        while let Ok(Some(chunk)) = res.chunk().await {
            for n in lines.push(&chunk) {
                show(app, &n);
            }
        }
    }
    outcome
}

async fn watch(app: AppHandle) {
    let client = crate::http::builder()
        .connect_timeout(Duration::from_secs(3))
        .read_timeout(Duration::from_secs(60))
        .build()
        .expect("a client from the bundled roots always builds");
    let mut backoff = FIRST_BACKOFF;
    let mut live = None;
    loop {
        // Asked each time, so a computer the account no longer has stops being read.
        let outcome = match crate::notify_target(&app) {
            Ok((base, name)) => {
                let o = read(&app, &client, &base, name.is_some()).await;
                if let Some(name) = name.filter(|_| tell(&mut live, &base, &o)) {
                    reconnect(&app, &name);
                }
                o
            }
            Err(_) => Outcome::Retry,
        };
        if outcome == Outcome::Ok {
            backoff = FIRST_BACKOFF;
        }
        tokio::time::sleep(backoff).await;
        backoff = next_backoff(backoff);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stream_lines_become_notes_across_chunk_boundaries() {
        let mut l = Lines::default();
        let a = l.push(b"data: {\"s\":\"cdash-a\",\"p\":\"proj\",\"k\":\"done\",\"t\":1}\n\n: keep\n\ndata: {\"s\":\"cd");
        assert_eq!(a, [WireNote { s: "cdash-a".into(), p: "proj".into(), k: "done".into(), t: 1 }]);
        let b = l.push(b"ash-b\",\"p\":\"q\",\"k\":\"ask\",\"t\":2}\r\n\r\ndata: not json\n\n");
        assert_eq!(b.iter().map(|n| n.s.as_str()).collect::<Vec<_>>(), ["cdash-b"]);
    }

    #[test]
    fn texts_backoff_and_ids() {
        assert_eq!(
            ["done", "error", "ask", "missed", "later"].map(text_for),
            [Some("Finished"), Some("Stopped with an error"), Some("Needs your answer"), Some("Scheduled run skipped"), None]
        );
        assert_eq!(
            (FIRST_BACKOFF, next_backoff(FIRST_BACKOFF), next_backoff(Duration::from_secs(200))),
            (Duration::from_secs(5), Duration::from_secs(10), Duration::from_secs(300))
        );
        assert_eq!(note_id("cdash-a"), note_id("cdash-a"));
        assert_ne!(note_id("cdash-a"), note_id("cdash-b"));
        assert!(note_id("cdash-a") >= 0);
    }

    #[test]
    fn answers_mean_open_ended_or_try_again() {
        assert_eq!([200, 302, 307, 401, 403].map(classify), [Outcome::Ok, Outcome::Ended, Outcome::Ended, Outcome::Ended, Outcome::Ended]);
        assert_eq!([404, 500, 502, 503].map(classify), [Outcome::Retry, Outcome::Retry, Outcome::Retry, Outcome::Retry]);
    }

    #[test]
    fn cookies_go_in_one_header_as_the_page_sends_them() {
        use tauri::webview::Cookie;
        assert_eq!(cookie_header(&[]), None);
        let jar = [Cookie::new("cdash_session", "a=b=c"), Cookie::new("x", "1")];
        assert_eq!(cookie_header(&jar).as_deref(), Some("cdash_session=a=b=c; x=1"));
    }

    #[test]
    fn an_ended_session_is_told_once_until_it_answers_again() {
        let mut live = None;
        let (a, b) = ("https://abcdefghij.relay.test", "https://bbbbbbbbbb.relay.test");
        assert!(!tell(&mut live, a, &Outcome::Ended), "signing in on the way to it");
        assert!(!tell(&mut live, a, &Outcome::Ok));
        assert!(!tell(&mut live, a, &Outcome::Retry), "the agent restarting");
        assert!(tell(&mut live, a, &Outcome::Ended));
        assert!(!tell(&mut live, a, &Outcome::Ended), "once per episode");
        assert!(!tell(&mut live, a, &Outcome::Ok));
        assert!(!tell(&mut live, b, &Outcome::Ended), "another computer, not yet open");
        assert!(tell(&mut live, a, &Outcome::Ended), "a new episode");
    }

    #[test]
    fn windows_learns_the_app_id_when_on_and_forgets_it_when_off() {
        let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        let key = r"HKCU\Software\Classes\AppUserModelId\dev.cdash.app";
        let icon = r"C:\Users\o\AppData\Roaming\dev.cdash.app\notify-icon.png";
        assert_eq!(
            aumid_commands(true, icon),
            [
                s(&["add", key, "/v", "DisplayName", "/t", "REG_SZ", "/d", "RC Dashboard", "/f"]),
                s(&["add", key, "/v", "IconUri", "/t", "REG_SZ", "/d", icon, "/f"])
            ]
        );
        assert_eq!(aumid_commands(false, ""), [s(&["delete", key, "/f"])]);
    }

    #[test]
    fn a_note_that_comes_again_after_a_reconnect_is_shown_once() {
        let st = NotifyState::default();
        let shown = |s: &str, k: &str, t: u64| st.record(note_id(s), &WireNote { s: s.into(), p: "p".into(), k: k.into(), t });
        assert!(shown("cdash-a", "error", 5));
        assert!(shown("cdash-b", "error", 5), "another session");
        assert!(!shown("cdash-a", "error", 5), "sent again");
        st.clear(note_id("cdash-a"));
        assert!(!shown("cdash-a", "error", 5), "also once the user has seen it");
        assert!(shown("cdash-a", "ask", 5) && shown("cdash-a", "ask", 6), "something new");
        assert!(shown("cdash-c", "done", 0) && shown("cdash-c", "done", 0), "without a time nothing tells them apart");
    }

    #[test]
    fn a_tap_prefers_extras_then_id_then_latest() {
        let st = NotifyState::default();
        let mut g = st.inner();
        g.shown.insert(7, ("cdash-a".into(), "pa".into()));
        g.latest = Some(("cdash-z".into(), "pz".into()));
        drop(g);
        let pair = |s: &str, p: &str| Some((s.to_string(), p.to_string()));
        assert_eq!(st.pick(pair("x", "y"), Some(7)), pair("x", "y"));
        assert_eq!(st.pick(None, Some(7)), pair("cdash-a", "pa"));
        assert_eq!(st.pick(None, Some(8)), pair("cdash-z", "pz"));
    }
}
