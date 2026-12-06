//! The dashboard's "Remote access" routes: what the dialog asks the agent, on
//! the local router and through the relay. Everything runs in this process
//! against a fake of the account service; the relay a linked agent dials never
//! answers, so the status stays `Connecting` and these tests are about the
//! routes and the supervisor wake-up, not the tunnel (`remote_tunnel.rs`).
mod common;
#[path = "common/fake_account.rs"]
mod fake_account;
#[path = "common/tcp_proxy.rs"]
mod tcp_proxy;

use cdash_agent::account::config::AccountConfig;
use cdash_agent::account::state;
use cdash_agent::account::web::relay_router;
use cdash_agent::account::{link, Account};
use cdash_agent::auth::config::{AuthConfig, GuardKind};
use cdash_agent::http::serve::{serve, Bound, Config};
use common::send;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

const RELAY: &str = "relay.test";
const OWNER: &str = "owner@example.test";
const TOKEN: &str = "s3cret";
/// Waits for something that should happen at once end here, not after a schedule.
const DEADLINE: Duration = Duration::from_secs(10);

fn tempdir(tag: &str) -> PathBuf {
    // One per call: the tests run side by side and each links its own computer.
    static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let n = N.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let dir = std::env::temp_dir().join(format!("cdash-dialog-{tag}-{}-{n}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("sessions")).unwrap();
    std::fs::write(dir.join("history.jsonl"), "").unwrap();
    dir
}

/// The fake's config. The state file is only looked at when something rings
/// `check_now`: a poll this long proves the routes wake the supervisor. The
/// relay it dials never answers.
fn config(fake: &fake_account::FakeAccount) -> AccountConfig {
    static HOLE: std::sync::OnceLock<std::net::SocketAddr> = std::sync::OnceLock::new();
    let hole = HOLE.get_or_init(|| tcp_proxy::black_hole().0);
    let mut cfg = fake.config(RELAY);
    cfg.relay_url = format!("ws://{hole}/tunnel/1");
    cfg.timing.poll = Duration::from_secs(60);
    cfg
}

async fn serve_with(
    tag: &str,
    guard: GuardKind,
    account: Option<AccountConfig>,
) -> (Bound, PathBuf) {
    let dir = tempdir(tag);
    let token = (guard == GuardKind::Bearer).then(|| TOKEN.to_string());
    let auth = AuthConfig::build(vec![guard], token, "X-Forwarded-Email".into(), vec![]).unwrap();
    let bound = serve(Config {
        bind: "127.0.0.1".parse().unwrap(),
        port: 0,
        claude_dir: dir.clone(),
        disk_extra: None,
        auth: Arc::new(auth),
        password: None,
        hook_port: None,
        account,
    })
    .await
    .unwrap();
    (bound, dir)
}

struct H {
    fake: fake_account::FakeAccount,
    local: Bound,
    dir: PathBuf,
    account: Arc<Account>,
}

/// An agent with remote access, not linked, on an unguarded chain.
async fn setup(tag: &str) -> H {
    let fake = fake_account::start().await;
    let (local, dir) = serve_with(tag, GuardKind::None, Some(config(&fake))).await;
    let account = Arc::clone(local.ctx.account.get().expect("configured"));
    H {
        fake,
        local,
        dir,
        account,
    }
}

impl H {
    fn addr(&self) -> String {
        self.local.addr.to_string()
    }
    /// A request as the dashboard's own page makes it.
    async fn call(&self, method: &str, path: &str, body: Option<Value>) -> (u16, Value) {
        let origin = format!("Origin: http://{}", self.addr());
        let body = body.map(|b| b.to_string());
        let r = send(
            &self.addr(),
            method,
            path,
            &[&origin],
            body.as_deref().map(|b| ("application/json", b)),
        )
        .await;
        (r.status().as_u16(), r.json().await.unwrap_or(Value::Null))
    }
}

/// Polls `GET /api/remote` until `want` accepts it.
async fn remote_until(h: &H, want: impl Fn(&Value) -> bool) -> Value {
    let end = tokio::time::Instant::now() + DEADLINE;
    loop {
        let (_, v) = h.call("GET", "/api/remote", None).await;
        if want(&v) {
            return v;
        }
        assert!(
            tokio::time::Instant::now() < end,
            "GET /api/remote never said it: {v}"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[tokio::test]
async fn remote_posts_take_only_same_origin_json() {
    let h = setup("posts").await;
    let own = format!("Origin: http://{}", h.addr());
    let code = h.fake.pairing_code(OWNER);
    let body = json!({ "code": code }).to_string();
    let post = |headers: Vec<String>, ct: &'static str| {
        let (addr, body) = (h.addr(), body.clone());
        async move {
            let hs: Vec<&str> = headers.iter().map(String::as_str).collect();
            let r = send(&addr, "POST", "/api/remote/code", &hs, Some((ct, &body))).await;
            (r.status().as_u16(), r.json::<Value>().await.unwrap_or(Value::Null))
        }
    };

    // A form post is the one thing a neighbouring page can send without asking.
    assert_eq!(post(vec![own.clone()], "text/plain").await.0, 415);
    assert_eq!(
        post(vec![own.clone()], "application/x-www-form-urlencoded").await.0,
        415
    );
    // Another site's page says so in `Origin`.
    let (status, _) = post(vec!["Origin: http://evil.test".into()], "application/json").await;
    assert_eq!(status, 403);
    // No `Origin`: the Tauri app's own client, or curl.
    let (status, v) = post(vec![], "application/json").await;
    assert_eq!((status, v), (200, json!({ "email": OWNER })));
    // The page's own origin.
    let (status, v) = post(vec![own], "application/json").await;
    assert_eq!((status, v), (200, json!({ "email": OWNER })));
}

#[tokio::test]
async fn get_remote_says_unavailable_without_configuration() {
    let (b, _dir) = serve_with("none", GuardKind::None, None).await;
    let addr = b.addr.to_string();
    let r = send(&addr, "GET", "/api/remote", &[], None).await;
    assert_eq!(r.status(), 200);
    assert_eq!(r.json::<Value>().await.unwrap(), json!({ "available": false }));
    // Nothing to link with: a clear refusal, not a panic on the missing account.
    for path in ["code", "link", "unlink", "use-here"] {
        let r = send(
            &addr,
            "POST",
            &format!("/api/remote/{path}"),
            &[],
            Some(("application/json", r#"{"code":"x"}"#)),
        )
        .await;
        assert_eq!(r.status(), 404, "{path}");
        let v: Value = r.json().await.unwrap();
        assert_eq!(v["error"], "Remote access is not available in this build.");
    }
    // The page that says so is the one the agent serves.
    let r = send(&addr, "GET", "/remote.js", &[], None).await;
    assert_eq!(r.status(), 200);
    assert!(r.text().await.unwrap().contains("cdashRemote"));
}

#[tokio::test]
async fn code_then_link_through_the_dialog() {
    let h = setup("link").await;
    let (_, v) = h.call("GET", "/api/remote", None).await;
    assert_eq!(v["available"], true);
    assert_eq!(v["via_relay"], false);
    assert!(v.get("home").is_none(), "{v}");

    let code = h.fake.pairing_code(OWNER);
    let (s, v) = h.call("POST", "/api/remote/code", Some(json!({ "code": code }))).await;
    assert_eq!((s, v), (200, json!({ "email": OWNER })));
    // Checking the code links nothing.
    assert!(state::load(&h.dir).unwrap().is_none());

    let (s, v) = h.call("POST", "/api/remote/link", Some(json!({ "code": code }))).await;
    assert_eq!(s, 200, "{v}");
    assert_eq!(v["ok"], true);
    assert!(v["address"].as_str().unwrap().ends_with(".relay.test"), "{v}");

    // The supervisor wakes on the link: the poll is a minute.
    let v = remote_until(&h, |v| v["status"]["state"] != "not_linked").await;
    assert_eq!(v["address"], json!(state::load(&h.dir).unwrap().unwrap().address));
    assert!(v["address"].as_str().unwrap().ends_with(".relay.test"));
    assert_eq!(v["owner_email"], OWNER);

    // What the page may know: never the secrets the link left on disk.
    let st = state::load(&h.dir).unwrap().unwrap();
    let text = v.to_string();
    assert!(!text.contains(&st.host_secret) && !text.contains(&st.tunnel_key_pkcs8));
    assert!(!text.contains("secret") && !text.contains("tunnel_key"), "{text}");
}

#[tokio::test]
async fn a_bad_code_names_what_is_wrong() {
    let h = setup("bad").await;
    let (s, v) = h.call("POST", "/api/remote/code", Some(json!({ "code": "NOPE-NOPE" }))).await;
    assert_eq!(s, 400);
    assert!(v["error"].as_str().unwrap().contains("That code is wrong"), "{v}");
    let (s, _) = h.call("POST", "/api/remote/link", Some(json!({ "code": "NOPE-NOPE" }))).await;
    assert_eq!(s, 400);
    assert!(state::load(&h.dir).unwrap().is_none());
    // The service going away is said as such, and nothing is linked.
    h.fake.set_down(true);
    let code = h.fake.pairing_code(OWNER);
    let (s, v) = h.call("POST", "/api/remote/link", Some(json!({ "code": code }))).await;
    assert_eq!(s, 503);
    assert!(v["error"].as_str().unwrap().contains("Nothing was changed"), "{v}");
    assert!(state::load(&h.dir).unwrap().is_none());

    // A service nothing answers for at all is said in plain words, the cause after the colon.
    let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
    let mut cfg = config(&h.fake);
    cfg.service_url = format!("http://{closed}");
    let (b, _dir) = serve_with("nodial", GuardKind::None, Some(cfg)).await;
    let addr = b.addr.to_string();
    let origin = format!("Origin: http://{addr}");
    let body = Some(("application/json", r#"{"code":"ABCD-EFGH-0001"}"#));
    let r = send(&addr, "POST", "/api/remote/code", &[&origin], body).await;
    assert_eq!(r.status(), 503);
    let v: Value = r.json().await.unwrap();
    let said = v["error"].as_str().unwrap();
    assert!(said.starts_with("The account service can't be reached: "), "{v}");
    assert!(said.ends_with("Nothing was changed; try again in a moment."), "{v}");
}

#[tokio::test]
async fn two_links_at_once_make_one_link() {
    let h = setup("race").await;
    // Two owners' codes, so a second link that got past the first would be a real one.
    let a = h.fake.pairing_code(OWNER);
    let b = h.fake.pairing_code("other@example.test");
    let (x, y) = tokio::join!(
        h.call("POST", "/api/remote/link", Some(json!({ "code": a }))),
        h.call("POST", "/api/remote/link", Some(json!({ "code": b }))),
    );
    let mut got = [x, y];
    got.sort_by_key(|(s, _)| *s);
    assert_eq!(got[0].0, 200, "{:?}", got);
    assert_eq!(got[1].0, 409, "{:?}", got);
    assert!(got[1].1["error"].as_str().unwrap().contains("already linked"), "{:?}", got[1]);
    // The state on disk is the winner's.
    let st = state::load(&h.dir).unwrap().unwrap();
    assert_eq!(got[0].1["address"], json!(st.address));
}

#[tokio::test]
async fn unlink_forgets_the_link_and_use_here_answers() {
    let h = setup("unlink").await;
    let code = h.fake.pairing_code(OWNER);
    let (s, _) = h.call("POST", "/api/remote/link", Some(json!({ "code": code }))).await;
    assert_eq!(s, 200);
    remote_until(&h, |v| v["status"]["state"] != "not_linked").await;

    let (s, v) = h.call("POST", "/api/remote/use-here", Some(json!({}))).await;
    assert_eq!((s, v), (200, json!({ "ok": true })));

    let (s, v) = h.call("POST", "/api/remote/unlink", Some(json!({}))).await;
    assert_eq!((s, v), (200, json!({ "ok": true })));
    assert!(state::load(&h.dir).unwrap().is_none());
    let v = remote_until(&h, |v| v["status"]["state"] == "not_linked").await;
    assert!(v.get("address").is_none() && v.get("owner_email").is_none(), "{v}");
    // Unlinking what is not linked is done already.
    let (s, _) = h.call("POST", "/api/remote/unlink", Some(json!({}))).await;
    assert_eq!(s, 200);
}

/// The relay-facing router on a plain listener, and the cookie of a browser that
/// opened this computer through the relay.
async fn through_relay(h: &H, st: &state::LinkState) -> (String, String) {
    let app = relay_router(Arc::clone(&h.local.ctx), Arc::clone(&h.account), st);
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let relay = l.local_addr().unwrap().to_string();
    tokio::spawn(async move {
        let _ = axum::serve(l, app).await;
    });
    let code = h.fake.issue_signin_code(&st.computer_id, "s1");
    let r = send(&relay, "GET", &format!("/auth/account?code={code}"), &[], None).await;
    assert_eq!(r.status(), 302);
    let set = r.headers()["set-cookie"].to_str().unwrap();
    (relay, format!("Cookie: {}", set.split(';').next().unwrap()))
}

#[tokio::test]
async fn through_the_relay_get_remote_says_via_relay_with_home() {
    let h = setup("relay").await;
    let st = link::link(&h.account, &h.fake.pairing_code(OWNER), "pc")
        .await
        .unwrap();
    let (relay, cookie) = through_relay(&h, &st).await;

    let r = send(&relay, "GET", "/api/remote", &[&cookie], None).await;
    assert_eq!(r.status(), 200);
    let v: Value = r.json().await.unwrap();
    assert_eq!(v["available"], true);
    assert_eq!(v["via_relay"], true);
    assert_eq!(v["home"], "https://relay.test/");
    assert_eq!(v["address"], json!(st.address));
    assert_eq!(v["owner_email"], OWNER);
    let text = v.to_string();
    assert!(!text.contains(&st.host_secret) && !text.contains(&st.tunnel_key_pkcs8));

    // Signed out, nothing is said.
    let r = send(&relay, "GET", "/api/remote", &[], None).await;
    assert_eq!(r.status(), 401);
    // The same page on the local router is not through the relay.
    let (_, v) = h.call("GET", "/api/remote", None).await;
    assert_eq!(v["via_relay"], false);
    assert!(v.get("home").is_none(), "{v}");
}

#[tokio::test]
async fn unlinking_through_the_relay_leaves_the_computer_unlinked() {
    let h = setup("relay-unlink").await;
    h.call("POST", "/api/remote/link", Some(json!({ "code": h.fake.pairing_code(OWNER) }))).await;
    let st = state::load(&h.dir).unwrap().expect("linked");
    let (relay, cookie) = through_relay(&h, &st).await;
    let own = format!("Origin: https://{}", st.address);
    let body = Some(("application/json", "{}"));

    // A page of another origin cannot unlink, however good the session.
    let r = send(&relay, "POST", "/api/remote/unlink", &[&cookie, "Origin: https://evil.test"], body).await;
    assert_eq!(r.status(), 403);
    assert!(state::load(&h.dir).unwrap().is_some());
    // Neither can a request with no session.
    let r = send(&relay, "POST", "/api/remote/unlink", &[&own], body).await;
    assert_eq!(r.status(), 401);
    assert!(state::load(&h.dir).unwrap().is_some());

    // The dashboard's own page, through the relay: unlinked, and the supervisor stands down.
    let r = send(&relay, "POST", "/api/remote/unlink", &[&cookie, &own], body).await;
    assert_eq!(r.status(), 200);
    assert_eq!(r.json::<Value>().await.unwrap(), json!({ "ok": true }));
    assert!(state::load(&h.dir).unwrap().is_none());
    let v = remote_until(&h, |v| v["status"]["state"] == "not_linked").await;
    assert!(v.get("address").is_none(), "{v}");
}

#[tokio::test]
async fn a_rebound_name_cannot_link_on_an_unguarded_chain() {
    let h = setup("rebind").await;
    let port = h.local.addr.port();
    let post = |host: String| {
        let h = &h;
        async move {
            let hs = [format!("Host: {host}"), format!("Origin: http://{host}")];
            let hs: Vec<&str> = hs.iter().map(String::as_str).collect();
            let r = send(
                &h.addr(),
                "POST",
                "/api/remote/link",
                &hs,
                Some(("application/json", r#"{"code":"NOPE-NOPE"}"#)),
            )
            .await;
            (r.status().as_u16(), r.json::<Value>().await.unwrap_or(Value::Null))
        }
    };

    let (s, v) = post(format!("evil.test:{port}")).await;
    assert_eq!(s, 403);
    assert_eq!(
        v["error"],
        format!("Open the dashboard at http://127.0.0.1:{port}, or run cdash-agent link <code>.")
    );
    // Every one of the four routes, not just the one that links.
    for path in ["code", "unlink", "use-here"] {
        let r = send(
            &h.addr(),
            "POST",
            &format!("/api/remote/{path}"),
            &[&format!("Host: evil.test:{port}"), &format!("Origin: http://evil.test:{port}")],
            Some(("application/json", "{}")),
        )
        .await;
        assert_eq!(r.status(), 403, "{path}");
    }
    // Names that are the computer itself get through to the code check (a 400).
    for host in [format!("127.0.0.1:{port}"), format!("localhost:{port}"), format!("[::1]:{port}"), format!("pc.localhost:{port}")] {
        assert_eq!(post(host.clone()).await.0, 400, "{host}");
    }
    // A name that is not the computer's, with the computer's own `Host`, is the Origin check's.
    let r = send(
        &h.addr(),
        "POST",
        "/api/remote/link",
        &["Origin: http://evil.test"],
        Some(("application/json", r#"{"code":"x"}"#)),
    )
    .await;
    assert_eq!(r.status(), 403);
    // The reads are not the posts' business.
    let r = send(&h.addr(), "GET", "/api/remote", &[&format!("Host: evil.test:{port}")], None).await;
    assert_eq!(r.status(), 200);
    assert_eq!(h.fake.calls(), 4, "only the four allowed link attempts reached the service");

    // A guard that needs a secret already stops a rebound page, which has none.
    let fake = fake_account::start().await;
    let (b, _dir) = serve_with("rebind-bearer", GuardKind::Bearer, Some(config(&fake))).await;
    let addr = b.addr.to_string();
    let host = format!("evil.test:{}", b.addr.port());
    let hs = [
        format!("Host: {host}"),
        format!("Origin: http://{host}"),
        format!("Authorization: Bearer {TOKEN}"),
    ];
    let hs: Vec<&str> = hs.iter().map(String::as_str).collect();
    let r = send(&addr, "POST", "/api/remote/link", &hs, Some(("application/json", r#"{"code":"x"}"#))).await;
    assert_eq!(r.status(), 400, "past the Host check, into the code check");
    let r = send(&addr, "POST", "/api/remote/link", &hs[..2], Some(("application/json", r#"{"code":"x"}"#))).await;
    assert_eq!(r.status(), 401, "no token, no entry");
}
