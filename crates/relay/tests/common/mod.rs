//! In-process test rig: a fake account service, the real relay, fake agents built
//! from the real `connect`, `serve_streams` and `pump`, and a keep-alive visitor.
#![allow(dead_code)]

use std::{
    collections::HashMap,
    net::SocketAddr,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

use axum::{
    extract::{ws, State, WebSocketUpgrade},
    http::{HeaderMap, HeaderValue, Method, StatusCode},
    response::Response,
    routing::{get, post},
    Json, Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use cdash_relay::{run, Limits, RelayConfig};
use cdash_tunnel::{connect, pump, serve_streams};
use futures_util::StreamExt;
use http_body_util::{BodyExt, Full};
use hyper::body::Bytes;
use hyper_util::rt::TokioIo;
use ring::{
    rand::SystemRandom,
    signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING},
};
use serde_json::{json, Value};
use tokio::{
    net::{TcpListener, TcpStream},
    sync::oneshot,
    task::JoinHandle,
    time::timeout,
};
use tokio_yamux::{Config, Session};

pub const DOMAIN: &str = "relay.test";
pub const ACCOUNT_KEY: &str = "test-public-key";
pub const CONTACT: &str = "privacy@relay.test";
/// Every wait in the rig is bounded, so a bug fails a test instead of hanging it.
pub const BOUND: Duration = Duration::from_secs(10);

// --- the account service ---

#[derive(Clone)]
pub struct FakeDirectory {
    pub url: String,
    labels: Arc<Mutex<HashMap<String, String>>>,
    down: Arc<AtomicBool>,
    lookups: Arc<AtomicUsize>,
}

impl FakeDirectory {
    pub async fn start() -> FakeDirectory {
        let dir = FakeDirectory {
            url: String::new(),
            labels: Arc::default(),
            down: Arc::default(),
            lookups: Arc::default(),
        };
        let app = Router::new()
            .route("/rest/v1/rpc/address_for_key", post(address_for_key))
            .with_state(dir.clone());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        FakeDirectory { url, ..dir }
    }
    pub fn set(&self, key: &str, label: &str) {
        self.labels.lock().unwrap().insert(key.into(), label.into());
    }
    pub fn remove(&self, key: &str) {
        self.labels.lock().unwrap().remove(key);
    }
    pub fn set_down(&self, down: bool) {
        self.down.store(down, Ordering::SeqCst);
    }
    /// Lookups that got past the `apikey` check, counted before the outage check: a
    /// lookup counted after `set_down(true)` and a read of this was refused.
    pub fn lookups(&self) -> usize {
        self.lookups.load(Ordering::SeqCst)
    }
    /// Waits until the relay has made `n` more lookups than `since`.
    pub async fn lookups_after(&self, since: usize, n: usize) {
        let deadline = std::time::Instant::now() + BOUND;
        while self.lookups() < since + n {
            assert!(std::time::Instant::now() < deadline, "the relay made fewer than {n} lookups in {BOUND:?}");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
}

async fn address_for_key(
    State(dir): State<FakeDirectory>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, StatusCode> {
    if headers.get("apikey").and_then(|v| v.to_str().ok()) != Some(ACCOUNT_KEY) {
        return Err(StatusCode::UNAUTHORIZED);
    }
    dir.lookups.fetch_add(1, Ordering::SeqCst);
    if dir.down.load(Ordering::SeqCst) {
        return Err(StatusCode::SERVICE_UNAVAILABLE);
    }
    let key = body["tunnel_key"].as_str().ok_or(StatusCode::BAD_REQUEST)?;
    let label = dir.labels.lock().unwrap().get(key).cloned();
    Ok(Json(json!({ "address": label })))
}

// --- the relay ---

pub struct TestRelay {
    pub addr: SocketAddr,
    pub dir: FakeDirectory,
    pub log: Arc<Mutex<Vec<String>>>,
}

pub async fn start_relay(limits: Limits) -> TestRelay {
    let dir = FakeDirectory::start().await;
    let log: Arc<Mutex<Vec<String>>> = Arc::default();
    let sink = log.clone();
    let cfg = RelayConfig {
        domain: DOMAIN.into(),
        account_url: dir.url.clone(),
        account_key: ACCOUNT_KEY.into(),
        contact: Some(CONTACT.into()),
        limits,
        log: Arc::new(move |line| sink.lock().unwrap().push(line.to_string())),
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = run(cfg, listener).await;
    });
    TestRelay { addr, dir, log }
}

impl TestRelay {
    pub fn tunnel_url(&self) -> String {
        format!("ws://{}{}", self.addr, cdash_tunnel::PATH)
    }
}

/// `(pkcs8_b64, identity)`, made as `Vapid` makes its key in `chat/push.rs`.
pub fn new_key() -> (String, String) {
    let doc = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &SystemRandom::new()).unwrap();
    let pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, doc.as_ref(), &SystemRandom::new()).unwrap();
    (B64.encode(doc.as_ref()), B64.encode(pair.public_key().as_ref()))
}

// --- an agent ---

pub struct FakeAgent {
    /// The close code the relay ended the tunnel with, if it sent one.
    pub ended: JoinHandle<Option<u16>>,
    pub close: oneshot::Sender<u16>,
    pub address: String,
}

fn agent_router(n: u32) -> Router {
    async fn echo(headers: HeaderMap, body: String) -> String {
        let host = headers.get("host").and_then(|v| v.to_str().ok()).unwrap_or("-");
        format!("{host}|{body}")
    }
    async fn ws_echo(up: WebSocketUpgrade) -> Response {
        up.on_upgrade(|mut socket| async move {
            while let Some(Ok(msg)) = socket.recv().await {
                match msg {
                    ws::Message::Text(_) => {
                        if socket.send(msg).await.is_err() {
                            break;
                        }
                    }
                    ws::Message::Close(_) => break,
                    _ => {}
                }
            }
        })
    }
    // An answer that takes a moment, so that many requests are open at once.
    async fn slow() -> &'static str {
        tokio::time::sleep(Duration::from_millis(20)).await;
        "slow"
    }
    // One chunk, then nothing for as long as the visitor stays: a long download, or an event stream.
    async fn hold() -> Response {
        let chunks = futures_util::stream::once(async { Ok::<_, std::convert::Infallible>(Bytes::from("first")) })
            .chain(futures_util::stream::pending());
        Response::new(axum::body::Body::from_stream(chunks))
    }
    // Small messages for as long as the visitor stays, each sent on its own as a chat
    // that streams or a video does (the yield makes hyper write every chunk by itself).
    async fn flood() -> Response {
        let chunks = futures_util::stream::unfold((), |()| async {
            tokio::task::yield_now().await;
            Some((Ok::<_, std::convert::Infallible>(Bytes::from(vec![b'x'; 4096])), ()))
        });
        Response::new(axum::body::Body::from_stream(chunks))
    }
    // A socket the computer never reads.
    async fn ws_deaf(up: WebSocketUpgrade) -> Response {
        up.on_upgrade(|socket| async move {
            let _open = socket;
            std::future::pending().await
        })
    }
    Router::new()
        .route("/deaf", get(ws_deaf))
        .route("/echo", post(echo))
        .route("/hold", get(hold))
        .route("/slow", get(slow))
        .route("/flood", get(flood))
        .route("/ws", get(ws_echo))
        .fallback(move || async move { format!("host-{n}") })
}

/// Dials the relay with `pkcs8` and serves requests as computer number `n`.
pub async fn fake_agent(relay: &TestRelay, pkcs8: &str, n: u32) -> FakeAgent {
    let (ws, address) = timeout(BOUND, connect(&relay.tunnel_url(), DOMAIN, pkcs8, "cdash-agent/test"))
        .await
        .expect("the opening finishes")
        .expect("the relay accepts the opening");
    let (relay_end, agent_end) = tokio::io::duplex(64 << 10);
    let session = Session::new_server(agent_end, Config { enable_keepalive: false, ..Default::default() });
    let serving = tokio::spawn(serve_streams(session, agent_router(n)));
    let (close, close_rx) = oneshot::channel();
    let ended = tokio::spawn(async move {
        let code = pump(ws, relay_end, Duration::from_secs(20), close_rx).await;
        serving.abort();
        code
    });
    FakeAgent { ended, close, address }
}

// --- a visitor ---

/// One keep-alive HTTP/1.1 connection to the relay. It sends exactly the `Host`
/// it is given, and none for `None`.
pub struct Visitor {
    sender: hyper::client::conn::http1::SendRequest<Full<Bytes>>,
}

pub type Answer = (StatusCode, HeaderMap, String);

impl Visitor {
    pub async fn open(relay: &TestRelay) -> Visitor {
        let tcp = TcpStream::connect(relay.addr).await.unwrap();
        let (sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(tcp)).await.unwrap();
        tokio::spawn(conn);
        Visitor { sender }
    }

    pub async fn send<'a>(
        &mut self,
        method: Method,
        host: impl Into<Option<&'a str>>,
        path: &str,
        headers: &[(&str, &str)],
        body: &str,
    ) -> Answer {
        let mut req = hyper::Request::builder().method(method).uri(path);
        if let Some(host) = host.into() {
            req = req.header("host", HeaderValue::from_str(host).unwrap());
        }
        for (k, v) in headers {
            req = req.header(*k, *v);
        }
        let req = req.body(Full::new(Bytes::from(body.to_string()))).unwrap();
        timeout(BOUND, async {
            let res = self.sender.send_request(req).await.expect("the relay answers");
            let (parts, body) = res.into_parts();
            let body = body.collect().await.expect("the body arrives whole").to_bytes();
            (parts.status, parts.headers, String::from_utf8(body.to_vec()).unwrap())
        })
        .await
        .expect("an answer within the bound")
    }

    pub async fn get<'a>(&mut self, host: impl Into<Option<&'a str>>, path: &str) -> Answer {
        self.send(Method::GET, host, path, &[], "").await
    }

    pub async fn post<'a>(&mut self, host: impl Into<Option<&'a str>>, path: &str, body: &str) -> Answer {
        self.send(Method::POST, host, path, &[], body).await
    }
}
