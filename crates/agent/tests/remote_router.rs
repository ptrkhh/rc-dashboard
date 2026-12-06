//! The router that serves the dashboard to visitors who arrive through the
//! relay, against a fake of the account service. Served here on a plain
//! loopback listener, as the tunnel will serve it: no `ConnectInfo`, and the
//! `Host` a visitor chose.
mod common;
#[path = "common/fake_account.rs"]
mod fake_account;

use axum::http::header::CACHE_CONTROL;
use axum::routing::get as get_route;
use axum::Router;
use cdash_agent::account::state::LinkState;
use cdash_agent::account::web::{no_store, relay_router, safe_next};
use cdash_agent::account::{link, Account};
use cdash_agent::auth::boot::decide;
use cdash_agent::auth::config::{AuthConfig, GuardKind};
use cdash_agent::auth::login::PasswordState;
use cdash_agent::auth::password::hash_password;
use cdash_agent::auth::throttle::DEFAULT_PENDING_MAX;
use cdash_agent::http::serve::{serve, Bound, Config};
use common::send;
use std::path::PathBuf;
use std::sync::Arc;

const ADDR: &str = "abcdefghij.relay.test";
const RELAY: &str = "relay.test";
const OWNER: &str = "owner@example.test";

fn tempdir(tag: &str) -> PathBuf {
    // One per call: the tests run side by side and each links its own computer.
    static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let n = N.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let dir = std::env::temp_dir().join(format!("cdash-relay-{tag}-{}-{n}", std::process::id()));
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
        auth: Arc::new(
            AuthConfig::build(vec![guard], None, "X-Forwarded-Email".into(), vec![]).unwrap(),
        ),
        password,
        hook_port: None,
        account: None,
    }
}

/// `app` on its own loopback port, served the way the tunnel will serve it.
async fn serve_plain(app: Router) -> String {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let a = l.local_addr().unwrap().to_string();
    tokio::spawn(async move {
        let _ = axum::serve(l, app).await;
    });
    a
}

struct H {
    fake: fake_account::FakeAccount,
    account: Arc<Account>,
    /// The computer's id at the fake, which the relay router redirects with.
    id: String,
    /// The relay-facing router.
    relay: String,
    /// The local router, no guard: shares `ctx` with the relay-facing one.
    local: Bound,
}

async fn setup() -> H {
    let dir = tempdir("h");
    let fake = fake_account::start().await;
    let account = Account::new(fake.config(RELAY), dir.clone());
    // Linked through the fake, so a sign-in code it issues for `id` redeems
    // with this state's host secret; only the address is made a known one.
    let linked = link::link(&account, &fake.pairing_code(OWNER), "pc")
        .await
        .unwrap();
    let state = LinkState {
        address: ADDR.to_string(),
        ..linked
    };
    let local = serve(cfg(dir, None, GuardKind::None)).await.unwrap();
    let app = relay_router(Arc::clone(&local.ctx), Arc::clone(&account), &state);
    H {
        fake,
        account,
        id: state.computer_id,
        relay: serve_plain(app).await,
        local,
    }
}

fn cookie(set_cookie: &str) -> String {
    set_cookie.split(';').next().unwrap().to_string()
}

fn loc(r: &reqwest::Response) -> String {
    r.headers()["location"].to_str().unwrap().to_string()
}

async fn get(h: &H, path: &str, cookie: Option<&str>) -> reqwest::Response {
    let ck = cookie.map(|c| format!("Cookie: {c}"));
    let headers: Vec<&str> = ck.iter().map(String::as_str).collect();
    send(&h.relay, "GET", path, &headers, None).await
}

/// What a browser holds after opening the computer: the cookie pair.
async fn signed_in(h: &H) -> String {
    let code = h.fake.issue_signin_code(&h.id, "s1");
    let r = get(h, &format!("/auth/account?code={code}"), None).await;
    assert_eq!(r.status(), 302);
    cookie(r.headers()["set-cookie"].to_str().unwrap())
}

fn header<'a>(r: &'a reqwest::Response, name: &str) -> Option<&'a str> {
    r.headers().get(name).map(|v| v.to_str().unwrap())
}

#[tokio::test]
async fn page_load_without_session_redirects_to_the_relay_open_page() {
    let h = setup().await;
    let r = get(&h, "/sessions?x=1", None).await;
    assert_eq!(r.status(), 302);
    assert_eq!(
        loc(&r),
        format!(
            "https://relay.test/open?host={}&next=%2Fsessions%3Fx%3D1",
            h.id
        )
    );
    assert_eq!(get(&h, "/api/sessions", None).await.status(), 401);
    // A cookie that names no session is no session.
    assert_eq!(
        get(&h, "/api/sessions", Some("__Host-cdash_sid=nope"))
            .await
            .status(),
        401
    );
    // No login page on this router: /login is one more page that needs a session.
    assert_eq!(
        loc(&get(&h, "/login", None).await),
        format!("https://relay.test/open?host={}&next=%2Flogin", h.id)
    );
}

#[tokio::test]
async fn auth_account_redeems_once_sets_a_host_cookie_and_redirects_to_next() {
    let h = setup().await;
    let code = h.fake.issue_signin_code(&h.id, "s1");
    let r = get(&h, &format!("/auth/account?code={code}&next=%2Fx"), None).await;
    assert_eq!(r.status(), 302);
    assert_eq!(loc(&r), format!("https://{ADDR}/x"));
    assert_eq!(r.headers()["referrer-policy"], "no-referrer");
    let c = r.headers()["set-cookie"].to_str().unwrap();
    let sid = c
        .strip_prefix("__Host-cdash_sid=")
        .and_then(|s| s.split(';').next())
        .unwrap();
    assert_eq!(
        c,
        format!("__Host-cdash_sid={sid}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000; Secure")
    );
    assert_eq!(
        get(&h, "/api/sessions", Some(&cookie(c))).await.status(),
        200
    );
    // The session remembers which sign-in it came from, for the check-in.
    assert_eq!(h.account.sessions.signins(), vec!["s1".to_string()]);

    let again = get(&h, &format!("/auth/account?code={code}&next=%2Fx"), None).await;
    assert_eq!(again.status(), 200);
    assert!(again.headers().get("location").is_none());
    assert!(again.headers().get("set-cookie").is_none());
    assert_eq!(again.headers()["referrer-policy"], "no-referrer");
    assert!(again.text().await.unwrap().contains("Try again"));
}

#[tokio::test]
async fn a_failed_redeem_shows_a_page_that_never_redirects_and_never_echoes_the_code() {
    let h = setup().await;
    let want = format!(
        "https://relay.test/open?host={}&amp;next=%2Fa%3Fb%3D1",
        h.id
    );
    // Refused (a code the service does not know), no code at all, and an
    // unreachable service: the same kind of answer, never a redirect or a cookie.
    for down in [false, true] {
        h.fake.set_down(down);
        for q in ["code=PLANTED-1234&next=%2Fa%3Fb%3D1", "next=%2Fa%3Fb%3D1"] {
            let r = get(&h, &format!("/auth/account?{q}"), None).await;
            assert_eq!(r.status(), 200, "{q} down={down}");
            assert!(r.headers().get("location").is_none());
            assert!(r.headers().get("set-cookie").is_none());
            assert_eq!(r.headers()["referrer-policy"], "no-referrer");
            let body = r.text().await.unwrap();
            assert!(body.contains("Try again"), "{body}");
            assert!(body.contains(&want), "{body}");
            assert!(!body.contains("PLANTED"), "the code is never echoed");
        }
    }
    // A next that leaves the computer is not carried into the link either.
    h.fake.set_down(false);
    let r = get(
        &h,
        "/auth/account?code=x&next=https%3A%2F%2Fevil.test%2F",
        None,
    )
    .await;
    let body = r.text().await.unwrap();
    assert!(body.contains("next=%2F\""), "{body}");
    assert!(!body.contains("evil"), "{body}");
}

#[test]
fn next_that_leaves_the_computer_becomes_root() {
    for n in [
        "//evil.test/",
        "/\t/evil.test",
        "/\n/evil.test",
        "/\\evil.test",
        "https://evil.test/",
        "https://abcdefghij.relay.test.evil.test/",
        "https://abcdefghij.relay.test:8443/",
        "http://abcdefghij.relay.test/",
        "javascript:alert(1)",
        "",
    ] {
        assert_eq!(
            safe_next(ADDR, Some(n)),
            format!("https://{ADDR}/"),
            "{n:?}"
        );
    }
    assert_eq!(
        safe_next(ADDR, Some("/a?b=1")),
        format!("https://{ADDR}/a?b=1")
    );
    assert_eq!(safe_next(ADDR, None), format!("https://{ADDR}/"));
    // The result is rebuilt from the address: nothing else of the input stays.
    assert_eq!(
        safe_next(ADDR, Some("https://user:pw@abcdefghij.relay.test/p?q")),
        format!("https://{ADDR}/p?q")
    );
}

#[tokio::test]
async fn every_answer_carries_x_frame_options_deny_on_both_routers() {
    let h = setup().await;
    let ck = signed_in(&h).await;
    for (path, cookie) in [
        ("/", None),
        ("/api/health", None),
        ("/auth/account?code=x", None),
        ("/nope", None),
        ("/api/sessions", None),
        ("/", Some(ck.as_str())),
        ("/nope", Some(ck.as_str())),
        ("/api/sessions", Some(ck.as_str())),
    ] {
        let r = get(&h, path, cookie).await;
        assert_eq!(
            header(&r, "x-frame-options"),
            Some("DENY"),
            "relay router {path} {cookie:?}"
        );
    }
    let post = send(
        &h.relay,
        "POST",
        "/api/logout",
        &[],
        Some(("application/json", "{}")),
    )
    .await;
    assert_eq!(
        header(&post, "x-frame-options"),
        Some("DENY"),
        "a refused POST"
    );

    let dir = tempdir("frames");
    let policy = decide(
        Some(&hash_password("a good long password").unwrap()),
        "127.0.0.1".parse().unwrap(),
        None,
        false,
    )
    .unwrap();
    let pw = PasswordState::new(policy, DEFAULT_PENDING_MAX);
    let b = serve(cfg(dir, Some(pw), GuardKind::Password))
        .await
        .unwrap();
    let a = b.addr.to_string();
    for path in ["/login", "/api/health", "/", "/api/sessions", "/nope"] {
        let r = send(&a, "GET", path, &[], None).await;
        assert_eq!(
            header(&r, "x-frame-options"),
            Some("DENY"),
            "local router {path}"
        );
    }
    let r = send(&h.local.addr.to_string(), "GET", "/api/health", &[], None).await;
    assert_eq!(
        header(&r, "x-frame-options"),
        Some("DENY"),
        "local router, no guard"
    );
}

#[tokio::test]
async fn post_needs_the_computers_own_origin_on_the_relay_router() {
    let h = setup().await;
    let ck = signed_in(&h).await;
    let ck_line = format!("Cookie: {ck}");
    let json = Some(("application/json", "{}"));
    let own = format!("Origin: https://{ADDR}");
    for origin in [
        Some("Origin: https://evil.test"),
        Some("Origin: http://tauri.localhost"),
        Some("Origin: tauri://localhost"),
        Some("Origin: https://abcdefghij.relay.test:8443"),
        Some("Origin: http://abcdefghij.relay.test"),
        Some("Origin: null"),
        None,
    ] {
        let mut headers = vec![ck_line.as_str()];
        headers.extend(origin);
        let r = send(&h.relay, "POST", "/api/logout", &headers, json).await;
        assert_eq!(r.status(), 403, "{origin:?}");
    }
    // The refusals revoked nothing.
    assert_eq!(get(&h, "/api/sessions", Some(&ck)).await.status(), 200);
    // A refusal comes before the guard too: no session, still no.
    let r = send(
        &h.relay,
        "POST",
        "/api/logout",
        &["Origin: https://evil.test"],
        json,
    )
    .await;
    assert_eq!(r.status(), 403);

    let r = send(&h.relay, "POST", "/api/logout", &[&ck_line, &own], json).await;
    assert_eq!(r.status(), 200);
    assert_eq!(
        header(&r, "set-cookie"),
        Some("__Host-cdash_sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0; Secure")
    );
    let body: serde_json::Value = r.json().await.unwrap();
    assert_eq!(body["ok"], true);
    assert_eq!(body["home"], "https://relay.test/");
    assert_eq!(get(&h, "/api/sessions", Some(&ck)).await.status(), 401);
    assert!(h.account.sessions.signins().is_empty());

    // The local router does not ask: the dashboard's own page and the apps post without one.
    let r = send(&h.local.addr.to_string(), "POST", "/api/logout", &[], json).await;
    assert_eq!(r.status(), 200);
    assert!(r.headers().get("set-cookie").is_none());
}

#[tokio::test]
async fn a_websocket_from_another_origin_is_refused_on_the_relay_router() {
    let h = setup().await;
    let ck_line = format!("Cookie: {}", signed_in(&h).await);
    let host = format!("Host: {ADDR}");
    let upgrade = |origin: Option<&str>| {
        let mut v = vec![
            ck_line.clone(),
            host.clone(),
            "Connection: Upgrade".to_string(),
            "Upgrade: websocket".to_string(),
            "Sec-WebSocket-Version: 13".to_string(),
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==".to_string(),
        ];
        v.extend(origin.map(|o| format!("Origin: {o}")));
        v
    };
    for origin in [
        "https://evil.test",
        // `origin_allowed` alone would pass this one.
        "http://tauri.localhost",
        "tauri://localhost",
        "http://abcdefghij.relay.test",
    ] {
        let headers = upgrade(Some(origin));
        let headers: Vec<&str> = headers.iter().map(String::as_str).collect();
        let r = send(&h.relay, "GET", "/api/term", &headers, None).await;
        assert_eq!(r.status(), 403, "{origin}");
    }
    // The computer's own origin gets past the router's check, to the handler's own (no name: 400).
    let headers = upgrade(Some(&format!("https://{ADDR}")));
    let headers: Vec<&str> = headers.iter().map(String::as_str).collect();
    let r = send(&h.relay, "GET", "/api/term", &headers, None).await;
    assert_ne!(r.status(), 403);
    // Without an Origin there is nothing to compare: a client that is not a browser.
    let headers = upgrade(None);
    let headers: Vec<&str> = headers.iter().map(String::as_str).collect();
    let r = send(&h.relay, "GET", "/api/term", &headers, None).await;
    assert_ne!(r.status(), 403);
    // A plain GET from a page on another site is not an upgrade: it is the guard's business.
    let r = send(
        &h.relay,
        "GET",
        "/api/hostinfo",
        &[&ck_line, "Origin: https://evil.test"],
        None,
    )
    .await;
    assert_eq!(r.status(), 200);
}

#[tokio::test]
async fn health_is_readable_by_the_relay_domain_on_the_relay_router_only() {
    let h = setup().await;
    let ck = signed_in(&h).await;
    let r = get(&h, "/api/health", None).await;
    assert_eq!(r.status(), 200);
    assert_eq!(
        header(&r, "access-control-allow-origin"),
        Some("https://relay.test")
    );
    assert_eq!(r.text().await.unwrap(), "{\"ok\":true}");
    for (path, cookie) in [
        ("/", None),
        ("/", Some(ck.as_str())),
        ("/api/sessions", None),
        ("/api/sessions", Some(ck.as_str())),
        ("/auth/account?code=x", None),
        ("/nope", Some(ck.as_str())),
    ] {
        let r = get(&h, path, cookie).await;
        assert!(
            r.headers().get("access-control-allow-origin").is_none(),
            "{path} {cookie:?}"
        );
    }
    let post = send(
        &h.relay,
        "POST",
        "/api/logout",
        &[],
        Some(("application/json", "{}")),
    )
    .await;
    assert!(post.headers().get("access-control-allow-origin").is_none());
    let r = send(&h.local.addr.to_string(), "GET", "/api/health", &[], None).await;
    assert_eq!(r.status(), 200);
    assert!(r.headers().get("access-control-allow-origin").is_none());
}

fn not_cacheable(r: &reqwest::Response, what: &str) {
    let cc = header(r, "cache-control").unwrap_or_else(|| panic!("{what}: no cache-control"));
    assert!(
        cc == "no-store" || cc == "no-cache" || cc.starts_with("private"),
        "{what}: {cc}"
    );
}

#[tokio::test]
async fn nothing_on_the_relay_router_is_left_cacheable() {
    // Cloudflare would keep these at the edge and serve them to everyone (Review Focus 7).
    let h = setup().await;
    let ck = signed_in(&h).await;
    for (path, status) in [
        ("/app.js", 302),
        ("/api/sessions", 401),
        ("/auth/account?code=x", 200),
    ] {
        let r = get(&h, path, None).await;
        assert_eq!(r.status(), status, "{path}");
        not_cacheable(&r, path);
    }
    for path in [
        "/app.js",
        "/style.css",
        "/api/sessions",
        "/api/health",
        "/nope",
    ] {
        let r = get(&h, path, Some(&ck)).await;
        not_cacheable(&r, path);
    }
    // The asset says no-cache itself; it passes through, as does a 304 made of it.
    let r = get(&h, "/app.js", Some(&ck)).await;
    assert_eq!(r.status(), 200);
    assert_eq!(header(&r, "cache-control"), Some("no-cache"));
    let etag = header(&r, "etag").unwrap().to_string();
    let r = send(
        &h.relay,
        "GET",
        "/app.js",
        &[&format!("Cookie: {ck}"), &format!("If-None-Match: {etag}")],
        None,
    )
    .await;
    assert_eq!(r.status(), 304);
    not_cacheable(&r, "304");
    // A refused POST and a redeem that redirects are answers too.
    let r = send(
        &h.relay,
        "POST",
        "/api/logout",
        &[],
        Some(("application/json", "{}")),
    )
    .await;
    assert_eq!(r.status(), 403);
    not_cacheable(&r, "refused POST");
    let code = h.fake.issue_signin_code(&h.id, "s2");
    let r = get(&h, &format!("/auth/account?code={code}"), None).await;
    assert_eq!(r.status(), 302);
    not_cacheable(&r, "redeem");
}

#[tokio::test]
async fn the_layer_turns_a_cacheable_answer_into_no_store_and_leaves_the_rest() {
    async fn with(cc: &'static str) -> impl axum::response::IntoResponse {
        ([(CACHE_CONTROL, cc)], "x")
    }
    let app = Router::new()
        .route("/bare", get_route(|| with("max-age=60")))
        .route("/public", get_route(|| with("public, max-age=60")))
        .route(
            "/private",
            get_route(|| with("private, max-age=31536000, immutable")),
        )
        .route("/mixed", get_route(|| with("max-age=60, Private")))
        .route("/no-cache", get_route(|| with("no-cache")))
        .route("/no-store", get_route(|| with("no-store")))
        .route("/none", get_route(|| async { "x" }))
        .layer(axum::middleware::from_fn(no_store));
    let a = serve_plain(app).await;
    for (path, want) in [
        ("/bare", "no-store"),
        ("/public", "no-store"),
        ("/private", "private, max-age=31536000, immutable"),
        ("/mixed", "max-age=60, Private"),
        ("/no-cache", "no-cache"),
        ("/no-store", "no-store"),
        ("/none", "no-store"),
        ("/missing", "no-store"),
    ] {
        let r = send(&a, "GET", path, &[], None).await;
        assert_eq!(header(&r, "cache-control"), Some(want), "{path}");
        assert_eq!(
            r.headers().get_all("cache-control").iter().count(),
            1,
            "{path}"
        );
    }
}

#[tokio::test]
async fn the_host_header_never_steers_a_redirect() {
    let h = setup().await;
    let spoof = [
        "Host: evil.test",
        "X-Forwarded-Host: evil.test",
        "X-Forwarded-Proto: http",
        "Cf-Connecting-Ip: 127.0.0.1",
        "X-Forwarded-For: 127.0.0.1",
    ];
    let r = send(&h.relay, "GET", "/", &spoof, None).await;
    assert_eq!(r.status(), 302);
    assert_eq!(
        loc(&r),
        format!("https://relay.test/open?host={}&next=%2F", h.id)
    );
    // Nor does it make a visitor from loopback: still no session.
    let r = send(&h.relay, "GET", "/api/sessions", &spoof, None).await;
    assert_eq!(r.status(), 401);

    let code = h.fake.issue_signin_code(&h.id, "s1");
    let mut headers = spoof.to_vec();
    let target = format!("/auth/account?code={code}&next=%2Fx");
    headers.push("Origin: https://evil.test");
    let r = send(&h.relay, "GET", &target, &headers, None).await;
    assert_eq!(r.status(), 302);
    assert_eq!(loc(&r), format!("https://{ADDR}/x"));
}
