//! The relay: routes every request by its own `Host` into the tunnel of the computer
//! that name belongs to. It keeps nothing on disk and repeats no path, header or body.

use std::{future::IntoFuture, sync::Arc, time::Duration};

use axum::{
    extract::Request,
    http::{header::CACHE_CONTROL, HeaderValue},
    middleware::{from_fn, from_fn_with_state, Next},
    response::Response,
    routing::{any, get},
    Router, ServiceExt,
};
use tokio::net::TcpListener;
use tower_layer::Layer;

pub mod directory;
pub mod page;
pub mod route;
mod tunnel;
pub mod tunnels;

use directory::Directory;
use tunnels::Tunnels;

/// Receives one line per request, without a trailing newline.
pub type Log = Arc<dyn Fn(&str) + Send + Sync>;

#[derive(Clone)]
pub struct RelayConfig {
    pub domain: String,
    pub account_url: String,
    pub account_key: String,
    /// The email address the privacy page gives for questions, if any.
    pub contact: Option<String>,
    pub limits: Limits,
    pub log: Log,
}

#[derive(Clone)]
pub struct Limits {
    pub opening_timeout: Duration,
    pub streams_per_computer: usize,
    /// How many of those the computer's sites may hold, so the dashboard keeps room.
    pub site_streams_per_computer: usize,
    /// How long a site's request waits for one of them.
    pub site_wait: Duration,
    pub recheck: Duration,
    pub keepalive: Duration,
}

impl Default for Limits {
    fn default() -> Limits {
        Limits {
            opening_timeout: Duration::from_secs(10),
            streams_per_computer: 256,
            site_streams_per_computer: 128,
            site_wait: Duration::from_secs(60),
            recheck: Duration::from_secs(600),
            keepalive: Duration::from_secs(20),
        }
    }
}

#[derive(Clone)]
pub(crate) struct Relay {
    pub cfg: Arc<RelayConfig>,
    pub tunnels: Arc<Tunnels>,
    pub directory: Arc<Directory>,
}

async fn frame_deny(req: Request, next: Next) -> Response {
    let mut res = next.run(req).await;
    res.headers_mut().insert(route::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    res
}

/// Cloudflare keeps an answer with no `Cache-Control` for a file-like path at its edge,
/// for every visitor. Every answer the relay makes itself says not to, unless its
/// route already named a `Cache-Control` (the pictures and the font).
async fn no_store(req: Request, next: Next) -> Response {
    let mut res = next.run(req).await;
    res.headers_mut().entry(CACHE_CONTROL).or_insert(HeaderValue::from_static("no-store"));
    res
}

/// Serves until the listener fails. Every `limits.recheck` the live tunnels are asked
/// about again; that stops when this future is dropped.
pub async fn run(cfg: RelayConfig, listener: TcpListener) -> std::io::Result<()> {
    let pages = page::page_router(&cfg.account_url, &cfg.account_key, cfg.contact.as_deref());
    let relay = Relay {
        directory: Arc::new(Directory::new(&cfg.account_url, &cfg.account_key)),
        cfg: Arc::new(cfg),
        tunnels: Arc::default(),
    };
    let router = Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route(cdash_tunnel::PATH, any(tunnel::handler))
        .with_state(relay.clone())
        .merge(pages)
        .layer(from_fn(frame_deny))
        .layer(from_fn(no_store));
    // Wrapped around the finished router, not added with `Router::layer`: a computer's
    // name takes every path and method before any route runs, and its answer comes back
    // as it sent it (a method router would add `Allow` to the answer to a POST).
    let (tunnels, directory, every) = (relay.tunnels.clone(), relay.directory.clone(), relay.cfg.limits.recheck);
    let app = from_fn_with_state(relay, route::by_host).layer(router);
    let serve = axum::serve(listener, ServiceExt::<Request>::into_make_service(app)).into_future();
    let recheck = async move {
        loop {
            tokio::time::sleep(every).await;
            tunnels.recheck(&directory).await;
        }
    };
    tokio::select! {
        served = serve => served,
        () = recheck => Ok(()),
    }
}
