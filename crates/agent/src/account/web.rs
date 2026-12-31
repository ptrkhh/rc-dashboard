//! The dashboard for visitors who arrive through the relay: the local routes a
//! second time, behind an account session instead of `CDASH_AUTH`.
//!
//! Everything here comes from `LinkState` and the configured relay domain.
//! `Host`, `X-Forwarded-*` and `Cf-*` are the visitor's (the relay only routes).
//! `Host` tells a site's address from the dashboard's (`sites::front`) and grants
//! nothing; nothing is read from the others, and there is no peer address to trust.

use super::service::ServiceError;
use super::sessions::{AccountSessions, ACCOUNT_SESSION_TTL};
use super::state::LinkState;
use super::Account;
use crate::auth::cookie::{cookie, set_cookie, COOKIE_NAME_SECURE};
use crate::auth::layer::unauthorized;
use crate::collect::ctx::Ctx;
use crate::http::serve::{embedded_asset, frame_deny, guarded_router};
use crate::sites::front::{self, Door, Front};
use axum::extract::{Query, Request, State};
use axum::http::header::{
    ACCESS_CONTROL_ALLOW_ORIGIN, CACHE_CONTROL, CONTENT_TYPE, LOCATION, ORIGIN, REFERRER_POLICY,
    SET_COOKIE, UPGRADE,
};
use axum::http::{HeaderValue, Method, StatusCode};
use axum::middleware::{from_fn, from_fn_with_state, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Extension, Json, Router};
use reqwest::Url;
use std::collections::HashMap;
use std::sync::Arc;

/// Marks a request as coming through the relay: `post_logout` ends the account
/// session then, not a password one.
#[derive(Clone)]
pub struct RelayVisit {
    pub sessions: Arc<AccountSessions>,
    /// `https://<relay-domain>/`
    pub home: String,
}

struct Web {
    account: Arc<Account>,
    computer_id: String,
    address: String,
    host_secret: String,
    /// `https://<address>`: the only `Origin` that may change anything here.
    own_origin: String,
    /// `https://<relay-domain>`, which may read `/api/health`.
    relay_origin: String,
}

pub fn relay_router(ctx: Arc<Ctx>, account: Arc<Account>, state: &LinkState) -> Router {
    let relay_origin = format!("https://{}", account.cfg.relay_domain);
    let visit = RelayVisit {
        sessions: Arc::clone(&account.sessions),
        home: format!("{relay_origin}/"),
    };
    let web = Arc::new(Web {
        account,
        computer_id: state.computer_id.clone(),
        address: state.address.clone(),
        host_secret: state.host_secret.clone(),
        own_origin: format!("https://{}", state.address),
        relay_origin,
    });

    // One guard, over everything but the two routes a visitor needs before
    // they have a session.
    let guarded = guarded_router()
        .fallback_service(Router::new().fallback(get(embedded_asset)))
        .layer(from_fn_with_state(Arc::clone(&web), account_guard))
        .with_state(Arc::clone(&ctx));
    let open = Router::new()
        .route("/api/health", get(get_health))
        .route("/auth/account", get(get_auth_account))
        .with_state(Arc::clone(&web));

    let dashboard = open
        .merge(guarded)
        .layer(from_fn_with_state(web, origin_check))
        .layer(Extension(visit))
        .layer(from_fn(frame_deny))
        .layer(from_fn(no_store));
    // In front of all of it: a site's address is not the dashboard's.
    let door = Door::Relay { address: state.address.clone() };
    front::wrap(Front { door, ctx, recheck: front::RECHECK }, dashboard)
}

/// Where the relay's page signs a visitor in to this computer and sends them back.
fn open_url(w: &Web, next_path: &str) -> String {
    Url::parse_with_params(
        &format!("{}/open", w.relay_origin),
        [("host", w.computer_id.as_str()), ("next", next_path)],
    )
    .map_or_else(|_| format!("{}/", w.relay_origin), String::from)
}

async fn account_guard(State(w): State<Arc<Web>>, req: Request, next: Next) -> Response {
    if cookie(req.headers(), COOKIE_NAME_SECURE).is_some_and(|sid| w.account.sessions.is_valid(&sid)) {
        return next.run(req).await;
    }
    if req.uri().path().starts_with("/api/") {
        return unauthorized();
    }
    let path = req.uri().path_and_query().map_or("/", |p| p.as_str());
    (StatusCode::FOUND, [(LOCATION, open_url(&w, path))]).into_response()
}

/// Only this computer's own page may change something or open a socket.
/// `SameSite` counts every address under the relay's domain as one site, so a
/// page on a neighbouring computer's address would otherwise send its visitor's
/// cookie here with a POST or a WebSocket upgrade. The handlers' own
/// `origin_allowed` is not enough: it also passes the apps' origins and
/// `CDASH_PUBLIC_URL`.
async fn origin_check(State(w): State<Arc<Web>>, req: Request, next: Next) -> Response {
    let h = req.headers();
    let reads = matches!(*req.method(), Method::GET | Method::HEAD);
    let needs = !reads || (h.contains_key(UPGRADE) && h.contains_key(ORIGIN));
    let mut origins = h.get_all(ORIGIN).iter();
    let own = origins
        .next()
        .is_some_and(|o| o.as_bytes() == w.own_origin.as_bytes())
        && origins.next().is_none();
    if needs && !own {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "origin not allowed" })),
        )
            .into_response();
    }
    next.run(req).await
}

/// Lets the relay's "My computers" page tell a live computer from the relay's
/// own 503, which has no such header. On this route only.
async fn get_health(State(w): State<Arc<Web>>) -> Response {
    (
        [(ACCESS_CONTROL_ALLOW_ORIGIN, w.relay_origin.clone())],
        Json(serde_json::json!({ "ok": true })),
    )
        .into_response()
}

/// Redeems the sign-in code the relay's page was given and opens a session.
/// A failure is a page, never a redirect, so it cannot loop; the code is
/// never echoed.
async fn get_auth_account(
    State(w): State<Arc<Web>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let next = q.get("next").map(String::as_str);
    let why = match q.get("code") {
        Some(code) => match w.account.service.redeem(&w.host_secret, code).await {
            Ok(r) => {
                let sid = w.account.sessions.mint(&r.signin, r.issued_at);
                return (
                    StatusCode::FOUND,
                    [
                        (LOCATION, safe_next(&w.address, next)),
                        (
                            SET_COOKIE,
                            set_cookie(COOKIE_NAME_SECURE, &sid, ACCOUNT_SESSION_TTL, true),
                        ),
                        (REFERRER_POLICY, "no-referrer".to_string()),
                    ],
                )
                    .into_response();
            }
            Err(ServiceError::Refused(_)) => "This sign-in link has expired or was already used.",
            Err(ServiceError::Unreachable(_)) => "The account service could not be reached.",
        },
        None => "This sign-in link is incomplete.",
    };
    let retry = open_url(&w, &next_path(&w.address, next));
    let page = format!(
        "<!doctype html><html lang=en><meta charset=utf-8>\
         <meta name=viewport content=\"width=device-width,initial-scale=1\">\
         <meta name=color-scheme content=\"light dark\">\
         <title>Could not open this computer</title>\
         <body style=\"font:16px system-ui;margin:2rem auto;max-width:28rem;padding:0 1rem\">\
         <h1>Could not open this computer</h1><p>{why}</p>\
         <p><a href=\"{}\">Try again</a></p>",
        html_escape(&retry)
    );
    (
        [
            (CONTENT_TYPE, "text/html; charset=utf-8"),
            (REFERRER_POLICY, "no-referrer"),
        ],
        page,
    )
        .into_response()
}

fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// Path and query of `next` as resolved against this computer, or `/` if it
/// resolves anywhere else. The URL parser reads `next` as a browser does (tabs
/// and newlines dropped, `\` as `/`), which a prefix rule would not.
fn next_path(address: &str, next: Option<&str>) -> String {
    let Ok(base) = Url::parse(&format!("https://{address}/")) else {
        return "/".into();
    };
    match next
        .and_then(|n| base.join(n).ok())
        .filter(|u| u.origin() == base.origin())
    {
        Some(u) => match u.query() {
            Some(q) => format!("{}?{q}", u.path()),
            None => u.path().to_string(),
        },
        None => "/".into(),
    }
}

/// An absolute https URL on `address`, rebuilt from its path and query.
pub fn safe_next(address: &str, next: Option<&str>) -> String {
    format!("https://{address}{}", next_path(address, next))
}

/// Cloudflare caches by file extension and would keep an answer without a
/// `Cache-Control` (the guard's 302 for `/app.js`, an owner's page) for every
/// visitor. Any answer that does not already say `private`, `no-store` or
/// `no-cache` becomes `no-store`, so a route's later bare `max-age` cannot reach
/// the edge either.
pub async fn no_store(req: Request, next: Next) -> Response {
    let mut res = next.run(req).await;
    never_cached(&mut res);
    res
}

/// `no_store`'s rule, for an answer that no layer passes.
pub(crate) fn never_cached(res: &mut Response) {
    let kept = res.headers().get_all(CACHE_CONTROL).iter().any(|v| {
        v.to_str().is_ok_and(|v| {
            v.split(',').any(|d| {
                let name = d.trim().split('=').next().unwrap_or_default();
                ["private", "no-store", "no-cache"]
                    .iter()
                    .any(|k| name.eq_ignore_ascii_case(k))
            })
        })
    });
    if !kept {
        res.headers_mut()
            .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
}
