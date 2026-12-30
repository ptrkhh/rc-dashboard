mod common;

use std::time::{Duration, Instant};

use axum::http::{HeaderMap, Method, StatusCode};
use cdash_relay::Limits;
use cdash_tunnel::{connect, sign, Assigned, DialError, Nonce, BAD_OPENING, MAX_TEXT, REPLACED, SERVICE_DOWN, UNKNOWN_KEY};
use common::*;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    time::timeout,
};
use tokio_tungstenite::tungstenite::Message;

const A: &str = "abcdefghij";
const B: &str = "klmnopqrst";
const HOST_A: &str = "abcdefghij.relay.test";
const HOST_B: &str = "klmnopqrst.relay.test";
/// A website on port 8888 of computer A.
const SITE_A: &str = "abcdefghij-8888.relay.test";

/// Where the brief says "within 1 s" the test allows this: it is there to tell a 100 ms
/// re-check from the 600 s default or the 10 s bound, and a slow CI machine must not fail it.
const SOON: Duration = Duration::from_secs(5);

async fn linked(relay: &TestRelay, label: &str, n: u32) -> FakeAgent {
    linked_with_key(relay, label, n).await.0
}

/// The agent, its PKCS#8 key and its identity.
async fn linked_with_key(relay: &TestRelay, label: &str, n: u32) -> (FakeAgent, String, String) {
    let (pkcs8, identity) = new_key();
    relay.dir.set(&identity, label);
    (fake_agent(relay, &pkcs8, n).await, pkcs8, identity)
}

fn assert_no_cors(headers: &HeaderMap) {
    assert!(headers.get("access-control-allow-origin").is_none());
}

#[tokio::test]
async fn a_request_reaches_the_computer_its_host_names_with_host_and_body_intact() {
    let relay = start_relay(Limits::default()).await;
    let agent = linked(&relay, A, 1).await;
    assert_eq!(agent.address, HOST_A, "the agent is told its whole address");
    let mut v = Visitor::open(&relay).await;

    let (status, _, body) = v.get(HOST_A, "/").await;
    assert_eq!((status, body.as_str()), (StatusCode::OK, "host-1"));

    // Position-dependent text, so a dropped, repeated or reordered chunk shows.
    let big: String = (0..30_000).map(|i| format!("{i},")).collect::<String>().chars().take(100_000).collect();
    let (status, _, body) = v.post(HOST_A, "/echo", &big).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body.len(), HOST_A.len() + 1 + big.len());
    assert!(body == format!("{HOST_A}|{big}"), "Host and the whole body arrive unchanged");
}

#[tokio::test]
async fn two_computers_over_one_keep_alive_connection_each_reach_their_own() {
    let relay = start_relay(Limits::default()).await;
    let _a = linked(&relay, A, 1).await;
    let _b = linked(&relay, B, 2).await;
    let mut v = Visitor::open(&relay).await;
    for (host, want) in [(HOST_A, "host-1"), (HOST_B, "host-2"), (HOST_A, "host-1"), (HOST_B, "host-2")] {
        assert_eq!(v.get(host, "/").await.2, want, "{host}");
    }
}

#[tokio::test]
async fn host_is_matched_without_case_port_or_final_dot() {
    let relay = start_relay(Limits::default()).await;
    let _a = linked(&relay, A, 1).await;
    let mut v = Visitor::open(&relay).await;
    for host in ["ABCDEFGHIJ.Relay.Test.", "abcdefghij.relay.test:443", "AbcdefghiJ.RELAY.test.:8080"] {
        assert_eq!(v.get(host, "/").await.2, "host-1", "{host}");
    }
}

#[tokio::test]
async fn an_unknown_or_offline_address_gets_the_not_connected_page() {
    let relay = start_relay(Limits::default()).await;
    let _a = linked(&relay, A, 1).await;
    let mut v = Visitor::open(&relay).await;
    let mut bodies = Vec::new();
    for host in ["zzzzzzzzzz.relay.test", "abc.relay.test", "a.b.relay.test", "abcdefghi_.relay.test"] {
        let (status, headers, body) = v.get(host, "/").await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{host}");
        assert!(body.contains("This computer isn't connected"), "{host}");
        assert!(body.contains("https://relay.test/"), "{host}");
        assert_eq!(headers["x-frame-options"], "DENY", "{host}");
        assert!(headers["content-type"].to_str().unwrap().starts_with("text/html"), "{host}");
        assert_no_cors(&headers);
        bodies.push(body);
    }
    assert!(bodies.windows(2).all(|w| w[0] == w[1]), "the same bytes whatever the address");
    // The connection survived all of that and still reaches a live computer.
    assert_eq!(v.get(HOST_A, "/").await.2, "host-1");
}

#[tokio::test]
async fn the_relays_own_names_get_its_own_routes() {
    let relay = start_relay(Limits::default()).await;
    let _a = linked(&relay, A, 1).await;
    let mut v = Visitor::open(&relay).await;
    for host in [Some("relay.test"), Some("RELAY.TEST."), Some("relay:8080"), Some("127.0.0.1:1"), None] {
        let (status, headers, body) = v.get(host, "/healthz").await;
        assert_eq!((status, body.as_str()), (StatusCode::OK, "ok"), "{host:?}");
        assert_eq!(headers["x-frame-options"], "DENY", "{host:?}");
    }
    // Under a computer's name the same path goes to the computer.
    assert_eq!(v.get(HOST_A, "/healthz").await.2, "host-1");
}

#[tokio::test]
async fn a_computers_answer_gets_nothing_added_by_the_relays_router() {
    let relay = start_relay(Limits::default()).await;
    let _a = linked(&relay, A, 1).await;
    let mut v = Visitor::open(&relay).await;
    // `/healthz` is GET-only among the relay's own routes; a method router would add
    // `Allow: GET,HEAD` to the answer to this POST. The computer's answer is its own.
    let (status, headers, body) = v.post(HOST_A, "/healthz", "").await;
    assert_eq!((status, body.as_str()), (StatusCode::OK, "host-1"));
    assert!(headers.get("allow").is_none(), "{headers:?}");
    assert!(headers.get("x-frame-options").is_none(), "{headers:?}");
    assert!(headers.get("cache-control").is_none(), "{headers:?}");
    // The relay's own name still answers that POST as the relay would.
    let (status, headers, _) = v.post("relay.test", "/healthz", "").await;
    assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(headers["allow"], "GET,HEAD");
    assert_eq!(headers["x-frame-options"], "DENY");
    assert_eq!(headers["cache-control"], "no-store");
}

/// Waits for the log to hold a line that starts with `prefix`.
async fn log_line(relay: &TestRelay, prefix: &str) -> String {
    let deadline = Instant::now() + BOUND;
    loop {
        if let Some(l) = relay.log.lock().unwrap().iter().find(|l| l.starts_with(prefix)) {
            return l.clone();
        }
        assert!(Instant::now() < deadline, "no log line starting {prefix:?}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn a_websocket_works_end_to_end_through_the_relay() {
    let relay = start_relay(Limits::default()).await;
    let _a = linked(&relay, A, 1).await;
    let tcp = TcpStream::connect(relay.addr).await.unwrap();
    let (mut ws, resp) = timeout(BOUND, tokio_tungstenite::client_async(format!("ws://{HOST_A}/ws"), tcp))
        .await
        .unwrap()
        .expect("the upgrade goes through");
    assert_eq!(resp.status(), StatusCode::SWITCHING_PROTOCOLS);
    ws.send(Message::text("hi")).await.unwrap();
    let echoed = timeout(BOUND, ws.next()).await.unwrap().unwrap().unwrap();
    assert_eq!(echoed, Message::text("hi"));
    ws.send(Message::text("again")).await.unwrap();
    assert_eq!(timeout(BOUND, ws.next()).await.unwrap().unwrap().unwrap(), Message::text("again"));
    ws.close(None).await.unwrap();
    while let Ok(Some(Ok(_))) = timeout(BOUND, ws.next()).await {}

    // One line, written when the pipe ended, with the two byte totals.
    let line = log_line(&relay, "abcdefghij GET 101 ").await;
    let totals = line.strip_prefix("abcdefghij GET 101 ").unwrap();
    let (up, down) = totals.split_once('/').unwrap_or_else(|| panic!("two totals in {line:?}"));
    assert!(up.parse::<u64>().unwrap() > 0 && down.parse::<u64>().unwrap() > 0, "{line}");
    assert_eq!(relay.log.lock().unwrap().len(), 1, "an upgrade is logged once");
}

#[tokio::test]
async fn the_log_line_has_no_path_headers_or_body() {
    let relay = start_relay(Limits::default()).await;
    let _a = linked(&relay, A, 1).await;
    let mut v = Visitor::open(&relay).await;
    let (status, _, body) = v
        .send(axum::http::Method::POST, HOST_A, "/echo?code=SECRET1", &[("cookie", "sid=SECRET2")], "SECRET3")
        .await;
    assert_eq!((status, body.as_str()), (StatusCode::OK, "abcdefghij.relay.test|SECRET3"));
    let log = relay.log.lock().unwrap().clone();
    assert_eq!(log.len(), 1, "{log:?}");
    assert!(log[0].starts_with("abcdefghij POST 200 "), "{log:?}");
    assert_eq!(log[0], format!("abcdefghij POST 200 {}", body.len()), "the response's Content-Length");
    for secret in ["SECRET", "echo", "sid", "cookie", "code"] {
        assert!(!log[0].contains(secret), "{secret} in {:?}", log[0]);
    }
}

/// Reads until the peer's Close and returns its code.
async fn close_code<S>(ws: &mut tokio_tungstenite::WebSocketStream<S>) -> Option<u16>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    loop {
        match timeout(BOUND, ws.next()).await.expect("the relay closes within the bound") {
            Some(Ok(Message::Close(frame))) => return frame.map(|f| f.code.into()),
            Some(Ok(_)) => {}
            _ => return None,
        }
    }
}

async fn raw_opening(relay: &TestRelay) -> (tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>, String) {
    let (mut ws, _) = tokio_tungstenite::connect_async(relay.tunnel_url()).await.unwrap();
    let Some(Ok(Message::Text(t))) = timeout(BOUND, ws.next()).await.unwrap() else { panic!("no nonce") };
    let nonce: Nonce = serde_json::from_str(t.as_str()).unwrap();
    (ws, nonce.nonce)
}

#[tokio::test]
async fn a_bad_signature_or_an_unknown_key_is_refused() {
    let relay = start_relay(Limits::default()).await;
    let (pkcs8, identity) = new_key();
    relay.dir.set(&identity, A);

    // A signature over another domain.
    let (mut ws, nonce) = raw_opening(&relay).await;
    let proof = sign(&pkcs8, "other.test", &nonce).unwrap();
    ws.send(Message::text(serde_json::to_string(&proof).unwrap())).await.unwrap();
    assert_eq!(close_code(&mut ws).await, Some(BAD_OPENING));

    // Not JSON at all, and a binary message.
    let (mut ws, _) = raw_opening(&relay).await;
    ws.send(Message::text("hello")).await.unwrap();
    assert_eq!(close_code(&mut ws).await, Some(BAD_OPENING));
    let (mut ws, _) = raw_opening(&relay).await;
    ws.send(Message::binary(vec![1, 2, 3])).await.unwrap();
    assert_eq!(close_code(&mut ws).await, Some(BAD_OPENING));

    // A valid proof for a key the directory lacks.
    let (other, _) = new_key();
    let err = connect(&relay.tunnel_url(), DOMAIN, &other, "cdash-agent/test").await.unwrap_err();
    assert!(matches!(err, DialError::Closed(Some(UNKNOWN_KEY))), "{err:?}");

    // The right key still gets in afterwards, and was never given a bad address.
    let agent = fake_agent(&relay, &pkcs8, 1).await;
    assert_eq!(agent.address, HOST_A);

    // A key removed from the directory is refused again.
    relay.dir.remove(&identity);
    let err = connect(&relay.tunnel_url(), DOMAIN, &pkcs8, "cdash-agent/test").await.unwrap_err();
    assert!(matches!(err, DialError::Closed(Some(UNKNOWN_KEY))), "{err:?}");
}

#[tokio::test]
async fn slow_and_oversized_openings_are_cut_off() {
    // Nothing after the nonce: the opening timeout closes it, long before the test's own bound.
    let limits = Limits { opening_timeout: Duration::from_millis(200), ..Limits::default() };
    let relay = start_relay(limits).await;
    let (mut ws, _) = raw_opening(&relay).await;
    let started = Instant::now();
    assert_eq!(close_code(&mut ws).await, Some(BAD_OPENING));
    assert!(started.elapsed() < Duration::from_secs(5), "closed after {:?}", started.elapsed());

    // The default 10 s timeout, so only the cap can end these openings. The proof is
    // valid, padded with JSON whitespace: one byte over is refused, exactly MAX_TEXT is not.
    let relay = start_relay(Limits::default()).await;
    let (pkcs8, identity) = new_key();
    relay.dir.set(&identity, A);
    let padded = |nonce: &str, len: usize| {
        let json = serde_json::to_string(&sign(&pkcs8, DOMAIN, nonce).unwrap()).unwrap();
        assert!(json.len() < len);
        format!("{json}{}", " ".repeat(len - json.len()))
    };

    let (mut ws, nonce) = raw_opening(&relay).await;
    ws.send(Message::text(padded(&nonce, MAX_TEXT + 1))).await.unwrap();
    match timeout(BOUND, ws.next()).await.unwrap() {
        Some(Ok(Message::Close(Some(frame)))) => assert_eq!(u16::from(frame.code), BAD_OPENING),
        other => panic!("expected the 4000 close, got {other:?}"),
    }

    let (mut ws, nonce) = raw_opening(&relay).await;
    ws.send(Message::text(padded(&nonce, MAX_TEXT))).await.unwrap();
    let Some(Ok(Message::Text(text))) = timeout(BOUND, ws.next()).await.unwrap() else { panic!("no address") };
    assert_eq!(serde_json::from_str::<Assigned>(text.as_str()).unwrap().address, HOST_A);
}

#[tokio::test]
async fn an_unreachable_service_refuses_a_key_it_never_saw() {
    let relay = start_relay(Limits::default()).await;
    let (pkcs8, identity) = new_key();
    relay.dir.set(&identity, A);
    relay.dir.set_down(true);
    let err = connect(&relay.tunnel_url(), DOMAIN, &pkcs8, "cdash-agent/test").await.unwrap_err();
    assert!(matches!(err, DialError::Closed(Some(SERVICE_DOWN))), "{err:?}");
    relay.dir.set_down(false);
    assert_eq!(fake_agent(&relay, &pkcs8, 1).await.address, HOST_A);
}

#[tokio::test]
async fn the_newest_tunnel_wins_and_the_old_one_is_told_why() {
    let relay = start_relay(Limits::default()).await;
    let (pkcs8, identity) = new_key();
    relay.dir.set(&identity, A);
    let first = fake_agent(&relay, &pkcs8, 1).await;
    let mut v = Visitor::open(&relay).await;
    assert_eq!(v.get(HOST_A, "/").await.2, "host-1");

    let second = fake_agent(&relay, &pkcs8, 2).await;
    assert_eq!(timeout(BOUND, first.ended).await.unwrap().unwrap(), Some(REPLACED));
    assert_eq!(v.get(HOST_A, "/").await.2, "host-2");

    // The old tunnel's cleanup must not unregister the new one.
    assert_eq!(Visitor::open(&relay).await.get(HOST_A, "/").await.2, "host-2");
    assert!(!second.ended.is_finished());

    // When the live tunnel ends, the address is offline.
    second.close.send(1000).unwrap();
    timeout(BOUND, second.ended).await.unwrap().unwrap();
    let deadline = Instant::now() + BOUND;
    loop {
        let (status, _, _) = Visitor::open(&relay).await.get(HOST_A, "/").await;
        if status == StatusCode::SERVICE_UNAVAILABLE {
            break;
        }
        assert!(Instant::now() < deadline, "the ended tunnel is still registered");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// The close code the relay ended the agent's tunnel with, waiting for the tunnel to end.
async fn ended_with(agent: FakeAgent) -> Option<u16> {
    timeout(BOUND, agent.ended).await.expect("the tunnel ends within the bound").unwrap()
}

fn recheck_every_100ms() -> Limits {
    Limits { recheck: Duration::from_millis(100), ..Limits::default() }
}

#[tokio::test]
async fn a_removed_computer_is_dropped_at_the_recheck() {
    let relay = start_relay(recheck_every_100ms()).await;
    let (agent, pkcs8, identity) = linked_with_key(&relay, A, 1).await;
    let mut v = Visitor::open(&relay).await;
    assert_eq!(v.get(HOST_A, "/").await.2, "host-1");

    let removed = Instant::now();
    relay.dir.remove(&identity);
    assert_eq!(ended_with(agent).await, Some(UNKNOWN_KEY));
    assert!(removed.elapsed() < SOON, "dropped after {:?}", removed.elapsed());

    // The tunnel is gone at once, and the key is refused when it dials again.
    let (status, _, body) = v.get(HOST_A, "/").await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert!(body.contains("This computer isn't connected"));
    let err = connect(&relay.tunnel_url(), DOMAIN, &pkcs8, "cdash-agent/test").await.unwrap_err();
    assert!(matches!(err, DialError::Closed(Some(UNKNOWN_KEY))), "{err:?}");
}

#[tokio::test]
async fn the_recheck_keeps_an_unchanged_label_and_drops_a_changed_one() {
    let relay = start_relay(recheck_every_100ms()).await;
    let (_b, _, _) = linked_with_key(&relay, B, 2).await;
    let (a, _, a_identity) = linked_with_key(&relay, A, 1).await;

    // The same key, now owning another address: the old one is no longer this computer's.
    relay.dir.set(&a_identity, "uvwxyz0123");
    assert_eq!(ended_with(a).await, Some(UNKNOWN_KEY));

    // Only B is live now, so two more lookups are two more checks of B, which says the same.
    let seen = relay.dir.lookups();
    relay.dir.lookups_after(seen, 2).await;
    let mut v = Visitor::open(&relay).await;
    assert_eq!(v.get(HOST_B, "/").await.2, "host-2");
    assert_eq!(v.get(HOST_A, "/").await.0, StatusCode::SERVICE_UNAVAILABLE);
}

#[tokio::test]
async fn an_unreachable_account_service_drops_nothing_and_lets_a_known_key_back() {
    let relay = start_relay(recheck_every_100ms()).await;
    let (mut agent, pkcs8, _) = linked_with_key(&relay, A, 1).await;
    let mut v = Visitor::open(&relay).await;

    // Two re-checks run into the outage, then nothing may have happened for a while:
    // the wait is a fixed 300 ms because the point is that nothing changes in it.
    relay.dir.set_down(true);
    let seen = relay.dir.lookups();
    tokio::select! {
        () = relay.dir.lookups_after(seen, 2) => {}
        ended = &mut agent.ended => panic!("the outage dropped a live tunnel: {ended:?}"),
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(v.get(HOST_A, "/").await.2, "host-1");
    assert!(!agent.ended.is_finished(), "the outage dropped a live tunnel");

    // The agent closes its own tunnel and dials again: the relay remembers the key.
    agent.close.send(1000).unwrap();
    timeout(BOUND, agent.ended).await.unwrap().unwrap();
    let again = fake_agent(&relay, &pkcs8, 2).await;
    assert_eq!(again.address, HOST_A);
    assert_eq!(v.get(HOST_A, "/").await.2, "host-2", "the new tunnel answers");

    // A key the relay never saw gets nothing from an outage.
    let (stranger, stranger_identity) = new_key();
    relay.dir.set(&stranger_identity, B);
    let err = connect(&relay.tunnel_url(), DOMAIN, &stranger, "cdash-agent/test").await.unwrap_err();
    assert!(matches!(err, DialError::Closed(Some(SERVICE_DOWN))), "{err:?}");
}

#[tokio::test]
async fn a_key_the_service_says_is_gone_is_forgotten() {
    let relay = start_relay(recheck_every_100ms()).await;
    let (agent, pkcs8, identity) = linked_with_key(&relay, A, 1).await;
    relay.dir.remove(&identity);
    assert_eq!(ended_with(agent).await, Some(UNKNOWN_KEY), "the re-check drops it");

    // With the service down, a key it said is gone is not let back on memory.
    relay.dir.set_down(true);
    let err = connect(&relay.tunnel_url(), DOMAIN, &pkcs8, "cdash-agent/test").await.unwrap_err();
    assert!(matches!(err, DialError::Closed(Some(SERVICE_DOWN))), "{err:?}");
}

async fn open_ws(relay: &TestRelay) -> tokio_tungstenite::WebSocketStream<TcpStream> {
    open_ws_at(relay, "/ws").await
}

async fn open_ws_at(relay: &TestRelay, path: &str) -> tokio_tungstenite::WebSocketStream<TcpStream> {
    open_ws_on(relay, HOST_A, path).await
}

async fn open_ws_on(relay: &TestRelay, host: &str, path: &str) -> tokio_tungstenite::WebSocketStream<TcpStream> {
    let tcp = TcpStream::connect(relay.addr).await.unwrap();
    let (ws, resp) = timeout(BOUND, tokio_tungstenite::client_async(format!("ws://{host}{path}"), tcp))
        .await
        .unwrap()
        .expect("the upgrade goes through");
    assert_eq!(resp.status(), StatusCode::SWITCHING_PROTOCOLS);
    ws
}

/// A GET to computer A, repeated while it is turned away with 503, for at most `SOON`:
/// a permit is freed a moment after the answer ends, not before it.
async fn visit_when_free(v: &mut Visitor) -> common::Answer {
    let deadline = Instant::now() + SOON;
    loop {
        let answer = v.get(HOST_A, "/").await;
        if answer.0 != StatusCode::SERVICE_UNAVAILABLE || Instant::now() > deadline {
            return answer;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn streams_per_computer_are_capped() {
    let relay = start_relay(Limits { streams_per_computer: 2, ..Limits::default() }).await;
    let _a = linked(&relay, A, 1).await;
    let mut first = open_ws(&relay).await;
    let _second = open_ws(&relay).await;

    let mut v = Visitor::open(&relay).await;
    let (status, headers, body) = v.get(HOST_A, "/").await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert!(body.contains("Too many connections to this computer."), "{body}");
    assert_eq!(headers["x-frame-options"], "DENY");
    assert_eq!(headers["cache-control"], "no-store");
    assert_no_cors(&headers);
    // A third WebSocket is turned away the same way, and the cap is only for this computer.
    let tcp = TcpStream::connect(relay.addr).await.unwrap();
    let refused = timeout(BOUND, tokio_tungstenite::client_async(format!("ws://{HOST_A}/ws"), tcp))
        .await
        .unwrap()
        .unwrap_err();
    assert!(
        matches!(&refused, tokio_tungstenite::tungstenite::Error::Http(r) if r.status().as_u16() == 503),
        "{refused:?}"
    );
    assert_eq!(v.get("relay.test", "/healthz").await.2, "ok");
    assert!(log_line(&relay, "abcdefghij GET 503 ").await.ends_with(" -"));

    // Closing one WebSocket frees its place.
    first.close(None).await.unwrap();
    while let Ok(Some(Ok(_))) = timeout(BOUND, first.next()).await {}
    drop(first);
    let (status, _, body) = visit_when_free(&mut v).await;
    assert_eq!((status, body.as_str()), (StatusCode::OK, "host-1"));

    // So does a request that has been answered: with a WebSocket still open, the one place
    // left serves any number of requests one after another.
    for _ in 0..5 {
        assert_eq!(visit_when_free(&mut v).await.0, StatusCode::OK);
    }
}

#[tokio::test]
async fn a_site_address_reaches_its_computer_with_host_intact() {
    let relay = start_relay(Limits::default()).await;
    let _a = linked(&relay, A, 1).await;
    let mut v = Visitor::open(&relay).await;
    let (status, _, body) = v.get(SITE_A, "/").await;
    assert_eq!((status, body.as_str()), (StatusCode::OK, "host-1"));
    assert_eq!(v.post(SITE_A, "/echo", "hi").await.2, format!("{SITE_A}|hi"), "the computer reads the port from Host");

    let mut ws = open_ws_on(&relay, SITE_A, "/ws").await;
    ws.send(Message::text("hi")).await.unwrap();
    assert_eq!(timeout(BOUND, ws.next()).await.unwrap().unwrap().unwrap(), Message::text("hi"));
}

fn one_site_stream() -> Limits {
    Limits { streams_per_computer: 3, site_streams_per_computer: 1, ..Limits::default() }
}

#[tokio::test]
async fn sites_leave_room_for_the_dashboard() {
    let relay = start_relay(Limits { site_wait: Duration::from_millis(50), ..one_site_stream() }).await;
    let _a = linked(&relay, A, 1).await;
    let _held = open_ws_on(&relay, SITE_A, "/ws").await;

    let mut v = Visitor::open(&relay).await;
    // Another port: the share is the computer's, not one site's.
    let (status, _, body) = v.get("abcdefghij-3000.relay.test", "/").await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert!(body.contains("Too many connections to this computer."), "{body}");
    assert_eq!(log_line(&relay, "abcdefghij GET 503 ").await, "abcdefghij GET 503 -", "no port in the log");
    assert_eq!(v.get(HOST_A, "/").await.2, "host-1");
}

#[tokio::test]
async fn a_site_request_waits_for_a_place() {
    let relay = start_relay(one_site_stream()).await;
    let _a = linked(&relay, A, 1).await;
    let mut held = open_ws_on(&relay, SITE_A, "/ws").await;

    let mut v = Visitor::open(&relay).await;
    let waiting = tokio::spawn(async move { v.get(SITE_A, "/").await });
    // Time for the request to reach the relay and find the share taken.
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(!waiting.is_finished(), "answered while the share was taken");

    held.close(None).await.unwrap();
    while let Ok(Some(Ok(_))) = timeout(BOUND, held.next()).await {}
    drop(held);
    let (status, _, body) = waiting.await.unwrap();
    assert_eq!((status, body.as_str()), (StatusCode::OK, "host-1"));
}

#[tokio::test]
async fn three_hundred_requests_at_once_all_arrive() {
    let relay = start_relay(Limits::default()).await;
    let _a = linked(&relay, A, 1).await;
    let mut visitors = Vec::new();
    for _ in 0..300 {
        visitors.push(Visitor::open(&relay).await);
    }
    let answers = futures_util::future::join_all(visitors.iter_mut().map(|v| v.get(SITE_A, "/slow"))).await;
    let refused = answers.iter().filter(|a| a.0 != StatusCode::OK).count();
    assert_eq!(refused, 0, "of {}", answers.len());
}

#[tokio::test]
async fn the_relays_pages_can_be_framed_by_that_computers_dashboard_only() {
    let relay = start_relay(Limits { streams_per_computer: 1, ..Limits::default() }).await;
    let mut v = Visitor::open(&relay).await;
    let framed_by_dashboard = |headers: &HeaderMap| {
        assert!(headers.get("x-frame-options").is_none(), "{headers:?}");
        assert_eq!(headers["content-security-policy"], "frame-ancestors https://abcdefghij.relay.test");
        assert_eq!(headers["cache-control"], "no-store");
        assert_no_cors(headers);
    };

    // Not connected.
    let (status, headers, body) = v.get(SITE_A, "/").await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert!(body.contains("This computer isn't connected"), "{body}");
    framed_by_dashboard(&headers);
    assert_eq!(v.get(HOST_A, "/").await.1["x-frame-options"], "DENY");

    // Too many: the one stream is the dashboard's.
    let _a = linked(&relay, A, 1).await;
    let _held = open_ws(&relay).await;
    let (status, headers, body) = v.get(SITE_A, "/").await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert!(body.contains("Too many connections"), "{body}");
    framed_by_dashboard(&headers);
    let (_, headers, body) = v.get(HOST_A, "/").await;
    assert!(body.contains("Too many connections"), "{body}");
    assert_eq!(headers["x-frame-options"], "DENY");
    assert!(headers.get("content-security-policy").is_none(), "{headers:?}");
}

#[tokio::test]
async fn a_request_keeps_its_place_until_its_answer_is_over() {
    let relay = start_relay(Limits { streams_per_computer: 1, ..Limits::default() }).await;
    let _a = linked(&relay, A, 1).await;

    // An answer that never ends: read its first chunk, then hold on to the connection.
    let mut held = TcpStream::connect(relay.addr).await.unwrap();
    held.write_all(format!("GET /hold HTTP/1.1\r\nHost: {HOST_A}\r\n\r\n").as_bytes()).await.unwrap();
    let mut seen = Vec::new();
    while !String::from_utf8_lossy(&seen).contains("first") {
        let mut buf = [0u8; 1024];
        let n = timeout(BOUND, held.read(&mut buf)).await.unwrap().unwrap();
        assert!(n > 0, "the answer ended: {:?}", String::from_utf8_lossy(&seen));
        seen.extend_from_slice(&buf[..n]);
    }
    let mut v = Visitor::open(&relay).await;
    assert_eq!(v.get(HOST_A, "/").await.0, StatusCode::SERVICE_UNAVAILABLE, "its place is taken");

    // The visitor goes away: the place is free again.
    drop(held);
    let (status, _, body) = visit_when_free(&mut v).await;
    assert_eq!((status, body.as_str()), (StatusCode::OK, "host-1"));
}

#[tokio::test]
async fn a_visitor_who_stops_reading_does_not_hold_up_the_computers_other_visitors() {
    let relay = start_relay(Limits::default()).await;
    let _a = linked(&relay, A, 1).await;
    // Asks for an answer with no end and never reads it: a phone that went to sleep
    // with a chat open.
    let mut asleep = TcpStream::connect(relay.addr).await.unwrap();
    asleep.write_all(format!("GET /flood HTTP/1.1\r\nhost: {HOST_A}\r\n\r\n").as_bytes()).await.unwrap();
    // Long enough for every buffer between the computer and that visitor to fill.
    tokio::time::sleep(Duration::from_secs(2)).await;

    let mut v = Visitor::open(&relay).await;
    assert_eq!(v.get(HOST_A, "/").await.2, "host-1");
}

#[tokio::test]
async fn a_socket_the_computer_stops_reading_does_not_hold_up_its_other_requests() {
    let relay = start_relay(Limits::default()).await;
    let _a = linked(&relay, A, 1).await;
    let mut ws = open_ws_at(&relay, "/deaf").await;
    // Sends until nothing more fits anywhere between this visitor and the computer.
    let _ = timeout(Duration::from_secs(2), async {
        loop {
            ws.send(Message::text("x".repeat(4096))).await.unwrap();
        }
    })
    .await;

    let mut v = Visitor::open(&relay).await;
    assert_eq!(v.get(HOST_A, "/").await.2, "host-1");
}

#[tokio::test]
async fn the_page_is_served_on_the_relays_own_name() {
    let relay = start_relay(Limits::default()).await;
    let _a = linked(&relay, A, 1).await;
    let mut v = Visitor::open(&relay).await;

    for path in ["/", "/open", "/open?host=x"] {
        let (status, headers, body) = v.get("relay.test", path).await;
        assert_eq!(status, StatusCode::OK, "{path}");
        assert!(headers["content-type"].to_str().unwrap().starts_with("text/html"), "{path}");
        assert_eq!(headers["x-frame-options"], "DENY", "{path}");
        assert_eq!(headers["cache-control"], "no-store", "{path}");
        assert_no_cors(&headers);
        assert!(body.contains("/vendor/supabase.js") && body.contains("/app.js"), "{path}");
    }
    for (path, kind, file) in [
        ("/app.js", "javascript", include_str!("../page/app.js")),
        ("/state.js", "javascript", include_str!("../page/state.js")),
        ("/vendor/supabase.js", "javascript", include_str!("../page/vendor/supabase.js")),
        ("/style.css", "text/css", include_str!("../page/style.css")),
        ("/boot.js", "javascript", include_str!("../page/boot.js")),
        ("/landing.js", "javascript", include_str!("../page/landing.js")),
        ("/landing.css", "text/css", include_str!("../page/landing.css")),
        ("/demo-state.js", "javascript", include_str!("../page/demo-state.js")),
        ("/demo.js", "javascript", include_str!("../page/demo.js")),
        ("/demo.css", "text/css", include_str!("../page/demo.css")),
        ("/dash.css", "text/css", include_str!("../../../public/style.css")),
        ("/home.css", "text/css", include_str!("../../../public/home/home.css")),
        ("/home-sessions.js", "javascript", include_str!("../../../public/home/sessions.js")),
        ("/home-html.js", "javascript", include_str!("../../../public/home/html.js")),
    ] {
        let (status, headers, body) = v.get("relay.test", path).await;
        assert_eq!(status, StatusCode::OK, "{path}");
        assert!(headers["content-type"].to_str().unwrap().contains(kind), "{path}: {headers:?}");
        assert_eq!(headers["x-frame-options"], "DENY", "{path}");
        assert_eq!(headers["cache-control"], "no-store", "{path}");
        assert!(!body.is_empty() && body == file, "{path} is served whole, and is its own file");
    }
    let (_, _, index) = v.get("relay.test", "/").await;
    assert!(index == include_str!("../page/index.html"), "/ is index.html");
    assert!(index.contains(r#"<a href="/privacy">"#), "the page links its privacy page");

    let (status, headers, body) = v.get("relay.test", "/privacy").await;
    assert_eq!(status, StatusCode::OK);
    assert!(headers["content-type"].to_str().unwrap().starts_with("text/html"));
    assert_eq!(headers["cache-control"], "no-store");
    assert_eq!(headers["x-frame-options"], "DENY");
    assert!(body.contains(&format!(r#"<a href="mailto:{CONTACT}">{CONTACT}</a>"#)), "{body}");
    assert!(body.contains("whoever controls either could also open the computers you use through this relay"), "{body}");

    let (status, headers, body) = v.get("relay.test", "/config.json").await;
    assert_eq!(status, StatusCode::OK);
    assert!(headers["content-type"].to_str().unwrap().starts_with("application/json"));
    assert_eq!(headers["cache-control"], "no-store");
    assert_eq!(headers["x-frame-options"], "DENY");
    let config: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(config, json!({ "url": relay.dir.url, "key": ACCOUNT_KEY }));

    let (status, headers, _) = v.get("relay.test", "/nope").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(headers["cache-control"], "no-store");

    // Under a computer's name the same paths are the computer's.
    for path in ["/config.json", "/", "/app.js"] {
        let (status, headers, body) = v.get(HOST_A, path).await;
        assert_eq!((status, body.as_str()), (StatusCode::OK, "host-1"), "{path}");
        assert!(headers.get("cache-control").is_none(), "{path}: {headers:?}");
    }
}

#[tokio::test]
async fn pictures_and_the_font_may_be_kept_for_a_day_and_nothing_else() {
    let relay = start_relay(Limits::default()).await;
    let _a = linked(&relay, A, 1).await;
    let mut v = Visitor::open(&relay).await;
    let files: [(&str, &str, &[u8]); 7] = [
        ("/img/desktop.webp", "image/webp", include_bytes!("../page/img/desktop.webp")),
        ("/img/history.webp", "image/webp", include_bytes!("../page/img/history.webp")),
        ("/img/terminal.webp", "image/webp", include_bytes!("../page/img/terminal.webp")),
        ("/img/browser.webp", "image/webp", include_bytes!("../page/img/browser.webp")),
        ("/icon.svg", "image/svg+xml", include_bytes!("../../../public/icon.svg")),
        ("/icon-light.svg", "image/svg+xml", include_bytes!("../../../public/icon-light.svg")),
        ("/vendor/InterVariable.woff2", "font/woff2", include_bytes!("../../../public/vendor/InterVariable.woff2")),
    ];
    for (path, kind, file) in files {
        // HEAD: the visitor reads bodies as text, and these are not.
        let (status, headers, _) = v.send(Method::HEAD, "relay.test", path, &[], "").await;
        assert_eq!(status, StatusCode::OK, "{path}");
        assert_eq!(headers["content-type"], kind, "{path}");
        assert_eq!(headers["content-length"], file.len().to_string(), "{path}");
        assert_eq!(headers["cache-control"], "public, max-age=86400", "{path}");
        assert_eq!(headers.get_all("cache-control").iter().count(), 1, "{path}");
        assert_eq!(headers["x-frame-options"], "DENY", "{path}");

        // Under a computer's name the same path is the computer's.
        let (status, headers, body) = v.get(HOST_A, path).await;
        assert_eq!((status, body.as_str()), (StatusCode::OK, "host-1"), "{path}");
        assert!(headers.get("cache-control").is_none(), "{path}: {headers:?}");
    }
    let (status, headers, _) = v.post("relay.test", "/img/desktop.webp", "").await;
    assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(headers["cache-control"], "no-store");
}

#[tokio::test]
async fn every_answer_the_relay_makes_itself_is_no_store() {
    let relay = start_relay(Limits::default()).await;
    let mut v = Visitor::open(&relay).await;
    for (method, host, path, want) in [
        (Method::GET, "relay.test", "/healthz", StatusCode::OK),
        (Method::HEAD, "relay.test", "/", StatusCode::OK),
        // The tunnel endpoint without an upgrade.
        (Method::GET, "relay.test", "/tunnel/1", StatusCode::BAD_REQUEST),
        (Method::POST, "relay.test", "/", StatusCode::METHOD_NOT_ALLOWED),
        (Method::POST, "relay.test", "/config.json", StatusCode::METHOD_NOT_ALLOWED),
        (Method::GET, "relay.test", "/nope", StatusCode::NOT_FOUND),
        (Method::GET, "relay:8080", "/app.js", StatusCode::OK),
        // The not-connected page, for an address that is no computer and one that is offline.
        (Method::GET, "zzzzzzzzzz.relay.test", "/app.js", StatusCode::SERVICE_UNAVAILABLE),
        (Method::GET, "abc.relay.test", "/", StatusCode::SERVICE_UNAVAILABLE),
    ] {
        let (status, headers, _) = v.send(method.clone(), host, path, &[], "").await;
        assert_eq!(status, want, "{method} {host}{path}");
        assert_eq!(headers["cache-control"], "no-store", "{method} {host}{path}: {headers:?}");
        assert_eq!(headers["x-frame-options"], "DENY", "{method} {host}{path}");
        assert_eq!(headers.get_all("cache-control").iter().count(), 1, "{method} {host}{path}");
    }
}
