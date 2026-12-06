//! The relay: routes every request by its own `Host` into the tunnel of the computer
//! that name belongs to. It keeps nothing on disk and repeats no path, header or body.

use std::{sync::Arc, time::Duration};

use axum::{
    extract::Request,
    http::HeaderValue,
    middleware::{from_fn, from_fn_with_state, Next},
    response::Response,
    routing::{any, get},
    Router, ServiceExt,
};
use tokio::net::TcpListener;
use tower_layer::Layer;

pub mod directory;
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
    pub limits: Limits,
    pub log: Log,
}

#[derive(Clone)]
pub struct Limits {
    pub opening_timeout: Duration,
    pub streams_per_computer: usize,
    pub recheck: Duration,
    pub keepalive: Duration,
}

impl Default for Limits {
    fn default() -> Limits {
        Limits {
            opening_timeout: Duration::from_secs(10),
            streams_per_computer: 256,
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

pub async fn run(cfg: RelayConfig, listener: TcpListener) -> std::io::Result<()> {
    let relay = Relay {
        directory: Arc::new(Directory::new(&cfg.account_url, &cfg.account_key)),
        cfg: Arc::new(cfg),
        tunnels: Arc::default(),
    };
    let router = Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route(cdash_tunnel::PATH, any(tunnel::handler))
        .layer(from_fn(frame_deny))
        .with_state(relay.clone());
    // Wrapped around the finished router, not added with `Router::layer`: a computer's
    // name takes every path and method before any route runs, and its answer comes back
    // as it sent it (a method router would add `Allow` to the answer to a POST).
    let app = from_fn_with_state(relay, route::by_host).layer(router);
    axum::serve(listener, ServiceExt::<Request>::into_make_service(app)).await
}
