//! The relay's HTTP side: agents dial `/v1/connect` and hold a yamux session
//! over a WebSocket; every request to `<name>.<domain>` is proxied on its own
//! yamux stream to that agent.

use crate::registry::{Claim, RegLimit, Registry};
use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use cdash_relay_proto::{parse_auth, valid_name, WsIo, CONNECT_PATH};
use futures_util::StreamExt;
use hyper_util::rt::TokioIo;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::{oneshot, Semaphore};
use tokio_tungstenite::tungstenite::handshake::derive_accept_key;
use tokio_tungstenite::tungstenite::protocol::Role;
use tokio_tungstenite::WebSocketStream;
use tokio_yamux::{Control, Session};

/// Concurrent proxied requests (and upgraded pipes) per host.
const STREAMS_PER_HOST: usize = 64;

const UNAVAILABLE: &str = "<!doctype html><title>Host not available</title><h1>Host not available</h1>\n";

pub struct Config {
    pub bind: SocketAddr,
    pub domain: String,
    pub state: PathBuf,
}

impl Config {
    pub fn from_env() -> Result<Config, String> {
        let domain = std::env::var("RELAY_DOMAIN").ok().filter(|d| !d.is_empty()).ok_or("RELAY_DOMAIN is required")?;
        let bind = std::env::var("RELAY_BIND").unwrap_or_else(|_| "127.0.0.1:8080".into());
        let bind = bind.parse().map_err(|e| format!("RELAY_BIND={bind}: {e}"))?;
        let state = std::env::var_os("RELAY_STATE").map_or_else(|| "relay-state.json".into(), PathBuf::from);
        Ok(Config { bind, domain: domain.to_ascii_lowercase(), state })
    }
}

struct HostConn {
    control: Control,
    conn_id: u64,
    streams: Arc<Semaphore>,
}

struct Names {
    registry: Registry,
    limit: RegLimit,
}

struct Relay {
    domain: String,
    state: PathBuf,
    /// Lock order: `names` before `hosts`, never the reverse.
    names: Mutex<Names>,
    hosts: Mutex<HashMap<String, HostConn>>,
    next_conn: AtomicU64,
}

impl Relay {
    fn save(&self, registry: &Registry) {
        if let Err(e) = registry.save(&self.state) {
            eprintln!("relay: saving {}: {e}", self.state.display());
        }
    }
}

/// What `serve` hands back; the address is the readiness signal.
pub struct Bound {
    pub addr: SocketAddr,
    relay: Arc<Relay>,
    stop: oneshot::Sender<()>,
    task: tokio::task::JoinHandle<()>,
}

impl Bound {
    /// Stops accepting, closes every tunnel (which ends the requests proxied
    /// over them) and waits for the listener to drain.
    pub async fn stop(self) {
        let _ = self.stop.send(());
        let hosts: Vec<_> = self.relay.hosts.lock().unwrap().drain().map(|(_, h)| h).collect();
        for mut h in hosts {
            h.control.close().await;
        }
        let _ = self.task.await;
    }
}

pub async fn serve(cfg: Config) -> io::Result<Bound> {
    let registry = Registry::load(&cfg.state)?;
    let listener = tokio::net::TcpListener::bind(cfg.bind).await?;
    let addr = listener.local_addr()?;
    let relay = Arc::new(Relay {
        domain: cfg.domain,
        state: cfg.state,
        names: Mutex::new(Names { registry, limit: RegLimit::default() }),
        hosts: Mutex::default(),
        next_conn: AtomicU64::new(0),
    });
    let app = Router::new().fallback(route).with_state(Arc::clone(&relay));
    let (stop, stopped) = oneshot::channel();
    let task = tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async {
                let _ = stopped.await;
            })
            .await;
    });
    Ok(Bound { addr, relay, stop, task })
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

fn error(status: StatusCode, msg: &str) -> Response {
    (status, Json(serde_json::json!({ "error": msg }))).into_response()
}

/// The same bytes for an unknown name and an offline one, so the relay does
/// not reveal which names exist.
fn host_unavailable() -> Response {
    let headers = [(header::CONTENT_TYPE, "text/html; charset=utf-8"), (header::CACHE_CONTROL, "no-store")];
    (StatusCode::SERVICE_UNAVAILABLE, headers, UNAVAILABLE).into_response()
}

/// `<label>.<domain>` goes to that host; everything else, including
/// `relay.<domain>` and a bare address, is the relay's own.
async fn route(State(st): State<Arc<Relay>>, req: Request) -> Response {
    let host = req.headers().get(header::HOST).and_then(|v| v.to_str().ok()).unwrap_or_default();
    let host = host.split(':').next().unwrap_or_default().to_ascii_lowercase();
    match host.strip_suffix(st.domain.as_str()).and_then(|h| h.strip_suffix('.')) {
        Some(label) if label != "relay" => proxy(&st, label, req).await,
        _ if req.uri().path() == CONNECT_PATH => connect(st, req).await,
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

/// Only Cloudflare reaches the relay, and it overwrites this header. A request
/// without it did not come through Cloudflare; those share one bucket.
fn client_ip(headers: &HeaderMap) -> IpAddr {
    let ip = headers.get("cf-connecting-ip").and_then(|v| v.to_str().ok()).and_then(|v| v.parse().ok());
    ip.unwrap_or(IpAddr::from([0, 0, 0, 0]))
}

async fn connect(st: Arc<Relay>, mut req: Request) -> Response {
    let auth = req.headers().get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).and_then(parse_auth);
    let Some((name, secret)) = auth else { return error(StatusCode::UNAUTHORIZED, "unauthorized") };
    let name = name.to_ascii_lowercase();
    if !valid_name(&name) {
        return error(StatusCode::BAD_REQUEST, "invalid name");
    }
    let secret = URL_SAFE_NO_PAD.decode(secret).ok().filter(|s| s.len() == 32);
    let Some(secret) = secret else { return error(StatusCode::UNAUTHORIZED, "unauthorized") };
    let hash: [u8; 32] = Sha256::digest(&secret).into();
    let Some(key) = req.headers().get(header::SEC_WEBSOCKET_KEY) else {
        return error(StatusCode::BAD_REQUEST, "websocket upgrade required");
    };
    let accept = derive_accept_key(key.as_bytes());

    {
        let mut names = st.names.lock().unwrap();
        let t = now();
        let connected = st.hosts.lock().unwrap().contains_key(&name);
        match names.registry.claim(&name, hash, t, connected) {
            Claim::Taken => return error(StatusCode::CONFLICT, "name taken"),
            Claim::New if !names.limit.allow(client_ip(req.headers()), t) => {
                return error(StatusCode::TOO_MANY_REQUESTS, "too many new names")
            }
            // A new name is inserted here; a known one gets `last_seen = now`
            // before it counts as connected, so it cannot expire in between.
            Claim::New | Claim::Known => names.registry.register(&name, hash, t),
        }
        st.save(&names.registry);
    }

    let upgrade = hyper::upgrade::on(&mut req);
    tokio::spawn(async move {
        let Ok(upgraded) = upgrade.await else { return };
        let ws = WebSocketStream::from_raw_socket(TokioIo::new(upgraded), Role::Server, None).await;
        tunnel(st, name, Session::new_client(WsIo::new(ws, None), tokio_yamux::Config::default())).await;
    });
    let headers = [(header::CONNECTION, "upgrade".into()), (header::UPGRADE, "websocket".into()), (header::SEC_WEBSOCKET_ACCEPT, accept)];
    (StatusCode::SWITCHING_PROTOCOLS, headers).into_response()
}

/// Makes this session the host's, closes the one it replaces, and drives it
/// until it ends.
async fn tunnel<T>(st: Arc<Relay>, name: String, mut session: Session<T>)
where
    T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let conn_id = st.next_conn.fetch_add(1, Ordering::Relaxed);
    let new = HostConn { control: session.control(), conn_id, streams: Arc::new(Semaphore::new(STREAMS_PER_HOST)) };
    let old = st.hosts.lock().unwrap().insert(name.clone(), new);
    if let Some(mut old) = old {
        // Dropping a Control leaves its session running; only close() ends it.
        old.control.close().await;
    }
    // The agent never opens streams; anything it does open is dropped.
    while let Some(Ok(_)) = session.next().await {}
    drop(session);
    {
        let mut hosts = st.hosts.lock().unwrap();
        if hosts.get(&name).is_some_and(|h| h.conn_id == conn_id) {
            hosts.remove(&name);
        }
    }
    let mut names = st.names.lock().unwrap();
    names.registry.touch(&name, now());
    st.save(&names.registry);
}

/// One request over one fresh yamux stream. Never a splice of the client
/// connection: cloudflared reuses it across different `Host`s.
async fn proxy(st: &Relay, name: &str, mut req: Request) -> Response {
    let host = st.hosts.lock().unwrap().get(name).map(|h| (h.control.clone(), Arc::clone(&h.streams)));
    let Some((mut control, streams)) = host else { return host_unavailable() };
    let Ok(permit) = streams.try_acquire_owned() else { return host_unavailable() };
    let Ok(stream) = control.open_stream().await else { return host_unavailable() };
    let Ok((mut sender, conn)) = hyper::client::conn::http1::handshake::<_, Body>(TokioIo::new(stream)).await else {
        return host_unavailable();
    };
    // The permit lives until the exchange ends: the connection task holds it
    // through the response body, the pipe task through an upgrade.
    let permit = Arc::new(permit);
    let held = Arc::clone(&permit);
    tokio::spawn(async move {
        let _ = conn.with_upgrades().await;
        drop(held);
    });

    let headers = req.headers_mut();
    headers.remove("x-forwarded-for");
    if let Some(ip) = headers.get("cf-connecting-ip").cloned() {
        headers.insert("x-forwarded-for", ip);
    }
    let client_upgrade = hyper::upgrade::on(&mut req);
    let Ok(mut res) = sender.send_request(req).await else { return host_unavailable() };
    if res.status() == StatusCode::SWITCHING_PROTOCOLS {
        let agent_upgrade = hyper::upgrade::on(&mut res);
        tokio::spawn(async move {
            if let (Ok(client), Ok(agent)) = tokio::join!(client_upgrade, agent_upgrade) {
                let _ = tokio::io::copy_bidirectional(&mut TokioIo::new(client), &mut TokioIo::new(agent)).await;
            }
            drop(permit);
        });
    }
    res.map(Body::new)
}
