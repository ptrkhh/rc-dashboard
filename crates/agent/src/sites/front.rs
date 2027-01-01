//! A site's address: who gets through to the site behind it, and what everyone else reads there.

use crate::account::sessions::ACCOUNT_SESSION_TTL;
use crate::account::web::never_cached;
use crate::auth::cookie::{cookie, set_site_cookie, SITE_COOKIE};
use crate::auth::login::PasswordState;
use crate::collect::browser::{read_port_map, PROBE_DEADLINE};
use crate::collect::ctx::Ctx;
use crate::sites::address::{on_own_port, on_this_machine, through_relay, Site};
use crate::sites::forward::{forward, send, Unanswered};
use crate::sites::sessions::Live;
use axum::body::{to_bytes, Body};
use axum::extract::{Query, Request, State};
use axum::http::header::{
    ACCEPT, ACCESS_CONTROL_ALLOW_CREDENTIALS, ACCESS_CONTROL_ALLOW_ORIGIN, CONTENT_SECURITY_POLICY, CONTENT_TYPE,
    HOST, LOCATION, ORIGIN, REFERRER_POLICY, SET_COOKIE, UPGRADE,
};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, Uri};
use axum::middleware::{from_fn_with_state, Next};
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json, Router};
use std::collections::HashMap;
use std::future::Future;
use std::net::Ipv4Addr;
use std::sync::{Arc, PoisonError};
use std::time::Duration;

/// How often what is still open asks whether its sign-in stands.
pub const RECHECK: Duration = Duration::from_secs(10);

/// Which dashboard this stands in front of, and so what a sign-in is there.
#[derive(Clone)]
pub enum Door {
    /// This computer's own address on the relay.
    Relay { address: String },
    /// The dashboard's local port asks for no sign-in.
    LocalOpen,
    LocalPassword(PasswordState),
    /// Any other guard chain: no sites on the local port.
    LocalOther,
}

#[derive(Clone)]
pub struct Front {
    pub door: Door,
    pub ctx: Arc<Ctx>,
    pub recheck: Duration,
}

/// Every path and method of a site's address goes to the site; the rest to `dashboard`, untouched.
pub fn wrap(front: Front, dashboard: Router) -> Router {
    let dashboard = dashboard.layer(Extension(front.door.clone()));
    // Around the finished router, for the reason `cdash_relay::run` gives: this outer one has
    // no routes, so its layer runs before the dashboard's and adds nothing to a site's answer.
    Router::new().fallback_service(dashboard).layer(from_fn_with_state(front, by_host))
}

/// `Host` alone says whose request it is, and grants nothing.
async fn by_host(State(front): State<Front>, req: Request, next: Next) -> Response {
    let host = req.headers().get(HOST).and_then(|v| v.to_str().ok());
    let site = match &front.door {
        Door::Relay { address } => through_relay(address, host),
        _ => on_this_machine(host),
    };
    let Some(site) = site else { return next.run(req).await };
    let mut res = answer(&front, &site, req).await;
    never_cached(&mut res);
    res
}

/// Says only that the browser keeps a cookie that a site sets in the frame. Not `Secure`, which WebKit drops over http.
const KEPT_COOKIE: &str = "cdash_kept";

/// The origin of the site on `port` at a port of its own, opened by the first call, until `stop`. Whoever can connect gets
/// through, so only for a dashboard that asks for no sign-in.
pub fn own_port(ctx: &Arc<Ctx>, port: u16, stop: impl Future<Output = ()> + Send + 'static) -> std::io::Result<String> {
    let mut ports = ctx.sites.own_ports.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(own) = ports.get(&port) {
        return Ok(on_own_port(port, *own).origin);
    }
    let listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
    listener.set_nonblocking(true)?;
    let own = listener.local_addr()?.port();
    let listener = tokio::net::TcpListener::from_std(listener)?;
    let site = on_own_port(port, own);
    let origin = site.origin.clone();
    let front = Front { door: Door::LocalOpen, ctx: Arc::clone(ctx), recheck: RECHECK };
    let app = Router::new().fallback(by_own_port).with_state((front, site));
    tokio::spawn(async move {
        tokio::select! {
            _ = axum::serve(listener, app) => {}
            _ = stop => {}
        }
    });
    ports.insert(port, own);
    Ok(origin)
}

async fn by_own_port(State((front, site)): State<(Front, Site)>, req: Request) -> Response {
    // Another website can point a name of its own at this machine, but not this one.
    let host = req.headers().get(HOST).map(HeaderValue::as_bytes);
    let mut res = if host != site.origin.strip_prefix("http://").map(str::as_bytes) {
        refusal(&front.ctx, &site, "host", "Open this from the dashboard")
    } else if req.uri().path() == "/.cdash/enter" {
        let status = if page_load(req.method(), req.headers()) { StatusCode::FOUND } else { StatusCode::NO_CONTENT };
        (status, [(SET_COOKIE, format!("{KEPT_COOKIE}=1; HttpOnly; Path=/"))], [(LOCATION, "/")]).into_response()
    } else if req.uri().path() == "/.cdash/ping" {
        ping(&site, req.headers(), cookie(req.headers(), KEPT_COOKIE).is_some())
    } else {
        answer(&front, &site, req).await
    };
    never_cached(&mut res);
    res
}

/// The order matters: nothing about the port is said before there is a session.
async fn answer(front: &Front, site: &Site, mut req: Request) -> Response {
    if req.uri().path() == "/.cdash/enter" {
        return enter(front, site, &req);
    }
    let session = cookie(req.headers(), SITE_COOKIE).and_then(|sid| front.ctx.sites.live(&sid, &site.origin));
    if req.uri().path() == "/.cdash/ping" {
        return ping(site, req.headers(), session.is_some());
    }
    let open = || matches!(front.door, Door::LocalOpen).then(|| Arc::new(|| true) as Live);
    let Some(live) = session.or_else(open) else {
        let link = format!("<p><a href=\"{}\" target=\"_blank\">Open the dashboard</a>", site.framers[0]);
        // 503 to what is no page load: JupyterLab takes any other status for a dead kernel, also once signed in again.
        let load = page_load(req.method(), req.headers());
        let status = if load { StatusCode::UNAUTHORIZED } else { StatusCode::SERVICE_UNAVAILABLE };
        return page(status, site, "Open this from the dashboard", &link);
    };
    let port_refusal = |category| refusal(&front.ctx, site, category, "This port can't be opened here.");
    if refused(&front.ctx, site.port).await {
        return port_refusal("port");
    }
    let load = page_load(req.method(), req.headers());
    if !may_ask(site, load, req.method(), req.headers()) {
        return refusal(&front.ctx, site, "sender", "This request did not come from the site itself.");
    }
    // A browser may have started on a port that was opened earlier.
    if load && debugging(site.port).await {
        return port_refusal("debugging port");
    }
    // By path only: a port that is itself a proxy must not be told another host.
    let target = req.uri().path_and_query().cloned().map_or_else(|| Uri::from_static("/"), Uri::from);
    *req.uri_mut() = target;
    forward(site, live, front.recheck, req).await.unwrap_or_else(|Unanswered| {
        let text = format!("No website answers on port {}. Start it, then reload.", site.port);
        page(StatusCode::SERVICE_UNAVAILABLE, site, &text, "<p>If it only speaks https, it can't be opened here.")
    })
}

/// Swaps a code for the site's cookie. The code is the proof, whoever sends it.
fn enter(front: &Front, site: &Site, req: &Request) -> Response {
    let no_referrer = (REFERRER_POLICY, "no-referrer");
    let code = Query::<HashMap<String, String>>::try_from_uri(req.uri()).ok().and_then(|q| q.0.get("code").cloned());
    let Some(sid) = code.and_then(|code| front.ctx.sites.redeem(&code, &site.origin)) else {
        // No log line: a stranger can send these, as with the 401.
        let text = "This link has expired or was already used.";
        return ([no_referrer], page(StatusCode::FORBIDDEN, site, text, "")).into_response();
    };
    // On this machine the dashboard and the site are two sites to the browser. The age only
    // caps the cookie: the sign-in behind the session is what ends it.
    let other_site = !matches!(front.door, Door::Relay { .. });
    let cookie = [(SET_COOKIE, set_site_cookie(&sid, ACCOUNT_SESSION_TTL, other_site))];
    if page_load(req.method(), req.headers()) {
        (StatusCode::FOUND, cookie, [no_referrer], [(LOCATION, "/")]).into_response()
    } else {
        (StatusCode::NO_CONTENT, cookie, [no_referrer]).into_response()
    }
}

/// Whether the browser kept the cookie, which only the dashboard may read from its own origin.
fn ping(site: &Site, headers: &HeaderMap, ok: bool) -> Response {
    let mut res = Json(serde_json::json!({ "ok": ok })).into_response();
    let framer = headers.get(ORIGIN).filter(|o| site.framers.iter().any(|f| o.as_bytes() == f.as_bytes()));
    if let Some(origin) = framer {
        res.headers_mut().insert(ACCESS_CONTROL_ALLOW_ORIGIN, origin.clone());
        res.headers_mut().insert(ACCESS_CONTROL_ALLOW_CREDENTIALS, HeaderValue::from_static("true"));
    }
    res
}

fn page_load(method: &Method, headers: &HeaderMap) -> bool {
    match headers.get("sec-fetch-mode") {
        Some(mode) => mode == "navigate",
        None => {
            method == Method::GET
                && headers.get_all(ACCEPT).iter().any(|v| v.to_str().is_ok_and(|v| v.contains("text/html")))
        }
    }
}

/// `SameSite` alone does not keep out a page on a neighbouring address.
fn may_ask(site: &Site, page_load: bool, method: &Method, headers: &HeaderMap) -> bool {
    let fetch_site = headers.get("sec-fetch-site").map(HeaderValue::as_bytes);
    if !page_load && fetch_site.is_some_and(|s| s != b"same-origin" && s != b"none") {
        return false;
    }
    let upgrade = headers.contains_key(UPGRADE);
    if matches!(*method, Method::GET | Method::HEAD) && !(upgrade && headers.contains_key(ORIGIN)) {
        return true;
    }
    let mut origins = headers.get_all(ORIGIN).iter();
    let own = origins.next().is_some_and(|o| o.as_bytes() == site.origin.as_bytes()) && origins.next().is_none();
    // A site that sends `Referrer-Policy: no-referrer` posts its own forms with `Origin: null`.
    own || (!upgrade && fetch_site == Some(b"same-origin"))
}

/// The agent's own ports and those in `cdash-browsers.json`.
pub async fn refused(ctx: &Ctx, port: u16) -> bool {
    [ctx.port, ctx.hook_port].contains(&Some(port))
        || ctx.sites.own_ports.lock().unwrap_or_else(PoisonError::into_inner).values().any(|own| *own == port)
        || read_port_map(&ctx.claude_dir).await.iter().any(|(_, mapped)| *mapped == port)
}

/// Whether `/json/version` answers as a browser's debugging port within 300 ms.
pub async fn debugging(port: u16) -> bool {
    let probe = async {
        let req = Request::get("/json/version").header(HOST, format!("localhost:{port}")).body(Body::empty()).ok()?;
        let body = to_bytes(send(port, req).await.ok()?.into_body(), 64 * 1024).await.ok()?;
        serde_json::from_slice::<serde_json::Value>(&body).ok()?.get("webSocketDebuggerUrl").map(drop)
    };
    matches!(tokio::time::timeout(PROBE_DEADLINE, probe).await, Ok(Some(())))
}

fn refusal(ctx: &Ctx, site: &Site, category: &str, text: &str) -> Response {
    ctx.host.log.push(format!("site refused: {category}"));
    page(StatusCode::FORBIDDEN, site, text, "")
}

/// One of the agent's own pages. Nothing in it comes from the request but a port already parsed.
fn page(status: StatusCode, site: &Site, text: &str, more: &str) -> Response {
    let html = format!(
        "<!doctype html><html lang=en><meta charset=utf-8>\
         <meta name=viewport content=\"width=device-width,initial-scale=1\">\
         <meta name=color-scheme content=\"light dark\">\
         <title>{text}</title>\
         <body style=\"font:16px system-ui;margin:2rem auto;max-width:28rem;padding:0 1rem\">\
         <p>{text}</p>{more}"
    );
    let framers = format!("frame-ancestors 'self' {}", site.framers.join(" "));
    let headers = [(CONTENT_TYPE, "text/html; charset=utf-8".to_string()), (CONTENT_SECURITY_POLICY, framers)];
    (status, headers, html).into_response()
}
