//! The agent's tunnel to the relay: the real relay (`cdash-relay`) runs in this
//! process on `127.0.0.1:0` and asks a fake account service which address a key
//! owns; the agent is the real `serve()` with an account; visitors are `reqwest`
//! sending the computer's own address as `Host`. Timings are short, and every
//! wait is a bounded poll: `DEADLINE` ends it, and `SOON` is the bound a test
//! asserts for something the brief says happens "within N seconds" (generous
//! for a slow CI machine). A fixed sleep appears only where nothing may happen.
#[path = "common/fake_account.rs"]
mod fake_account;
#[path = "common/tcp_proxy.rs"]
mod tcp_proxy;

use cdash_agent::account::config::{AccountConfig, Timing};
use cdash_agent::account::state::{self, LinkState};
use cdash_agent::account::{link, tunnel, Account, RemoteStatus};
use cdash_agent::auth::config::{AuthConfig, GuardKind};
use cdash_agent::http::serve::{serve, Bound, Config};
use cdash_relay::{run, Limits, RelayConfig};
use fake_account::FakeAccount;
use serde_json::json;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tcp_proxy::TcpProxy;
use tokio::net::TcpListener;

const RELAY: &str = "relay.test";
const OWNER: &str = "owner@example.test";
/// Waits for something that should happen at once end here, not after a schedule.
const DEADLINE: Duration = Duration::from_secs(10);
/// The most a "within N s" claim may take on a loaded machine.
const SOON: Duration = Duration::from_secs(5);

fn tempdir(tag: &str) -> PathBuf {
    // One per call: the tests run side by side and each links its own computer.
    static N: AtomicUsize = AtomicUsize::new(0);
    let n = N.fetch_add(1, Ordering::SeqCst);
    let dir = std::env::temp_dir().join(format!("cdash-tunnel-{tag}-{}-{n}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("sessions")).unwrap();
    std::fs::write(dir.join("history.jsonl"), "").unwrap();
    dir
}

fn serve_cfg(dir: PathBuf, account: Option<AccountConfig>) -> Config {
    Config {
        bind: "127.0.0.1".parse().unwrap(),
        port: 0,
        claude_dir: dir,
        disk_extra: None,
        auth: Arc::new(
            AuthConfig::build(
                vec![GuardKind::None],
                None,
                "X-Forwarded-Email".into(),
                vec![],
            )
            .unwrap(),
        ),
        password: None,
        hook_port: None,
        account,
    }
}

/// The relay of the real crate, in this process, asking `fake` which address a key owns.
async fn start_relay(fake: &FakeAccount, limits: Limits) -> SocketAddr {
    let service = fake.config(RELAY);
    let cfg = RelayConfig {
        domain: RELAY.into(),
        account_url: service.service_url,
        account_key: service.service_key,
        contact: None,
        limits,
        log: Arc::new(|_| {}),
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = run(cfg, listener).await;
    });
    addr
}

/// An agent that dials `relay`, polls fast and redials fast; `tune` sets the rest.
fn agent_config(
    fake: &FakeAccount,
    relay: SocketAddr,
    tune: impl FnOnce(&mut Timing),
) -> AccountConfig {
    let mut cfg = fake.config(RELAY);
    cfg.relay_url = format!("ws://{relay}/tunnel/1");
    cfg.timing.poll = Duration::from_millis(50);
    cfg.timing.redial_max = Duration::from_millis(200);
    tune(&mut cfg.timing);
    cfg
}

struct Agent {
    bound: Bound,
    account: Arc<Account>,
    /// What linking left on disk.
    st: LinkState,
    dir: PathBuf,
}

/// A computer linked through `fake` in its own state directory, and an agent serving it.
async fn linked_agent(fake: &FakeAccount, cfg: AccountConfig, tag: &str) -> Agent {
    let dir = tempdir(tag);
    let linker = Account::new(cfg.clone(), dir.clone());
    let st = link::link(&linker, &fake.pairing_code(OWNER), "pc")
        .await
        .unwrap();
    start_agent(dir, cfg, st).await
}

async fn start_agent(dir: PathBuf, cfg: AccountConfig, st: LinkState) -> Agent {
    let bound = serve(serve_cfg(dir.clone(), Some(cfg))).await.unwrap();
    let account = Arc::clone(bound.ctx.account.get().expect("serve made the account"));
    Agent {
        bound,
        account,
        st,
        dir,
    }
}

/// Wait until the status is one `want` accepts; panic with the last one seen at the deadline.
async fn until(account: &Account, want: impl Fn(&RemoteStatus) -> bool) -> RemoteStatus {
    let mut rx = account.status.subscribe();
    let seen = tokio::time::timeout(DEADLINE, async {
        loop {
            {
                let now = rx.borrow_and_update();
                if want(&now) {
                    return now.clone();
                }
            }
            rx.changed().await.expect("the account keeps its sender");
        }
    })
    .await;
    seen.unwrap_or_else(|_| panic!("the status never came: still {:?}", *rx.borrow()))
}

async fn online(account: &Account) {
    until(account, |s| *s == RemoteStatus::Online).await;
}

/// Wait for `cond`, polling every few milliseconds, up to the deadline.
async fn eventually(what: &str, mut cond: impl FnMut() -> bool) {
    let end = Instant::now() + DEADLINE;
    while !cond() {
        assert!(Instant::now() < end, "never happened: {what}");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

/// Whether the lock file can be taken now, as a second agent would try.
fn lock_is_free(dir: &Path) -> bool {
    let f = std::fs::File::open(state::lock_path(dir)).unwrap();
    rustix::fs::flock(&f, rustix::fs::FlockOperation::NonBlockingLockExclusive).is_ok()
}

/// A browser at the relay: its own `Host` is the computer's address, redirects are not followed.
struct Visitor {
    http: reqwest::Client,
    address: String,
    port: u16,
}

impl Visitor {
    fn new(address: &str, relay: SocketAddr) -> Visitor {
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .resolve(address, relay)
            .build()
            .unwrap();
        Visitor {
            http,
            address: address.to_string(),
            port: relay.port(),
        }
    }

    /// No total timeout on the client: an event stream is held open on purpose.
    async fn get(&self, path: &str, cookie: Option<&str>) -> reqwest::Response {
        let mut req = self
            .http
            .get(format!("http://{}:{}{path}", self.address, self.port));
        if let Some(cookie) = cookie {
            req = req.header("cookie", cookie);
        }
        tokio::time::timeout(DEADLINE, req.send())
            .await
            .expect("an answer within the deadline")
            .expect("the relay answers")
    }

    /// The status of `path`, asked again for as long as the relay says the computer is not
    /// connected (503): the tunnel is between two dials.
    async fn status_once_connected(&self, path: &str, cookie: Option<&str>) -> u16 {
        let end = Instant::now() + DEADLINE;
        loop {
            let status = self.get(path, cookie).await.status().as_u16();
            if status != 503 {
                return status;
            }
            assert!(
                Instant::now() < end,
                "the relay still says {} is not connected",
                self.address
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
}

/// Opens a session as a browser does, with a code the fake issued for `signin`.
/// Returns the `Cookie` header that carries it.
async fn sign_in(v: &Visitor, fake: &FakeAccount, st: &LinkState, signin: &str) -> String {
    let code = fake.issue_signin_code(&st.computer_id, signin);
    let res = v
        .get(&format!("/auth/account?code={code}&next=%2F"), None)
        .await;
    assert_eq!(res.status(), 302, "the code is redeemed");
    let set = res
        .headers()
        .get("set-cookie")
        .expect("a session cookie")
        .to_str()
        .unwrap();
    set.split(';').next().unwrap().to_string()
}

#[tokio::test]
async fn a_visitor_opens_the_dashboard_through_the_relay() {
    let fake = fake_account::start().await;
    let relay = start_relay(&fake, Limits::default()).await;
    let a = linked_agent(&fake, agent_config(&fake, relay, |_| {}), "visit").await;
    online(&a.account).await;
    assert!(a.st.address.ends_with(".relay.test"));

    let v = Visitor::new(&a.st.address, relay);
    let res = v.get("/api/health", None).await;
    assert_eq!(res.status(), 200);
    assert_eq!(
        res.headers()["access-control-allow-origin"],
        "https://relay.test"
    );
    assert_eq!(res.headers()["x-frame-options"], "DENY");
    assert_eq!(res.text().await.unwrap(), r#"{"ok":true}"#);

    // No session: a navigation is sent to the relay's open page, an API call is refused.
    let res = v.get("/", None).await;
    assert_eq!(res.status(), 302);
    assert_eq!(
        res.headers()["location"],
        format!("https://relay.test/open?host={}&next=%2F", a.st.computer_id)
    );
    assert_eq!(v.get("/api/sessions", None).await.status(), 401);

    // With one, the same computer's dashboard.
    let cookie = sign_in(&v, &fake, &a.st, "s1").await;
    assert_eq!(v.get("/api/sessions", Some(&cookie)).await.status(), 200);
    let page = v.get("/", Some(&cookie)).await;
    assert_eq!(page.status(), 200);
    assert!(page.headers()["content-type"]
        .to_str()
        .unwrap()
        .starts_with("text/html"));
    a.bound.stop().await;
}

#[tokio::test]
async fn a_replaced_agent_stops_redialing_until_use_here() {
    let fake = fake_account::start().await;
    let relay = start_relay(&fake, Limits::default()).await;
    let cfg = agent_config(&fake, relay, |_| {});
    let redial_max = cfg.timing.redial_max;
    let first = linked_agent(&fake, cfg.clone(), "replaced-1").await;
    online(&first.account).await;

    // The same computer, started again from a copy of its state: the newer tunnel wins.
    let dir = tempdir("replaced-2");
    std::fs::copy(state::state_path(&first.dir), state::state_path(&dir)).unwrap();
    let second = start_agent(dir, cfg, first.st.clone()).await;
    online(&second.account).await;
    until(&first.account, |s| *s == RemoteStatus::ReplacedElsewhere).await;

    // Nothing may happen now: were the first to dial again, it would replace the second.
    tokio::time::sleep(redial_max * 3).await;
    assert_eq!(
        *first.account.status.borrow(),
        RemoteStatus::ReplacedElsewhere
    );
    assert_eq!(*second.account.status.borrow(), RemoteStatus::Online);

    first.account.use_here.notify_one();
    online(&first.account).await;
    until(&second.account, |s| *s == RemoteStatus::ReplacedElsewhere).await;
    first.bound.stop().await;
    second.bound.stop().await;
}

#[tokio::test]
async fn the_tunnel_comes_back_after_the_relay_restarts() {
    let fake = fake_account::start().await;
    let relay_a = start_relay(&fake, Limits::default()).await;
    let proxy = TcpProxy::start(relay_a).await;
    let cfg = agent_config(&fake, proxy.addr, |t| {
        t.redial_max = Duration::from_millis(500)
    });
    let a = linked_agent(&fake, cfg, "restart").await;
    online(&a.account).await;
    let via_a = Visitor::new(&a.st.address, relay_a);
    let cookie = sign_in(&via_a, &fake, &a.st, "s1").await;
    assert_eq!(
        via_a.get("/api/sessions", Some(&cookie)).await.status(),
        200
    );

    // Relay A is gone and relay B is there, on another port, knowing nothing yet.
    let relay_b = start_relay(&fake, Limits::default()).await;
    let started = Instant::now();
    proxy.retarget(relay_b);
    let via_b = Visitor::new(&a.st.address, relay_b);
    assert_eq!(
        via_b
            .status_once_connected("/api/sessions", Some(&cookie))
            .await,
        200
    );
    assert!(
        started.elapsed() < SOON,
        "back after {:?}",
        started.elapsed()
    );
    online(&a.account).await;
    a.bound.stop().await;
}

#[tokio::test]
async fn a_silent_relay_is_noticed_and_redialed() {
    let fake = fake_account::start().await;
    let relay = start_relay(&fake, Limits::default()).await;
    let proxy = TcpProxy::start(relay).await;
    let cfg = agent_config(&fake, proxy.addr, |t| {
        t.keepalive = Duration::from_millis(200)
    });
    let a = linked_agent(&fake, cfg, "silent").await;
    online(&a.account).await;

    // A relay that answers pings is not mistaken for a silent one, however idle.
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(*a.account.status.borrow(), RemoteStatus::Online);

    let paused = Instant::now();
    proxy.pause(true);
    until(&a.account, |s| *s != RemoteStatus::Online).await;
    assert!(
        paused.elapsed() < SOON,
        "noticed after {:?}",
        paused.elapsed()
    );

    let resumed = Instant::now();
    proxy.pause(false);
    online(&a.account).await;
    assert!(
        resumed.elapsed() < SOON,
        "back after {:?}",
        resumed.elapsed()
    );
    let v = Visitor::new(&a.st.address, relay);
    assert_eq!(v.status_once_connected("/api/health", None).await, 200);
    a.bound.stop().await;
}

#[tokio::test]
async fn a_removed_computer_is_noticed_before_the_next_check_in() {
    let fake = fake_account::start().await;
    let relay = start_relay(
        &fake,
        Limits {
            recheck: Duration::from_millis(100),
            ..Limits::default()
        },
    )
    .await;
    let a = linked_agent(
        &fake,
        agent_config(&fake, relay, |t| t.check_in = Duration::from_secs(3600)),
        "removed",
    )
    .await;
    online(&a.account).await;

    let removed = Instant::now();
    fake.remove(&a.st.computer_id);
    until(&a.account, |s| *s == RemoteStatus::NotLinked).await;
    assert!(
        removed.elapsed() < SOON,
        "noticed after {:?}",
        removed.elapsed()
    );
    // The relay's 4002 made the agent check in at once, and that found it gone.
    assert!(
        !state::state_path(&a.dir).exists(),
        "the state file is gone"
    );
    a.bound.stop().await;
}

#[tokio::test]
async fn dropping_a_session_closes_connections_already_open_through_the_relay() {
    let fake = fake_account::start().await;
    let relay = start_relay(&fake, Limits::default()).await;
    let cfg = agent_config(&fake, relay, |t| t.check_in = Duration::from_millis(200));
    let a = linked_agent(&fake, cfg, "drop").await;
    online(&a.account).await;
    let v = Visitor::new(&a.st.address, relay);
    let gone = sign_in(&v, &fake, &a.st, "ended").await;
    let kept = sign_in(&v, &fake, &a.st, "kept").await;

    // An event stream, held open: the answer's headers are here, its body never ends by itself.
    let mut notify = v.get("/api/notify", Some(&gone)).await;
    assert_eq!(notify.status(), 200);
    assert!(notify.headers()["content-type"]
        .to_str()
        .unwrap()
        .starts_with("text/event-stream"));
    let ended = tokio::spawn(async move {
        while let Ok(Some(_)) = notify.chunk().await {}
        Instant::now()
    });

    let signed_out = Instant::now();
    fake.end_signin("ended");
    let at = tokio::time::timeout(DEADLINE, ended)
        .await
        .expect("the stream ends")
        .unwrap();
    assert!(
        at - signed_out < SOON,
        "it ended after {:?}",
        at - signed_out
    );

    // The session that ended is refused for good; the other one is let in again once the tunnel is back.
    assert_eq!(
        v.status_once_connected("/api/sessions", Some(&gone)).await,
        401
    );
    assert_eq!(
        v.status_once_connected("/api/sessions", Some(&kept)).await,
        200
    );
    online(&a.account).await;
    a.bound.stop().await;
}

#[tokio::test]
async fn stopping_does_not_wait_for_a_hung_dial_and_frees_the_lock() {
    let fake = fake_account::start().await;
    let (hole, accepted) = tcp_proxy::black_hole();
    // The default dial bound is 30 s: only the stop can end this in time.
    let a = linked_agent(&fake, agent_config(&fake, hole, |_| {}), "hung").await;
    eventually("the dial reaches the server", || {
        accepted.load(Ordering::SeqCst) == 1
    })
    .await;
    assert_eq!(*a.account.status.borrow(), RemoteStatus::Connecting);
    assert!(!lock_is_free(&a.dir));

    let stopped = Instant::now();
    let dir = a.dir.clone();
    a.bound.stop().await;
    eventually("the lock is freed", || lock_is_free(&dir)).await;
    assert!(
        stopped.elapsed() < SOON,
        "stopping took {:?}",
        stopped.elapsed()
    );
}

#[tokio::test]
async fn stopping_while_the_relay_is_silent_still_ends_the_tunnel() {
    let fake = fake_account::start().await;
    let relay = start_relay(&fake, Limits::default()).await;
    let proxy = TcpProxy::start(relay).await;
    // Twenty seconds of keep-alive: the silence is not noticed before the stop.
    let a = linked_agent(
        &fake,
        agent_config(&fake, proxy.addr, |_| {}),
        "silent-stop",
    )
    .await;
    online(&a.account).await;
    proxy.pause(true);

    // The close waits a moment for an answer that cannot come, then lets go. The lock is
    // held until it has: no other agent may start a tunnel for this computer meanwhile.
    let stopped = Instant::now();
    let dir = a.dir.clone();
    a.bound.stop().await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(
        !lock_is_free(&dir),
        "the lock was freed under a tunnel that is still closing"
    );
    eventually("the lock is freed", || lock_is_free(&dir)).await;
    assert!(
        stopped.elapsed() < Duration::from_secs(8),
        "stopping took {:?}",
        stopped.elapsed()
    );
}

#[tokio::test]
async fn a_dial_that_gets_no_answer_is_cut_off_and_retried() {
    let fake = fake_account::start().await;
    let (hole, accepted) = tcp_proxy::black_hole();
    let cfg = agent_config(&fake, hole, |t| {
        t.dial = Duration::from_millis(300);
        t.redial_max = Duration::from_millis(100);
    });
    let a = linked_agent(&fake, cfg, "no-answer").await;

    let RemoteStatus::Error { reason } =
        until(&a.account, |s| matches!(s, RemoteStatus::Error { .. })).await
    else {
        unreachable!()
    };
    assert!(
        reason.starts_with("The relay can't be reached: "),
        "{reason}"
    );
    eventually("it dials again", || accepted.load(Ordering::SeqCst) >= 3).await;
    a.bound.stop().await;
}

#[tokio::test]
async fn a_wss_relay_that_hangs_up_is_reported_and_dialed_again() {
    // The TLS client is built after the connection is made; a build with two rustls
    // providers panics there, which would end the tunnel task instead of reporting.
    let fake = fake_account::start().await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let dialled = Arc::new(AtomicUsize::new(0));
    let count = Arc::clone(&dialled);
    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            count.fetch_add(1, Ordering::SeqCst);
            drop(socket);
        }
    });
    let mut cfg = agent_config(&fake, addr, |t| t.redial_max = Duration::from_millis(100));
    cfg.relay_url = format!("wss://{addr}/tunnel/1");
    let a = linked_agent(&fake, cfg, "wss").await;

    let RemoteStatus::Error { reason } =
        until(&a.account, |s| matches!(s, RemoteStatus::Error { .. })).await
    else {
        unreachable!()
    };
    assert!(
        reason.starts_with("The relay can't be reached: "),
        "{reason}"
    );
    eventually("it dials again", || dialled.load(Ordering::SeqCst) >= 3).await;
    a.bound.stop().await;
}

#[tokio::test]
async fn an_address_the_relay_did_not_give_is_refused() {
    let fake = fake_account::start().await;
    let relay = start_relay(&fake, Limits::default()).await;
    let cfg = agent_config(&fake, relay, |_| {});
    let dir = tempdir("other-address");
    let linker = Account::new(cfg.clone(), dir.clone());
    let st = link::link(&linker, &fake.pairing_code(OWNER), "pc")
        .await
        .unwrap();
    // A state file that says another address than the service gives this key.
    let st = LinkState {
        address: format!("otheraddr0.{RELAY}"),
        ..st
    };
    state::save(&dir, &st).await.unwrap();
    let a = start_agent(dir, cfg, st).await;

    until(&a.account, |s| {
        *s == RemoteStatus::Error {
            reason: "The relay gave this computer a different address.".into(),
        }
    })
    .await;
    // It does not serve under either name, and keeps saying so.
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(matches!(
        *a.account.status.borrow(),
        RemoteStatus::Error { .. }
    ));
    a.bound.stop().await;
}

#[tokio::test]
async fn a_key_the_service_does_not_know_is_reported_and_then_the_computer_is_forgotten() {
    let fake = fake_account::start().await;
    let relay = start_relay(&fake, Limits::default()).await;
    let cfg = agent_config(&fake, relay, |t| t.check_in = Duration::from_secs(3600));
    let dir = tempdir("unknown-key");
    let linker = Account::new(cfg.clone(), dir.clone());
    let st = link::link(&linker, &fake.pairing_code(OWNER), "pc")
        .await
        .unwrap();
    // The service no longer lists the computer, but a check-in still says it is linked.
    fake.remove(&st.computer_id);
    fake.set_check_in_answer(Some(
        json!({"linked": true, "sessions_valid_from": 0, "ended": []}),
    ));
    let a = start_agent(dir, cfg, st).await;
    until(&a.account, |s| {
        *s == RemoteStatus::Error {
            reason: "The account service doesn't know this computer.".into(),
        }
    })
    .await;
    assert!(
        state::state_path(&a.dir).exists(),
        "a check-in that says linked changes nothing"
    );

    // Once the service answers the check-in truthfully, the next 4002 made it ask: gone.
    fake.set_check_in_answer(None);
    until(&a.account, |s| *s == RemoteStatus::NotLinked).await;
    assert!(!state::state_path(&a.dir).exists());
    a.bound.stop().await;
}

#[tokio::test]
async fn an_account_service_that_is_down_is_reported_and_the_tunnel_follows_it_back() {
    let fake = fake_account::start().await;
    let relay = start_relay(&fake, Limits::default()).await;
    let cfg = agent_config(&fake, relay, |_| {});
    let dir = tempdir("service-down");
    let linker = Account::new(cfg.clone(), dir.clone());
    let st = link::link(&linker, &fake.pairing_code(OWNER), "pc")
        .await
        .unwrap();
    // This relay never saw the key, so with the service down it cannot tell whose it is.
    fake.set_down(true);
    let a = start_agent(dir, cfg, st).await;
    until(&a.account, |s| {
        *s == RemoteStatus::Error {
            reason: "The account service can't be reached.".into(),
        }
    })
    .await;

    fake.set_down(false);
    online(&a.account).await;
    a.bound.stop().await;
}

#[tokio::test]
async fn a_check_in_on_demand_ends_sessions_without_waiting_for_the_interval() {
    let fake = fake_account::start().await;
    let relay = start_relay(&fake, Limits::default()).await;
    // An hour between check-ins: only `check_now` can make one in time.
    let a = linked_agent(
        &fake,
        agent_config(&fake, relay, |t| t.check_in = Duration::from_secs(3600)),
        "now",
    )
    .await;
    online(&a.account).await;
    let v = Visitor::new(&a.st.address, relay);
    let cookie = sign_in(&v, &fake, &a.st, "s1").await;
    assert_eq!(v.get("/api/sessions", Some(&cookie)).await.status(), 200);

    fake.end_signin("s1");
    let asked = Instant::now();
    a.account.check_now.notify_one();
    // The check-in the notify wakes races this request: until it is done the session is
    // still good (200), and while the tunnel restarts the relay says 503. Both are waited out.
    let end = asked + DEADLINE;
    loop {
        let status = v
            .get("/api/sessions", Some(&cookie))
            .await
            .status()
            .as_u16();
        if status == 401 {
            break;
        }
        assert!(matches!(status, 200 | 503), "unexpected answer {status}");
        assert!(Instant::now() < end, "still {status} after {DEADLINE:?}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    // Far below the hour: nothing but `check_now` explains it. (The restart that cuts open
    // streams is covered by `dropping_a_session_closes_connections_already_open_through_the_relay`.)
    assert!(asked.elapsed() < SOON, "ended after {:?}", asked.elapsed());
    a.bound.stop().await;
}

#[tokio::test]
async fn a_changed_link_gets_a_fresh_tunnel_and_the_old_one_goes() {
    let fake = fake_account::start().await;
    let relay = start_relay(&fake, Limits::default()).await;
    let cfg = agent_config(&fake, relay, |_| {});
    let a = linked_agent(&fake, cfg.clone(), "relinked").await;
    online(&a.account).await;

    // Another computer's link in place of this one's, between two polls.
    let other_dir = tempdir("relinked-other");
    let linker = Account::new(cfg, other_dir);
    let other = link::link(&linker, &fake.pairing_code(OWNER), "pc2")
        .await
        .unwrap();
    state::save(&a.dir, &other).await.unwrap();

    let new = Visitor::new(&other.address, relay);
    assert_eq!(new.status_once_connected("/api/health", None).await, 200);
    let old = Visitor::new(&a.st.address, relay);
    let end = Instant::now() + DEADLINE;
    while old.get("/api/health", None).await.status() != 503 {
        assert!(Instant::now() < end, "the old address is still served");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    a.bound.stop().await;
}

#[tokio::test]
async fn the_relay_facing_router_ends_event_streams_when_the_agent_stops() {
    let fake = fake_account::start().await;
    let dir = tempdir("router-stop");
    let cfg = fake.config(RELAY);
    let account = Account::new(cfg.clone(), dir.clone());
    let st = link::link(&account, &fake.pairing_code(OWNER), "pc")
        .await
        .unwrap();
    let host = serve(serve_cfg(dir, None)).await.unwrap();
    let (stop, rx) = tokio::sync::watch::channel(false);

    // Served on a plain listener, with the stop receiver the supervisor hands it.
    let app = tunnel::router(Arc::clone(&host.ctx), Arc::clone(&account), &st, rx);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let sid = account.sessions.mint("s1", 100);
    let v = Visitor::new("localhost", addr);
    let mut notify = v
        .get("/api/notify", Some(&format!("__Host-cdash_sid={sid}")))
        .await;
    assert_eq!(notify.status(), 200);

    let ended = tokio::spawn(async move { while let Ok(Some(_)) = notify.chunk().await {} });
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(!ended.is_finished(), "the stream is open until the stop");
    stop.send(true).unwrap();
    tokio::time::timeout(SOON, ended)
        .await
        .expect("the stream ends on the stop")
        .unwrap();
    host.stop().await;
}
