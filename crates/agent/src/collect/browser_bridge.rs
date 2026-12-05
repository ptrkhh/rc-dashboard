//! `GET /api/browser`: stream one tab of a session's Chromium-based browser to
//! the phone over a WebSocket. The phone gets JPEG, H.264 or AV1 frames and a tab list; this
//! side speaks a narrow set of CDP methods and never relays raw CDP either way.
//! Only the newest frame is ever sent, and no faster than the phone shows them.
//! Nothing the browser or the phone sends may reach the log or a close reason:
//! only the fixed categories below.

use super::browser::{browser_ws_url, char_events, clamp_point, key_events, parse_phone, PhoneMsg, Viewport};
use super::cdp::{page_order, Cdp, Event, Sent};
use super::ctx::Ctx;
use super::video::Video;
use super::term::{close_and_drain, ping_interval, send_or_drop};
use axum::extract::ws::{Message, WebSocket};
use base64::Engine;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc::UnboundedReceiver;

/// Bound on the best-effort stop/detach when a view ends.
const CLEANUP: Duration = Duration::from_secs(2);

/// The least time between two frames sent to the phone: 15 a second.
const FRAME_EVERY: Duration = Duration::from_millis(66);

/// One page target. `origin` is a tuple origin or JSON null, never a URL.
#[derive(PartialEq)]
struct Tab {
    id: String,
    title: String,
    origin: Value,
}

/// The tab being streamed: its target id and the CDP session attached to it.
/// `viewport` is the page size of the last frame relayed to the phone; input
/// is dropped until there is one, and it dies with the view.
struct View {
    target: String,
    session: String,
    viewport: Option<Viewport>,
    /// The newest frame not sent yet: its page size and its JPEG, still base64.
    /// A newer frame replaces it, so the phone never gets an old picture.
    latest: Option<(Viewport, String)>,
    /// The pointer's place while the phone holds the left button down.
    held: Option<(f64, f64)>,
    /// This view's encoder when the phone takes video. A new view starts a new
    /// stream, so the phone's first picture of it is a key frame.
    video: Option<Video>,
}

/// When the phone may have its next frame: `FRAME_EVERY` after the last one,
/// and, for a phone that confirms frames (`ack=1`), once it confirmed that one.
struct Pace {
    acks: bool,
    seq: u64,
    confirmed: bool,
    next: tokio::time::Instant,
}

enum Exit {
    /// The phone left; nothing to tell it.
    Phone,
    /// Discovery or connect failed before any view started: 4002.
    NotRunning(&'static str),
    /// The browser's socket closed: 4003.
    Gone,
    /// A required CDP method is missing: 4004.
    Unsupported,
    /// Anything else, as a fixed category: 1011.
    Failed(&'static str),
}

/// Errors from `Cdp` and discovery are already fixed categories
/// (`connect`, `timeout`, `protocol`, `unsupported`); nothing else is logged.
fn failed(e: &'static str) -> Exit {
    match e {
        "unsupported" => Exit::Unsupported,
        // The browser's socket went away mid-session.
        "connect" => Exit::Gone,
        c => Exit::Failed(c),
    }
}

/// The page's tuple origin (`scheme://host[:port]`), or JSON null for an
/// opaque or unparseable URL. Never falls back to the URL itself, which can
/// carry file paths, data or tokens.
fn origin_of(url: &str) -> Value {
    match reqwest::Url::parse(url) {
        Ok(u) if u.origin().is_tuple() => Value::String(u.origin().ascii_serialization()),
        _ => Value::Null,
    }
}

fn tab_of(info: &Value) -> Option<Tab> {
    if info["type"] != "page" {
        return None;
    }
    Some(Tab {
        id: info["targetId"].as_str()?.to_string(),
        title: info["title"].as_str().unwrap_or("").to_string(),
        origin: origin_of(info["url"].as_str().unwrap_or("")),
    })
}

/// Insert or replace by id; `false` when the list already held exactly this.
fn upsert(tabs: &mut Vec<Tab>, tab: Tab) -> bool {
    match tabs.iter_mut().find(|t| t.id == tab.id) {
        Some(t) if *t == tab => false,
        Some(t) => {
            *t = tab;
            true
        }
        None => {
            tabs.push(tab);
            true
        }
    }
}

fn tabs_msg(tabs: &[Tab], view: Option<&View>) -> Message {
    let list: Vec<Value> = tabs.iter().map(|t| json!({"id": t.id, "title": t.title, "origin": t.origin})).collect();
    Message::Text(json!({"tabs": list, "active": view.map(|v| v.target.as_str())}).to_string().into())
}

/// In `/json/list` order (a hint, not activity order), then `getTargets`
/// order: the first page with a web origin, else the first page. Browsers list
/// their own dialogs and WebUI (`edge://`, `chrome://`) as pages too; headed
/// Edge puts a sync dialog that never paints first. Those stay pickable.
fn initial_tab<'a>(tabs: &'a [Tab], order: &[String]) -> Option<&'a Tab> {
    let ranked = || order.iter().filter_map(|id| tabs.iter().find(|t| &t.id == id)).chain(tabs);
    ranked().find(|t| !t.origin.is_null()).or_else(|| ranked().next())
}

async fn start_view(cdp: &Cdp, target: &str, codecs: &str) -> Result<View, &'static str> {
    let r = cdp.call("Target.attachToTarget", json!({"targetId": target, "flatten": true}), None).await?;
    let session = r["sessionId"].as_str().ok_or("protocol")?.to_string();
    let video = Video::new(codecs);
    // A JPEG the encoder reads only crosses loopback, so it can be a good one.
    let quality = if video.is_some() { 90 } else { 60 };
    // A hidden page paints nothing, so its screencast stops. A minimised window's
    // page is hidden, and on Windows so is a covered window's: the view froze
    // whenever the browser lost the foreground. Focus emulation keeps the page
    // shown until this session detaches. Best effort: without it a browser still
    // streams while its window is visible.
    let _ = cdp.call("Emulation.setFocusEmulationEnabled", json!({"enabled": true}), Some(&session)).await;
    cdp.call("Page.enable", json!({}), Some(&session)).await?;
    cdp.call("Page.startScreencast", json!({"format": "jpeg", "quality": quality, "maxWidth": 1280}), Some(&session)).await?;
    Ok(View { target: target.to_string(), session, viewport: None, latest: None, held: None, video })
}

async fn list_tabs(cdp: &Cdp) -> Result<Vec<Tab>, &'static str> {
    let listed = cdp.call("Target.getTargets", json!({}), None).await?;
    let infos = listed["targetInfos"].as_array().ok_or("protocol")?;
    Ok(infos.iter().filter_map(tab_of).collect())
}

async fn select_view(cdp: &Cdp, tabs: &mut Vec<Tab>, id: &str, codecs: &str) -> Result<Option<View>, &'static str> {
    match start_view(cdp, id, codecs).await {
        // A popup can close between the tab list and the attach request.
        Err("protocol") if !list_tabs(cdp).await?.iter().any(|tab| tab.id == id) => {
            tabs.retain(|tab| tab.id != id);
            Ok(None)
        }
        result => result.map(Some),
    }
}

/// Best effort and bounded: the browser, its tab and Playwright stay untouched.
async fn stop_view(cdp: &Cdp, view: &View) {
    let _ = tokio::time::timeout(CLEANUP, async {
        // A page is never left in the middle of a drag.
        if let Some((x, y)) = view.held {
            let up = json!({"type": "mouseReleased", "x": x, "y": y, "button": "left", "clickCount": 1});
            let _ = cdp.call("Input.dispatchMouseEvent", up, Some(&view.session)).await;
        }
        let _ = cdp.call("Page.stopScreencast", json!({}), Some(&view.session)).await;
        let _ = cdp.call("Target.detachFromTarget", json!({"sessionId": view.session}), None).await;
    })
    .await;
}

/// The frame's page size in CSS pixels, `None` unless positive and finite.
/// It is all the phone needs to map a tap on the picture back onto the page.
fn frame_size(m: &Value) -> Option<Viewport> {
    Viewport::new(m["deviceWidth"].as_f64()?, m["deviceHeight"].as_f64()?)
}

/// Keep the frame as the newest and answer the browser at once. A browser left
/// waiting stops after three frames and never resends the ones it dropped,
/// which is how the phone used to end on a stale picture. A frame that cannot
/// be shown is still answered or the browser stops sending.
async fn keep_frame(cdp: &Cdp, view: &mut View, mut e: Event) -> Option<Exit> {
    let p = &mut e.params;
    if let (Some(vp), Value::String(jpeg)) = (frame_size(&p["metadata"]), p["data"].take()) {
        view.latest = Some((vp, jpeg));
    }
    let ack = p["sessionId"].as_u64()?;
    cdp.call("Page.screencastFrameAck", json!({"sessionId": ack}), e.session.as_deref()).await.err().map(failed)
}

/// Metadata text, then the JPEG or the coded video picture (`codec`, `key`). Only a
/// phone that confirms frames gets `seq`, and it gets no further frame until its `ack`.
// shortcut: encoding and the write are awaited in the pump loop, so input waits behind one frame; give them their own task if input lags on a slow link or a slow host.
async fn send_frame(ws: &mut WebSocket, view: &mut View, pace: &mut Pace) -> Option<Exit> {
    let (vp, data) = view.latest.take()?;
    let started = tokio::time::Instant::now(); // encoding counts toward the frame interval
    // Not a JPEG the phone could show: the next frame replaces it.
    let jpeg = base64::engine::general_purpose::STANDARD.decode(data).ok()?;
    let mut frame = json!({"deviceWidth": vp.width, "deviceHeight": vp.height});
    let body = match view.video.take() {
        None => jpeg,
        Some(mut video) => {
            let (video, coded) = tokio::task::spawn_blocking(move || {
                let coded = video.encode(&jpeg);
                (video, coded)
            })
            .await
            .ok()?;
            view.video = Some(video);
            let coded = coded?;
            frame["codec"] = coded.codec.into();
            frame["key"] = coded.key.into();
            coded.data
        }
    };
    pace.seq += 1;
    if pace.acks {
        frame["seq"] = pace.seq.into();
    }
    if !send_or_drop(ws, Message::Text(json!({"frame": frame}).to_string().into())).await
        || !send_or_drop(ws, Message::Binary(body.into())).await
    {
        return Some(Exit::Failed("send"));
    }
    view.viewport = Some(vp);
    pace.confirmed = !pace.acks;
    pace.next = started + FRAME_EVERY;
    None
}

async fn on_event(cdp: &Cdp, ws: &mut WebSocket, tabs: &mut Vec<Tab>, view: &mut Option<View>, e: Event) -> Option<Exit> {
    match e.method.as_str() {
        "Page.screencastFrame" => {
            // A frame from a session that is no longer the viewed one is dropped.
            let v = view.as_mut().filter(|v| Some(v.session.as_str()) == e.session.as_deref())?;
            keep_frame(cdp, v, e).await
        }
        "Target.targetCreated" | "Target.targetInfoChanged" => {
            if !upsert(tabs, tab_of(&e.params["targetInfo"])?) {
                return None; // nothing the phone shows changed
            }
            (!send_or_drop(ws, tabs_msg(tabs, view.as_ref())).await).then_some(Exit::Failed("send"))
        }
        "Target.targetDestroyed" => {
            let id = e.params["targetId"].as_str()?;
            let known = tabs.len();
            tabs.retain(|t| t.id != id);
            if tabs.len() == known {
                return None; // not a page: nothing to show
            }
            // The viewed tab's session died with it: no stop, no detach.
            if view.as_ref().is_some_and(|v| v.target == id) {
                *view = None;
            }
            (!send_or_drop(ws, tabs_msg(tabs, view.as_ref())).await).then_some(Exit::Failed("send"))
        }
        _ => None,
    }
}

/// Leave the old tab (if any) and stream `id`. Input stays off until the new
/// tab's first frame, because the viewport went with the old view.
async fn switch_tab(cdp: &Cdp, ws: &mut WebSocket, tabs: &mut Vec<Tab>, view: &mut Option<View>, id: &str, codecs: &str) -> Option<Exit> {
    if !tabs.iter().any(|t| t.id == id) || view.as_ref().is_some_and(|v| v.target == id) {
        return None;
    }
    match select_view(cdp, tabs, id, codecs).await {
        Ok(Some(v)) => {
            if let Some(old) = view.replace(v) {
                stop_view(cdp, &old).await;
            }
        }
        Ok(None) => {}
        Err(e) => return Some(failed(e)),
    }
    (!send_or_drop(ws, tabs_msg(tabs, view.as_ref())).await).then_some(Exit::Failed("send"))
}

async fn back(cdp: &Cdp, session: Option<&str>) -> Result<(), &'static str> {
    let h = cdp.call("Page.getNavigationHistory", json!({}), session).await?;
    let previous = (h["currentIndex"].as_u64().and_then(|i| i.checked_sub(1)))
        .and_then(|i| h["entries"][i as usize]["id"].as_u64());
    if let Some(entry) = previous {
        cdp.call("Page.navigateToHistoryEntry", json!({"entryId": entry}), session).await?;
    }
    Ok(())
}

/// The CDP calls for one input. Points are clamped to the page; text is one
/// key press per character, never one insert, so one-box-per-digit fields
/// fill. `held` is the pointer's place while the left button is down: a press
/// while held, or a move or release without it, does nothing.
fn input_calls(vp: &Viewport, held: &mut Option<(f64, f64)>, msg: PhoneMsg) -> Vec<(&'static str, Value)> {
    let mouse = |p: Value| ("Input.dispatchMouseEvent", p);
    let key = |p: Value| ("Input.dispatchKeyEvent", p);
    match msg {
        PhoneMsg::Tap(x, y) => {
            let (x, y) = clamp_point(x, y, vp);
            let click = |kind: &str| mouse(json!({"type": kind, "x": x, "y": y, "button": "left", "clickCount": 1}));
            vec![mouse(json!({"type": "mouseMoved", "x": x, "y": y})), click("mousePressed"), click("mouseReleased")]
        }
        PhoneMsg::Scroll { x, y, dx, dy } => {
            let (x, y) = clamp_point(x, y, vp);
            vec![mouse(json!({"type": "mouseWheel", "x": x, "y": y, "deltaX": dx, "deltaY": dy}))]
        }
        PhoneMsg::Press(x, y) if held.is_none() => {
            let (x, y) = clamp_point(x, y, vp);
            *held = Some((x, y));
            vec![
                mouse(json!({"type": "mouseMoved", "x": x, "y": y})),
                mouse(json!({"type": "mousePressed", "x": x, "y": y, "button": "left", "buttons": 1, "clickCount": 1})),
            ]
        }
        PhoneMsg::Move(x, y) | PhoneMsg::Release(x, y) => {
            let Some(from) = *held else { return Vec::new() };
            let to = clamp_point(x, y, vp);
            let mut calls = Vec::new();
            // A release somewhere new is a move there first: pages read the drop point from the last move.
            if to != from {
                calls.push(mouse(json!({"type": "mouseMoved", "x": to.0, "y": to.1, "button": "left", "buttons": 1})));
            }
            *held = Some(to);
            if matches!(msg, PhoneMsg::Release(..)) {
                *held = None;
                calls.push(mouse(json!({"type": "mouseReleased", "x": to.0, "y": to.1, "button": "left", "clickCount": 1})));
            }
            calls
        }
        PhoneMsg::Text(t) => t.chars().flat_map(char_events).map(key).collect(),
        PhoneMsg::Key(k) => key_events(k).unwrap_or_default().into_iter().map(key).collect(),
        PhoneMsg::Press(..) | PhoneMsg::Tab(_) | PhoneMsg::Back | PhoneMsg::Reload | PhoneMsg::Ack(_) => Vec::new(),
    }
}

/// Input written to the browser, oldest first, with the session it went to.
type Inflight = VecDeque<(String, Sent)>;

/// Input not yet answered by the browser. Past this the phone is not read, so
/// a flood waits on the phone's side instead of piling up in the browser.
const MAX_INFLIGHT: usize = 16;

async fn on_phone(cdp: &Cdp, view: &mut Option<View>, inflight: &mut Inflight, msg: PhoneMsg) -> Option<Exit> {
    // With no tab, navigation and input have nowhere to go.
    let v = view.as_mut()?;
    let session = Some(v.session.as_str());
    let done = match msg {
        PhoneMsg::Back => back(cdp, session).await,
        PhoneMsg::Reload => cdp.call("Page.reload", json!({}), session).await.map(drop),
        // Input needs the page size of a frame the phone has been shown. It is
        // written at once and answered later: the browser answers each input
        // only after its next paint, and waiting here held frames back.
        input => match &v.viewport {
            Some(vp) => input_calls(vp, &mut v.held, input).into_iter().try_for_each(|(method, params)| {
                inflight.push_back((v.session.clone(), cdp.send(method, params, session)?));
                Ok(())
            }),
            None => Ok(()),
        },
    };
    done.err().map(failed)
}

async fn pump(
    cdp: &Cdp,
    events: &mut UnboundedReceiver<Event>,
    ws: &mut WebSocket,
    tabs: &mut Vec<Tab>,
    view: &mut Option<View>,
    acks: bool,
    codecs: &str,
) -> Exit {
    // The list goes first; frames queued while attaching follow it.
    if !send_or_drop(ws, tabs_msg(tabs, view.as_ref())).await {
        return Exit::Failed("send");
    }
    let mut ping = ping_interval();
    let mut heard = true;
    let mut pace = Pace { acks, seq: 0, confirmed: true, next: tokio::time::Instant::now() };
    let mut inflight = Inflight::new();
    loop {
        let due = pace.confirmed && view.as_ref().is_some_and(|v| v.latest.is_some());
        tokio::select! {
            _ = tokio::time::sleep_until(pace.next), if due => {
                if let Some(exit) = send_frame(ws, view.as_mut().expect("due"), &mut pace).await { return exit }
            }
            r = async { inflight.front_mut().expect("guarded").1.reply().await }, if !inflight.is_empty() => {
                let (session, _) = inflight.pop_front().expect("guarded");
                // Input to a view that has since ended may fail; that view is gone anyway.
                if let Err(e) = r {
                    if view.as_ref().is_some_and(|v| v.session == session) { return failed(e) }
                }
            }
            _ = ping.tick() => {
                if !std::mem::take(&mut heard) || !send_or_drop(ws, Message::Ping(axum::body::Bytes::new())).await {
                    return Exit::Phone;
                }
            }
            ev = events.recv() => match ev {
                None => return Exit::Gone,
                Some(e) => if let Some(exit) = on_event(cdp, ws, tabs, view, e).await { return exit },
            },
            msg = ws.recv(), if inflight.len() < MAX_INFLIGHT => {
                heard = true;
                match msg {
                    Some(Ok(Message::Text(t))) => match parse_phone(t.as_str()) {
                        // Only the frame last sent counts: an older number changes nothing.
                        Some(PhoneMsg::Ack(n)) => pace.confirmed |= n == pace.seq,
                        Some(PhoneMsg::Tab(id)) => if let Some(exit) = switch_tab(cdp, ws, tabs, view, &id, codecs).await { return exit },
                        Some(m) => if let Some(exit) = on_phone(cdp, view, &mut inflight, m).await { return exit },
                        None => {}
                    },
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => return Exit::Phone,
                    Some(Ok(_)) => {}
                }
            }
        }
    }
}

async fn run(port: u16, acks: bool, codecs: &str, ws: &mut WebSocket) -> Exit {
    let url = match browser_ws_url(port).await {
        Ok(u) => u,
        Err(e) => return Exit::NotRunning(e),
    };
    let (cdp, mut events) = match Cdp::connect(&url).await {
        Ok(c) => c,
        Err(e) => return Exit::NotRunning(e),
    };
    // Discover first, so a tab change cannot fall between the snapshot and the
    // subscription; early events queue and are applied after the list is sent.
    if let Err(e) = cdp.call("Target.setDiscoverTargets", json!({"discover": true}), None).await {
        return failed(e);
    }
    let mut tabs = match list_tabs(&cdp).await {
        Ok(tabs) => tabs,
        Err(e) => return failed(e),
    };
    let mut view = None;
    if let Some(id) = initial_tab(&tabs, &page_order(port).await).map(|tab| tab.id.clone()) {
        match select_view(&cdp, &mut tabs, &id, codecs).await {
            Ok(selected) => view = selected,
            Err(e) => return failed(e),
        }
    }
    let exit = pump(&cdp, &mut events, ws, &mut tabs, &mut view, acks, codecs).await;
    if let Some(v) = &view {
        stop_view(&cdp, v).await;
    }
    exit // `cdp` drops here, closing the socket and ending its tasks
}

/// Run one browser connection to the end, then tell the phone why it ended.
/// `acks`: the phone confirms each frame and is sent the next only after that.
/// `codecs`: what the phone decodes, best first (`av1,h264`); JPEG still goes out if this build encodes none.
pub async fn bridge(ctx: Arc<Ctx>, name: String, port: u16, acks: bool, codecs: String, mut ws: WebSocket) {
    ctx.host.log.push(format!("browser open {name}"));
    let close = match run(port, acks, &codecs, &mut ws).await {
        Exit::Phone => None,
        Exit::Gone => Some((4003, "Browser closed")),
        Exit::NotRunning(c) => {
            ctx.host.log.push(format!("browser failed {name}: {c}"));
            Some((4002, "Browser not running"))
        }
        Exit::Unsupported => {
            ctx.host.log.push(format!("browser failed {name}: unsupported"));
            Some((4004, "Browser view unsupported"))
        }
        Exit::Failed(c) => {
            ctx.host.log.push(format!("browser failed {name}: {c}"));
            Some((1011, "Browser connection failed"))
        }
    };
    if let Some((code, reason)) = close {
        close_and_drain(&mut ws, code, reason).await;
    }
    ctx.host.log.push(format!("browser close {name}"));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::collect::browser::MAP_FILE;
    use crate::collect::cdp::fake::{fake_browser, Call, FakeBrowser};
    use crate::chat::tmux_io::tests::eventually;
    use crate::collect::term::tests::{ have_tmux, status_of, tempdir, Session, Ws};
    use crate::http::serve::{serve, tests::cfg_for, Bound};
    use futures_util::{SinkExt, StreamExt};
    use serde_json::{json, Value};
    use std::path::PathBuf;
    use std::sync::atomic::Ordering;
    use std::time::Duration;
    use tokio_tungstenite::tungstenite::{self, client::IntoClientRequest, Message as WsMsg};

    const WAIT: Duration = Duration::from_secs(5);
    const CANARIES: [&str; 2] = ["CANARY", "typed-text"];
    /// The only CDP methods cdash-agent may call.
    const ALLOWED: [&str; 14] = [
        "Target.getTargets", "Target.setDiscoverTargets", "Target.attachToTarget", "Target.detachFromTarget",
        "Page.enable", "Page.startScreencast", "Page.stopScreencast", "Page.screencastFrameAck",
        "Page.getNavigationHistory", "Page.navigateToHistoryEntry", "Page.reload",
        "Input.dispatchMouseEvent", "Input.dispatchKeyEvent", "Emulation.setFocusEmulationEnabled",
    ];

    struct Rig {
        b: Bound,
        fake: FakeBrowser,
        name: String,
        claude: PathBuf,
        work: PathBuf,
        _s: Session,
    }

    /// A tmux session in `work`, a fake browser, and an agent whose map sends
    /// `work` to that browser. `None` when tmux is missing (the test skips).
    async fn rig(tag: &str, pages: &[(&str, &str, &str)]) -> Option<Rig> {
        if !have_tmux() {
            return None;
        }
        let claude = tempdir(&format!("bb-{tag}"));
        let work = std::fs::canonicalize(tempdir(&format!("bbw-{tag}"))).unwrap();
        let s = Session::in_dir(&format!("bb-{tag}"), &work);
        let fake = fake_browser(pages).await;
        let b = serve(cfg_for(claude.clone())).await.unwrap();
        let rig = Rig { name: s.0.clone(), b, fake, claude, work, _s: s };
        rig.remap(Some(rig.fake.port));
        Some(rig)
    }

    impl Rig {
        /// Point the session's folder at `port`, or at nothing.
        fn remap(&self, port: Option<u16>) {
            let map = port.map(|p| json!({ self.work.to_string_lossy(): p })).unwrap_or_else(|| json!({}));
            std::fs::write(self.claude.join(MAP_FILE), map.to_string()).unwrap();
        }
        async fn open(&self) -> Ws {
            connect(self.b.addr, &format!("name={}", self.name), None).await.unwrap()
        }
        /// Log messages without their `HH:MM:SS ` stamp.
        fn log(&self) -> Vec<String> {
            self.b.ctx.host.log.lines().into_iter().map(|l| l.split_once(' ').map_or(l.clone(), |(_, m)| m.to_string())).collect()
        }
        fn assert_no_canary(&self) {
            for line in self.log() {
                for c in CANARIES {
                    assert!(!line.contains(c), "log line leaks {c}: {line}");
                }
            }
        }
    }

    async fn connect(addr: std::net::SocketAddr, query: &str, origin: Option<&str>) -> Result<Ws, tungstenite::Error> {
        let mut req = format!("ws://{addr}/api/browser?{query}").into_client_request().unwrap();
        if let Some(o) = origin {
            req.headers_mut().insert("origin", o.parse().unwrap());
        }
        tokio_tungstenite::connect_async(req).await.map(|(ws, _)| ws)
    }

    async fn next_msg(ws: &mut Ws) -> WsMsg {
        tokio::time::timeout(WAIT, async {
            loop {
                match ws.next().await {
                    Some(Ok(WsMsg::Ping(_) | WsMsg::Pong(_))) => {}
                    Some(Ok(m)) => return m,
                    other => panic!("socket ended: {other:?}"),
                }
            }
        })
        .await
        .expect("no message within 5s")
    }

    async fn text(ws: &mut Ws) -> Value {
        match next_msg(ws).await {
            WsMsg::Text(t) => serde_json::from_str(t.as_str()).unwrap(),
            m => panic!("expected a text frame, got {m:?}"),
        }
    }

    async fn close_of(ws: &mut Ws) -> (u16, String) {
        loop {
            match next_msg(ws).await {
                WsMsg::Close(Some(f)) => return (u16::from(f.code), f.reason.to_string()),
                WsMsg::Close(None) => panic!("closed without a code"),
                _ => {}
            }
        }
    }

    async fn call_until(fake: &mut FakeBrowser, method: &str) -> (Value, Option<String>) {
        tokio::time::timeout(WAIT, async {
            loop {
                let (m, p, s) = fake.calls.recv().await.expect("fake browser gone");
                if m == method {
                    return (p, s);
                }
            }
        })
        .await
        .unwrap_or_else(|_| panic!("{method} was never called"))
    }

    /// Everything the bridge calls until it has been quiet for `settle`.
    async fn drain_calls(fake: &mut FakeBrowser, settle: Duration) -> Vec<(String, Value, Option<String>)> {
        let mut out = Vec::new();
        while let Ok(Some(c)) = tokio::time::timeout(settle, fake.calls.recv()).await {
            out.push(c);
        }
        out
    }

    fn frame_event(session: &str, data: &str, ack_id: u64, w: f64, h: f64) -> Value {
        json!({"method": "Page.screencastFrame", "sessionId": session, "params": {
            "data": data, "sessionId": ack_id,
            "metadata": {"deviceWidth": w, "deviceHeight": h, "offsetTop": 0, "pageScaleFactor": 1}}})
    }

    fn page_event(method: &str, id: &str, url: &str) -> Value {
        json!({"method": method, "params": {"targetInfo": {"targetId": id, "type": "page", "url": url, "title": "T"}}})
    }

    #[test]
    fn origins_are_tuples_or_null() {
        assert_eq!(origin_of("https://user:pw@b.example:8443/p?q=URL_CANARY#f"), json!("https://b.example:8443"));
        assert_eq!(origin_of("http://a.example/"), json!("http://a.example"));
        for opaque in ["data:text/plain,URL_CANARY", "file:///home/u/secret.html", "about:blank", "javascript:alert(1)", "not a url", ""] {
            assert_eq!(origin_of(opaque), Value::Null, "{opaque:?}");
        }
    }

    #[tokio::test]
    async fn refusals_happen_before_upgrade() {
        let Some(r) = rig("refuse", &[]).await else { return };
        let q = format!("name={}", r.name);
        assert_eq!(status_of(connect(r.b.addr, &q, Some("https://CANARY.example")).await), 403);
        assert_eq!(status_of(connect(r.b.addr, "name=other-CANARY", None).await), 400);
        assert_eq!(status_of(connect(r.b.addr, "name=cdash-missing", None).await), 404);
        r.remap(None);
        assert_eq!(status_of(connect(r.b.addr, &q, None).await), 404, "a session in an unmapped folder");
        let log = r.log();
        for line in ["browser refused: origin", "browser refused: name", "browser refused: session", "browser refused: mapping"] {
            assert!(log.iter().any(|l| l == line), "missing {line:?} in {log:?}");
        }
        r.assert_no_canary();
    }

    /// Nothing but pings reaches the phone for `dur`.
    async fn quiet(ws: &mut Ws, dur: Duration) -> bool {
        tokio::time::timeout(dur, next_msg(ws)).await.is_err()
    }

    #[tokio::test]
    async fn frames_flow_unnumbered_to_a_phone_that_does_not_confirm() {
        let Some(mut r) = rig("frame", &[("P1", "https://a.example/login?x=1", "A")]).await else { return };
        let mut ws = r.open().await;
        let tabs = text(&mut ws).await;
        assert_eq!(tabs["active"], "P1");
        assert_eq!(tabs["tabs"], json!([{"id": "P1", "title": "A", "origin": "https://a.example"}]));
        let (p, s) = call_until(&mut r.fake, "Page.startScreencast").await;
        assert_eq!((p["format"].as_str(), p["quality"].as_u64(), p["maxWidth"].as_u64(), s.as_deref()), (Some("jpeg"), Some(60), Some(1280), Some("S-P1")));

        r.fake.events.send(frame_event("S-P1", "SlBFRw==", 7, 1000.0, 600.0)).unwrap();
        let meta = text(&mut ws).await;
        assert_eq!(meta, json!({"frame": {"deviceWidth": 1000.0, "deviceHeight": 600.0}}));
        assert_eq!(next_msg(&mut ws).await, WsMsg::binary(b"JPEG".to_vec()));
        let (p, s) = call_until(&mut r.fake, "Page.screencastFrameAck").await;
        assert_eq!((p["sessionId"].as_u64(), s.as_deref()), (Some(7), Some("S-P1")));

        // An older client never confirms: the next frame comes all the same.
        r.fake.events.send(frame_event("S-P1", "Qg==", 8, 1000.0, 600.0)).unwrap();
        assert_eq!(text(&mut ws).await, json!({"frame": {"deviceWidth": 1000.0, "deviceHeight": 600.0}}));
        assert_eq!(next_msg(&mut ws).await, WsMsg::binary(b"B".to_vec()));
    }

    #[tokio::test]
    async fn the_browser_is_answered_at_once_and_the_phone_gets_only_the_newest_frame() {
        let Some(mut r) = rig("pace", &[("P1", "https://a.example/", "A")]).await else { return };
        let mut ws = connect(r.b.addr, &format!("name={}&ack=1", r.name), None).await.unwrap();
        text(&mut ws).await;
        call_until(&mut r.fake, "Page.startScreencast").await;
        let frame = |data: &str, id: u64| frame_event("S-P1", data, id, 1000.0, 600.0);
        let numbered = |seq: u64| json!({"frame": {"deviceWidth": 1000.0, "deviceHeight": 600.0, "seq": seq}});

        r.fake.events.send(frame("QQ==", 1)).unwrap();
        assert_eq!(text(&mut ws).await, numbered(1));
        assert_eq!(next_msg(&mut ws).await, WsMsg::binary(b"A".to_vec()));

        // The phone has not confirmed: the browser is answered anyway, the phone gets nothing.
        r.fake.events.send(frame("Qg==", 2)).unwrap();
        r.fake.events.send(frame("Qw==", 3)).unwrap();
        let acks: Vec<u64> = drain_calls(&mut r.fake, SETTLE).await.into_iter()
            .filter(|(m, ..)| m == "Page.screencastFrameAck").filter_map(|(_, p, _)| p["sessionId"].as_u64()).collect();
        assert_eq!(acks, vec![1, 2, 3]);
        assert!(quiet(&mut ws, SETTLE).await, "a frame was sent before the last one was confirmed");

        // Confirmed: the newest waiting frame comes, the one before it never does.
        send(&mut ws, json!({"ack": 1})).await;
        assert_eq!(text(&mut ws).await, numbered(2));
        assert_eq!(next_msg(&mut ws).await, WsMsg::binary(b"C".to_vec()));

        // An old number confirms nothing.
        r.fake.events.send(frame("RA==", 4)).unwrap();
        send(&mut ws, json!({"ack": 1})).await;
        assert!(quiet(&mut ws, SETTLE).await, "an old ack released a frame");
        send(&mut ws, json!({"ack": 2})).await;
        assert_eq!(text(&mut ws).await, numbered(3));
        assert_eq!(next_msg(&mut ws).await, WsMsg::binary(b"D".to_vec()));
    }

    #[cfg(feature = "h264")]
    #[tokio::test]
    async fn a_phone_that_takes_h264_gets_a_key_frame_then_deltas() {
        video_stream("h264", "h264", "avc1.42", &[0, 0, 0, 1]).await; // an Annex B access unit
    }

    #[cfg(feature = "av1")]
    #[tokio::test]
    async fn a_phone_that_takes_av1_first_gets_av1() {
        video_stream("av1", "av1,h264", "av01.0.", &[0x12, 0]).await; // a temporal unit's delimiter
    }

    #[cfg(feature = "h264")]
    async fn video_stream(name: &str, video: &str, codec: &str, starts: &[u8]) {
        let Some(mut r) = rig(name, &[("P1", "https://a.example/", "A")]).await else { return };
        let mut ws = connect(r.b.addr, &format!("name={}&ack=1&video={video}", r.name), None).await.unwrap();
        text(&mut ws).await;
        let (p, _) = call_until(&mut r.fake, "Page.startScreencast").await;
        assert_eq!(p["quality"], 90, "the encoder's input only crosses loopback");
        // Not a JPEG: nothing is coded and nothing is sent.
        r.fake.events.send(frame_event("S-P1", "SlBFRw==", 1, 64.0, 48.0)).unwrap();
        let jpeg = base64::engine::general_purpose::STANDARD.encode(include_bytes!("testdata/frame-64x48.jpg"));
        for (seq, key) in [(1, true), (2, false)] {
            r.fake.events.send(frame_event("S-P1", &jpeg, 1 + seq, 64.0, 48.0)).unwrap();
            let f = &text(&mut ws).await["frame"];
            assert_eq!((f["seq"].as_u64(), f["key"].as_bool(), f["deviceWidth"].as_f64()), (Some(seq), Some(key), Some(64.0)));
            assert!(f["codec"].as_str().is_some_and(|c| c.starts_with(codec)), "{f}");
            match next_msg(&mut ws).await {
                WsMsg::Binary(b) => assert!(b.starts_with(starts), "{:02x?}", &b[..8]),
                m => panic!("expected the coded frame, got {m:?}"),
            }
            send(&mut ws, json!({"ack": seq})).await;
        }
    }

    #[tokio::test]
    async fn a_frame_with_bad_metadata_is_acked_but_never_relayed() {
        let Some(mut r) = rig("badframe", &[("P1", "https://a.example/", "A")]).await else { return };
        let mut ws = r.open().await;
        text(&mut ws).await;
        call_until(&mut r.fake, "Page.startScreencast").await;
        for (i, (w, h)) in [(0.0, 600.0), (1000.0, -1.0)].into_iter().enumerate() {
            r.fake.events.send(frame_event("S-P1", "QkFE", 100 + i as u64, w, h)).unwrap();
        }
        r.fake.events.send(frame_event("S-P1", "!!not base64!!", 102, 1000.0, 600.0)).unwrap();
        r.fake.events.send(frame_event("S-OLD", "T0xE", 103, 1000.0, 600.0)).unwrap();
        r.fake.events.send(frame_event("S-P1", "R09PRA==", 104, 1000.0, 600.0)).unwrap();
        assert_eq!(text(&mut ws).await["frame"]["deviceWidth"], 1000.0);
        assert_eq!(next_msg(&mut ws).await, WsMsg::binary(b"GOOD".to_vec()), "only the valid frame reaches the phone");
        let acks: Vec<u64> = drain_calls(&mut r.fake, Duration::from_millis(300)).await.into_iter()
            .filter(|(m, ..)| m == "Page.screencastFrameAck").filter_map(|(_, p, _)| p["sessionId"].as_u64()).collect();
        assert_eq!(acks, vec![100, 101, 102, 104], "bad frames are acked so the stream keeps flowing; a stale session's frame is ignored");
    }

    #[tokio::test]
    async fn browser_not_running_closes_4002() {
        let Some(r) = rig("down", &[]).await else { return };
        let dead = { let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap(); l.local_addr().unwrap().port() };
        r.remap(Some(dead));
        let mut ws = r.open().await;
        assert_eq!(close_of(&mut ws).await, (4002, "Browser not running".to_string()));
    }

    #[tokio::test]
    async fn browser_going_away_closes_4003() {
        let Some(r) = rig("gone", &[("P1", "https://a.example/", "A")]).await else { return };
        let mut ws = r.open().await;
        text(&mut ws).await;
        r.fake.drop_socket.notify_one();
        assert_eq!(close_of(&mut ws).await, (4003, "Browser closed".to_string()));
    }

    #[tokio::test]
    async fn log_never_contains_urls() {
        let Some(r) = rig("log", &[("P1", "https://a.example/secret?token=URL_CANARY", "TITLE_CANARY")]).await else { return };
        let mut ws = r.open().await;
        text(&mut ws).await;
        ws.send(WsMsg::Close(None)).await.unwrap();
        let open = format!("browser open {}", r.name);
        let close = format!("browser close {}", r.name);
        eventually("close is logged", || r.log().contains(&close)).await;
        let log = r.log();
        assert!(log.contains(&open), "{log:?}");
        assert!(log.iter().all(|l| !l.contains("a.example")), "{log:?}");
        r.assert_no_canary();
    }

    #[tokio::test]
    async fn errors_never_expose_canaries() {
        let canary = "https://secret.example/?token=URL_CANARY TITLE_CANARY typed-text";
        let err = |code: i64| Some(json!({"error": {"code": code, "message": canary}}));

        // Discovery fails with a hostile body.
        let Some(r) = rig("canary-disc", &[]).await else { return };
        let hostile = crate::collect::browser::tests::serve(axum::Router::new().fallback(move || async move {
            (axum::http::StatusCode::INTERNAL_SERVER_ERROR, canary)
        })).await;
        r.remap(Some(hostile));
        assert_eq!(close_of(&mut r.open().await).await, (4002, "Browser not running".to_string()));
        r.assert_no_canary();

        // A CDP call fails while streaming starts.
        let Some(r) = rig("canary-cdp", &[("P1", "https://a.example/", "A")]).await else { return };
        r.fake.replies.lock().unwrap().insert("Page.startScreencast".into(), err(-32000));
        assert_eq!(close_of(&mut r.open().await).await, (1011, "Browser connection failed".to_string()));
        eventually("failure is logged", || r.log().contains(&format!("browser failed {}: protocol", r.name))).await;
        r.assert_no_canary();
    }

    #[tokio::test]
    async fn the_viewed_page_paints_while_its_window_is_covered() {
        // Windows Chrome hides the page of a covered window and its screencast
        // stops; focus emulation keeps it shown. A browser without it still streams.
        let missing = json!({"error": {"code": -32601, "message": "URL_CANARY"}});
        for (tag, reply) in [("focus", None), ("focus-missing", Some(missing))] {
            let Some(mut r) = rig(tag, &[("P1", "https://a.example/", "A")]).await else { return };
            if reply.is_some() {
                r.fake.replies.lock().unwrap().insert("Emulation.setFocusEmulationEnabled".into(), reply);
            }
            let mut ws = r.open().await;
            assert_eq!(text(&mut ws).await["active"], "P1", "{tag}");
            let (p, s) = call_until(&mut r.fake, "Emulation.setFocusEmulationEnabled").await;
            assert_eq!((p, s.as_deref()), (json!({"enabled": true}), Some("S-P1")), "{tag}");
            call_until(&mut r.fake, "Page.startScreencast").await; // after it: the first frame is a painted one
            r.fake.events.send(frame_event("S-P1", "SlBFRw==", 1, 1000.0, 600.0)).unwrap();
            assert_eq!(text(&mut ws).await["frame"]["deviceWidth"], 1000.0, "{tag}");
            r.assert_no_canary();
        }
    }

    #[tokio::test]
    async fn missing_cdp_method_closes_4004() {
        let Some(r) = rig("unsupported", &[("P1", "https://a.example/", "A")]).await else { return };
        r.fake.replies.lock().unwrap().insert(
            "Page.startScreencast".into(),
            Some(json!({"error": {"code": -32601, "message": "URL_CANARY"}})),
        );
        assert_eq!(close_of(&mut r.open().await).await, (4004, "Browser view unsupported".to_string()));
        r.assert_no_canary();
    }

    #[tokio::test]
    async fn opaque_origins_are_null() {
        let pages = [
            ("D", "data:text/plain,URL_CANARY", "d"),
            ("F", "file:///home/u/URL_CANARY.html", "f"),
            ("B", "not a url URL_CANARY", "b"),
            ("H", "https://user:pw@b.example/p/URL_CANARY?q=URL_CANARY#URL_CANARY", "h"),
        ];
        let Some(r) = rig("origins", &pages).await else { return };
        let tabs = text(&mut r.open().await).await;
        let origins: Vec<Value> = tabs["tabs"].as_array().unwrap().iter().map(|t| t["origin"].clone()).collect();
        assert_eq!(origins, vec![Value::Null, Value::Null, Value::Null, json!("https://b.example")]);
        assert!(!tabs.to_string().contains("URL_CANARY"), "{tabs}");
    }

    #[tokio::test]
    async fn phone_close_detaches_without_closing_browser() {
        for (tag, failing_cleanup) in [("detach", false), ("detach-fail", true)] {
            let Some(mut r) = rig(tag, &[("P1", "https://a.example/", "A")]).await else { return };
            if failing_cleanup {
                r.fake.replies.lock().unwrap().insert(
                    "Page.stopScreencast".into(),
                    Some(json!({"error": {"code": -32000, "message": "URL_CANARY"}})),
                );
            }
            let mut ws = r.open().await;
            text(&mut ws).await;
            ws.send(WsMsg::Close(None)).await.unwrap();
            eventually("the CDP socket closes", || r.fake.connections.load(Ordering::SeqCst) == 0).await;
            let calls = drain_calls(&mut r.fake, Duration::from_millis(300)).await;
            let find = |m: &str| calls.iter().find(|(c, ..)| c == m);
            assert_eq!(find("Page.stopScreencast").and_then(|c| c.2.clone()).as_deref(), Some("S-P1"), "{tag}");
            assert_eq!(find("Target.detachFromTarget").and_then(|c| c.1["sessionId"].as_str().map(str::to_string)).as_deref(), Some("S-P1"), "{tag}: detach even when stop failed");
            for (m, ..) in &calls {
                assert!(ALLOWED.contains(&m.as_str()), "{m} is not an allowed CDP method");
            }
            r.assert_no_canary();
        }
    }

    #[tokio::test]
    async fn a_web_page_is_viewed_before_the_browsers_own_pages() {
        // Headed Edge 157 lists its sync dialog as a page, first; it never paints.
        let pages = [("D", "edge://sync-confirmation-dialog/", "We are now syncing"), ("P1", "https://a.example/", "A")];
        let Some(mut r) = rig("webfirst", &pages).await else { return };
        let mut ws = r.open().await;
        let tabs = text(&mut ws).await;
        assert_eq!(tabs["active"], "P1", "{tabs}");
        assert_eq!(tabs["tabs"].as_array().unwrap().len(), 2, "the browser's own page stays pickable");
        let (p, _) = call_until(&mut r.fake, "Target.attachToTarget").await;
        assert_eq!(p["targetId"], "P1");
    }

    #[tokio::test]
    async fn no_pages_waits_for_user_selection() {
        let Some(mut r) = rig("nopages", &[]).await else { return };
        let mut ws = r.open().await;
        assert_eq!(text(&mut ws).await, json!({"tabs": [], "active": null}));
        r.fake.events.send(page_event("Target.targetCreated", "P9", "https://z.example/")).unwrap();
        assert_eq!(text(&mut ws).await, json!({"tabs": [{"id": "P9", "title": "T", "origin": "https://z.example"}], "active": null}));
        let calls = drain_calls(&mut r.fake, Duration::from_millis(300)).await;
        assert!(calls.iter().all(|(m, ..)| m != "Target.attachToTarget" && m != "Page.startScreencast"), "{calls:?}");
    }

    async fn send(ws: &mut Ws, v: Value) {
        ws.send(WsMsg::text(v.to_string())).await.unwrap();
    }

    fn only<'a>(calls: &'a [Call], method: &str) -> Vec<&'a Call> {
        calls.iter().filter(|(m, ..)| m == method).collect()
    }

    const SETTLE: Duration = Duration::from_millis(250);

    /// Phone connected, first frame (1000x600 on P1) shown, setup calls drained.
    async fn viewing(tag: &str, pages: &[(&str, &str, &str)]) -> Option<(Rig, Ws)> {
        let mut r = rig(tag, pages).await?;
        let mut ws = r.open().await;
        text(&mut ws).await;
        call_until(&mut r.fake, "Page.startScreencast").await;
        r.fake.events.send(frame_event("S-P1", "SlBFRw==", 1, 1000.0, 600.0)).unwrap();
        text(&mut ws).await;
        next_msg(&mut ws).await;
        drain_calls(&mut r.fake, SETTLE).await;
        Some((r, ws))
    }

    #[tokio::test]
    async fn input_before_first_frame_is_dropped() {
        let Some(mut r) = rig("noframe", &[("P1", "https://a.example/", "A")]).await else { return };
        let mut ws = r.open().await;
        text(&mut ws).await;
        call_until(&mut r.fake, "Page.startScreencast").await;
        send(&mut ws, json!({"tap": [5, 5]})).await;
        let early = drain_calls(&mut r.fake, SETTLE).await;
        assert!(only(&early, "Input.dispatchMouseEvent").is_empty(), "{early:?}");
        r.fake.events.send(frame_event("S-P1", "SlBFRw==", 1, 1000.0, 600.0)).unwrap();
        text(&mut ws).await;
        next_msg(&mut ws).await;
        send(&mut ws, json!({"tap": [2000, -1]})).await;
        let calls = drain_calls(&mut r.fake, SETTLE).await;
        let mouse = only(&calls, "Input.dispatchMouseEvent");
        let kinds: Vec<_> = mouse.iter().map(|c| c.1["type"].as_str().unwrap()).collect();
        assert_eq!(kinds, ["mouseMoved", "mousePressed", "mouseReleased"]);
        for c in &mouse {
            assert_eq!((c.1["x"].as_f64(), c.1["y"].as_f64(), c.2.as_deref()), (Some(1000.0), Some(0.0), Some("S-P1")));
        }
        assert_eq!((mouse[1].1["button"].as_str(), mouse[1].1["clickCount"].as_u64()), (Some("left"), Some(1)));
    }

    #[tokio::test]
    async fn scroll_becomes_a_clamped_wheel_event() {
        let Some((mut r, mut ws)) = viewing("scroll", &[("P1", "https://a.example/", "A")]).await else { return };
        send(&mut ws, json!({"scroll": [-3, 700, 4, -25]})).await;
        let calls = drain_calls(&mut r.fake, SETTLE).await;
        let wheel = only(&calls, "Input.dispatchMouseEvent");
        assert_eq!(wheel.len(), 1);
        let p = &wheel[0].1;
        assert_eq!((p["type"].as_str(), p["x"].as_f64(), p["y"].as_f64(), p["deltaX"].as_f64(), p["deltaY"].as_f64()), (Some("mouseWheel"), Some(0.0), Some(600.0), Some(4.0), Some(-25.0)));
    }

    /// Each mouse call as (type, x, y, buttons held).
    fn mouse_calls(calls: &[Call]) -> Vec<(String, f64, f64, u64)> {
        only(calls, "Input.dispatchMouseEvent").iter()
            .map(|c| (c.1["type"].as_str().unwrap().to_string(), c.1["x"].as_f64().unwrap(), c.1["y"].as_f64().unwrap(), c.1["buttons"].as_u64().unwrap_or(0)))
            .collect()
    }

    #[tokio::test]
    async fn press_move_release_hold_the_left_button() {
        let Some((mut r, mut ws)) = viewing("drag", &[("P1", "https://a.example/", "A")]).await else { return };
        let ev = |t: &str, x: f64, y: f64, b: u64| (t.to_string(), x, y, b);
        for m in [json!({"press": [10, 20]}), json!({"move": [30, 40]}), json!({"release": [30, 40]})] {
            send(&mut ws, m).await;
        }
        let calls = drain_calls(&mut r.fake, SETTLE).await;
        assert_eq!(mouse_calls(&calls), [
            ev("mouseMoved", 10.0, 20.0, 0), ev("mousePressed", 10.0, 20.0, 1),
            ev("mouseMoved", 30.0, 40.0, 1), ev("mouseReleased", 30.0, 40.0, 0),
        ]);
        let mouse = only(&calls, "Input.dispatchMouseEvent");
        for c in &mouse[1..] {
            assert_eq!(c.1["button"], "left", "{c:?}");
        }
        assert_eq!((mouse[1].1["clickCount"].as_u64(), mouse[3].1["clickCount"].as_u64()), (Some(1), Some(1)));

        // Nothing is held: a move or a release does nothing.
        send(&mut ws, json!({"move": [1, 1]})).await;
        send(&mut ws, json!({"release": [2, 2]})).await;
        assert!(mouse_calls(&drain_calls(&mut r.fake, SETTLE).await).is_empty());

        // A release somewhere new moves there first, clamped to the page.
        send(&mut ws, json!({"press": [10, 20]})).await;
        send(&mut ws, json!({"release": [2000, 50]})).await;
        assert_eq!(mouse_calls(&drain_calls(&mut r.fake, SETTLE).await), [
            ev("mouseMoved", 10.0, 20.0, 0), ev("mousePressed", 10.0, 20.0, 1),
            ev("mouseMoved", 1000.0, 50.0, 1), ev("mouseReleased", 1000.0, 50.0, 0),
        ]);
    }

    #[tokio::test]
    async fn a_held_button_is_let_go_when_the_view_ends() {
        let pages = [("P1", "https://a.example/", "A"), ("P2", "https://b.example/", "B")];
        let Some((mut r, mut ws)) = viewing("held", &pages).await else { return };
        send(&mut ws, json!({"press": [10, 20]})).await;
        send(&mut ws, json!({"move": [30, 40]})).await;
        drain_calls(&mut r.fake, SETTLE).await;
        send(&mut ws, json!({"tab": "P2"})).await;
        let calls = drain_calls(&mut r.fake, SETTLE).await;
        let up = calls.iter().position(|c| c.0 == "Input.dispatchMouseEvent").expect("the button was left down");
        let stop = calls.iter().position(|c| c.0 == "Page.stopScreencast").unwrap();
        assert!(up < stop, "{calls:?}");
        assert_eq!((calls[up].1["type"].as_str(), calls[up].1["x"].as_f64(), calls[up].1["y"].as_f64(), calls[up].2.as_deref()),
            (Some("mouseReleased"), Some(30.0), Some(40.0), Some("S-P1")));
    }

    #[tokio::test]
    async fn text_becomes_key_presses() {
        let Some((mut r, mut ws)) = viewing("text", &[("P1", "https://a.example/", "A")]).await else { return };
        send(&mut ws, json!({"text": "a$"})).await;
        let calls = drain_calls(&mut r.fake, SETTLE).await;
        let keys: Vec<_> = only(&calls, "Input.dispatchKeyEvent").iter().map(|c| (c.1["type"].as_str().unwrap().to_string(), c.1["text"].as_str().map(str::to_string), c.1["windowsVirtualKeyCode"].as_u64())).collect();
        assert_eq!(keys, vec![
            ("keyDown".to_string(), Some("a".to_string()), Some(65)), ("keyUp".to_string(), None, Some(65)),
            ("keyDown".to_string(), Some("$".to_string()), None), ("keyUp".to_string(), None, None),
        ]);
        assert!(calls.iter().all(|(m, ..)| m != "Input.insertText"), "text is never one insert");
    }

    #[tokio::test]
    async fn backspace_has_vk_8() {
        let Some((mut r, mut ws)) = viewing("bksp", &[("P1", "https://a.example/", "A")]).await else { return };
        send(&mut ws, json!({"key": "Backspace"})).await;
        let calls = drain_calls(&mut r.fake, SETTLE).await;
        let keys = only(&calls, "Input.dispatchKeyEvent");
        let seen: Vec<_> = keys.iter().map(|c| (c.1["type"].as_str().unwrap(), c.1["windowsVirtualKeyCode"].as_u64())).collect();
        assert_eq!(seen, [("rawKeyDown", Some(8)), ("keyUp", Some(8))]);
    }

    #[tokio::test]
    async fn tab_switch_and_close() {
        let Some((mut r, mut ws)) = viewing("tabs", &[("P1", "https://a.example/", "A"), ("P2", "https://b.example/", "B")]).await else { return };
        send(&mut ws, json!({"tab": "nope"})).await;
        send(&mut ws, json!({"tab": "P1"})).await;
        let none = drain_calls(&mut r.fake, SETTLE).await;
        assert!(none.is_empty(), "an unlisted tab and the tab already shown make no calls: {none:?}");

        send(&mut ws, json!({"tab": "P2"})).await;
        let tabs = text(&mut ws).await;
        assert_eq!(tabs["active"], "P2");
        let calls = drain_calls(&mut r.fake, SETTLE).await;
        let attach = only(&calls, "Target.attachToTarget");
        assert_eq!(attach.len(), 1);
        assert_eq!(attach[0].1["targetId"], "P2");
        assert_eq!(only(&calls, "Page.stopScreencast")[0].2.as_deref(), Some("S-P1"), "the old view is stopped");

        r.fake.events.send(page_event("Target.targetCreated", "P3", "https://c.example/")).unwrap();
        let tabs = text(&mut ws).await;
        assert_eq!((tabs["active"].clone(), tabs["tabs"].as_array().unwrap().len()), (json!("P2"), 3));

        r.fake.events.send(frame_event("S-P2", "SlBFRw==", 2, 500.0, 300.0)).unwrap();
        text(&mut ws).await;
        next_msg(&mut ws).await;
        r.fake.events.send(json!({"method": "Target.targetDestroyed", "params": {"targetId": "P2"}})).unwrap();
        let tabs = text(&mut ws).await;
        assert_eq!(tabs["active"], Value::Null);
        assert_eq!(tabs["tabs"].as_array().unwrap().len(), 2);
        drain_calls(&mut r.fake, SETTLE).await;
        send(&mut ws, json!({"text": "x"})).await;
        let after = drain_calls(&mut r.fake, SETTLE).await;
        assert!(after.is_empty(), "no input once the viewed tab is gone: {after:?}");
    }

    #[tokio::test]
    async fn picking_a_disappearing_popup_keeps_the_current_view() {
        let Some((r, mut ws)) = viewing("popup-gone", &[("P1", "https://a.example/", "A"), ("P2", "https://b.example/", "B")]).await else { return };
        {
            let mut replies = r.fake.replies.lock().unwrap();
            replies.insert("Target.attachToTarget".into(), Some(json!({"error": {"code": -32602}})));
            replies.insert("Target.getTargets".into(), Some(json!({"result": {"targetInfos": [
                {"targetId": "P1", "type": "page", "url": "https://a.example/", "title": "A"}
            ]}})));
        }
        send(&mut ws, json!({"tab": "P2"})).await;
        let tabs = text(&mut ws).await;
        assert_eq!(tabs["active"], "P1");
        assert_eq!(tabs["tabs"].as_array().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn back_uses_the_previous_entry_id() {
        let Some((mut r, mut ws)) = viewing("back", &[("P1", "https://a.example/", "A")]).await else { return };
        send(&mut ws, json!({"nav": "back"})).await;
        send(&mut ws, json!({"nav": "reload"})).await;
        let calls = drain_calls(&mut r.fake, SETTLE).await;
        let nav = only(&calls, "Page.navigateToHistoryEntry");
        assert_eq!((nav.len(), nav[0].1["entryId"].as_u64(), nav[0].2.as_deref()), (1, Some(10), Some("S-P1")));
        assert_eq!(only(&calls, "Page.reload")[0].2.as_deref(), Some("S-P1"));
    }

    #[tokio::test]
    async fn back_at_the_first_entry_does_nothing() {
        let Some((mut r, mut ws)) = viewing("back0", &[("P1", "https://a.example/", "A")]).await else { return };
        r.fake.replies.lock().unwrap().insert(
            "Page.getNavigationHistory".into(),
            Some(json!({"result": {"currentIndex": 0, "entries": [{"id": 10}]}})),
        );
        send(&mut ws, json!({"nav": "back"})).await;
        let calls = drain_calls(&mut r.fake, SETTLE).await;
        assert_eq!(only(&calls, "Page.getNavigationHistory").len(), 1, "Back looked at the history: {calls:?}");
        assert!(only(&calls, "Page.navigateToHistoryEntry").is_empty(), "{calls:?}");
    }

    #[tokio::test]
    async fn old_frames_cannot_enable_input_after_tab_switch() {
        let Some((mut r, mut ws)) = viewing("stale", &[("P1", "https://a.example/", "A"), ("P2", "https://b.example/", "B")]).await else { return };
        send(&mut ws, json!({"tab": "P2"})).await;
        text(&mut ws).await;
        drain_calls(&mut r.fake, SETTLE).await;

        // A queued frame from the old session, then input: nothing.
        r.fake.events.send(frame_event("S-P1", "T0xE", 50, 1000.0, 600.0)).unwrap();
        tokio::time::sleep(SETTLE).await;
        send(&mut ws, json!({"tap": [5, 5]})).await;
        // A frame for the new tab with an unusable size does not enable input either.
        r.fake.events.send(frame_event("S-P2", "QkFE", 51, 0.0, 300.0)).unwrap();
        tokio::time::sleep(SETTLE).await;
        send(&mut ws, json!({"text": "x"})).await;
        let calls = drain_calls(&mut r.fake, SETTLE).await;
        assert!(calls.iter().all(|(m, ..)| !m.starts_with("Input.")), "input reached the browser: {calls:?}");
        assert!(only(&calls, "Page.screencastFrameAck").iter().all(|c| c.2.as_deref() == Some("S-P2")), "the old session's frame is not acked");

        // Only a valid frame from the new tab sets the viewport, and clamping uses it.
        r.fake.events.send(frame_event("S-P2", "SlBFRw==", 52, 500.0, 300.0)).unwrap();
        text(&mut ws).await;
        next_msg(&mut ws).await;
        send(&mut ws, json!({"tap": [9999, 9999]})).await;
        let calls = drain_calls(&mut r.fake, SETTLE).await;
        let mouse = only(&calls, "Input.dispatchMouseEvent");
        assert_eq!(mouse.len(), 3);
        for c in mouse {
            assert_eq!((c.1["x"].as_f64(), c.1["y"].as_f64(), c.2.as_deref()), (Some(500.0), Some(300.0), Some("S-P2")));
        }
    }

    #[tokio::test]
    async fn closed_tab_can_be_replaced() {
        let Some((mut r, mut ws)) = viewing("closed", &[("P1", "https://a.example/", "A"), ("P2", "https://b.example/", "B")]).await else { return };
        r.fake.events.send(json!({"method": "Target.targetDestroyed", "params": {"targetId": "P1"}})).unwrap();
        assert_eq!(text(&mut ws).await["active"], Value::Null);
        drain_calls(&mut r.fake, SETTLE).await;
        send(&mut ws, json!({"nav": "back"})).await;
        send(&mut ws, json!({"nav": "reload"})).await;
        let idle = drain_calls(&mut r.fake, SETTLE).await;
        assert!(idle.is_empty(), "back/reload with no active tab: {idle:?}");

        send(&mut ws, json!({"tab": "P2"})).await;
        assert_eq!(text(&mut ws).await["active"], "P2");
        let calls = drain_calls(&mut r.fake, SETTLE).await;
        assert_eq!(only(&calls, "Target.attachToTarget")[0].1["targetId"], "P2");
        assert!(only(&calls, "Page.stopScreencast").is_empty() && only(&calls, "Target.detachFromTarget").is_empty(), "the destroyed session is not called: {calls:?}");
    }

    #[tokio::test]
    async fn non_page_targets_do_not_disturb_the_list() {
        let Some((r, mut ws)) = viewing("nonpage", &[("P1", "https://a.example/", "A")]).await else { return };
        r.fake.events.send(json!({"method": "Target.targetCreated", "params": {"targetInfo": {"targetId": "W1", "type": "service_worker", "url": "https://a.example/sw.js"}}})).unwrap();
        r.fake.events.send(json!({"method": "Target.targetDestroyed", "params": {"targetId": "W1"}})).unwrap();
        r.fake.events.send(json!({"method": "Target.targetInfoChanged", "params": {"targetInfo": {"targetId": "P1", "type": "page", "url": "https://a.example/", "title": "A"}}})).unwrap();
        r.fake.events.send(page_event("Target.targetInfoChanged", "P1", "https://a.example/next")).unwrap();
        let tabs = text(&mut ws).await;
        assert_eq!(tabs["tabs"].as_array().unwrap().len(), 1, "the first list update is P1's own: {tabs}");
        assert_eq!(tabs["tabs"][0]["title"], "T", "an update that changes nothing shown is not sent: {tabs}");
        assert_eq!(tabs["active"], "P1");
    }

    #[tokio::test]
    async fn input_failures_never_expose_canaries() {
        let Some((r, mut ws)) = viewing("inputfail", &[("P1", "https://a.example/", "A")]).await else { return };
        r.fake.replies.lock().unwrap().insert(
            "Input.dispatchKeyEvent".into(),
            Some(json!({"error": {"code": -32000, "message": "https://secret.example/?URL_CANARY typed-text"}})),
        );
        send(&mut ws, json!({"text": "typed-text"})).await;
        assert_eq!(close_of(&mut ws).await, (1011, "Browser connection failed".to_string()));
        eventually("failure is logged", || r.log().contains(&format!("browser failed {}: protocol", r.name))).await;
        r.assert_no_canary();
    }
}
