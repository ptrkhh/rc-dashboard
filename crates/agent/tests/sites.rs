//! A site's address: who gets through to the site behind it, through the relay
//! and on this computer. Served on a plain loopback listener, as in
//! `remote_router.rs`; the site is a small one on a port of its own.
mod common;
#[path = "common/fake_account.rs"]
mod fake_account;

use axum::extract::ws::{rejection::WebSocketUpgradeRejection, WebSocketUpgrade};
use axum::extract::Request;
use axum::response::IntoResponse;
use axum::Router;
use cdash_agent::account::state::LinkState;
use cdash_agent::account::web::relay_router;
use cdash_agent::account::{link, Account};
use cdash_agent::auth::boot::decide;
use cdash_agent::auth::config::{AuthConfig, GuardKind};
use cdash_agent::auth::login::PasswordState;
use cdash_agent::auth::password::hash_password;
use cdash_agent::auth::throttle::DEFAULT_PENDING_MAX;
use cdash_agent::http::serve::{serve, Bound, Config};
use cdash_agent::sites::front::{wrap, Door, Front};
use common::send;
use futures_util::{SinkExt, StreamExt};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpSocket};
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message};

const ADDR: &str = "abcdefghij.relay.test";
const PAGE: &str = "Accept: text/html,application/xhtml+xml";

fn tempdir(tag: &str) -> PathBuf {
    static N: AtomicUsize = AtomicUsize::new(0);
    let n = N.fetch_add(1, Ordering::SeqCst);
    let dir = std::env::temp_dir().join(format!("cdash-sites-{tag}-{}-{n}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("sessions")).unwrap();
    std::fs::write(dir.join("history.jsonl"), "").unwrap();
    dir
}

fn cfg(dir: PathBuf, password: Option<PasswordState>, guard: GuardKind) -> Config {
    Config {
        bind: "127.0.0.1".parse().unwrap(),
        port: 0,
        claude_dir: dir,
        disk_extra: None,
        auth: Arc::new(AuthConfig::build(vec![guard], Some("s3cret".into()), "X-Forwarded-Email".into(), vec![]).unwrap()),
        password,
        hook_port: Some(0),
        account: None,
    }
}

/// A website on localhost that remembers what reached it. The probe for a
/// debugging port is not counted: it is the agent's own question.
#[derive(Clone)]
struct Site {
    port: u16,
    seen: Arc<Mutex<Vec<String>>>,
    /// Answer `/json/version` as a browser's debugging port does.
    browser: Arc<AtomicBool>,
}

impl Site {
    fn seen(&self) -> Vec<String> {
        self.seen.lock().unwrap().clone()
    }
}

async fn site_on(listener: TcpListener) -> Site {
    let site = Site { port: listener.local_addr().unwrap().port(), seen: Arc::default(), browser: Arc::default() };
    let (seen, browser) = (site.seen.clone(), site.browser.clone());
    let app = Router::new().fallback(move |ws: Result<WebSocketUpgrade, WebSocketUpgradeRejection>, req: Request| {
        let (seen, browser) = (seen.clone(), browser.clone());
        async move {
            if req.uri().path() == "/json/version" {
                return match browser.load(Ordering::SeqCst) {
                    true => r#"{"webSocketDebuggerUrl":"ws://localhost/devtools/browser/x"}"#.into_response(),
                    false => "{}".into_response(),
                };
            }
            seen.lock().unwrap().push(format!("{} {}", req.method(), req.uri()));
            if let Ok(ws) = ws {
                return ws.on_upgrade(|mut socket| async move {
                    while let Some(Ok(message)) = socket.recv().await {
                        if socket.send(message).await.is_err() {
                            break;
                        }
                    }
                });
            }
            match req.uri().path() {
                "/cache/cdn" => (
                    [
                        ("cdn-cache-control", "max-age=600"),
                        ("cloudflare-cdn-cache-control", "max-age=600"),
                        ("surrogate-control", "max-age=600"),
                    ],
                    "x",
                )
                    .into_response(),
                "/cache/no-cache" => ([("cache-control", "no-cache")], "x").into_response(),
                "/cache/public" => ([("cache-control", "public, max-age=600")], "x").into_response(),
                _ => "the site".into_response(),
            }
        }
    });
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    site
}

async fn site() -> Site {
    site_on(TcpListener::bind("127.0.0.1:0").await.unwrap()).await
}

/// A port that refuses connections for as long as the socket is held.
fn dead_port() -> (TcpSocket, u16) {
    let socket = TcpSocket::new_v4().unwrap();
    socket.bind("127.0.0.1:0".parse().unwrap()).unwrap();
    let port = socket.local_addr().unwrap().port();
    (socket, port)
}

async fn serve_plain(app: Router) -> String {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let a = l.local_addr().unwrap().to_string();
    tokio::spawn(async move {
        let _ = axum::serve(l, app).await;
    });
    a
}

struct H {
    fake: fake_account::FakeAccount,
    account: Arc<Account>,
    state: LinkState,
    /// The relay-facing router.
    relay: String,
    /// The local router, no guard: shares `ctx` with the relay-facing one.
    local: Bound,
    dir: PathBuf,
}

async fn setup() -> H {
    let dir = tempdir("relay");
    let fake = fake_account::start().await;
    let account = Account::new(fake.config("relay.test"), dir.clone());
    let linked = link::link(&account, &fake.pairing_code("owner@example.test"), "pc").await.unwrap();
    let state = LinkState { address: ADDR.to_string(), ..linked };
    let local = serve(cfg(dir.clone(), None, GuardKind::None)).await.unwrap();
    let relay = serve_plain(relay_router(Arc::clone(&local.ctx), Arc::clone(&account), &state)).await;
    H { fake, account, state, relay, local, dir }
}

fn header<'a>(r: &'a reqwest::Response, name: &str) -> Option<&'a str> {
    r.headers().get(name).map(|v| v.to_str().unwrap())
}

fn cookie(r: &reqwest::Response) -> String {
    header(r, "set-cookie").expect("a cookie").split(';').next().unwrap().to_string()
}

/// The dashboard's cookie, as the relay's page signs a visitor in.
async fn signed_in(h: &H) -> String {
    let code = h.fake.issue_signin_code(&h.state.computer_id, "s1");
    cookie(&send(&h.relay, "GET", &format!("/auth/account?code={code}"), &[], None).await)
}

async fn post_open(addr: &str, headers: &[&str], body: &str) -> reqwest::Response {
    send(addr, "POST", "/api/sites/open", headers, Some(("application/json", body))).await
}

async fn open_relayed(h: &H, dashboard: &str, port: u16) -> reqwest::Response {
    let headers =
        [format!("Host: {ADDR}"), format!("Origin: https://{ADDR}"), format!("Cookie: {dashboard}")];
    let headers: Vec<&str> = headers.iter().map(String::as_str).collect();
    post_open(&h.relay, &headers, &format!("{{\"port\":{port}}}")).await
}

/// `/.cdash/enter?code=…` out of the answer to `open`.
fn enter_path(opened: &serde_json::Value) -> String {
    let enter = opened["enter"].as_str().expect("an enter address");
    enter[enter.find("/.cdash/").unwrap()..].to_string()
}

fn relay_host(port: u16) -> String {
    format!("abcdefghij-{port}.relay.test")
}

/// A request as the browser would send it to `host`.
async fn at(addr: &str, host: &str, method: &str, path: &str, headers: &[&str]) -> reqwest::Response {
    let host = format!("Host: {host}");
    let mut all = vec![host.as_str()];
    all.extend(headers);
    send(addr, method, path, &all, None).await
}

/// A request written out by hand, for what reqwest will not send; the whole answer.
async fn raw(addr: &str, request: String) -> String {
    let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut answer = String::new();
    stream.read_to_string(&mut answer).await.unwrap();
    answer
}

/// Opens `port` through the relay and takes the site's cookie.
async fn entered(h: &H, dashboard: &str, port: u16) -> String {
    let opened: serde_json::Value = open_relayed(h, dashboard, port).await.json().await.unwrap();
    let r = at(&h.relay, &relay_host(port), "GET", &enter_path(&opened), &[]).await;
    assert_eq!(r.status(), 204);
    format!("Cookie: {}", cookie(&r))
}

/// A computer, a site on it, and a browser that has the site open.
async fn opened() -> (H, Site, String) {
    let h = setup().await;
    let s = site().await;
    let ck = signed_in(&h).await;
    let ck = entered(&h, &ck, s.port).await;
    (h, s, ck)
}

fn assert_not_cacheable(r: &reqwest::Response, what: &str) {
    let cc = header(r, "cache-control").unwrap_or_else(|| panic!("{what}: no cache-control"));
    assert!(cc.contains("private") || cc.contains("no-store"), "{what}: {cc}");
    assert_eq!(r.headers().get_all("cache-control").iter().count(), 1, "{what}");
    for name in ["cdn-cache-control", "cloudflare-cdn-cache-control", "surrogate-control"] {
        assert!(!r.headers().contains_key(name), "{what}: {name}");
    }
}

fn assert_framed_by_the_dashboard_only(r: &reqwest::Response) {
    assert_eq!(header(r, "content-security-policy"), Some(format!("frame-ancestors 'self' https://{ADDR}").as_str()));
    assert!(!r.headers().contains_key("x-frame-options"));
}

#[tokio::test]
async fn opening_a_site_signs_in_once() {
    let h = setup().await;
    let s = site().await;
    let host = relay_host(s.port);
    let r = open_relayed(&h, &signed_in(&h).await, s.port).await;
    assert_eq!(r.status(), 200);
    let v: serde_json::Value = r.json().await.unwrap();
    assert_eq!(v["url"], format!("https://{host}/"));
    assert!(v["enter"].as_str().unwrap().starts_with(&format!("https://{host}/.cdash/enter?code=")));
    assert!(v["direct"].is_null(), "{v}");

    let path = enter_path(&v);
    let r = at(&h.relay, &host, "GET", &path, &[PAGE]).await;
    assert_eq!(r.status(), 302);
    assert_eq!(header(&r, "location"), Some("/"));
    assert_eq!(header(&r, "referrer-policy"), Some("no-referrer"));
    let set = header(&r, "set-cookie").unwrap().to_string();
    assert!(set.starts_with("__Host-cdash_site="), "{set}");
    assert!(set.ends_with("; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000; Secure"), "{set}");
    let ck = format!("Cookie: {}", cookie(&r));

    let r = at(&h.relay, &host, "GET", "/", &[&ck, PAGE]).await;
    assert_eq!(r.status(), 200);
    assert_framed_by_the_dashboard_only(&r);
    assert_eq!(r.text().await.unwrap(), "the site");
    assert_eq!(s.seen(), ["GET /"]);

    let r = at(&h.relay, &host, "GET", &path, &[PAGE]).await;
    assert_eq!(r.status(), 403, "a code works once");
    assert!(!r.headers().contains_key("set-cookie"));
    assert_eq!(header(&r, "referrer-policy"), Some("no-referrer"));
    assert_framed_by_the_dashboard_only(&r);
    for bad in ["/.cdash/enter", "/.cdash/enter?code=", "/.cdash/enter?code=nope"] {
        assert_eq!(at(&h.relay, &host, "GET", bad, &[]).await.status(), 403, "{bad}");
    }
    assert_eq!(s.seen(), ["GET /"], "nothing of signing in reaches the site");
}

#[tokio::test]
async fn a_code_or_cookie_for_one_port_opens_no_other() {
    let h = setup().await;
    let (a, b) = (site().await, site().await);
    let dash = signed_in(&h).await;
    let v: serde_json::Value = open_relayed(&h, &dash, a.port).await.json().await.unwrap();
    let path = enter_path(&v);
    assert_eq!(at(&h.relay, &relay_host(b.port), "GET", &path, &[]).await.status(), 403);
    assert_eq!(at(&h.relay, &relay_host(a.port), "GET", &path, &[]).await.status(), 403, "spent");

    let ck = entered(&h, &dash, a.port).await;
    let r = at(&h.relay, &relay_host(b.port), "GET", "/", &[&ck, PAGE]).await;
    assert_eq!(r.status(), 401);
    let r = at(&h.relay, &relay_host(b.port), "GET", "/.cdash/ping", &[&ck]).await;
    assert_eq!(r.text().await.unwrap(), r#"{"ok":false}"#);
    assert!(b.seen().is_empty(), "{:?}", b.seen());
}

#[tokio::test]
async fn ping_says_whether_the_cookie_is_live() {
    let (h, s, ck) = opened().await;
    let host = relay_host(s.port);
    let own = format!("Origin: https://{ADDR}");
    let r = at(&h.relay, &host, "GET", "/.cdash/ping", &[&own, "Sec-Fetch-Site: same-site"]).await;
    assert_eq!(header(&r, "access-control-allow-origin"), Some(format!("https://{ADDR}").as_str()));
    assert_eq!(header(&r, "access-control-allow-credentials"), Some("true"));
    assert_eq!(r.text().await.unwrap(), r#"{"ok":false}"#);
    let r = at(&h.relay, &host, "GET", "/.cdash/ping", &[&own, &ck]).await;
    assert_eq!(r.text().await.unwrap(), r#"{"ok":true}"#);
    for other in ["Origin: https://klmnopqrst.relay.test", "Origin: null", "Origin: http://abcdefghij.relay.test"] {
        let r = at(&h.relay, &host, "GET", "/.cdash/ping", &[other, &ck]).await;
        assert!(!r.headers().contains_key("access-control-allow-origin"), "{other}");
        assert!(!r.headers().contains_key("access-control-allow-credentials"), "{other}");
    }
    assert!(s.seen().is_empty());
}

#[tokio::test]
async fn without_a_session_every_port_asks_for_the_dashboard() {
    let h = setup().await;
    let s = site().await;
    let mut bodies = Vec::new();
    // A site, one of the agent's own ports and a dead one look the same to a stranger.
    let (_dead, dead) = dead_port();
    // What is no page load gets the same page as a 503: a script, a form elsewhere, a WebSocket.
    let other: [(&str, &[&str]); 4] = [
        ("GET", &[]),
        ("GET", &["Sec-Fetch-Mode: cors", "Sec-Fetch-Site: same-origin", PAGE]),
        ("POST", &[]),
        ("GET", &["Connection: Upgrade", "Upgrade: websocket", "Sec-Fetch-Mode: websocket", "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ=="]),
    ];
    let asks: [(&str, &[&str]); 2] = [("GET", &[PAGE]), ("POST", &["Sec-Fetch-Mode: navigate"])];
    for port in [s.port, h.local.addr.port(), dead] {
        for (status, asks) in [(401, &asks[..]), (503, &other[..])] {
            for (method, headers) in asks {
                let mut all = vec!["Cookie: __Host-cdash_site=nope"];
                all.extend_from_slice(headers);
                let r = at(&h.relay, &relay_host(port), method, "/api/sessions", &all).await;
                assert_eq!(r.status(), status, "{method} {port} {headers:?}");
                assert_framed_by_the_dashboard_only(&r);
                bodies.push(r.text().await.unwrap());
            }
        }
    }
    // The dashboard's own cookie is not a site's.
    let dash = format!("Cookie: {}", signed_in(&h).await);
    let r = at(&h.relay, &relay_host(s.port), "GET", "/", &[&dash, PAGE]).await;
    assert_eq!(r.status(), 401);
    bodies.push(r.text().await.unwrap());
    assert!(bodies.windows(2).all(|w| w[0] == w[1]), "{bodies:?}");
    assert!(bodies[0].contains("Open this from the dashboard"), "{}", bodies[0]);
    assert!(bodies[0].contains(&format!("<a href=\"https://{ADDR}\" target=\"_blank\"")), "{}", bodies[0]);
    assert!(s.seen().is_empty());
    assert!(!h.local.ctx.host.log.lines().iter().any(|l| l.contains("site refused")), "strangers could fill the log");
}

#[tokio::test]
async fn the_cookie_is_found_among_cookies_that_are_not_ascii() {
    let (h, s, ck) = opened().await;
    let ours = &ck["Cookie: ".len()..];
    let get = |path: &str, lines: &[String]| {
        let lines: String = lines.iter().map(|c| format!("Cookie: {c}\r\n")).collect();
        let host = relay_host(s.port);
        raw(&h.relay, format!("GET {path} HTTP/1.1\r\nHost: {host}\r\nAccept: text/html\r\n{lines}Connection: close\r\n\r\n"))
    };
    // A site's script can set such a neighbour, and a browser then sends it every time.
    let theirs = "name=Jos\u{e9}".to_string();
    let stale = "__Host-cdash_site=stale".to_string();
    for lines in [
        vec![format!("{theirs}; {ours}")],
        vec![format!("{ours}; {theirs}")],
        vec![theirs.clone(), ours.to_string()],
        vec![ours.to_string(), theirs.clone()],
        // The last duplicate wins, across headers too.
        vec![stale.clone(), ours.to_string()],
        // Names that only look like ours: no `__Host-` rule keeps a browser from setting them.
        vec![format!("{ours}; \u{a0}__Host-cdash_site=junk")],
        vec![format!("{ours}; __Host-cdash_site\u{3000}=junk")],
    ] {
        let answer = get("/", &lines).await;
        assert!(answer.starts_with("HTTP/1.1 200"), "{lines:?}: {answer}");
        let answer = get("/.cdash/ping", &lines).await;
        assert!(answer.ends_with(r#"{"ok":true}"#), "{lines:?}: {answer}");
    }
    let seen = s.seen().len();
    let lines = [ours.to_string(), stale];
    assert!(get("/", &lines).await.starts_with("HTTP/1.1 401"));
    assert!(get("/.cdash/ping", &lines).await.ends_with(r#"{"ok":false}"#));
    assert_eq!(s.seen().len(), seen);
}

/// A site can set such a neighbour for the relay's whole domain, and on this machine for every port.
#[tokio::test]
async fn the_dashboard_finds_its_cookie_among_cookies_that_are_not_ascii() {
    let (h, s) = (setup().await, site().await);
    let policy = decide(Some(&hash_password("a good long password").unwrap()), "127.0.0.1".parse().unwrap(), None, false).unwrap();
    let password = PasswordState::new(policy, DEFAULT_PENDING_MAX);
    let b = serve(cfg(tempdir("neighbour"), Some(password), GuardKind::Password)).await.unwrap();
    let local = b.addr.to_string();
    for relayed in [true, false] {
        let (addr, host, origin, site_host) = match relayed {
            true => (&h.relay, ADDR.to_string(), format!("https://{ADDR}"), relay_host(s.port)),
            false => (&local, local.clone(), format!("http://{local}"), format!("{}.localhost:{}", s.port, b.addr.port())),
        };
        for form in ["Cookie: name=Jos\u{e9}; OURS\r\n", "Cookie: name=Jos\u{e9}\r\nCookie: OURS\r\n", "Cookie: OURS\r\nCookie: name=Jos\u{e9}\r\n"] {
            let ours = match relayed {
                true => signed_in(&h).await,
                false => cookie(&send(addr, "POST", "/api/login", &[], Some(("application/json", "{\"password\":\"a good long password\"}"))).await),
            };
            let ask = |what: &str, cookies: &str, body: &str| {
                let json = format!("Content-Type: application/json\r\nContent-Length: {}\r\n", body.len());
                raw(addr, format!("{what} HTTP/1.1\r\nHost: {host}\r\nOrigin: {origin}\r\n{cookies}{json}Connection: close\r\n\r\n{body}"))
            };
            let both = form.replace("OURS", &ours);
            for path in ["/", "/api/sessions"] {
                let answer = ask(&format!("GET {path}"), &both, "").await;
                assert!(answer.starts_with("HTTP/1.1 200"), "{path} {both:?}: {answer}");
            }
            let answer = ask("POST /api/sites/open", &both, &format!("{{\"port\":{}}}", s.port)).await;
            let opened = answer.split_once("\r\n\r\n").and_then(|(_, body)| serde_json::from_str(body).ok()).unwrap_or_else(|| panic!("{both:?}: {answer}"));
            let entered = at(addr, &site_host, "GET", &enter_path(&opened), &[]).await;
            assert_eq!(entered.status(), 204, "the site's session stands on this sign-in: {both:?}");

            let answer = ask("POST /api/logout", &both, "{}").await;
            assert!(answer.starts_with("HTTP/1.1 200"), "{both:?}: {answer}");
            let answer = ask("GET /api/sessions", &format!("Cookie: {ours}\r\n"), "").await;
            assert!(answer.starts_with("HTTP/1.1 401"), "signed out: {both:?}: {answer}");
        }
    }
}

#[tokio::test]
async fn only_the_site_itself_may_send_more_than_a_page_load() {
    let (h, s, ck) = opened().await;
    let host = relay_host(s.port);
    let own = format!("Origin: https://{host}");
    let upgrade = ["Connection: Upgrade", "Upgrade: websocket", "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ=="];
    let mut refused: Vec<(&str, Vec<&str>)> = vec![
        ("GET", vec!["Sec-Fetch-Site: cross-site"]),
        ("GET", vec!["Sec-Fetch-Site: cross-site", "Sec-Fetch-Mode: no-cors", PAGE]),
        ("POST", vec![]),
        ("POST", vec!["Origin: https://evil.test"]),
        ("POST", vec!["Origin: null"]),
        ("DELETE", vec!["Origin: https://abcdefghij.relay.test"]),
        // A form on another page is a page load, and still not the site's.
        ("POST", vec!["Sec-Fetch-Mode: navigate", "Sec-Fetch-Site: cross-site", "Origin: https://evil.test"]),
    ];
    for extra in [vec!["Origin: https://evil.test"], vec!["Origin: null", "Sec-Fetch-Site: same-origin"]] {
        refused.push(("GET", upgrade.iter().copied().chain(extra).collect()));
    }
    for (method, headers) in refused {
        let mut all = vec![ck.as_str()];
        all.extend(&headers);
        let r = at(&h.relay, &host, method, "/x", &all).await;
        assert_eq!(r.status(), 403, "{method} {headers:?}");
        assert_framed_by_the_dashboard_only(&r);
    }
    assert!(s.seen().is_empty(), "{:?}", s.seen());

    let passes: [(&str, Vec<&str>); 6] = [
        ("GET", vec![]),
        ("GET", vec!["Sec-Fetch-Site: same-origin"]),
        ("GET", vec!["Sec-Fetch-Site: none"]),
        ("GET", vec!["Sec-Fetch-Site: cross-site", "Sec-Fetch-Mode: navigate"]),
        ("POST", vec![&own]),
        ("PUT", vec!["Sec-Fetch-Site: same-origin"]),
    ];
    for (method, headers) in &passes {
        let mut all = vec![ck.as_str()];
        all.extend(headers);
        let r = at(&h.relay, &host, method, "/x", &all).await;
        assert_eq!(r.status(), 200, "{method} {headers:?}");
    }
    assert_eq!(s.seen().len(), passes.len());
}

#[tokio::test]
async fn a_neighbouring_computers_page_gets_nothing() {
    let (h, s, ck) = opened().await;
    let host = relay_host(s.port);
    let r = at(&h.relay, &host, "GET", "/api/contents", &[&ck, "Sec-Fetch-Site: same-site", "Sec-Fetch-Mode: cors"]).await;
    assert_eq!(r.status(), 403);
    let neighbour = "Origin: https://klmnopqrst.relay.test";
    let r = at(&h.relay, &host, "POST", "/api/kernels", &[&ck, neighbour, "Sec-Fetch-Site: same-site"]).await;
    assert_eq!(r.status(), 403);
    assert!(s.seen().is_empty(), "{:?}", s.seen());
}

#[tokio::test]
async fn a_form_with_a_null_origin_from_the_site_itself_passes() {
    let (h, s, ck) = opened().await;
    let headers = [ck.as_str(), "Origin: null", "Sec-Fetch-Site: same-origin", "Sec-Fetch-Mode: navigate"];
    let r = at(&h.relay, &relay_host(s.port), "POST", "/login", &headers).await;
    assert_eq!(r.status(), 200);
    assert_eq!(s.seen(), ["POST /login"]);
}

#[tokio::test]
async fn the_site_is_asked_by_path_only() {
    let (h, s, ck) = opened().await;
    let request = format!(
        "GET http://elsewhere.test/x?y=1 HTTP/1.1\r\nHost: {}\r\n{ck}\r\nConnection: close\r\n\r\n",
        relay_host(s.port)
    );
    let answer = raw(&h.relay, request).await;
    assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
    assert_eq!(s.seen(), ["GET /x?y=1"]);
}

#[tokio::test]
async fn nothing_listening_is_a_503() {
    let h = setup().await;
    let (_dead, port) = dead_port();
    let ck = entered(&h, &signed_in(&h).await, port).await;
    let r = at(&h.relay, &relay_host(port), "GET", "/", &[&ck, PAGE]).await;
    assert_eq!(r.status(), 503);
    assert_framed_by_the_dashboard_only(&r);
    assert_not_cacheable(&r, "503");
    let body = r.text().await.unwrap();
    assert!(body.contains(&format!("No website answers on port {port}. Start it, then reload.")), "{body}");
}

#[tokio::test]
async fn a_debugging_port_is_refused_also_when_it_appears_later() {
    // On [::1] only, with its IPv4 twin held so that nothing else answers there.
    let (listener, _held) = loop {
        let l = TcpListener::bind("[::1]:0").await.unwrap();
        let held = TcpSocket::new_v4().unwrap();
        let port = l.local_addr().unwrap().port();
        if held.bind(([127, 0, 0, 1], port).into()).is_ok() {
            break (l, held);
        }
    };
    let s = site_on(listener).await;
    let h = setup().await;
    let dash = signed_in(&h).await;
    let ck = entered(&h, &dash, s.port).await;
    let host = relay_host(s.port);
    assert_eq!(at(&h.relay, &host, "GET", "/", &[&ck, PAGE]).await.status(), 200);

    s.browser.store(true, Ordering::SeqCst);
    for headers in [vec![PAGE], vec!["Sec-Fetch-Mode: navigate"]] {
        let mut all = vec![ck.as_str()];
        all.extend(headers);
        let r = at(&h.relay, &host, "GET", "/", &all).await;
        assert_eq!(r.status(), 403);
        assert_framed_by_the_dashboard_only(&r);
        assert!(r.text().await.unwrap().contains("This port can't be opened here."));
    }
    let r = open_relayed(&h, &dash, s.port).await;
    assert_eq!(r.status(), 403);
    assert_eq!(r.json::<serde_json::Value>().await.unwrap()["error"], "That port can't be opened here.");
    assert_eq!(s.seen(), ["GET /"], "only the load from before the browser");
}

#[tokio::test]
async fn the_agents_own_ports_and_mapped_browsers_are_refused() {
    let h = setup().await;
    let s = site().await;
    let dash = signed_in(&h).await;
    let ck = entered(&h, &dash, s.port).await;
    let own = [h.local.addr.port(), h.local.ctx.hook_port.expect("bound")];
    for port in own {
        assert_eq!(open_relayed(&h, &dash, port).await.status(), 403, "{port}");
    }
    // With no sign-in to ask for, the address alone must not reach the agent either.
    let local = h.local.addr.to_string();
    for port in own {
        let host = format!("{port}.localhost:{}", h.local.addr.port());
        assert_eq!(at(&local, &host, "GET", "/api/sessions", &[]).await.status(), 403, "{port}");
    }

    std::fs::write(h.dir.join("cdash-browsers.json"), format!("{{\"/work\":{}}}", s.port)).unwrap();
    assert_eq!(open_relayed(&h, &dash, s.port).await.status(), 403);
    let r = at(&h.relay, &relay_host(s.port), "GET", "/", &[&ck]).await;
    assert_eq!(r.status(), 403);
    assert_framed_by_the_dashboard_only(&r);
    assert!(r.text().await.unwrap().contains("This port can't be opened here."));
    // A stranger is not told.
    assert_eq!(at(&h.relay, &relay_host(s.port), "GET", "/", &[]).await.status(), 503);
    assert!(s.seen().is_empty(), "{:?}", s.seen());
}

#[tokio::test]
async fn opening_needs_the_dashboards_own_page_and_a_real_port() {
    let h = setup().await;
    let local = h.local.addr.to_string();
    for body in ["{}", "{\"port\":0}", "{\"port\":65536}", "{\"port\":-1}", "{\"port\":1.5}", "{\"port\":\"8888\"}", "[8888]"] {
        let r = post_open(&local, &[], body).await;
        assert_eq!(r.status(), 400, "{body}");
        assert_eq!(r.json::<serde_json::Value>().await.unwrap()["error"], "bad port", "{body}");
    }
    for origin in ["Origin: https://evil.test", "Origin: null", "Origin: http://8888.localhost"] {
        assert_eq!(post_open(&local, &[origin], "{\"port\":8888}").await.status(), 403, "{origin}");
    }
    let r = post_open(&h.relay, &[&format!("Host: {ADDR}"), &format!("Origin: https://{ADDR}")], "{\"port\":8888}").await;
    assert_eq!(r.status(), 401, "no session, no code");
}

#[tokio::test]
async fn signing_out_ends_the_site_and_cuts_its_websocket() {
    let (h, s) = (setup().await, site().await);
    let front = Front {
        door: Door::Relay { address: ADDR.into() },
        ctx: Arc::clone(&h.local.ctx),
        recheck: Duration::from_millis(50),
    };
    // The same door once more in front, asking more often than the agent's ten seconds.
    let relay = serve_plain(wrap(front, relay_router(Arc::clone(&h.local.ctx), Arc::clone(&h.account), &h.state))).await;
    let h = H { relay, ..h };
    let dash = signed_in(&h).await;
    let ck = entered(&h, &dash, s.port).await;
    let host = relay_host(s.port);

    let mut req = format!("ws://{}/ws", h.relay).into_client_request().unwrap();
    for (name, value) in [("host", host.clone()), ("origin", format!("https://{host}")), ("cookie", ck["Cookie: ".len()..].to_string())] {
        req.headers_mut().insert(name, value.parse().unwrap());
    }
    let (mut ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();
    ws.send(Message::text("hello")).await.unwrap();
    assert_eq!(ws.next().await.unwrap().unwrap(), Message::text("hello"));

    let logout = [format!("Host: {ADDR}"), format!("Origin: https://{ADDR}"), format!("Cookie: {dash}")];
    let logout: Vec<&str> = logout.iter().map(String::as_str).collect();
    let r = send(&h.relay, "POST", "/api/logout", &logout, Some(("application/json", "{}"))).await;
    assert_eq!(r.status(), 200);
    let end = tokio::time::timeout(Duration::from_secs(5), ws.next()).await.expect("the socket is cut");
    assert!(!matches!(end, Some(Ok(Message::Text(_) | Message::Binary(_)))), "{end:?}");

    let before = s.seen().len();
    assert_eq!(at(&h.relay, &host, "GET", "/", &[&ck, PAGE]).await.status(), 401);
    assert_eq!(s.seen().len(), before);
}

#[tokio::test]
async fn nothing_of_a_site_is_cacheable() {
    let h = setup().await;
    let s = site().await;
    let dash = signed_in(&h).await;
    let host = relay_host(s.port);
    let v: serde_json::Value = open_relayed(&h, &dash, s.port).await.json().await.unwrap();
    let r = at(&h.relay, &host, "GET", &enter_path(&v), &[PAGE]).await;
    assert_not_cacheable(&r, "302");
    let ck = entered(&h, &dash, s.port).await;
    for path in ["/", "/app.js", "/cache/cdn", "/cache/no-cache", "/cache/public"] {
        let r = at(&h.relay, &host, "GET", path, &[&ck]).await;
        assert_eq!(r.status(), 200, "{path}");
        assert_not_cacheable(&r, path);
    }
    assert_not_cacheable(&at(&h.relay, &host, "GET", "/.cdash/ping", &[&ck]).await, "ping");
    assert_not_cacheable(&at(&h.relay, &host, "GET", "/.cdash/enter?code=x", &[]).await, "bad code");
    assert_not_cacheable(&at(&h.relay, &host, "GET", "/app.js", &[]).await, "no session");
    assert_not_cacheable(&at(&h.relay, &host, "POST", "/app.js", &[&ck]).await, "403");
}

#[tokio::test]
async fn a_refusal_is_logged_by_its_category_only() {
    let h = setup().await;
    let s = site().await;
    let dash = signed_in(&h).await;
    let ck = entered(&h, &dash, s.port).await;
    let host = relay_host(s.port);
    let lines = || -> Vec<String> {
        // Past the time stamp.
        h.local.ctx.host.log.lines().iter().filter(|l| l.contains("site")).map(|l| l[9..].to_string()).collect()
    };
    assert!(lines().is_empty(), "{:?}", lines());

    // A stranger can send a bad code as often as they like: no line.
    assert_eq!(at(&h.relay, &host, "GET", "/.cdash/enter?code=secret", &[]).await.status(), 403);
    assert!(lines().is_empty(), "{:?}", lines());
    at(&h.relay, &host, "POST", "/secret/path", &[&ck, "Origin: https://secret.test"]).await;
    s.browser.store(true, Ordering::SeqCst);
    at(&h.relay, &host, "GET", "/secret", &[&ck, PAGE]).await;
    post_open(&h.local.addr.to_string(), &["Origin: https://secret.test"], "{\"port\":8888}").await;
    post_open(&h.local.addr.to_string(), &[], "{\"port\":\"secret\"}").await;
    post_open(&h.local.addr.to_string(), &[], &format!("{{\"port\":{}}}", h.local.addr.port())).await;
    std::fs::write(h.dir.join("cdash-browsers.json"), format!("{{\"/work\":{}}}", s.port)).unwrap();
    at(&h.relay, &host, "GET", "/secret", &[&ck]).await;

    let want = ["sender", "debugging port", "origin", "bad port", "port", "port"];
    assert_eq!(lines(), want.map(|c| format!("site refused: {c}")));
    assert!(s.seen().is_empty());
}

#[tokio::test]
async fn the_same_works_on_the_local_port() {
    let policy = decide(Some(&hash_password("a good long password").unwrap()), "127.0.0.1".parse().unwrap(), None, false).unwrap();
    let password = PasswordState::new(policy, DEFAULT_PENDING_MAX);
    for (guard, password) in [(GuardKind::None, None), (GuardKind::Password, Some(password))] {
        let open = password.is_none();
        let s = site().await;
        let b = serve(cfg(tempdir("local"), password, guard)).await.unwrap();
        let a = b.addr.to_string();
        let port = b.addr.port();
        let dash = match open {
            true => Vec::new(),
            false => {
                let body = Some(("application/json", "{\"password\":\"a good long password\"}"));
                vec![format!("Cookie: {}", cookie(&send(&a, "POST", "/api/login", &[], body).await))]
            }
        };
        let dash: Vec<&str> = dash.iter().map(String::as_str).collect();
        // `Host` here is 127.0.0.1:<port>, one of the two the dashboard is opened at.
        let r = post_open(&a, &dash, &format!("{{\"port\":{}}}", s.port)).await;
        assert_eq!(r.status(), 200);
        let v: serde_json::Value = r.json().await.unwrap();
        let host = format!("{}.localhost:{port}", s.port);
        assert_eq!(v["url"], format!("http://{host}/"));
        assert_eq!(v["direct"], format!("http://localhost:{}/", s.port));

        let own = format!("Origin: http://127.0.0.1:{port}");
        let r = at(&a, &host, "GET", "/.cdash/ping", &[&own]).await;
        assert_eq!(header(&r, "access-control-allow-origin"), Some(format!("http://127.0.0.1:{port}").as_str()));
        assert_eq!(r.text().await.unwrap(), r#"{"ok":false}"#);
        // Without the cookie: the open dashboard lets the request through, the password one does not.
        let r = at(&a, &host, "GET", "/", &["Sec-Fetch-Site: cross-site", "Sec-Fetch-Mode: navigate"]).await;
        assert_eq!(r.status(), if open { 200 } else { 401 });
        let r = at(&a, &host, "GET", "/x", &["Sec-Fetch-Site: cross-site", "Sec-Fetch-Mode: no-cors"]).await;
        assert_eq!(r.status(), if open { 403 } else { 503 });
        assert_eq!(s.seen().len(), usize::from(open));

        let r = at(&a, &host, "GET", &enter_path(&v), &[]).await;
        assert_eq!(r.status(), 204);
        let set = header(&r, "set-cookie").unwrap().to_string();
        assert!(set.ends_with("; HttpOnly; SameSite=None; Path=/; Max-Age=2592000; Secure; Partitioned"), "{set}");
        let ck = format!("Cookie: {}", cookie(&r));
        let r = at(&a, &host, "GET", "/.cdash/ping", &[&ck]).await;
        assert_eq!(r.text().await.unwrap(), r#"{"ok":true}"#);
        let r = at(&a, &host, "GET", "/", &[&ck]).await;
        assert_eq!(r.status(), 200);
        assert_eq!(
            header(&r, "content-security-policy"),
            Some(format!("frame-ancestors 'self' http://localhost:{port} http://127.0.0.1:{port} http://tauri.localhost").as_str())
        );
        assert_eq!(r.text().await.unwrap(), "the site");

        if !open {
            let r = send(&a, "POST", "/api/logout", &dash, Some(("application/json", "{}"))).await;
            assert_eq!(r.status(), 200);
            let before = s.seen().len();
            assert_eq!(at(&a, &host, "GET", "/", &[&ck]).await.status(), 503);
            assert_eq!(s.seen().len(), before);
        }
    }

    // Any other chain: no site on the local port, only the direct address.
    let s = site().await;
    let b = serve(cfg(tempdir("other"), None, GuardKind::Bearer)).await.unwrap();
    let a = b.addr.to_string();
    let bearer = "Authorization: Bearer s3cret";
    let r = post_open(&a, &[bearer], &format!("{{\"port\":{}}}", s.port)).await;
    let v: serde_json::Value = r.json().await.unwrap();
    assert!(v["url"].is_null() && v["enter"].is_null(), "{v}");
    assert_eq!(v["direct"], format!("http://localhost:{}/", s.port));
    let host = format!("{}.localhost:{}", s.port, b.addr.port());
    let r = at(&a, &host, "GET", "/", &[bearer, PAGE]).await;
    assert_eq!(r.status(), 401);
    assert!(s.seen().is_empty());
}

#[tokio::test]
async fn the_macos_and_linux_apps_get_a_site_at_a_port_of_its_own() {
    let s = site().await;
    let b = serve(cfg(tempdir("own"), None, GuardKind::None)).await.unwrap();
    let a = b.addr.to_string();
    let ask = |port: u16| format!("{{\"port\":{port},\"own_port\":true}}");
    let v: serde_json::Value = post_open(&a, &[], &ask(s.port)).await.json().await.unwrap();
    let host = v["url"].as_str().unwrap().strip_prefix("http://").unwrap().trim_end_matches('/').to_string();
    let own: u16 = host.strip_prefix("localhost:").unwrap().parse().unwrap();
    assert!(own != s.port && own != b.addr.port());
    assert_eq!(v["enter"], format!("http://{host}/.cdash/enter"));
    let again: serde_json::Value = post_open(&a, &[], &ask(s.port)).await.json().await.unwrap();
    assert_eq!(again, v, "one port for each site");

    let site_at = format!("127.0.0.1:{own}");
    let app = "Origin: tauri://localhost";
    let r = at(&site_at, &host, "GET", "/.cdash/ping", &[app]).await;
    assert_eq!(header(&r, "access-control-allow-origin"), Some("tauri://localhost"));
    assert_eq!(r.text().await.unwrap(), r#"{"ok":false}"#, "a browser that keeps no cookie is told apart");
    let r = at(&site_at, &host, "GET", "/.cdash/enter", &["Sec-Fetch-Mode: no-cors"]).await;
    assert_eq!((r.status().as_u16(), header(&r, "set-cookie")), (204, Some("cdash_kept=1; HttpOnly; Path=/")));
    let r = at(&site_at, &host, "GET", "/.cdash/ping", &[app, "Cookie: a=1; cdash_kept=1"]).await;
    assert_eq!(r.text().await.unwrap(), r#"{"ok":true}"#);
    // ↗ loads it as a page, in the system browser.
    let r = at(&site_at, &host, "GET", "/.cdash/enter", &[PAGE]).await;
    assert_eq!((r.status().as_u16(), header(&r, "location")), (302, Some("/")));

    let r = at(&site_at, &host, "GET", "/", &["Sec-Fetch-Site: cross-site", "Sec-Fetch-Mode: navigate"]).await;
    assert_eq!(r.status(), 200);
    assert_eq!(header(&r, "content-security-policy"), Some("frame-ancestors 'self' tauri://localhost"));
    assert_eq!(r.text().await.unwrap(), "the site");

    // Another website: by a request of its own, and by a name of its own that points here.
    let before = s.seen().len();
    let r = at(&site_at, &host, "GET", "/x", &["Sec-Fetch-Site: same-site", "Sec-Fetch-Mode: no-cors"]).await;
    assert_eq!(r.status(), 403);
    for name in ["evil.test".to_string(), format!("evil.test:{own}"), format!("127.0.0.1:{own}")] {
        assert_eq!(at(&site_at, &name, "GET", "/", &[PAGE]).await.status(), 403, "{name}");
    }
    assert_eq!(s.seen().len(), before);
    assert_eq!(post_open(&a, &[], &ask(own)).await.status(), 403, "not a site itself");

    b.stop().await;
    let closed = async {
        while tokio::net::TcpStream::connect(&site_at).await.is_ok() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(5), closed).await.expect("the port closes with the agent");

    // Whoever can connect to such a port gets through, so a dashboard with a sign-in opens none.
    let policy = decide(Some(&hash_password("a good long password").unwrap()), "127.0.0.1".parse().unwrap(), None, false).unwrap();
    let b = serve(cfg(tempdir("own-pw"), Some(PasswordState::new(policy, DEFAULT_PENDING_MAX)), GuardKind::Password)).await.unwrap();
    let a = b.addr.to_string();
    let body = Some(("application/json", "{\"password\":\"a good long password\"}"));
    let signed_in = format!("Cookie: {}", cookie(&send(&a, "POST", "/api/login", &[], body).await));
    let v: serde_json::Value = post_open(&a, &[&signed_in], &ask(s.port)).await.json().await.unwrap();
    assert_eq!(v["url"], format!("http://{}.localhost:{}/", s.port, b.addr.port()));
}

#[tokio::test]
async fn the_dashboards_own_address_is_untouched() {
    let h = setup().await;
    let s = site().await;
    let to_the_relay = |r: &reqwest::Response| {
        assert_eq!(r.status(), 302);
        assert!(header(r, "location").unwrap().starts_with("https://relay.test/open?host="), "{:?}", r.headers());
        assert_eq!(header(r, "x-frame-options"), Some("DENY"));
        assert!(!r.headers().contains_key("set-cookie") && !r.headers().contains_key("content-security-policy"));
    };
    to_the_relay(&at(&h.relay, ADDR, "GET", "/", &[PAGE]).await);
    // A final dot: the relay's kind of site address, and nobody's site for the agent.
    let dotted = format!("{}.", relay_host(s.port));
    let v: serde_json::Value = open_relayed(&h, &signed_in(&h).await, s.port).await.json().await.unwrap();
    for path in ["/".to_string(), enter_path(&v)] {
        to_the_relay(&at(&h.relay, &dotted, "GET", &path, &[PAGE]).await);
    }
    assert!(s.seen().is_empty());

    let local = h.local.addr.to_string();
    let r = send(&local, "GET", "/api/health", &[], None).await;
    assert_eq!(r.status(), 200);
    assert_eq!(header(&r, "x-frame-options"), Some("DENY"));
    assert!(!r.headers().contains_key("cache-control"));
}
