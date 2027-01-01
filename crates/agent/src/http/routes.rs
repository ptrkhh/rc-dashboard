use crate::account::web::RelayVisit;
use crate::auth::cookie::{cookie, COOKIE_NAME_SECURE};
use crate::collect::browse::list_dirs;
use crate::collect::ctx::Ctx;
use crate::collect::places::read_places;
use crate::collect::sessions::{collect_sessions, RESUMABLE_CEILING, RESUMABLE_MAX};
use crate::collect::validate::{BadRequest, Refused};
use crate::parse::search::Query as SearchQuery;
use crate::sites::address::{local_origin, relay_origin};
use crate::sites::find::{find, Found};
use crate::sites::front::{debugging, own_port, refused, Door};
use crate::sites::sessions::Live;
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, OnceLock};

/// Mirrors the error shape of `server.js:41`: a status and `{ error: message }`.
pub struct ApiError {
    pub status: StatusCode,
    pub message: String,
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.status, Json(serde_json::json!({ "error": self.message }))).into_response()
    }
}

impl From<BadRequest> for ApiError {
    fn from(e: BadRequest) -> Self {
        Self { status: StatusCode::BAD_REQUEST, message: e.0 }
    }
}

impl From<Refused> for ApiError {
    fn from(e: Refused) -> Self {
        match e {
            Refused::BadRequest(m) => Self { status: StatusCode::BAD_REQUEST, message: m },
            Refused::Failed(m) => Self { status: StatusCode::INTERNAL_SERVER_ERROR, message: m },
        }
    }
}

/// `/api/sessions` is the one route that answers 500 rather than 400 on
/// failure, and logs first (`server.js:34`). In practice it cannot fail: every
/// fallible step inside `collect_sessions` already degrades to a default.
pub async fn get_sessions(
    State(ctx): State<Arc<Ctx>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    // `?resumable=N` is how "Show more" asks for a longer list.
    let limit = q
        .get("resumable")
        .and_then(|n| n.parse::<usize>().ok())
        .unwrap_or(RESUMABLE_MAX)
        .min(RESUMABLE_CEILING);
    // Text to match, never a pattern: the matcher trims and cuts it, and a blank one is no search.
    let query = q.get("q").and_then(|text| SearchQuery::parse(text));
    Json(collect_sessions(&ctx, limit, query.as_ref()).await).into_response()
}

/// The past sessions of one folder, or of all without `dir`, a page at a time. `dir` is only compared with theirs, never opened.
pub async fn get_past(State(ctx): State<Arc<Ctx>>, Query(q): Query<HashMap<String, String>>) -> Result<Response, ApiError> {
    let dir = q.get("dir").map(String::as_str);
    let before = match q.get("before") {
        // "NaN" and "inf" parse too.
        Some(b) => Some(b.parse().ok().filter(|b: &f64| b.is_finite()).ok_or_else(|| BadRequest(format!("bad before: {b}")))?),
        None => None,
    };
    Ok(Json(crate::collect::past::page(&ctx, dir, before).await).into_response())
}

/// SHA-256 of this executable, hex. The crate version stays put across
/// rebuilds, so it cannot tell a thin client whether the agent it bundles is
/// the one already running; the digest of the bytes can.
///
/// Read from `/proc/self/exe`, not `current_exe()`: an update renames a new file
/// over this one, and the latter then names a path that is no longer ours.
/// Without `/proc` (macOS) there is no answer — and there the client runs the
/// agent in process, so nothing asks.
fn build_id() -> Option<&'static str> {
    static ID: OnceLock<Option<String>> = OnceLock::new();
    ID.get_or_init(|| {
        let exe = std::fs::read("/proc/self/exe").ok()?;
        Some(format!("{:x}", Sha256::digest(exe)))
    })
    .as_deref()
}

/// Authenticated: it names the host's platform and which binaries are absent.
/// `/api/health` is the unauthenticated one and says only `{ok:true}`.
pub async fn get_hostinfo(State(ctx): State<Arc<Ctx>>) -> Response {
    Json(serde_json::json!({
        "platform": std::env::consts::OS,
        "version": env!("CARGO_PKG_VERSION"),
        "build": build_id(),
        // Re-probed per request, never a boot-time cache: the setup screen's
        // re-check button is worthless against a stale answer.
        "missing": ctx.host.missing(),
    }))
    .into_response()
}

pub async fn get_logs(State(ctx): State<Arc<Ctx>>) -> Response {
    Json(serde_json::json!({ "lines": ctx.host.log.lines() })).into_response()
}

pub async fn get_models(State(ctx): State<Arc<Ctx>>, Query(q): Query<HashMap<String, String>>) -> Result<Response, ApiError> {
    let dir = q.get("dir").cloned().unwrap_or_else(|| std::env::var("HOME").unwrap_or_else(|_| "/".into()));
    crate::collect::validate::assert_path(&dir)?;
    if !tokio::fs::metadata(&dir).await.map(|m| m.is_dir()).unwrap_or(false) {
        return Err(BadRequest(format!("not a directory: {dir}")).into());
    }
    let mut choices: Vec<serde_json::Value> = crate::collect::codex::models(&ctx).await?.into_iter().map(|m| serde_json::json!(m)).collect();
    match crate::collect::opencode::models(&ctx, &dir).await {
        Ok(models) => choices.extend(models.into_iter().map(|m| serde_json::json!(m))),
        Err(error) => ctx.host.log.push(format!("OpenCode model discovery unavailable: {error:?}")),
    }
    Ok(Json(choices).into_response())
}

pub async fn get_places(State(ctx): State<Arc<Ctx>>) -> Response {
    Json(read_places(&ctx.places_file).await).into_response()
}

pub async fn get_browse(Query(q): Query<HashMap<String, String>>) -> Result<Response, ApiError> {
    let home = std::env::var("HOME").unwrap_or_else(|_| "/".to_string());
    let target = q.get("path").filter(|p| !p.is_empty()).cloned().unwrap_or(home);
    let hidden = q.get("hidden").map(|h| h == "1").unwrap_or(false);
    Ok(Json(list_dirs(&target, hidden).await?).into_response())
}

use crate::collect::places::{add_recent, toggle_favorite};
use crate::collect::spawn::{delete_session, kill_session, launch_session, purge_session, resume_session};
use crate::collect::term::{bridge, origin_allowed, parse_size};
use crate::collect::validate::{assert_agent_id, assert_kill_name, assert_path};
use serde::Deserialize;

#[derive(Deserialize)]
pub struct PathBody {
    #[serde(default)]
    pub path: String,
}

#[derive(Deserialize)]
pub struct LaunchBody {
    #[serde(default)]
    pub dir: String,
    #[serde(default = "default_model")]
    pub model: String,
    #[serde(default = "default_effort")]
    pub effort: String,
    pub variant: Option<String>,
}

// Node destructured `{ dir, model = 'sonnet', effort = 'medium' }`
// (`lib/collect.js:159`); an absent field must not become a rejected request.
fn default_model() -> String {
    "sonnet".to_string()
}
fn default_effort() -> String {
    "medium".to_string()
}

#[derive(Deserialize)]
pub struct SidBody {
    #[serde(default)]
    pub sid: String,
}

#[derive(Deserialize)]
pub struct PinBody {
    pub sid: String,
    pub pinned: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsBody {
    pub remote_control: Option<bool>,
    pub auto_allow_deletes: Option<bool>,
}

#[derive(Deserialize)]
pub struct RenameBody {
    #[serde(default)]
    pub tool: String,
    #[serde(default)]
    pub sid: String,
    #[serde(default)]
    pub dir: String,
    #[serde(default)]
    pub name: String,
}

#[derive(Deserialize)]
pub struct ResumeBody {
    #[serde(default)]
    pub sid: String,
    // The UI sends "" for "keep what the session used".
    pub model: Option<String>,
    pub effort: Option<String>,
    pub variant: Option<String>,
}

#[derive(Deserialize)]
pub struct NameBody {
    #[serde(default)]
    pub name: String,
}

pub async fn post_favorites(
    State(ctx): State<Arc<Ctx>>,
    Json(body): Json<PathBody>,
) -> Result<Response, ApiError> {
    assert_path(&body.path)?;
    let places = toggle_favorite(&ctx.places_file, &body.path).await.map_err(|e| ApiError {
        status: StatusCode::INTERNAL_SERVER_ERROR,
        message: e.to_string(),
    })?;
    Ok(Json(places).into_response())
}

pub async fn post_pin(
    State(ctx): State<Arc<Ctx>>,
    Json(body): Json<PinBody>,
) -> Result<Response, ApiError> {
    crate::collect::pins::set_pin(&ctx, &body.sid, body.pinned).await?;
    Ok(Json(serde_json::json!({ "ok": true })).into_response())
}

pub async fn post_settings(
    State(ctx): State<Arc<Ctx>>,
    Json(body): Json<SettingsBody>,
) -> Result<Response, ApiError> {
    use crate::collect::settings::{set_auto_allow_deletes, set_remote_control};
    if body.remote_control.is_none() && body.auto_allow_deletes.is_none() {
        return Err(ApiError { status: StatusCode::UNPROCESSABLE_ENTITY, message: "no known setting".into() });
    }
    if let Some(on) = body.remote_control {
        set_remote_control(&ctx.claude_dir, on).await?;
    }
    if let Some(on) = body.auto_allow_deletes {
        set_auto_allow_deletes(&ctx.claude_dir, on).await?;
    }
    Ok(Json(serde_json::json!({ "ok": true })).into_response())
}

pub async fn post_rename(
    State(ctx): State<Arc<Ctx>>,
    Json(body): Json<RenameBody>,
) -> Result<Response, ApiError> {
    crate::collect::rename::rename(&ctx, &body.tool, &body.sid, &body.dir, &body.name).await?;
    Ok(Json(serde_json::json!({ "ok": true })).into_response())
}

fn push_failed(e: std::io::Error) -> ApiError {
    ApiError { status: StatusCode::INTERNAL_SERVER_ERROR, message: format!("Could not read cdash-push.json: {e}") }
}

/// Resolves when `serve`'s stop signal fires; never without one (a router
/// served on its own, as tests do).
pub(crate) async fn stopped(stop: Option<axum::Extension<tokio::sync::watch::Receiver<bool>>>) {
    match stop {
        Some(axum::Extension(mut rx)) => {
            let _ = rx.wait_for(|s| *s).await;
        }
        None => std::future::pending().await,
    }
}

/// One `data:` line per note, first those kept from the last ten minutes. Ends when the server stops, so `Bound::stop` never waits on an
/// open stream. A lagged receiver skips ahead.
pub async fn get_notify(
    State(ctx): State<Arc<Ctx>>,
    stop: Option<axum::Extension<tokio::sync::watch::Receiver<bool>>>,
) -> axum::response::sse::Sse<impl futures_util::Stream<Item = Result<axum::response::sse::Event, std::convert::Infallible>>> {
    use axum::response::sse::{Event, KeepAlive};
    use futures_util::StreamExt;
    use tokio::sync::broadcast::error::RecvError;
    let (waiting, rx) = ctx.schedules.kept.listen(&ctx.notes);
    let live = futures_util::stream::unfold((rx, Box::pin(stopped(stop))), |(mut rx, mut stopped)| async move {
        loop {
            tokio::select! {
                _ = &mut stopped => return None,
                r = rx.recv() => match r {
                    Ok(n) => return Some((n, (rx, stopped))),
                    Err(RecvError::Lagged(_)) => {}
                    Err(RecvError::Closed) => return None,
                },
            }
        }
    });
    let notes = futures_util::stream::iter(waiting).chain(live);
    axum::response::sse::Sse::new(notes.map(|n| Ok(Event::default().data(n.payload()))))
        .keep_alive(KeepAlive::new().interval(std::time::Duration::from_secs(25)))
}

pub async fn get_push_key(State(ctx): State<Arc<Ctx>>) -> Result<Response, ApiError> {
    let key = crate::chat::push::key(&ctx).await.map_err(push_failed)?;
    Ok(Json(serde_json::json!({ "key": key })).into_response())
}

#[derive(Deserialize)]
pub struct PushKeys {
    #[serde(default)]
    pub p256dh: String,
    #[serde(default)]
    pub auth: String,
}

#[derive(Deserialize)]
pub struct SubscribeBody {
    #[serde(default)]
    pub endpoint: String,
    pub keys: Option<PushKeys>,
}

pub async fn post_push_subscribe(
    State(ctx): State<Arc<Ctx>>,
    Json(body): Json<SubscribeBody>,
) -> Result<Response, ApiError> {
    use crate::chat::ece::unb64;
    let bad = |m: &str| ApiError { status: StatusCode::BAD_REQUEST, message: m.to_string() };
    let keys = body.keys.ok_or_else(|| bad("missing keys"))?;
    if !body.endpoint.starts_with("https://") || body.endpoint.len() > 2048 {
        return Err(bad("bad endpoint"));
    }
    if !unb64(&keys.p256dh).is_some_and(|k| k.len() == 65 && k[0] == 4) {
        return Err(bad("bad p256dh"));
    }
    if unb64(&keys.auth).is_none_or(|k| k.len() != 16) {
        return Err(bad("bad auth"));
    }
    let added = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    let sub = crate::chat::push::Sub { endpoint: body.endpoint, p256dh: keys.p256dh, auth: keys.auth, added };
    crate::chat::push::add(&ctx, sub).await.map_err(push_failed)?;
    Ok(Json(serde_json::json!({ "ok": true })).into_response())
}

#[derive(Deserialize)]
pub struct UnsubscribeBody {
    #[serde(default)]
    pub endpoint: String,
}

pub async fn post_push_unsubscribe(
    State(ctx): State<Arc<Ctx>>,
    Json(body): Json<UnsubscribeBody>,
) -> Result<Response, ApiError> {
    crate::chat::push::remove(&ctx, &body.endpoint).await.map_err(push_failed)?;
    Ok(Json(serde_json::json!({ "ok": true })).into_response())
}

pub async fn post_launch(
    State(ctx): State<Arc<Ctx>>,
    Json(body): Json<LaunchBody>,
) -> Result<Response, ApiError> {
    let name = launch_for_user(&ctx, &body.dir, &body.model, &body.effort, body.variant.as_deref()).await?;
    Ok(Json(serde_json::json!({ "name": name })).into_response())
}

/// Launches a session that the page opens next.
pub(super) async fn launch_for_user(ctx: &Arc<Ctx>, dir: &str, model: &str, effort: &str, variant: Option<&str>) -> Result<String, Refused> {
    let name = launch_session(ctx, dir, model, effort, variant).await?;
    ctx.forget_running();
    ctx.open_session(&name);

    // Fire-and-forget, exactly as `server.js:56`: a failed recents write logs
    // and does not fail the launch. The route resolves the directory before
    // recording it; `launch_session` received the raw value.
    let places_file = ctx.places_file.clone();
    let resolved = std::path::absolute(dir)
        .unwrap_or_else(|_| std::path::PathBuf::from(dir))
        .to_string_lossy()
        .into_owned();
    let log = Arc::clone(&ctx.host.log);
    tokio::spawn(async move {
        if let Err(e) = add_recent(&places_file, &resolved).await {
            log.push(format!("recent write failed: {e}"));
        }
    });

    Ok(name)
}

pub async fn post_resume(
    State(ctx): State<Arc<Ctx>>,
    Json(body): Json<ResumeBody>,
) -> Result<Response, ApiError> {
    let pick = |v: &Option<String>| v.clone().filter(|s| !s.is_empty());
    let name = resume_session(&ctx, &body.sid, pick(&body.model).as_deref(), pick(&body.effort).as_deref(), body.variant.as_deref()).await?;
    ctx.forget_running();
    ctx.open_session(&name);
    Ok(Json(serde_json::json!({ "name": name })).into_response())
}

pub async fn post_kill(
    State(ctx): State<Arc<Ctx>>,
    Json(body): Json<NameBody>,
) -> Result<Response, ApiError> {
    kill_session(&ctx, &body.name).await?;
    crate::schedule::runner::ended_by_user(&ctx, &body.name).await;
    Ok(Json(serde_json::json!({ "ok": true })).into_response())
}

/// The page opened the session somewhere the agent cannot see ("Open in Claude").
pub async fn post_opened(
    State(ctx): State<Arc<Ctx>>,
    Json(body): Json<NameBody>,
) -> Result<Response, ApiError> {
    assert_kill_name(&body.name)?;
    ctx.open_session(&body.name);
    Ok(Json(serde_json::json!({ "ok": true })).into_response())
}

/// Refuses a WebSocket that another site's page opens (see `origin_allowed`)
/// and logs `line`, which gets the refused `Origin`.
fn check_origin(ctx: &Ctx, headers: &axum::http::HeaderMap, line: impl FnOnce(Option<&str>) -> String) -> Result<(), ApiError> {
    let h = |k: axum::http::HeaderName| headers.get(k).and_then(|v| v.to_str().ok());
    let origin = h(axum::http::header::ORIGIN);
    let public = std::env::var("CDASH_PUBLIC_URL").ok();
    if origin_allowed(origin, h(axum::http::header::HOST), public.as_deref()) {
        return Ok(());
    }
    ctx.host.log.push(line(origin));
    Err(ApiError { status: StatusCode::FORBIDDEN, message: "origin not allowed".into() })
}

/// The address to load a site on this computer at, with a code that signs the browser in there
/// on this request's own sign-in. `direct` reaches it without the agent, from this computer only.
pub async fn post_sites_open(
    State(ctx): State<Arc<Ctx>>,
    axum::Extension(door): axum::Extension<Door>,
    relay: Option<axum::Extension<RelayVisit>>,
    stop: Option<axum::Extension<tokio::sync::watch::Receiver<bool>>>,
    headers: axum::http::HeaderMap,
    Json(body): Json<serde_json::Value>,
) -> Result<Response, ApiError> {
    check_origin(&ctx, &headers, |_| "site refused: origin".into())?;
    let refuse = |category: &str, status: StatusCode, message: &str| {
        ctx.host.log.push(format!("site refused: {category}"));
        ApiError { status, message: message.into() }
    };
    let Some(port) = body["port"].as_u64().and_then(|p| u16::try_from(p).ok()).filter(|p| *p > 0) else {
        return Err(refuse("bad port", StatusCode::BAD_REQUEST, "bad port"));
    };
    let closed = |category| refuse(category, StatusCode::FORBIDDEN, "That port can't be opened here.");
    if refused(&ctx, port).await {
        return Err(closed("port"));
    }
    if debugging(port).await {
        return Err(closed("debugging port"));
    }
    let header = |name| headers.get(name).and_then(|v| v.to_str().ok());
    let sid = |name| cookie(&headers, name).unwrap_or_default();
    let local = local_origin(header(axum::http::header::HOST), port);
    let direct = (!matches!(door, Door::Relay { .. })).then(|| format!("http://localhost:{port}/"));
    // The macOS and Linux apps ask for this; see `address::on_own_port`.
    if body["own_port"] == true && matches!(door, Door::LocalOpen) {
        let origin = own_port(&ctx, port, stopped(stop)).map_err(|e| {
            refuse("no port", StatusCode::INTERNAL_SERVER_ERROR, &format!("The site could not be opened: {e}"))
        })?;
        let (url, enter) = (format!("{origin}/"), format!("{origin}/.cdash/enter"));
        return Ok(Json(serde_json::json!({ "url": url, "enter": enter, "direct": direct })).into_response());
    }
    let site: Option<(String, Live)> = match door {
        Door::Relay { address } => relay.map(|axum::Extension(visit)| {
            let sid = sid(COOKIE_NAME_SECURE);
            let live: Live = Arc::new(move || visit.sessions.is_valid(&sid));
            (relay_origin(&address, port), live)
        }),
        Door::LocalOpen => local.map(|origin| (origin, Arc::new(|| true) as Live)),
        Door::LocalPassword(password) => local.map(|origin| {
            let sid = sid(password.cookie_name());
            let live: Live = Arc::new(move || password.sessions.is_valid(&sid));
            (origin, live)
        }),
        Door::LocalOther => None,
    };
    let (url, enter) = site
        .map(|(origin, live)| {
            let code = ctx.sites.code(&origin, live);
            (format!("{origin}/"), format!("{origin}/.cdash/enter?code={code}"))
        })
        .unzip();
    Ok(Json(serde_json::json!({ "url": url, "enter": enter, "direct": direct })).into_response())
}

/// Says `{"t":"changed"}` whenever the page should fetch `/api/sessions` again.
/// Ends when the server stops, like `get_notify`: an open page would otherwise
/// follow a server that no longer answers its fetches.
pub async fn get_live(
    State(ctx): State<Arc<Ctx>>,
    stop: Option<axum::Extension<tokio::sync::watch::Receiver<bool>>>,
    headers: axum::http::HeaderMap,
    ws: axum::extract::ws::WebSocketUpgrade,
) -> Result<Response, ApiError> {
    check_origin(&ctx, &headers, |origin| format!("live refused: origin {origin:?}"))?;
    Ok(ws.on_upgrade(move |socket| async move {
        tokio::select! {
            () = stopped(stop) => {}
            () = crate::collect::live::serve(ctx, socket) => {}
        }
    }))
}

/// The session's real TUI over a WebSocket. Every check runs before the
/// upgrade, so a refused request spawns nothing; the browser sees only a
/// failed handshake, so each refusal is also logged.
pub async fn get_term(
    State(ctx): State<Arc<Ctx>>,
    Query(q): Query<HashMap<String, String>>,
    headers: axum::http::HeaderMap,
    ws: axum::extract::ws::WebSocketUpgrade,
) -> Result<Response, ApiError> {
    check_origin(&ctx, &headers, |origin| format!("term refused: origin {origin:?}"))?;
    let name = q.get("name").cloned().unwrap_or_default();
    let checked = assert_kill_name(&name).and_then(|()| {
        parse_size(
            q.get("cols").map(String::as_str),
            q.get("rows").map(String::as_str),
        )
    });
    let (cols, rows) = match checked {
        Ok(size) => size,
        Err(e) => {
            ctx.host.log.push(format!("term refused: {}", e.0));
            return Err(e.into());
        }
    };
    if !crate::collect::codex::terminal_supported(&ctx, &name).await {
        ctx.host.log.push(format!("term refused {name}: legacy Codex bridge"));
        return Err(ApiError {
            status: StatusCode::CONFLICT,
            message: "This session has no native terminal. Start or resume a Codex session to enable Terminal.".into(),
        });
    }
    Ok(ws.on_upgrade(move |socket| bridge(ctx, name, cols, rows, socket)))
}

/// The pane's own path, the one /api/sessions used to show the Browser button.
async fn session_dir(ctx: &Ctx, name: &str) -> Option<String> {
    let panes = ctx
        .runner
        .run("tmux", &["list-panes", "-a", "-F", crate::parse::tmux::PANE_FORMAT], "tmux list-panes")
        .await;
    crate::parse::tmux::parse_tmux_panes(&panes).into_iter().find(|p| p.name == name).map(|p| p.path)
}

/// The websites a session's project is running, looked for when its Sites button is tapped.
pub async fn get_sites(State(ctx): State<Arc<Ctx>>, Query(q): Query<HashMap<String, String>>) -> Result<Json<Found>, ApiError> {
    let refuse = |category: &str, status: StatusCode, message: &str| {
        ctx.host.log.push(format!("sites refused: {category}"));
        ApiError { status, message: message.into() }
    };
    let name = q.get("name").cloned().unwrap_or_default();
    if assert_kill_name(&name).is_err() {
        return Err(refuse("name", StatusCode::BAD_REQUEST, "bad session name"));
    }
    let Some(dir) = session_dir(&ctx, &name).await else {
        return Err(refuse("session", StatusCode::NOT_FOUND, "no such session"));
    };
    Ok(Json(find(&ctx, &dir).await))
}

/// A session's browser tab over a WebSocket. Every check runs before the
/// upgrade; the browser sees only a failed handshake, so each refusal logs its
/// fixed category. Nothing the caller sent (Origin, name) is ever logged.
pub async fn get_browser(
    State(ctx): State<Arc<Ctx>>,
    Query(q): Query<HashMap<String, String>>,
    headers: axum::http::HeaderMap,
    ws: axum::extract::ws::WebSocketUpgrade,
) -> Result<Response, ApiError> {
    let refuse = |category: &str, status: StatusCode, message: &str| {
        ctx.host.log.push(format!("browser refused: {category}"));
        ApiError { status, message: message.into() }
    };
    check_origin(&ctx, &headers, |_| "browser refused: origin".into())?;
    let name = q.get("name").cloned().unwrap_or_default();
    if assert_kill_name(&name).is_err() {
        return Err(refuse("name", StatusCode::BAD_REQUEST, "bad session name"));
    }
    let Some(dir) = session_dir(&ctx, &name).await else {
        return Err(refuse("session", StatusCode::NOT_FOUND, "no such session"));
    };
    let map = crate::collect::browser::read_port_map(&ctx.claude_dir).await;
    let Some(port) = crate::collect::browser::port_for(&map, &dir) else {
        return Err(refuse("mapping", StatusCode::NOT_FOUND, "no browser for this session"));
    };
    // A client that confirms each frame says so here: the first frame is already paced.
    let acks = q.get("ack").is_some_and(|v| v == "1");
    let codecs = q.get("video").cloned().unwrap_or_default();
    Ok(ws.on_upgrade(move |socket| crate::collect::browser_bridge::bridge(ctx, name, port, acks, codecs, socket)))
}

/// A session's conversation, or with `agent` one of its subagents', over a WebSocket. Same checks and order as
/// `get_term`; every refusal happens before the upgrade and is logged.
pub async fn get_chat(
    State(ctx): State<Arc<Ctx>>,
    Query(q): Query<HashMap<String, String>>,
    headers: axum::http::HeaderMap,
    ws: axum::extract::ws::WebSocketUpgrade,
) -> Result<Response, ApiError> {
    check_origin(&ctx, &headers, |origin| format!("chat refused: origin {origin:?}"))?;
    let name = q.get("name").cloned().unwrap_or_default();
    let agent = q.get("agent");
    if let Err(e) = assert_kill_name(&name).and_then(|()| agent.map_or(Ok(()), |id| assert_agent_id(id))) {
        ctx.host.log.push(format!("chat refused: {}", e.0));
        return Err(e.into());
    }
    let hub = match agent {
        Some(id) => crate::chat::sub::hub_for(&ctx, &name, id).await,
        None => crate::chat::hub_for(&ctx, &name).await,
    };
    let hub = match hub {
        Ok(hub) => hub,
        Err(Refused::BadRequest(m) | Refused::Failed(m)) => {
            ctx.host.log.push(format!("chat refused {name}: {m}"));
            return Err(ApiError { status: StatusCode::CONFLICT, message: m });
        }
    };
    let after = q.get("after").and_then(|a| a.parse::<u64>().ok());
    let epoch = q.get("epoch").cloned();
    // Text is at most 32 KiB and upload slices 1 MiB; 2 MiB leaves room for JSON escapes.
    Ok(ws.max_message_size(2 << 20).on_upgrade(move |socket| crate::chat::ws::serve(ctx, hub, name, after, epoch, socket)))
}

/// The session folder's changes against HEAD. Only the session name comes from
/// the client; the folder is the transcript's own `cwd`.
pub async fn get_chat_diff(
    State(ctx): State<Arc<Ctx>>,
    Query(q): Query<HashMap<String, String>>,
) -> Result<Response, ApiError> {
    let name = q.get("session").cloned().unwrap_or_default();
    assert_kill_name(&name)?;
    let conflict = |message: String| ApiError { status: StatusCode::CONFLICT, message };
    let hub = match crate::chat::hub_for(&ctx, &name).await {
        Ok(hub) => hub,
        Err(Refused::BadRequest(m) | Refused::Failed(m)) => return Err(conflict(m)),
    };
    let Some(folder) = hub.folder().await else {
        return Err(conflict("this session's folder is not known yet".into()));
    };
    ctx.host.log.push(format!("chat diff {name}"));
    Ok(Json(crate::chat::diff::diff(&ctx.runner, &folder).await).into_response())
}

pub async fn post_purge(
    State(ctx): State<Arc<Ctx>>,
    Json(body): Json<SidBody>,
) -> Result<Response, ApiError> {
    purge_session(&ctx, &body.sid).await?;
    Ok(Json(serde_json::json!({ "ok": true })).into_response())
}

/// Unlike purge, this removes the conversation's files: there is no way back.
pub async fn post_delete(
    State(ctx): State<Arc<Ctx>>,
    Json(body): Json<SidBody>,
) -> Result<Response, ApiError> {
    delete_session(&ctx, &body.sid).await?;
    Ok(Json(serde_json::json!({ "ok": true })).into_response())
}

/// Behind the guard: revoking a session requires holding one.
///
/// The unused `Json` extractor is the CSRF control, not decoration: it is what
/// answers 415 to the three CORS-simple content types, so a sibling origin's
/// auto-submitting form cannot revoke a live session. Callers send `{}`.
///
/// Through the relay (`RelayVisit` is on that router only) the session is the
/// account one: revoked, its cookie cleared, and the answer says where "My
/// computers" is.
pub async fn post_logout(
    State(ctx): State<Arc<Ctx>>,
    headers: axum::http::HeaderMap,
    relay: Option<axum::Extension<crate::account::web::RelayVisit>>,
    Json(_body): Json<serde_json::Value>,
) -> Response {
    if let Some(axum::Extension(visit)) = relay {
        use crate::auth::cookie::clear_cookie;
        if let Some(sid) = cookie(&headers, COOKIE_NAME_SECURE) {
            visit.sessions.revoke(&sid);
        }
        return (
            [(axum::http::header::SET_COOKIE, clear_cookie(COOKIE_NAME_SECURE, true))],
            Json(serde_json::json!({ "ok": true, "home": visit.home })),
        )
            .into_response();
    }
    match ctx.password.get() {
        Some(pw) => crate::auth::login::post_logout(pw, &headers).await,
        // Reachable only under a chain without `password`, where there is no
        // session to revoke.
        None => Json(serde_json::json!({ "ok": true })).into_response(),
    }
}

/// The port `serve` listens on, for the one message that names it.
#[derive(Clone, Copy)]
pub struct LocalPort(pub u16);

/// `Host` names this computer itself: an IP literal, `localhost`, a name under
/// `.localhost`, or the authority of `CDASH_PUBLIC_URL`. A name a stranger
/// controls is none of these, which is what a rebound page arrives with.
fn host_is_local(host: Option<&str>, public_url: Option<&str>) -> bool {
    let Some(host) = host else { return false };
    let name = match host.strip_prefix('[') {
        Some(rest) => rest.split(']').next().unwrap_or_default(),
        None => host.split(':').next().unwrap_or_default(),
    }
    .to_ascii_lowercase();
    name.parse::<std::net::IpAddr>().is_ok()
        || name == "localhost"
        || name.ends_with(".localhost")
        || public_url.and_then(crate::collect::term::authority).is_some_and(|p| p.eq_ignore_ascii_case(host))
}

/// The four `/api/remote/*` POSTs on the local router. They change what can reach
/// this computer from outside, so only the dashboard's own page may send them: the
/// `Origin` must be the page's (the `Json` extractor already turns away a form
/// post). On a chain with no secret in it (`none`, `trusted-proxy`) the `Host`
/// must also name this computer, or a page on a rebound name could link it to
/// someone else's account. A chain with a bearer token, a Cloudflare assertion or
/// a password already stops that page: it holds none. The relay-facing router has
/// its own session and `Origin` checks and does not come through here.
pub async fn remote_posts(
    State(auth): State<Arc<crate::auth::config::AuthConfig>>,
    port: Option<axum::Extension<LocalPort>>,
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    // Decided before the await: a borrow of the request must not live across it.
    match remote_refusal(&auth, port.map(|p| p.0 .0), &req) {
        Some(e) => e.into_response(),
        None => next.run(req).await,
    }
}

fn remote_refusal(auth: &crate::auth::config::AuthConfig, port: Option<u16>, req: &axum::extract::Request) -> Option<ApiError> {
    use crate::auth::config::GuardKind;
    if req.method() != axum::http::Method::POST || !req.uri().path().starts_with("/api/remote/") {
        return None;
    }
    let header = |name| req.headers().get(name).and_then(|v| v.to_str().ok());
    let (origin, host) = (header(axum::http::header::ORIGIN), header(axum::http::header::HOST));
    let public = std::env::var("CDASH_PUBLIC_URL").ok();
    if !origin_allowed(origin, host, public.as_deref()) {
        return Some(ApiError { status: StatusCode::FORBIDDEN, message: "This request did not come from the dashboard's own page.".into() });
    }
    let has_secret = auth.guards.iter().any(|g| matches!(g, GuardKind::Bearer | GuardKind::CfAccess | GuardKind::Password));
    if !has_secret && !host_is_local(host, public.as_deref()) {
        let port = port.unwrap_or(super::serve::DEFAULT_PORT);
        return Some(ApiError {
            status: StatusCode::FORBIDDEN,
            message: format!("Open the dashboard at http://127.0.0.1:{port}, or run cdash-agent link <code>."),
        });
    }
    None
}

fn remote_account(ctx: &Ctx) -> Result<&Arc<crate::account::Account>, ApiError> {
    ctx.account.get().ok_or(ApiError {
        status: StatusCode::NOT_FOUND,
        message: crate::account::config::UNAVAILABLE.into(),
    })
}

fn link_error(a: &crate::account::Account, e: crate::account::link::LinkError) -> ApiError {
    use crate::account::link::LinkError::*;
    let status = match &e {
        AlreadyLinked | Cap(_) => StatusCode::CONFLICT,
        BadCode => StatusCode::BAD_REQUEST,
        Unreachable(_) => StatusCode::SERVICE_UNAVAILABLE,
        Io(_) => StatusCode::INTERNAL_SERVER_ERROR,
    };
    ApiError { status, message: crate::account::link::explain(&e, &a.cfg.relay_domain) }
}

/// Where remote access stands, for the dialog. Never a secret: the link's
/// `host_secret` and tunnel key stay in `cdash-remote.json`. `home` (where "My
/// computers" is) is there only through the relay, whose router adds `RelayVisit`.
pub async fn get_remote(
    State(ctx): State<Arc<Ctx>>,
    relay: Option<axum::Extension<crate::account::web::RelayVisit>>,
) -> Response {
    let Some(a) = ctx.account.get() else {
        return Json(serde_json::json!({ "available": false })).into_response();
    };
    let mut v = serde_json::json!({ "available": true, "status": *a.status.borrow(), "via_relay": relay.is_some() });
    if let Ok(Some(st)) = crate::account::state::load(&a.claude_dir) {
        v["address"] = st.address.into();
        v["owner_email"] = st.owner_email.into();
    }
    if let Some(axum::Extension(visit)) = relay {
        v["home"] = visit.home.into();
    }
    Json(v).into_response()
}

#[derive(Deserialize)]
pub struct CodeBody {
    code: String,
}

/// Whose account a pairing code belongs to; nothing is linked or used up.
pub async fn post_remote_code(State(ctx): State<Arc<Ctx>>, Json(body): Json<CodeBody>) -> Result<Response, ApiError> {
    let a = remote_account(&ctx)?;
    let email = crate::account::link::whose(a, &body.code).await.map_err(|e| link_error(a, e))?;
    Ok(Json(serde_json::json!({ "email": email })).into_response())
}

pub async fn post_remote_link(State(ctx): State<Arc<Ctx>>, Json(body): Json<CodeBody>) -> Result<Response, ApiError> {
    use crate::account::{link, RemoteStatus};
    let a = remote_account(&ctx)?;
    let st = {
        let _one_at_a_time = a.link_lock.lock().await;
        link::link(a, &body.code, &link::hostname()).await.map_err(|e| link_error(a, e))?
    };
    a.check_now.notify_one();
    // The answer waits for the supervisor to take the link up, so that the status the
    // dialog reads next is the new one. Nothing hangs on it: it only ever gives up.
    let mut seen = a.status.subscribe();
    let _ = tokio::time::timeout(std::time::Duration::from_secs(3), seen.wait_for(|s| *s != RemoteStatus::NotLinked)).await;
    Ok(Json(serde_json::json!({ "ok": true, "address": st.address })).into_response())
}

/// Through the relay this ends the very connection that asks; the page asks first.
pub async fn post_remote_unlink(State(ctx): State<Arc<Ctx>>, Json(_body): Json<serde_json::Value>) -> Result<Response, ApiError> {
    let a = remote_account(&ctx)?;
    {
        let _one_at_a_time = a.link_lock.lock().await;
        crate::account::link::unlink(a).await.map_err(|e| link_error(a, e))?;
    }
    a.check_now.notify_one();
    Ok(Json(serde_json::json!({ "ok": true })).into_response())
}

/// "Use this computer" after another copy took over the address.
pub async fn post_remote_use_here(State(ctx): State<Arc<Ctx>>, Json(_body): Json<serde_json::Value>) -> Result<Response, ApiError> {
    remote_account(&ctx)?.use_here.notify_one();
    Ok(Json(serde_json::json!({ "ok": true })).into_response())
}

#[cfg(test)]
mod host_tests {
    use super::host_is_local;

    #[test]
    fn only_this_computers_own_names_are_local() {
        for h in ["127.0.0.1:23274", "127.0.0.1", "[::1]:23274", "192.168.1.5:80", "localhost:23274", "LOCALHOST", "pc.localhost:1"] {
            assert!(host_is_local(Some(h), None), "{h}");
        }
        for h in ["evil.test:23274", "evil.test", "localhost.evil.test", "127.0.0.1.evil.test:1", "notlocalhost", "::1", ""] {
            assert!(!host_is_local(Some(h), None), "{h}");
        }
        assert!(!host_is_local(None, None));
        // `CDASH_PUBLIC_URL`'s authority is the owner's own name for it.
        assert!(host_is_local(Some("dash.example.com"), Some("https://dash.example.com/")));
        assert!(host_is_local(Some("Dash.Example.com:8443"), Some("https://dash.example.com:8443")));
        assert!(!host_is_local(Some("evil.test"), Some("https://dash.example.com")));
    }
}

/// A cached chat image by its hash. Only `^[0-9a-f]{64}$` reaches the file
/// system, and the file is opened with O_NOFOLLOW, so nothing outside
/// `media_dir` is read even through a planted symlink.
// ponytail: reads the whole file per request; stream it if large originals are viewed often.
pub async fn get_chat_media(axum::extract::Path(reference): axum::extract::Path<String>) -> Response {
    use std::os::unix::fs::OpenOptionsExt;
    use tokio::io::AsyncReadExt;
    if reference.len() != 64 || !reference.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return StatusCode::BAD_REQUEST.into_response();
    }
    for (mime, ext) in crate::chat::media::IMAGES {
        let path = crate::chat::media::media_dir().join(format!("{reference}.{ext}"));
        let mut opts = std::fs::OpenOptions::new();
        opts.read(true).custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        let Ok(file) = tokio::fs::OpenOptions::from(opts).open(path).await else { continue };
        let mut body = Vec::new();
        if !file.metadata().await.is_ok_and(|m| m.is_file()) || tokio::io::BufReader::new(file).read_to_end(&mut body).await.is_err() {
            continue;
        }
        return (
            [
                ("content-type", mime),
                ("x-content-type-options", "nosniff"),
                ("content-security-policy", "default-src 'none'"),
                ("cache-control", "private, max-age=31536000, immutable"),
            ],
            body,
        )
            .into_response();
    }
    StatusCode::NOT_FOUND.into_response()
}

#[cfg(test)]
mod tests {
    use crate::http::serve::serve;
    use crate::http::serve::tests::{cfg_for, http_get, http_post, reqwest_get};

    fn tempdir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("cdash-routes-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("sessions")).unwrap();
        std::fs::write(dir.join("history.jsonl"), "").unwrap();
        dir
    }

    async fn raw_status(addr: std::net::SocketAddr, path: &str) -> u16 {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut s = tokio::net::TcpStream::connect(addr).await.unwrap();
        s.write_all(format!("GET {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n").as_bytes()).await.unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).await.unwrap();
        out.split(' ').nth(1).unwrap().parse().unwrap()
    }

    #[tokio::test]
    async fn chat_diff_refuses_bad_names_and_sessions_without_chat() {
        let b = serve(cfg_for(tempdir("chat-diff"))).await.unwrap();
        assert_eq!(http_get(&format!("http://{}/api/chat/diff?session=other", b.addr)).await.0, 400);
        assert_eq!(http_get(&format!("http://{}/api/chat/diff?session=cdash-gone", b.addr)).await.0, 409);
    }

    #[tokio::test]
    async fn sites_refuses_bad_names_and_unknown_sessions() {
        let b = serve(cfg_for(tempdir("sites"))).await.unwrap();
        for (name, status, error) in [("other", 400, "bad session name"), ("cdash-gone", 404, "no such session")] {
            let (got, body) = http_get(&format!("http://{}/api/sites?name={name}", b.addr)).await;
            assert_eq!((got, body), (status, format!(r#"{{"error":"{error}"}}"#)), "{name}");
        }
    }

    #[tokio::test]
    async fn chat_media_is_served_only_by_hash_and_only_as_an_image() {
        let b = serve(cfg_for(tempdir("media"))).await.unwrap();
        let png = [crate::chat::media::tests::PNG, b"route"].concat();
        let r = crate::chat::media::stash(&png, "image/png").unwrap();
        let res = reqwest::get(format!("http://{}/api/chat/media/{r}", b.addr)).await.unwrap();
        assert_eq!(res.status(), 200);
        for (h, v) in [("content-type", "image/png"), ("x-content-type-options", "nosniff"),
            ("content-security-policy", "default-src 'none'"), ("cache-control", "private, max-age=31536000, immutable")] {
            assert_eq!(res.headers()[h], v, "{h}");
        }
        assert_eq!(res.bytes().await.unwrap().as_ref(), png.as_slice());
        for bad in ["..".to_string(), "%2e%2e".into(), r.to_uppercase(), r[..63].into(), format!("{r}0"), "..%2f..%2fetc%2fpasswd".into()] {
            assert_eq!(raw_status(b.addr, &format!("/api/chat/media/{bad}")).await, 400, "{bad}");
        }
        assert_eq!(raw_status(b.addr, &format!("/api/chat/media/{}", "0".repeat(64))).await, 404);
    }

    #[tokio::test]
    async fn chat_media_never_follows_a_symlink_out_of_the_cache() {
        let b = serve(cfg_for(tempdir("media-link"))).await.unwrap();
        let secret = tempdir("media-secret").join("secret.png");
        std::fs::write(&secret, b"secret").unwrap();
        let r = "1".repeat(64);
        let dir = crate::chat::media::media_dir();
        std::fs::create_dir_all(&dir).unwrap();
        std::os::unix::fs::symlink(&secret, dir.join(format!("{r}.png"))).unwrap();
        assert_eq!(raw_status(b.addr, &format!("/api/chat/media/{r}")).await, 404);
    }

    #[tokio::test]
    async fn pins_are_persistent_idempotent_and_can_be_removed() {
        let d = tempdir("pins");
        let sid = "01234567-1234-1234-1234-0123456789ab";
        let b = serve(cfg_for(d.clone())).await.unwrap();
        let url = format!("http://{}/api/pin", b.addr);
        let pin = serde_json::json!({"sid":sid,"pinned":true}).to_string();
        for _ in 0..2 {
            let (status, _) = http_post(&url, &pin).await;
            assert_eq!(status, 200);
        }
        let saved: Vec<String> = serde_json::from_str(&std::fs::read_to_string(d.join("cdash-pins.json")).unwrap()).unwrap();
        assert_eq!(saved, vec![sid]);
        let (status, _) = http_post(&url, &serde_json::json!({"sid":sid,"pinned":false}).to_string()).await;
        assert_eq!(status, 200);
        assert_eq!(std::fs::read_to_string(d.join("cdash-pins.json")).unwrap(), "[]");
        let (status, _) = http_post(&url, r#"{"sid":"ses_e028af63cffe5o14lTvyLMZI20","pinned":true}"#).await;
        assert_eq!(status, 200, "OpenCode sids are pinnable");
    }

    #[tokio::test]
    async fn pin_rejects_invalid_input_and_preserves_corrupt_state() {
        let d = tempdir("pins-invalid");
        let b = serve(cfg_for(d.clone())).await.unwrap();
        let url = format!("http://{}/api/pin", b.addr);
        let (status, _) = http_post(&url, r#"{"sid":"../bad","pinned":true}"#).await;
        assert_eq!(status, 400);
        assert!(!d.join("cdash-pins.json").exists());
        for body in [r#"{"sid":"01234567-1234-1234-1234-0123456789ab"}"#, r#"{"sid":"01234567-1234-1234-1234-0123456789ab","pinned":"yes"}"#] {
            assert_eq!(http_post(&url, body).await.0, 422);
        }
        std::fs::write(d.join("cdash-pins.json"), "broken").unwrap();
        let (status, _) = http_post(&url, r#"{"sid":"01234567-1234-1234-1234-0123456789ab","pinned":true}"#).await;
        assert_eq!(status, 500);
        assert_eq!(std::fs::read_to_string(d.join("cdash-pins.json")).unwrap(), "broken");
        std::fs::remove_file(d.join("cdash-pins.json")).unwrap();
        std::fs::create_dir(d.join("cdash-pins.json")).unwrap();
        let (status, _) = http_post(&url, r#"{"sid":"01234567-1234-1234-1234-0123456789ab","pinned":true}"#).await;
        assert_eq!(status, 500);
    }

    #[tokio::test]
    async fn concurrent_pin_requests_keep_both_sessions() {
        let d = tempdir("pins-concurrent");
        let b = serve(cfg_for(d.clone())).await.unwrap();
        let url = format!("http://{}/api/pin", b.addr);
        let (a, b) = tokio::join!(
            http_post(&url, r#"{"sid":"01234567-1234-1234-1234-0123456789ab","pinned":true}"#),
            http_post(&url, r#"{"sid":"01234567-1234-1234-1234-0123456789ac","pinned":true}"#)
        );
        assert_eq!((a.0, b.0), (200, 200));
        let saved: Vec<String> = serde_json::from_str(&std::fs::read_to_string(d.join("cdash-pins.json")).unwrap()).unwrap();
        assert_eq!(saved.len(), 2);
        assert!(saved.contains(&"01234567-1234-1234-1234-0123456789ab".into()));
        assert!(saved.contains(&"01234567-1234-1234-1234-0123456789ac".into()));
    }

    async fn post(b: &crate::http::serve::Bound, path: &str, body: &str) -> u16 {
        http_post(&format!("http://{}{path}", b.addr), body).await.0
    }

    #[tokio::test]
    async fn the_push_key_is_made_once_kept_private_and_names_no_one() {
        let dir = tempdir("push-key");
        let b = serve(cfg_for(dir.clone())).await.unwrap();
        let url = format!("http://{}/api/push/key", b.addr);
        let (k1, k2) = (reqwest_get(&url).await, reqwest_get(&url).await);
        assert_eq!(k1, k2);
        let key: serde_json::Value = serde_json::from_str(&k1).unwrap();
        assert_eq!(crate::chat::ece::unb64(key["key"].as_str().unwrap()).unwrap().len(), 65);
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(dir.join("cdash-push.json")).unwrap().permissions().mode() & 0o777, 0o600);
        assert!(!std::fs::read_to_string(dir.join("cdash-push.json")).unwrap().contains('@'));
    }

    #[tokio::test]
    async fn subscriptions_are_checked_kept_once_per_device_and_removed() {
        let b = serve(cfg_for(tempdir("push-subs"))).await.unwrap();
        let (p, a) = (crate::chat::ece::b64(&[4u8; 65]), crate::chat::ece::b64(&[1u8; 16]));
        let sub = |ep: &str, key: &str| format!(r#"{{"endpoint":"{ep}","keys":{{"p256dh":"{key}","auth":"{a}"}}}}"#);
        assert_eq!(post(&b, "/api/push/subscribe", &sub("http://push.example/x", &p)).await, 400, "push services are https");
        assert_eq!(post(&b, "/api/push/subscribe", &sub("https://push.example/x", "AAAA")).await, 400, "not a P-256 point");
        assert_eq!(post(&b, "/api/push/subscribe", &sub("https://push.example/x", &p)).await, 200);
        assert_eq!(post(&b, "/api/push/subscribe", &sub("https://push.example/x", &p)).await, 200);
        assert_eq!(crate::chat::push::subscriptions(&b.ctx).await.len(), 1);
        assert_eq!(post(&b, "/api/push/unsubscribe", r#"{"endpoint":"https://push.example/x"}"#).await, 200);
        assert!(crate::chat::push::subscriptions(&b.ctx).await.is_empty());
    }

    #[tokio::test]
    async fn a_corrupt_push_file_is_reported_and_left_alone() {
        let dir = tempdir("push-corrupt");
        std::fs::write(dir.join("cdash-push.json"), "{not json").unwrap();
        let b = serve(cfg_for(dir.clone())).await.unwrap();
        let (status, body) = http_get(&format!("http://{}/api/push/key", b.addr)).await;
        assert_eq!(status, 500);
        assert!(body.contains("cdash-push.json"));
        assert_eq!(std::fs::read_to_string(dir.join("cdash-push.json")).unwrap(), "{not json", "a new key would orphan every device");
    }

    #[tokio::test]
    async fn sessions_returns_the_four_top_level_keys() {
        let b = serve(cfg_for(tempdir("sessions"))).await.unwrap();
        let body = reqwest_get(&format!("http://{}/api/sessions", b.addr)).await;
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert!(v["running"].is_array());
        assert!(v["pinned"].is_array());
        assert!(v["resumable"].is_array());
        assert!(v["stats"]["ramTotalKb"].is_number());
        // Depends on the machine running the tests: on, unless its Claude Code is missing or signed out.
        assert_eq!(v["remoteControl"], v["remoteControlBlocked"].is_null(), "on until someone switches it off");
    }

    #[tokio::test]
    async fn a_query_over_the_bound_is_cut_not_rejected() {
        let b = serve(cfg_for(tempdir("sessions-query"))).await.unwrap();
        let get = |q: String| format!("http://{}/api/sessions?q={q}", b.addr);
        let v: serde_json::Value = serde_json::from_str(&reqwest_get(&get("a".repeat(300))).await).unwrap();
        assert_eq!(v["query"], "a".repeat(200));
        let v: serde_json::Value = serde_json::from_str(&reqwest_get(&get("%20%20".into())).await).unwrap();
        assert!(v.get("query").is_none(), "a blank query is no query");
    }

    #[tokio::test]
    async fn the_remote_control_switch_is_saved_and_reported_by_the_next_poll() {
        let d = tempdir("settings");
        let b = serve(cfg_for(d.clone())).await.unwrap();
        for body in ["{}", r#"{"remoteControl":"no"}"#, r#"{"autoAllowDeletes":1}"#] {
            assert_eq!(post(&b, "/api/settings", body).await, 422);
        }
        assert!(!d.join("cdash-settings.json").exists());
        assert_eq!(post(&b, "/api/settings", r#"{"remoteControl":false}"#).await, 200);
        let body = reqwest_get(&format!("http://{}/api/sessions", b.addr)).await;
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!((&v["remoteControl"], &v["autoAllowDeletes"]), (&false.into(), &false.into()), "deletes ask by default");
        assert_eq!(post(&b, "/api/settings", r#"{"autoAllowDeletes":true}"#).await, 200);
        let body = reqwest_get(&format!("http://{}/api/sessions", b.addr)).await;
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!((&v["remoteControl"], &v["autoAllowDeletes"]), (&false.into(), &true.into()));
    }

    #[tokio::test]
    async fn hostinfo_reports_platform_version_and_missing_binaries() {
        let b = serve(cfg_for(tempdir("hostinfo"))).await.unwrap();
        let body = reqwest_get(&format!("http://{}/api/hostinfo", b.addr)).await;
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["platform"], std::env::consts::OS);
        assert_eq!(v["version"], env!("CARGO_PKG_VERSION"));
        assert!(v["missing"].is_array(), "the setup screen reads this array");
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn hostinfo_build_is_the_digest_of_the_running_binary() {
        // The thin clients hash the agent they bundle and compare, so this has
        // to be the plain lowercase SHA-256 of the file's bytes.
        let b = serve(cfg_for(tempdir("hostinfo-build"))).await.unwrap();
        let body = reqwest_get(&format!("http://{}/api/hostinfo", b.addr)).await;
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        let exe = std::fs::read(std::env::current_exe().unwrap()).unwrap();
        assert_eq!(v["build"], format!("{:x}", <sha2::Sha256 as sha2::Digest>::digest(exe)));
    }

    #[tokio::test]
    async fn hostinfo_missing_is_recomputed_not_a_boot_time_cache() {
        // UX-5: a user who installs tmux while the agent runs and presses
        // re-check must get the new answer.
        let b = serve(cfg_for(tempdir("hostinfo-recheck"))).await.unwrap();
        let url = format!("http://{}/api/hostinfo", b.addr);
        assert_eq!(reqwest_get(&url).await, reqwest_get(&url).await);
    }

    #[tokio::test]
    async fn logs_returns_a_lines_array() {
        let b = serve(cfg_for(tempdir("logs"))).await.unwrap();
        let body = reqwest_get(&format!("http://{}/api/logs", b.addr)).await;
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert!(v["lines"].is_array());
    }

    #[tokio::test]
    async fn places_returns_the_empty_shape_when_no_file_exists() {
        let b = serve(cfg_for(tempdir("places"))).await.unwrap();
        let body = reqwest_get(&format!("http://{}/api/places", b.addr)).await;
        assert_eq!(body, "{\"recents\":[],\"favorites\":[]}");
    }

    #[tokio::test]
    async fn browse_lists_a_directory_and_defaults_to_home() {
        let d = tempdir("browse");
        std::fs::create_dir_all(d.join("child")).unwrap();
        let b = serve(cfg_for(d.clone())).await.unwrap();

        let body = reqwest_get(&format!(
            "http://{}/api/browse?path={}",
            b.addr,
            d.to_str().unwrap()
        ))
        .await;
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert!(v["entries"].as_array().unwrap().iter().any(|e| e["name"] == "child"));

        // No `path` at all must still answer — Node defaulted to the home dir.
        let (status, _) = http_get(&format!("http://{}/api/browse", b.addr)).await;
        assert_eq!(status, 200);
    }

    #[tokio::test]
    async fn browse_hidden_is_opt_in_via_the_query_string() {
        let d = tempdir("browse-hidden");
        std::fs::create_dir_all(d.join(".secret")).unwrap();
        let b = serve(cfg_for(d.clone())).await.unwrap();
        let p = d.to_str().unwrap();

        let plain = reqwest_get(&format!("http://{}/api/browse?path={p}", b.addr)).await;
        assert!(!plain.contains(".secret"));
        let shown = reqwest_get(&format!("http://{}/api/browse?path={p}&hidden=1", b.addr)).await;
        assert!(shown.contains(".secret"));
    }

    #[tokio::test]
    async fn a_browse_failure_is_a_400_naming_the_problem_not_a_500() {
        let b = serve(cfg_for(tempdir("browse-fail"))).await.unwrap();
        let (status, body) =
            http_get(&format!("http://{}/api/browse?path=/no/such/cdash-dir", b.addr)).await;
        assert_eq!(status, 400);
        assert_eq!(body, "{\"error\":\"No such folder\"}");
    }

    #[tokio::test]
    async fn past_takes_a_folder_or_none_and_a_number() {
        use super::*;
        use crate::collect::sessions::tests::{quiet, seed};
        let d = tempdir("past");
        let hist = seed(&d, "in", "/proj", 200, 3) + &seed(&d, "nowhere", "", 100, 3).replace(r#""project":"","#, "");
        std::fs::write(d.join("history.jsonl"), hist).unwrap();
        // The handler itself: a served agent would ask this machine's tmux and Codex.
        let ctx = quiet(d, "");
        let past = |query: &str| {
            let q = Query(query.split('&').filter_map(|p| p.split_once('=')).map(|(k, v)| (k.into(), v.into())).collect());
            get_past(State(Arc::clone(&ctx)), q)
        };
        for (query, want) in [("", vec!["in", "nowhere"]), ("dir=/proj", vec!["in"]), ("dir=", vec!["nowhere"]), ("before=150", vec!["nowhere"])] {
            let body = axum::body::to_bytes(past(query).await.unwrap_or_else(|e| panic!("{query}: {}", e.message)).into_body(), usize::MAX).await.unwrap();
            let page: serde_json::Value = serde_json::from_slice(&body).unwrap();
            let sids: Vec<_> = page["sessions"].as_array().unwrap().iter().map(|s| s["sid"].as_str().unwrap()).collect();
            assert_eq!((sids, &page["pinned"], &page["more"]), (want, &serde_json::json!([]), &serde_json::json!(false)), "{query}");
        }
        for bad in ["", "x", "NaN", "inf"] {
            let e = past(&format!("before={bad}")).await.unwrap_err();
            assert_eq!((e.status, e.message), (StatusCode::BAD_REQUEST, format!("bad before: {bad}")));
        }
    }

    #[tokio::test]
    async fn favorites_rejects_a_relative_path_before_writing_anything() {
        // A1 reaching the route. The validator has its own test; this proves
        // the route calls it.
        let d = tempdir("fav-guard");
        let b = serve(cfg_for(d.clone())).await.unwrap();
        let (status, body) = http_post(
            &format!("http://{}/api/favorites", b.addr),
            "{\"path\":\"relative/x\"}",
        )
        .await;
        assert_eq!(status, 400);
        assert!(body.contains("bad path"));
        assert!(!d.join("cdash-places.json").exists(), "nothing may be written");
    }

    #[tokio::test]
    async fn favorites_toggles_and_persists() {
        let d = tempdir("fav-ok");
        let b = serve(cfg_for(d.clone())).await.unwrap();
        let url = format!("http://{}/api/favorites", b.addr);
        let (status, body) = http_post(&url, "{\"path\":\"/home/x/proj\"}").await;
        assert_eq!(status, 200);
        assert!(body.contains("/home/x/proj"));

        let (_, body) = http_post(&url, "{\"path\":\"/home/x/proj\"}").await;
        assert_eq!(body, "{\"recents\":[],\"favorites\":[]}", "second call toggles off");
    }

    #[tokio::test]
    async fn launch_rejects_a_model_outside_the_allowlist() {
        let b = serve(cfg_for(tempdir("launch-guard"))).await.unwrap();
        let (status, body) = http_post(
            &format!("http://{}/api/launch", b.addr),
            "{\"dir\":\"/tmp\",\"model\":\"gpt-4\"}",
        )
        .await;
        assert_eq!(status, 400);
        assert!(body.contains("bad model"));
    }

    #[tokio::test]
    async fn launch_rejects_a_directory_that_is_not_one() {
        let b = serve(cfg_for(tempdir("launch-dir"))).await.unwrap();
        let (status, body) = http_post(
            &format!("http://{}/api/launch", b.addr),
            "{\"dir\":\"/no/such/cdash-dir\"}",
        )
        .await;
        assert_eq!(status, 400);
        assert!(body.contains("not a directory"));
    }

    #[tokio::test]
    async fn resume_rejects_a_sid_that_is_not_a_uuid() {
        let b = serve(cfg_for(tempdir("resume-guard"))).await.unwrap();
        let (status, body) = http_post(
            &format!("http://{}/api/resume", b.addr),
            "{\"sid\":\"not-a-uuid; rm -rf /\"}",
        )
        .await;
        assert_eq!(status, 400);
        assert!(body.contains("bad sid"));
    }

    #[tokio::test]
    async fn resume_rejects_a_model_outside_the_allowlist_and_ignores_an_empty_pick() {
        use super::*;
        // The handler itself: a served agent would ask this machine's tmux and Codex what runs.
        let ctx = crate::collect::sessions::tests::quiet(tempdir("resume-pick"), "");
        let resume = |body: &str| post_resume(State(Arc::clone(&ctx)), Json(serde_json::from_str(body).unwrap()));
        let sid = "2f8a1c94-3b7e-4d51-9a02-6c5f8e1b7d34";
        let e = resume(&format!("{{\"sid\":\"{sid}\",\"model\":\"gpt-4\"}}")).await.unwrap_err();
        assert_eq!(e.status, StatusCode::BAD_REQUEST);
        assert!(e.message.contains("bad model"), "{}", e.message);
        // "" means "keep": it must get past model/effort validation to the sid lookup.
        let e = resume(&format!("{{\"sid\":\"{sid}\",\"model\":\"\",\"effort\":\"\"}}")).await.unwrap_err();
        assert!(e.message.contains("unknown session"), "{}", e.message);
    }

    #[tokio::test]
    async fn kill_rejects_a_name_that_is_not_a_cdash_session() {
        let b = serve(cfg_for(tempdir("kill-guard"))).await.unwrap();
        let (status, body) = http_post(
            &format!("http://{}/api/kill", b.addr),
            "{\"name\":\"other; rm -rf /\"}",
        )
        .await;
        assert_eq!(status, 400);
        assert!(body.contains("bad name"));
    }

    #[tokio::test]
    async fn opened_guards_the_name_and_marks_the_session() {
        let b = serve(cfg_for(tempdir("opened-route"))).await.unwrap();
        assert_eq!(post(&b, "/api/opened", r#"{"name":"; rm"}"#).await, 400);
        let first = b.ctx.opened_at("cdash-a");
        std::thread::sleep(std::time::Duration::from_millis(5));
        assert_eq!(post(&b, "/api/opened", r#"{"name":"cdash-a"}"#).await, 200);
        assert!(b.ctx.opened_at("cdash-a") > first);
    }

    #[tokio::test]
    async fn purge_guards_the_sid_and_then_hides_it() {
        use super::*;
        // The handler itself: a served agent would ask this machine's tmux and Codex what runs.
        let ctx = crate::collect::sessions::tests::quiet(tempdir("purge"), "");
        let purge = |sid: &str| post_purge(State(Arc::clone(&ctx)), Json(SidBody { sid: sid.into() }));
        assert_eq!(purge("../../etc/passwd").await.unwrap_err().status, StatusCode::BAD_REQUEST);
        let sid = "2f8a1c94-3b7e-4d51-9a02-6c5f8e1b7d34";
        assert_eq!(purge(sid).await.ok().unwrap().status(), StatusCode::OK);
        assert!(ctx.purged.lock().unwrap().contains(sid));
    }

    #[tokio::test]
    async fn delete_guards_the_sid_and_removes_the_files() {
        use super::*;
        let dir = tempdir("delete");
        let sid = "2f8a1c94-3b7e-4d51-9a02-6c5f8e1b7d34";
        let file = dir.join("projects/-p").join(format!("{sid}.jsonl"));
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "{}\n").unwrap();
        let ctx = crate::collect::sessions::tests::quiet(dir, "");
        let delete = |sid: &str| post_delete(State(Arc::clone(&ctx)), Json(SidBody { sid: sid.into() }));
        assert_eq!(delete("../../etc/passwd").await.unwrap_err().status, StatusCode::BAD_REQUEST);
        assert!(file.exists());
        assert_eq!(delete(sid).await.ok().unwrap().status(), StatusCode::OK);
        assert!(!file.exists());
    }

    #[tokio::test]
    async fn embedded_ui_is_served() {
        let b = serve(cfg_for(tempdir("embedded-ui"))).await.unwrap();
        let body = reqwest_get(&format!("http://{}/", b.addr)).await;
        assert!(body.contains("<title>RC Dashboard</title>"));
    }

    #[tokio::test]
    async fn branding_assets_and_manifest_icons_are_embedded() {
        let b = serve(cfg_for(tempdir("branding-assets"))).await.unwrap();
        let base = format!("http://{}", b.addr);
        let client = reqwest::Client::new();
        let manifest: serde_json::Value =
            serde_json::from_str(&reqwest_get(&format!("{base}/manifest.json")).await).unwrap();
        let mut paths = vec!["icon-light.svg", "icon-32.png", "icon-light-32.png"];
        for icon in manifest["icons"].as_array().unwrap() {
            paths.push(icon["src"].as_str().unwrap());
        }
        for path in paths {
            let response = client.get(format!("{base}/{path}")).send().await.unwrap();
            assert_eq!(response.status(), 200, "{path} is embedded");
            let png = path.ends_with(".png");
            assert_eq!(
                response.headers()["content-type"],
                if png { "image/png" } else { "image/svg+xml" },
                "{path} has the right content type"
            );
            let bytes = response.bytes().await.unwrap();
            if png {
                assert!(bytes.starts_with(b"\x89PNG\r\n\x1a\n"), "{path} is a PNG");
            } else {
                assert!(std::str::from_utf8(&bytes).unwrap().contains("<svg"));
            }
        }
        b.stop().await;
    }

    #[tokio::test]
    async fn assets_are_revalidated_so_a_new_build_is_never_mixed_with_an_old_one() {
        let b = serve(cfg_for(tempdir("asset-cache"))).await.unwrap();
        let url = format!("http://{}/style.css", b.addr);
        let first = reqwest::get(&url).await.unwrap();
        assert_eq!(first.headers()["cache-control"], "no-cache", "proxies and browsers must ask before reusing");
        let etag = first.headers()["etag"].to_str().unwrap().to_string();
        assert!(etag.starts_with('"') && etag.len() > 10, "{etag}");
        let again = reqwest::Client::new().get(&url).header("if-none-match", &etag).send().await.unwrap();
        assert_eq!(again.status(), 304);
        assert!(again.bytes().await.unwrap().is_empty());
        let other = reqwest::Client::new().get(&url).header("if-none-match", "\"stale\"").send().await.unwrap();
        assert_eq!(other.status(), 200);
    }

    #[tokio::test]
    async fn chat_assets_are_embedded() {
        let b = serve(cfg_for(tempdir("chat-assets"))).await.unwrap();
        for (path, marker) in [("/chat/highlight.js", "cdashHighlight"), ("/chat/md.js", "cdashMd"), ("/chat/store.js", "cdashChatStore"), ("/chat/cards.js", "cdashCards"), ("/chat/menu.js", "cdashMenu"), ("/chat/sheets.js", "cdashSheets"), ("/chat/attach.js", "cdashAttach"), ("/chat/find.js", "cdashFind"), ("/chat/view.js", "cdashChat")] {
            assert!(reqwest_get(&format!("http://{}{path}", b.addr)).await.contains(marker), "{path}");
        }
    }

    #[tokio::test]
    async fn terminal_assets_are_embedded() {
        let b = serve(cfg_for(tempdir("term-assets"))).await.unwrap();
        for (path, needle) in [
            ("/vendor/xterm.js", "Terminal"),
            ("/vendor/addon-fit.js", "FitAddon"),
            ("/vendor/xterm.css", ".xterm"),
            ("/term/keys.js", "cdashKeys"),
            ("/browser/view.js", "cdashBrowser"),
            ("/site/site.js", "cdashSites"),
        ] {
            let body = reqwest_get(&format!("http://{}{path}", b.addr)).await;
            assert!(body.contains(needle), "{path} is served");
        }
        // The stylesheet's @font-face points here; a 404 silently falls back to system fonts.
        let font = reqwest::get(format!("http://{}/vendor/InterVariable.woff2", b.addr)).await.unwrap();
        assert_eq!(font.headers()["content-type"], "font/woff2");
        assert!(font.bytes().await.unwrap().starts_with(b"wOF2"));
    }

    #[tokio::test]
    async fn a_missing_body_field_is_rejected_rather_than_defaulted_into_a_subprocess() {
        let b = serve(cfg_for(tempdir("missing"))).await.unwrap();
        let (status, _) = http_post(&format!("http://{}/api/kill", b.addr), "{}").await;
        assert_eq!(status, 400, "an absent name must not become an empty tmux target");
    }
}
