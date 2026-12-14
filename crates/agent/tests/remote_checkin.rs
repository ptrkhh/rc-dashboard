//! The agent's check-in with the account service and the supervisor that runs
//! it: one per state directory, picking up a link made by the CLI, and never
//! changing anything on an answer that is not definite. Everything runs in
//! this process against a fake of the account service, with short timings and
//! bounded waits for the status it expects.
#[path = "common/fake_account.rs"]
mod fake_account;
#[path = "common/tcp_proxy.rs"]
mod tcp_proxy;

use cdash_agent::account::checkin::{check_in_once, CheckOutcome};
use cdash_agent::account::config::AccountConfig;
use cdash_agent::account::service::ServiceError;
use cdash_agent::account::state::{self, LinkState};
use cdash_agent::account::{link, spawn, Account, RemoteStatus};
use cdash_agent::auth::config::{AuthConfig, GuardKind};
use cdash_agent::http::serve::{serve, Bound, Config};
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

const RELAY: &str = "relay.test";
const OWNER: &str = "owner@example.test";
/// Waits for something that should happen at once end here, not after a schedule.
const DEADLINE: Duration = Duration::from_secs(10);

fn tempdir(tag: &str) -> PathBuf {
    // One per call: the tests run side by side and each links its own computer.
    static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let n = N.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let dir = std::env::temp_dir().join(format!("cdash-checkin-{tag}-{}-{n}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("sessions")).unwrap();
    std::fs::write(dir.join("history.jsonl"), "").unwrap();
    dir
}

/// The fake's config with a poll and a check-in interval fit for a test. The relay it
/// dials never answers, so a linked agent stays `Connecting` and these tests are about
/// the supervisor alone; `remote_tunnel.rs` has the real relay.
fn config(fake: &fake_account::FakeAccount, poll_ms: u64, check_in: Duration) -> AccountConfig {
    static HOLE: std::sync::OnceLock<std::net::SocketAddr> = std::sync::OnceLock::new();
    let hole = HOLE.get_or_init(|| tcp_proxy::black_hole().0);
    let mut cfg = fake.config(RELAY);
    cfg.relay_url = format!("ws://{hole}/tunnel/1");
    cfg.timing.poll = Duration::from_millis(poll_ms);
    cfg.timing.check_in = check_in;
    cfg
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

struct H {
    fake: fake_account::FakeAccount,
    dir: PathBuf,
    account: Arc<Account>,
    /// What `link` saved: the computer's state on disk.
    st: LinkState,
    /// Gives `spawn` its `Ctx`.
    bound: Bound,
}

/// A computer linked through the fake, with its own state directory.
async fn setup(tag: &str, poll_ms: u64, check_in: Duration) -> H {
    let dir = tempdir(tag);
    let fake = fake_account::start().await;
    let account = Account::new(config(&fake, poll_ms, check_in), dir.clone());
    let st = link::link(&account, &fake.pairing_code(OWNER), "pc")
        .await
        .unwrap();
    let bound = serve(serve_cfg(dir.clone(), None)).await.unwrap();
    H {
        fake,
        dir,
        account,
        st,
        bound,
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

/// Wait for `cond`, polling every few milliseconds, up to the deadline.
async fn eventually(what: &str, cond: impl Fn() -> bool) {
    let end = tokio::time::Instant::now() + DEADLINE;
    while !cond() {
        assert!(tokio::time::Instant::now() < end, "never happened: {what}");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

fn stop_pair() -> (
    tokio::sync::watch::Sender<bool>,
    tokio::sync::watch::Receiver<bool>,
) {
    tokio::sync::watch::channel(false)
}

/// Whether the lock file can be taken now, as a second agent would try.
fn lock_is_free(dir: &Path) -> bool {
    let f = std::fs::File::open(state::lock_path(dir)).unwrap();
    rustix::fs::flock(&f, rustix::fs::FlockOperation::NonBlockingLockExclusive).is_ok()
}

#[tokio::test]
async fn check_in_drops_sessions_from_ended_signins_and_before_valid_from() {
    let h = setup("drop", 50, Duration::from_secs(300)).await;
    let a = &h.account;
    let a_sid = a.sessions.mint("a", 100);
    let b_sid = a.sessions.mint("b", 200);
    let c_sid = a.sessions.mint("c", 300);
    let d_sid = a.sessions.mint("d", 250); // same second as "sign out everywhere"
    h.fake.end_signin("a");
    h.fake.set_valid_from(250);
    let out = check_in_once(a, &h.st).await.unwrap();
    assert!(matches!(out, CheckOutcome::Kept { dropped: 3 }));
    assert!(
        !a.sessions.is_valid(&a_sid)
            && !a.sessions.is_valid(&b_sid)
            && !a.sessions.is_valid(&d_sid)
    );
    assert!(a.sessions.is_valid(&c_sid));
    // Nothing more to drop the second time round.
    let again = check_in_once(a, &h.st).await.unwrap();
    assert!(matches!(again, CheckOutcome::Kept { dropped: 0 }));
}

#[tokio::test]
async fn a_network_error_at_check_in_changes_nothing() {
    let h = setup("down", 50, Duration::from_secs(300)).await;
    let a = &h.account;
    let sid = a.sessions.mint("a", 100);
    h.fake.end_signin("a");
    h.fake.set_valid_from(500);
    h.fake.set_down(true);
    let before = h.fake.calls();
    let out = check_in_once(a, &h.st).await;
    assert!(matches!(out, Err(ServiceError::Unreachable(_))), "{out:?}");
    assert_eq!(h.fake.calls(), before + 1, "it did ask");
    assert!(a.sessions.is_valid(&sid), "the session stands");
    let saved = state::load(&h.dir).unwrap().unwrap();
    assert_eq!(saved.host_secret, h.st.host_secret);
    // Back up: the same question now ends it, so the session was only spared by the outage.
    h.fake.set_down(false);
    assert!(matches!(
        check_in_once(a, &h.st).await.unwrap(),
        CheckOutcome::Kept { dropped: 1 }
    ));
}

#[tokio::test]
async fn a_linked_answer_without_its_times_is_not_an_answer() {
    let h = setup("malformed", 50, Duration::from_secs(300)).await;
    let a = &h.account;
    let sid = a.sessions.mint("a", 100);
    // Read as "valid from 0" this would keep every session open; it must be refused instead.
    for answer in [
        json!({"linked": true, "name": "pc", "ended": []}),
        json!({"linked": true, "name": "pc", "sessions_valid_from": null, "ended": []}),
        json!({"linked": true, "name": "pc", "sessions_valid_from": 5}),
        json!({"linked": true}),
        json!({"linked": "yes", "sessions_valid_from": 5, "ended": []}),
    ] {
        h.fake.set_check_in_answer(Some(answer.clone()));
        let out = check_in_once(a, &h.st).await;
        assert!(
            matches!(out, Err(ServiceError::Unreachable(_))),
            "{answer}: {out:?}"
        );
        assert!(a.sessions.is_valid(&sid));
    }
    assert!(state::load(&h.dir).unwrap().is_some());

    // Not linked needs neither, and is how the service says the computer was removed.
    h.fake.set_check_in_answer(Some(json!({"linked": false})));
    assert!(matches!(
        check_in_once(a, &h.st).await.unwrap(),
        CheckOutcome::Removed
    ));
    // A whole linked answer is read.
    h.fake.set_check_in_answer(Some(
        json!({"linked": true, "name": "pc", "sessions_valid_from": 100, "ended": []}),
    ));
    assert!(matches!(
        check_in_once(a, &h.st).await.unwrap(),
        CheckOutcome::Kept { dropped: 1 }
    ));
}

#[tokio::test]
async fn a_check_in_that_finds_the_computer_removed_only_reports_it() {
    let h = setup("removed-report", 20, Duration::from_secs(300)).await;
    let sid = h.account.sessions.mint("a", 100);
    h.fake.remove(&h.st.computer_id);
    assert!(matches!(
        check_in_once(&h.account, &h.st).await.unwrap(),
        CheckOutcome::Removed
    ));
    // Acting on it is the supervisor's.
    assert!(state::load(&h.dir).unwrap().is_some());
    assert!(h.account.sessions.is_valid(&sid));
}

#[tokio::test]
async fn a_removed_computer_deletes_state_and_ends_sessions() {
    let h = setup("removed", 20, Duration::from_millis(60)).await;
    let (stop, rx) = stop_pair();
    spawn(Arc::clone(&h.account), Arc::clone(&h.bound.ctx), rx);
    until(&h.account, |s| *s == RemoteStatus::Connecting).await;
    let sid = h.account.sessions.mint("a", 100);
    assert!(h.account.sessions.is_valid(&sid));

    // The owner removes it on the page; the next check-in finds out.
    h.fake.remove(&h.st.computer_id);
    until(&h.account, |s| *s == RemoteStatus::NotLinked).await;
    assert!(state::load(&h.dir).unwrap().is_none(), "the state is gone");
    assert!(!state::state_path(&h.dir).exists());
    assert!(!h.account.sessions.is_valid(&sid), "and every session");
    assert!(h.account.sessions.signins().is_empty());
    // It stays that way: the next polls find no state, and the lock is still the agent's.
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(*h.account.status.borrow(), RemoteStatus::NotLinked);
    assert!(!lock_is_free(&h.dir));
    let _ = stop.send(true);
}

#[tokio::test]
async fn a_link_from_the_cli_while_the_agent_runs_is_picked_up() {
    let dir = tempdir("cli");
    let fake = fake_account::start().await;
    let agent = Account::new(config(&fake, 50, Duration::from_secs(300)), dir.clone());
    let bound = serve(serve_cfg(dir.clone(), None)).await.unwrap();
    let (stop, rx) = stop_pair();
    spawn(Arc::clone(&agent), Arc::clone(&bound.ctx), rx);
    assert_eq!(*agent.status.borrow(), RemoteStatus::NotLinked);
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(
        *agent.status.borrow(),
        RemoteStatus::NotLinked,
        "nothing to link yet is not an error"
    );
    assert_eq!(fake.calls(), 0, "and nothing to check in for");

    // `cdash-agent link` is another process with its own Account on the same directory.
    let cli = Account::new(config(&fake, 50, Duration::from_secs(300)), dir.clone());
    link::link(&cli, &fake.pairing_code(OWNER), "pc")
        .await
        .unwrap();
    until(&agent, |s| *s != RemoteStatus::NotLinked).await;
    assert_eq!(*agent.status.borrow(), RemoteStatus::Connecting);
    let _ = stop.send(true);
}

#[tokio::test]
async fn only_one_agent_per_state_directory_runs_the_tunnel() {
    let h = setup("one", 20, Duration::from_secs(300)).await;
    // A second agent in the same directory, with its own Account as another process would have.
    let other = Account::new(config(&h.fake, 20, Duration::from_secs(300)), h.dir.clone());
    let (stop1, rx1) = stop_pair();
    let (stop2, rx2) = stop_pair();
    spawn(Arc::clone(&h.account), Arc::clone(&h.bound.ctx), rx1);
    spawn(Arc::clone(&other), Arc::clone(&h.bound.ctx), rx2);

    let settled = |s: &RemoteStatus| *s != RemoteStatus::NotLinked;
    until(&h.account, settled).await;
    until(&other, settled).await;
    let first = h.account.status.borrow().clone();
    let second = other.status.borrow().clone();
    let (holder, holder_stop, waiter) = if first == RemoteStatus::OtherAgent {
        assert_eq!(second, RemoteStatus::Connecting);
        (&other, stop2, &h.account)
    } else {
        assert_eq!(first, RemoteStatus::Connecting);
        assert_eq!(second, RemoteStatus::OtherAgent);
        (&h.account, stop1, &other)
    };
    // The one without the lock does not take the other's place by waiting.
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(*waiter.status.borrow(), RemoteStatus::OtherAgent);
    assert_eq!(*holder.status.borrow(), RemoteStatus::Connecting);

    // The holder stops; dropping its lock lets the other take over.
    holder_stop.send(true).unwrap();
    until(waiter, |s| *s == RemoteStatus::Connecting).await;
}

#[tokio::test]
async fn a_corrupt_state_file_is_reported_not_deleted() {
    let h = setup("corrupt", 20, Duration::from_secs(300)).await;
    let good = std::fs::read_to_string(state::state_path(&h.dir)).unwrap();
    let junk = "{\"computer_id\": SECRET-JUNK";
    std::fs::write(state::state_path(&h.dir), junk).unwrap();
    let calls = h.fake.calls();
    let (stop, rx) = stop_pair();
    spawn(Arc::clone(&h.account), Arc::clone(&h.bound.ctx), rx);

    let RemoteStatus::Error { reason } =
        until(&h.account, |s| matches!(s, RemoteStatus::Error { .. })).await
    else {
        unreachable!()
    };
    assert!(
        !reason.is_empty() && !reason.contains("SECRET-JUNK"),
        "{reason}"
    );
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(
        std::fs::read_to_string(state::state_path(&h.dir)).unwrap(),
        junk,
        "not deleted, not rewritten"
    );
    assert!(matches!(
        *h.account.status.borrow(),
        RemoteStatus::Error { .. }
    ));
    assert_eq!(h.fake.calls(), calls, "no secret to check in with");

    // Put right, it is picked up.
    std::fs::write(state::state_path(&h.dir), good).unwrap();
    until(&h.account, |s| *s == RemoteStatus::Connecting).await;
    let _ = stop.send(true);
}

#[tokio::test]
async fn the_supervisor_checks_in_on_its_own_and_drops_ended_sessions() {
    let h = setup("cadence", 20, Duration::from_millis(60)).await;
    let (stop, rx) = stop_pair();
    spawn(Arc::clone(&h.account), Arc::clone(&h.bound.ctx), rx);
    until(&h.account, |s| *s == RemoteStatus::Connecting).await;

    let sid = h.account.sessions.mint("s1", 100);
    let kept = h.account.sessions.mint("s2", 100);
    h.fake.end_signin("s1");
    eventually("the ended sign-in's session is dropped", || {
        !h.account.sessions.is_valid(&sid)
    })
    .await;
    assert!(h.account.sessions.is_valid(&kept));
    assert_eq!(*h.account.status.borrow(), RemoteStatus::Connecting);

    // And it goes on asking.
    let seen = h.fake.calls();
    eventually("a further check-in", || h.fake.calls() > seen + 1).await;
    let _ = stop.send(true);
}

#[tokio::test]
async fn check_in_runs_once_per_interval_not_once_per_poll() {
    let h = setup("interval", 10, Duration::from_secs(3600)).await;
    let before = h.fake.calls();
    let (stop, rx) = stop_pair();
    spawn(Arc::clone(&h.account), Arc::clone(&h.bound.ctx), rx);
    eventually("the first check-in", || h.fake.calls() == before + 1).await;
    // Many polls go by; none is a check-in. (A wait for something that must not happen.)
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(h.fake.calls(), before + 1);
    let _ = stop.send(true);
}

#[tokio::test]
async fn an_unreachable_service_changes_nothing_in_the_running_agent() {
    let h = setup("unreachable", 20, Duration::from_millis(60)).await;
    let sid = h.account.sessions.mint("s1", 100);
    h.fake.end_signin("s1");
    h.fake.set_down(true);
    let before = h.fake.calls();
    let (stop, rx) = stop_pair();
    spawn(Arc::clone(&h.account), Arc::clone(&h.bound.ctx), rx);
    eventually("three check-ins that failed", || {
        h.fake.calls() >= before + 3
    })
    .await;
    assert_eq!(*h.account.status.borrow(), RemoteStatus::Connecting);
    assert!(
        h.account.sessions.is_valid(&sid),
        "the sign-out waits for the service"
    );
    assert!(state::load(&h.dir).unwrap().is_some());
    let log = h.bound.ctx.host.log.lines().join("\n");
    assert!(log.contains("check-in"), "the failure is logged");
    assert!(!log.contains(&h.st.host_secret));

    // Back up: the next check-in takes effect.
    h.fake.set_down(false);
    eventually("the session is dropped", || {
        !h.account.sessions.is_valid(&sid)
    })
    .await;
    let _ = stop.send(true);
}

#[tokio::test]
async fn stopping_does_not_wait_for_the_next_poll() {
    // An hour between polls: only the stop signal itself can end the supervisor in time.
    let h = setup("stop-prompt", 3_600_000, Duration::from_secs(3600)).await;
    let (stop, rx) = stop_pair();
    spawn(Arc::clone(&h.account), Arc::clone(&h.bound.ctx), rx);
    until(&h.account, |s| *s == RemoteStatus::Connecting).await;
    assert!(!lock_is_free(&h.dir));
    stop.send(true).unwrap();
    eventually("the lock is freed", || lock_is_free(&h.dir)).await;

    // The sender going away is a stop as well.
    let (stop, rx) = stop_pair();
    spawn(Arc::clone(&h.account), Arc::clone(&h.bound.ctx), rx);
    eventually("the lock is taken again", || !lock_is_free(&h.dir)).await;
    drop(stop);
    eventually("the lock is freed again", || lock_is_free(&h.dir)).await;
}

#[tokio::test]
async fn serve_runs_the_agent_only_when_an_account_is_configured_and_stop_frees_the_lock() {
    // No account in the build: nothing starts, nothing is created.
    let dir = tempdir("serve-off");
    let off = serve(serve_cfg(dir.clone(), None)).await.unwrap();
    assert!(off.ctx.account.get().is_none());
    off.stop().await;
    assert!(!state::lock_path(&dir).exists());

    // With one: `ctx.account` is set and the supervisor is running on it.
    let h = setup("serve-on", 20, Duration::from_secs(300)).await;
    let on = serve(serve_cfg(
        h.dir.clone(),
        Some(config(&h.fake, 20, Duration::from_secs(300))),
    ))
    .await
    .unwrap();
    let account = Arc::clone(on.ctx.account.get().expect("ctx.account is set"));
    until(&account, |s| *s == RemoteStatus::Connecting).await;
    assert!(!lock_is_free(&h.dir), "the running agent holds the lock");
    // `h.account` is no supervisor: it is only the one that linked.
    on.stop().await;
    eventually("the supervisor stops and frees the lock", || {
        lock_is_free(&h.dir)
    })
    .await;
}
