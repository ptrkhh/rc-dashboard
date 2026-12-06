mod common;

use std::time::{Duration, Instant};

use axum::http::{HeaderMap, StatusCode};
use cdash_relay::Limits;
use cdash_tunnel::{connect, sign, Assigned, DialError, Nonce, BAD_OPENING, MAX_TEXT, REPLACED, SERVICE_DOWN, UNKNOWN_KEY};
use common::*;
use futures_util::{SinkExt, StreamExt};
use tokio::{net::TcpStream, time::timeout};
use tokio_tungstenite::tungstenite::Message;

const A: &str = "abcdefghij";
const B: &str = "klmnopqrst";
const HOST_A: &str = "abcdefghij.relay.test";
const HOST_B: &str = "klmnopqrst.relay.test";

async fn linked(relay: &TestRelay, label: &str, n: u32) -> FakeAgent {
    let (pkcs8, identity) = new_key();
    relay.dir.set(&identity, label);
    fake_agent(relay, &pkcs8, n).await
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
        assert_eq!(status, StatusCode::BAD_GATEWAY, "{host}");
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
    // The relay's own name still answers that POST as the relay would.
    let (status, headers, _) = v.post("relay.test", "/healthz", "").await;
    assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(headers["allow"], "GET,HEAD");
    assert_eq!(headers["x-frame-options"], "DENY");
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
        if status == StatusCode::BAD_GATEWAY {
            break;
        }
        assert!(Instant::now() < deadline, "the ended tunnel is still registered");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}
