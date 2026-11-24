//! The relay against fake agents: each dials `/v1/connect`, runs yamux as the
//! stream-accepting side and serves a tiny echo app on every stream.

use axum::extract::ws::WebSocketUpgrade;
use axum::extract::Request;
use axum::routing::get;
use axum::{Json, Router};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use cdash_relay::{serve, Bound, Config};
use cdash_relay_proto::{auth_header, WsIo, CONNECT_PATH};
use futures_util::{SinkExt, StreamExt};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::time::Duration;
use tokio::net::TcpStream;
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::{self, Message};

async fn relay(test: &str) -> Bound {
    let state = std::path::Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("relay-{test}.json"));
    let _ = std::fs::remove_file(&state);
    let cfg = Config { bind: "127.0.0.1:0".parse().unwrap(), domain: "relay.test".into(), state };
    serve(cfg).await.unwrap()
}

/// Browsers reach `<name>.relay.test:<port>`, all resolved to the relay.
fn client(addr: SocketAddr) -> reqwest::Client {
    let mut b = reqwest::Client::builder().no_proxy();
    for name in ["pat", "ghost", "aaa", "bbb"] {
        b = b.resolve(&format!("{name}.relay.test"), addr);
    }
    b.build().unwrap()
}

fn url(addr: SocketAddr, name: &str, path: &str) -> String {
    format!("http://{name}.relay.test:{}{path}", addr.port())
}

fn secret(byte: u8) -> String {
    URL_SAFE_NO_PAD.encode([byte; 32])
}

/// Answers every path with who it is and what it saw; `/ws` echoes.
fn fake_app(name: &str) -> Router {
    let name = name.to_owned();
    Router::new()
        .route(
            "/ws",
            get(|ws: WebSocketUpgrade| async {
                ws.on_upgrade(|mut s| async move {
                    while let Some(Ok(m)) = s.recv().await {
                        if s.send(m).await.is_err() {
                            break;
                        }
                    }
                })
            }),
        )
        .fallback(move |req: Request| async move {
            let h = req.headers();
            let xff: Vec<_> = h.get_all("x-forwarded-for").iter().map(|v| v.to_str().unwrap().to_owned()).collect();
            Json(json!({ "agent": name, "path": req.uri().path(), "host": h["host"].to_str().unwrap(), "xff": xff }))
        })
}

struct Agent {
    task: JoinHandle<()>,
}

/// Dials the relay with `auth` as the `Authorization` value; the relay's
/// refusal comes back as its HTTP status.
async fn dial(addr: SocketAddr, name: &str, auth: Option<String>, cf_ip: Option<&str>) -> Result<Agent, u16> {
    let mut req = format!("ws://{addr}{CONNECT_PATH}").into_client_request().unwrap();
    if let Some(a) = auth {
        req.headers_mut().insert("authorization", a.parse().unwrap());
    }
    if let Some(ip) = cf_ip {
        req.headers_mut().insert("cf-connecting-ip", ip.parse().unwrap());
    }
    let ws = match tokio_tungstenite::connect_async(req).await {
        Ok((ws, _)) => ws,
        Err(tungstenite::Error::Http(r)) => return Err(r.status().as_u16()),
        Err(e) => panic!("{e}"),
    };
    let mut session = tokio_yamux::Session::new_server(WsIo::new(ws, None), tokio_yamux::Config::default());
    let app = fake_app(name);
    let task = tokio::spawn(async move {
        while let Some(Ok(stream)) = session.next().await {
            let svc = hyper_util::service::TowerToHyperService::new(app.clone());
            let conn = hyper::server::conn::http1::Builder::new().serve_connection(TokioIo::new(stream), svc);
            tokio::spawn(conn.with_upgrades());
        }
    });
    Ok(Agent { task })
}

async fn agent(addr: SocketAddr, name: &str, key: u8) -> Result<Agent, u16> {
    dial(addr, name, Some(auth_header(name, &secret(key))), None).await
}

async fn get_json(c: &reqwest::Client, url: String) -> Value {
    let res = c.get(url).send().await.unwrap();
    assert_eq!(res.status(), 200);
    res.json().await.unwrap()
}

#[tokio::test]
async fn unknown_and_offline_names_get_identical_503() {
    let r = relay("identical-503").await;
    let c = client(r.addr);
    let a = agent(r.addr, "pat", 1).await.unwrap();
    assert_eq!(get_json(&c, url(r.addr, "pat", "/")).await["agent"], "pat");
    a.task.abort();
    let mut pat = c.get(url(r.addr, "pat", "/")).send().await.unwrap();
    for _ in 0..100 {
        if pat.status() == 503 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
        pat = c.get(url(r.addr, "pat", "/")).send().await.unwrap();
    }
    let ghost = c.get(url(r.addr, "ghost", "/")).send().await.unwrap();
    assert_eq!((pat.status(), ghost.status()), (reqwest::StatusCode::SERVICE_UNAVAILABLE, reqwest::StatusCode::SERVICE_UNAVAILABLE));
    assert_eq!(pat.headers()["cache-control"], "no-store");
    assert_eq!(pat.bytes().await.unwrap(), ghost.bytes().await.unwrap());
}

#[tokio::test]
async fn register_reconnect_and_taken() {
    let r = relay("register").await;
    let c = client(r.addr);
    let a = agent(r.addr, "pat", 1).await.unwrap();
    let a2 = agent(r.addr, "pat", 1).await.expect("same secret reconnects");
    // No `timeout` around the old session: its end must come from the relay's close, not a test timer.
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(a.task.is_finished(), "the replaced connection is closed");
    assert!(!a2.task.is_finished());
    assert_eq!(get_json(&c, url(r.addr, "pat", "/")).await["agent"], "pat", "the old session ending left the new one in place");

    assert_eq!(agent(r.addr, "pat", 2).await.err(), Some(409));
    assert_eq!(agent(r.addr, "PAT", 2).await.err(), Some(409), "names are case-folded");
    assert_eq!(agent(r.addr, "pa", 3).await.err(), Some(400));
    assert_eq!(agent(r.addr, "relay", 3).await.err(), Some(400));
    assert_eq!(dial(r.addr, "pat", None, None).await.err(), Some(401));
    for bad in ["Bearer pat", "Basic pat.x", "Bearer pat.short", &format!("Bearer pat.{}", URL_SAFE_NO_PAD.encode([1; 31]))] {
        assert_eq!(dial(r.addr, "pat", Some(bad.into()), None).await.err(), Some(401), "{bad}");
    }
}

#[tokio::test]
async fn proxy_forwards_host_and_sets_forwarded_for() {
    let r = relay("forwarded").await;
    let c = client(r.addr);
    let _a = agent(r.addr, "pat", 1).await.unwrap();
    let send = |cf: Option<&str>| {
        let mut req = c.get(url(r.addr, "pat", "/")).header("x-forwarded-for", "1.2.3.4");
        if let Some(ip) = cf {
            req = req.header("cf-connecting-ip", ip);
        }
        async { req.send().await.unwrap().json::<Value>().await.unwrap() }
    };
    let v = send(Some("203.0.113.9")).await;
    assert_eq!(v["host"], format!("pat.relay.test:{}", r.addr.port()));
    assert_eq!(v["xff"], json!(["203.0.113.9"]));
    assert_eq!(send(None).await["xff"], json!([]), "a client-sent X-Forwarded-For never passes");
}

#[tokio::test]
async fn one_keepalive_connection_two_hosts() {
    let r = relay("keepalive").await;
    let _a = agent(r.addr, "aaa", 1).await.unwrap();
    let _b = agent(r.addr, "bbb", 2).await.unwrap();
    let tcp = TcpStream::connect(r.addr).await.unwrap();
    let (mut tx, conn) = hyper::client::conn::http1::handshake::<_, axum::body::Body>(TokioIo::new(tcp)).await.unwrap();
    tokio::spawn(conn);
    for name in ["aaa", "bbb", "aaa"] {
        let req = Request::get("/").header("host", format!("{name}.relay.test")).body(axum::body::Body::empty()).unwrap();
        let res = tx.send_request(req).await.expect("same connection still open");
        let body = axum::body::to_bytes(axum::body::Body::new(res.into_body()), 1 << 20).await.unwrap();
        let v: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["agent"], name);
    }
}

#[tokio::test]
async fn websocket_round_trips() {
    let r = relay("websocket").await;
    let _a = agent(r.addr, "pat", 1).await.unwrap();
    let tcp = TcpStream::connect(r.addr).await.unwrap();
    let ws_url = format!("ws://pat.relay.test:{}/ws", r.addr.port());
    let (mut ws, _) = tokio_tungstenite::client_async(ws_url, tcp).await.unwrap();
    for m in [Message::text("hi"), Message::binary(vec![1, 2, 3])] {
        ws.send(m.clone()).await.unwrap();
        assert_eq!(ws.next().await.unwrap().unwrap(), m);
    }
}

#[tokio::test]
async fn connect_path_only_on_non_host_names() {
    let r = relay("connect-path").await;
    let c = client(r.addr);
    let _a = agent(r.addr, "pat", 1).await.unwrap();
    let v = get_json(&c, url(r.addr, "pat", CONNECT_PATH)).await;
    assert_eq!((v["agent"].as_str(), v["path"].as_str()), (Some("pat"), Some(CONNECT_PATH)));
}

#[tokio::test]
async fn stop_closes_tunnels_and_returns() {
    let r = relay("stop").await;
    let a = agent(r.addr, "pat", 1).await.unwrap();
    let stop = tokio::spawn(r.stop());
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(stop.is_finished(), "an open tunnel does not hold up the drain");
    assert!(a.task.is_finished(), "the tunnel was closed");
}

#[tokio::test]
async fn per_ip_registration_limit() {
    let r = relay("reg-limit").await;
    let ip = Some("203.0.113.9");
    let mut held = Vec::new();
    for i in 0..10 {
        let name = format!("n{i:02}");
        held.push(dial(r.addr, &name, Some(auth_header(&name, &secret(1))), ip).await.unwrap());
    }
    assert_eq!(dial(r.addr, "n10", Some(auth_header("n10", &secret(1))), ip).await.err(), Some(429));
    assert!(dial(r.addr, "n00", Some(auth_header("n00", &secret(1))), ip).await.is_ok(), "known names are not counted");
    let other = Some("203.0.113.10");
    assert!(dial(r.addr, "n10", Some(auth_header("n10", &secret(2))), other).await.is_ok(), "the refused name stayed free");
}
