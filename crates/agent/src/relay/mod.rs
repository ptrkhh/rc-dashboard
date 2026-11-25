//! Turns the relay on and off: at most one reconnecting tunnel loop, and the
//! status `GET /api/relay` reports.

pub mod state;
pub mod tunnel;

use crate::auth::boot::PasswordPolicy;
use crate::auth::login::PasswordState;
use crate::auth::password::{hash_password, parse_hash, ScryptHash};
use crate::auth::session::RELAY_SESSION_TTL;
use crate::collect::ctx::Ctx;
use axum::Router;
use serde::{Deserialize, Serialize};
use std::sync::{Arc, MutexGuard};
use std::time::{Duration, Instant};
use tokio::sync::watch;
use tunnel::{dial, fired, DialError, Tunnel};

const MIN_BACKOFF: Duration = Duration::from_secs(1);
const MAX_BACKOFF: Duration = Duration::from_secs(60);
/// A tunnel that stayed up this long resets the backoff.
const STABLE: Duration = Duration::from_secs(60);
const UNREADABLE: &str = "relay state unreadable";

#[derive(Default)]
pub struct Relay {
    /// The running loop. Held by `apply` for a whole change and by every
    /// redial, so a loop `apply` replaces never dials again.
    run: tokio::sync::Mutex<Option<Live>>,
    status: std::sync::Mutex<Status>,
}

struct Live {
    /// `true`, or dropped, ends the loop and cuts its tunnel.
    stop: watch::Sender<bool>,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct Status {
    pub on: bool,
    pub name: Option<String>,
    pub url: Option<String>,
    pub connected: bool,
    pub error: Option<String>,
    /// Which loop may still report; see `Relay::reset`.
    #[serde(skip)]
    gen: u64,
}

/// `POST /api/relay`.
#[derive(Deserialize)]
pub struct Change {
    pub on: bool,
    pub name: Option<String>,
    pub password: Option<String>,
}

#[derive(Debug)]
pub enum ApplyError {
    /// 409.
    Taken,
    /// 502: network, TLS, any other answer, or the 10 s timeout.
    Unreachable,
    /// 400: `invalid name`, or `hash_password`'s message.
    BadRequest(String),
    /// 500: `cdash-relay.json` could not be read or written.
    State(String),
}

impl From<std::io::Error> for ApplyError {
    fn from(e: std::io::Error) -> Self {
        Self::State(e.to_string())
    }
}

impl Relay {
    pub fn status(&self) -> Status {
        self.lock().clone()
    }

    fn lock(&self) -> MutexGuard<'_, Status> {
        self.status.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Replaces the status and returns the generation its new owner reports
    /// under; a superseded loop's later reports are dropped.
    fn reset(&self, new: Status) -> u64 {
        let mut s = self.lock();
        let gen = s.gen + 1;
        *s = Status { gen, ..new };
        gen
    }

    fn report(&self, gen: u64, f: impl FnOnce(&mut Status)) {
        let mut s = self.lock();
        if s.gen == gen {
            f(&mut s);
        }
    }
}

fn next_backoff(d: Duration) -> Duration {
    (d * 2).min(MAX_BACKOFF)
}

/// 4 pending logins, not 1024: nothing in front of the relay limits volume per host.
fn password_state(hash: ScryptHash) -> PasswordState {
    PasswordState::new(PasswordPolicy { hash, secure_cookie: true, ttl: RELAY_SESSION_TTL }, 4)
}

/// `true` sent, or the sender gone.
fn stopped(rx: &watch::Receiver<bool>) -> bool {
    *rx.borrow() || rx.has_changed().is_err()
}

/// Signal only, never awaited: the old loop may be waiting on `run`, which the
/// caller holds.
fn stop(live: Option<Live>) {
    if let Some(l) = live {
        let _ = l.stop.send(true);
    }
}

/// Starts the saved tunnel, if on. Never waits on the relay: the loop dials.
pub async fn boot(ctx: Arc<Ctx>, server_stop: watch::Receiver<bool>) {
    let unreadable = |e: String| {
        ctx.host.log.push(format!("relay off: {e}"));
        ctx.relay.reset(Status { error: Some(UNREADABLE.into()), ..Default::default() });
    };
    let f = match state::load(&ctx.claude_dir).await {
        Ok(Some(f)) => f,
        Ok(None) => return,
        Err(e) => return unreadable(e.to_string()),
    };
    match (f.on, f.name, f.password_hash.as_deref().map(parse_hash)) {
        (true, Some(name), Some(Ok(hash))) => {
            let mut run = ctx.relay.run.lock().await;
            *run = Some(start(&ctx, name, f.secret, password_state(hash), None, server_stop));
        }
        // `apply` never saves `on` without both.
        (true, ..) => unreadable("on without a name or a password hash".into()),
        (false, name, _) => {
            ctx.relay.reset(Status { name, ..Default::default() });
        }
    }
}

/// Turns the relay on, off, or over to a new name or password. Holds `run`
/// throughout, so changes and redials happen one at a time.
pub async fn apply(ctx: &Arc<Ctx>, req: Change, server_stop: watch::Receiver<bool>) -> Result<(), ApplyError> {
    let mut run = ctx.relay.run.lock().await;
    let mut f = state::ensure(&ctx.claude_dir).await?;
    if !req.on {
        f.on = false;
        state::save(&ctx.claude_dir, &f).await?;
        ctx.relay.reset(Status { name: f.name, ..Default::default() });
        stop(run.take());
        return Ok(());
    }
    let name = req.name.or(f.name).map(|n| n.to_ascii_lowercase()).filter(|n| cdash_relay_proto::valid_name(n));
    let name = name.ok_or_else(|| ApplyError::BadRequest("invalid name".into()))?;
    let hash = match (req.password, f.password_hash) {
        (None, Some(saved)) => saved,
        // With none saved, a missing password gets `hash_password`'s own message.
        (password, _) => tokio::task::spawn_blocking(move || hash_password(&password.unwrap_or_default()))
            .await
            .map_err(|e| ApplyError::State(e.to_string()))?
            .map_err(ApplyError::BadRequest)?,
    };
    let parsed = parse_hash(&hash).map_err(ApplyError::State)?;
    // Before anything is saved or stopped: on an error the old tunnel, name
    // and password stay live.
    let tunnel = dial(&ctx.relay_url, &name, &f.secret).await.map_err(|e| match e {
        DialError::Taken => ApplyError::Taken,
        DialError::BadRequest => ApplyError::BadRequest("invalid name".into()),
        DialError::Unreachable(e) => {
            ctx.host.log.push(format!("relay: {e}"));
            ApplyError::Unreachable
        }
    })?;
    let f = state::RelayFile { on: true, name: Some(name.clone()), secret: f.secret, password_hash: Some(hash) };
    state::save(&ctx.claude_dir, &f).await?;
    let old = run.replace(start(ctx, name, f.secret, password_state(parsed), Some(tunnel), server_stop));
    stop(old);
    Ok(())
}

/// Spawns the loop for `name`, serving `tunnel` first when one is already open.
fn start(
    ctx: &Arc<Ctx>,
    name: String,
    secret: String,
    pw: PasswordState,
    tunnel: Option<Tunnel>,
    server_stop: watch::Receiver<bool>,
) -> Live {
    let url = state::public_url(&ctx.relay_url, &name);
    let status = Status { on: true, name: Some(name.clone()), url, connected: tunnel.is_some(), ..Default::default() };
    let gen = ctx.relay.reset(status);
    let (stop, stop_rx) = watch::channel(false);
    let app = crate::http::serve::relay_app(Arc::clone(ctx), pw, server_stop.clone());
    let l = Loop { ctx: Arc::clone(ctx), gen, name, secret, app, stop: stop_rx, server_stop };
    tokio::spawn(l.run(tunnel));
    Live { stop }
}

struct Loop {
    ctx: Arc<Ctx>,
    gen: u64,
    name: String,
    secret: String,
    app: Router,
    stop: watch::Receiver<bool>,
    server_stop: watch::Receiver<bool>,
}

impl Loop {
    /// dial → serve → closed → backoff → dial, until stopped or the relay
    /// refuses the name.
    async fn run(self, mut tunnel: Option<Tunnel>) {
        let mut backoff = MIN_BACKOFF;
        loop {
            let t = match tunnel.take() {
                Some(t) => t,
                None => match self.redial().await {
                    None => return,
                    Some(Ok(t)) => t,
                    Some(Err(DialError::Taken)) => return self.refused("name taken"),
                    Some(Err(DialError::BadRequest)) => return self.refused("invalid name"),
                    Some(Err(DialError::Unreachable(e))) => {
                        self.ctx.host.log.push(format!("relay: {e}"));
                        if !self.pause(&mut backoff).await {
                            return;
                        }
                        continue;
                    }
                },
            };
            self.report(|s| {
                s.connected = true;
                s.error = None;
            });
            let up = Instant::now();
            let running = t.serve(self.app.clone(), self.server_stop.clone());
            tokio::select! {
                _ = running.closed => {}
                // Returning drops `running.stop`, which cuts the tunnel.
                _ = fired(self.stop.clone()) => return,
            }
            self.report(|s| s.connected = false);
            if up.elapsed() >= STABLE {
                backoff = MIN_BACKOFF;
            }
            if !self.pause(&mut backoff).await {
                return;
            }
        }
    }

    /// Under `run`'s lock. A loop that `apply` replaces waits here until
    /// `apply` is done, then sees its stop and never dials: a same-name redial
    /// would have the relay swap this loop's app, old password and all, back in.
    async fn redial(&self) -> Option<Result<Tunnel, DialError>> {
        let _run = self.ctx.relay.run.lock().await;
        if stopped(&self.stop) || stopped(&self.server_stop) {
            return None;
        }
        Some(dial(&self.ctx.relay_url, &self.name, &self.secret).await)
    }

    /// Sleeps out the backoff and doubles it; `false` if stopped meanwhile.
    async fn pause(&self, backoff: &mut Duration) -> bool {
        let d = std::mem::replace(backoff, next_backoff(*backoff));
        tokio::select! {
            _ = tokio::time::sleep(d) => true,
            _ = fired(self.stop.clone()) => false,
            _ = fired(self.server_stop.clone()) => false,
        }
    }

    /// Retrying cannot help until the user picks another name.
    fn refused(&self, error: &str) {
        self.ctx.host.log.push(format!("relay: {error}"));
        self.report(|s| {
            s.connected = false;
            s.error = Some(error.into());
        });
    }

    fn report(&self, f: impl FnOnce(&mut Status)) {
        self.ctx.relay.report(self.gen, f);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::password::{hash_password, parse_hash, verify_password};
    use crate::http::serve::{serve, tests::cfg_for, Bound};
    use serde_json::{json, Value};
    use state::{public_url, RelayFile};
    use std::future::Future;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};
    use tokio::io::AsyncWriteExt;
    use std::sync::Arc;
    use std::time::{Duration, Instant};
    use tunnel::tests::{connect_url, relay, secret};
    use tunnel::{dial, DialError};

    const PW1: &str = "first good password";
    const PW2: &str = "second good password";

    fn tempdir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cdash-relayctl-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("sessions")).unwrap();
        dir
    }

    /// An agent (local auth `none`) whose tunnel endpoint is `url`.
    async fn agent(dir: PathBuf, url: &str) -> Bound {
        let mut cfg = cfg_for(dir);
        cfg.relay_url = url.to_string();
        serve(cfg).await.unwrap()
    }

    fn on(name: &str, password: &str) -> Value {
        json!({ "on": true, "name": name, "password": password })
    }

    async fn post(b: &Bound, body: Value) -> (u16, Value) {
        let res = reqwest::Client::new().post(format!("http://{}/api/relay", b.addr)).json(&body).send().await.unwrap();
        (res.status().as_u16(), res.json().await.unwrap_or(Value::Null))
    }

    async fn status(b: &Bound) -> Value {
        reqwest::get(format!("http://{}/api/relay", b.addr)).await.unwrap().json().await.unwrap()
    }

    async fn saved(b: &Bound) -> RelayFile {
        state::load(&b.ctx.claude_dir).await.unwrap().expect("the secret is on disk")
    }

    /// A browser for which `pat` and `pat2` under `relay.test` resolve to the relay.
    fn browser(r: &cdash_relay::Bound) -> reqwest::Client {
        let c = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none());
        c.resolve("pat.relay.test", r.addr).resolve("pat2.relay.test", r.addr).build().unwrap()
    }

    fn at(r: &cdash_relay::Bound, name: &str, path: &str) -> String {
        format!("http://{name}.relay.test:{}{path}", r.addr.port())
    }

    /// Logs in at `name` through the relay: the status, and the cookie on success.
    async fn login(c: &reqwest::Client, r: &cdash_relay::Bound, name: &str, pw: &str) -> (u16, Option<String>) {
        let res = c.post(at(r, name, "/api/login")).json(&json!({ "password": pw })).send().await.unwrap();
        let cookie = res.headers().get("set-cookie").map(|v| v.to_str().unwrap().split(';').next().unwrap().to_string());
        (res.status().as_u16(), cookie)
    }

    async fn sessions(c: &reqwest::Client, r: &cdash_relay::Bound, name: &str, cookie: &str) -> u16 {
        c.get(at(r, name, "/api/sessions")).header("cookie", cookie).send().await.unwrap().status().as_u16()
    }

    /// Polls every 100 ms for up to 3 s: for what the relay learns after the
    /// agent's answer (a new tunnel registered, an old one gone).
    async fn until<F: Future<Output = bool>>(mut f: impl FnMut() -> F) -> bool {
        for _ in 0..30 {
            if f().await {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        false
    }

    /// A TCP forwarder in front of the relay. Counts the agent's dials. A dial
    /// made while `hold` is set is never answered, so it times out; one made
    /// while `slow` is set gets the relay's answer 500 ms late.
    struct Gate {
        url: String,
        dials: Arc<AtomicUsize>,
        hold: Arc<AtomicBool>,
        slow: Arc<AtomicBool>,
    }

    async fn gate(r: &cdash_relay::Bound) -> Gate {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}{}", l.local_addr().unwrap(), cdash_relay_proto::CONNECT_PATH);
        let g = Gate { url, dials: Arc::default(), hold: Arc::default(), slow: Arc::default() };
        let (d, h, sl, to) = (Arc::clone(&g.dials), Arc::clone(&g.hold), Arc::clone(&g.slow), r.addr);
        tokio::spawn(async move {
            while let Ok((s, _)) = l.accept().await {
                d.fetch_add(1, SeqCst);
                let (held, slow) = (h.load(SeqCst), sl.load(SeqCst));
                tokio::spawn(async move {
                    if held {
                        std::future::pending::<()>().await; // `s` stays open, unanswered
                    }
                    let (mut ar, mut aw) = s.into_split();
                    let (mut ur, mut uw) = tokio::net::TcpStream::connect(to).await.unwrap().into_split();
                    tokio::spawn(async move {
                        let _ = tokio::io::copy(&mut ar, &mut uw).await;
                        let _ = uw.shutdown().await;
                    });
                    if slow {
                        tokio::time::sleep(Duration::from_millis(500)).await;
                    }
                    let _ = tokio::io::copy(&mut ur, &mut aw).await;
                });
            }
        });
        g
    }

    #[tokio::test]
    async fn on_needs_a_valid_name_a_password_and_a_reachable_relay() {
        // cfg_for's relay URL is a closed port.
        let b = serve(cfg_for(tempdir("refused"))).await.unwrap();
        let short = hash_password("elevenchars").unwrap_err();
        for (body, want) in [
            (json!({ "on": true, "password": PW1 }), "invalid name"),
            (json!({ "on": true, "name": "pat" }), short.as_str()),
            (on("pat--x", PW1), "invalid name"),
            (on("relay", PW1), "invalid name"),
            (on("pat", "elevenchars"), short.as_str()),
        ] {
            assert_eq!(post(&b, body.clone()).await, (400, json!({ "error": want })), "{body}");
        }
        let t = Instant::now();
        assert_eq!(post(&b, on("Pat", PW1)).await, (502, json!({ "error": "relay unreachable" })));
        assert!(t.elapsed() < Duration::from_secs(11));
        let f = saved(&b).await;
        assert_eq!((f.on, f.name, f.password_hash), (false, None, None), "nothing persisted but the secret");
        let s = status(&b).await;
        assert_eq!((&s["on"], &s["connected"]), (&json!(false), &json!(false)));
        assert_eq!(s["name"], json!(state::suggest_name()), "no saved name: the host's own is suggested");
    }

    #[tokio::test]
    async fn on_then_a_password_change_and_one_that_times_out() {
        let r = relay("ctl-pw").await;
        let g = gate(&r).await;
        let b = agent(tempdir("ctl-pw"), &g.url).await;
        assert_eq!(post(&b, on("pat", PW1)).await, (200, json!({ "ok": true })));
        let url = public_url(&g.url, "pat");
        assert_eq!(status(&b).await, json!({ "on": true, "name": "pat", "url": url, "connected": true, "error": null }));
        let (c, r) = (&browser(&r), &r);
        let (st, old) = login(c, r, "pat", PW1).await;
        assert_eq!(st, 200);
        let old = old.unwrap();

        assert_eq!(post(&b, on("pat", PW2)).await.0, 200);
        assert!(until(|| async move { login(c, r, "pat", PW2).await.0 == 200 }).await, "the new password logs in");
        assert_eq!(sessions(c, r, "pat", &old).await, 401, "a password change drops every relay session");
        assert_eq!(login(c, r, "pat", PW1).await.0, 401);
        let new = login(c, r, "pat", PW2).await.1.unwrap();

        // The next dial hangs. After 10 s the change fails and everything it
        // would have replaced is still live.
        let before = saved(&b).await;
        g.hold.store(true, SeqCst);
        let t = Instant::now();
        assert_eq!(post(&b, on("pat", "a third good password")).await, (502, json!({ "error": "relay unreachable" })));
        assert!(t.elapsed() < Duration::from_secs(11));
        assert_eq!(saved(&b).await, before, "nothing persisted");
        assert_eq!(status(&b).await["connected"], true);
        assert_eq!(sessions(c, r, "pat", &new).await, 200, "the old tunnel and its sessions");
        assert_eq!(login(c, r, "pat", PW2).await.0, 200, "the old password");
    }

    #[tokio::test]
    async fn a_same_name_change_never_flips_back() {
        let r = relay("ctl-flip").await;
        let g = gate(&r).await;
        let b = agent(tempdir("ctl-flip"), &g.url).await;
        assert_eq!(post(&b, on("pat", PW1)).await.0, 200);
        assert_eq!(post(&b, on("pat", PW2)).await.0, 200);
        let (c, r) = (&browser(&r), &r);
        assert!(until(|| async move { login(c, r, "pat", PW2).await.0 == 200 }).await);
        // The relay dropped the old loop's tunnel; a redial would swap the old
        // app, and with it the old password, back in.
        for _ in 0..15 {
            assert_ne!(login(c, r, "pat", PW1).await.0, 200, "the old password came back");
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        assert_eq!(login(c, r, "pat", PW2).await.0, 200);
        assert_eq!(g.dials.load(SeqCst), 2, "one dial per change and no redial");
    }

    #[tokio::test]
    async fn a_loop_superseded_while_it_waits_to_redial_never_dials() {
        // The race `apply` closes: the relay drops the old tunnel when the new
        // one lands, and the old loop's redial must not beat `apply`'s stop.
        let r = relay("ctl-race").await;
        let g = gate(&r).await;
        let b = agent(tempdir("ctl-race"), &g.url).await;
        assert_eq!(post(&b, on("pat", PW1)).await.0, 200);
        let run = b.ctx.relay.run.lock().await; // as `apply` holds it through a change
        let _same_name = dial(&connect_url(&r), "pat", &saved(&b).await.secret).await.unwrap();
        tokio::time::sleep(Duration::from_millis(1500)).await; // past the loop's 1 s backoff
        let _ = run.as_ref().unwrap().stop.send(true); // what `apply` does to the loop it replaces
        drop(run);
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert_eq!(g.dials.load(SeqCst), 1, "the superseded loop never dialed");
    }

    #[tokio::test]
    async fn a_dropped_tunnel_redials() {
        let r = relay("ctl-redial").await;
        let g = gate(&r).await;
        let b = agent(tempdir("ctl-redial"), &g.url).await;
        assert_eq!(post(&b, on("pat", PW1)).await.0, 200);
        let _same_name = dial(&connect_url(&r), "pat", &saved(&b).await.secret).await.unwrap();
        tokio::time::sleep(Duration::from_millis(2500)).await;
        assert_eq!(g.dials.load(SeqCst), 2, "one redial after the 1 s backoff");
        assert_eq!(status(&b).await["connected"], true);
        assert_eq!(login(&browser(&r), &r, "pat", PW1).await.0, 200);
    }

    #[tokio::test]
    async fn a_taken_name_is_409_and_leaves_everything_as_it_was() {
        let r = relay("ctl-taken").await;
        let _theirs = dial(&connect_url(&r), "pat", &secret(9)).await.unwrap();
        let b = agent(tempdir("ctl-taken"), &connect_url(&r)).await;
        assert_eq!(post(&b, on("pat", PW1)).await, (409, json!({ "error": "name taken" })));
        let f = saved(&b).await;
        assert_eq!((f.on, f.name, f.password_hash), (false, None, None), "nothing persisted but the secret");

        // The same during a change: the old name, password and tunnel stay.
        assert_eq!(post(&b, on("pat2", PW1)).await.0, 200);
        let before = saved(&b).await;
        assert_eq!(post(&b, on("pat", PW2)).await, (409, json!({ "error": "name taken" })));
        assert_eq!(saved(&b).await, before);
        let s = status(&b).await;
        assert_eq!((&s["name"], &s["connected"], &s["error"]), (&json!("pat2"), &json!(true), &Value::Null));
        assert_eq!(login(&browser(&r), &r, "pat2", PW1).await.0, 200);
    }

    #[tokio::test]
    async fn a_name_change_moves_the_host_and_keeps_the_old_name() {
        let r = relay("ctl-name").await;
        let b = agent(tempdir("ctl-name"), &connect_url(&r)).await;
        assert_eq!(post(&b, on("pat", PW1)).await.0, 200);
        assert_eq!(post(&b, json!({ "on": true, "name": "pat2" })).await.0, 200, "the saved password carries over");
        let (c, r) = (&browser(&r), &r);
        let gone = || async move { c.get(at(r, "pat", "/")).send().await.unwrap().status() == 503 };
        assert!(until(gone).await, "the old name goes offline");
        assert_eq!(login(c, r, "pat2", PW1).await.0, 200);
        assert_eq!(status(&b).await["name"], "pat2");
        assert_eq!(dial(&connect_url(r), "pat", &secret(9)).await.err(), Some(DialError::Taken), "pat is still this host's");
    }

    #[tokio::test]
    async fn off_cuts_the_tunnel_and_every_relay_connection_at_once() {
        let r = relay("ctl-off").await;
        let b = agent(tempdir("ctl-off"), &connect_url(&r)).await;
        assert_eq!(post(&b, on("pat", PW1)).await.0, 200);
        let (c, r) = (&browser(&r), &r);
        let cookie = login(c, r, "pat", PW1).await.1.unwrap();
        let mut res = c.get(at(r, "pat", "/api/notify")).header("cookie", &cookie).send().await.unwrap();
        assert_eq!(res.status(), 200);
        let notify = tokio::spawn(async move { while let Ok(Some(_)) = res.chunk().await {} });

        let t = Instant::now();
        assert_eq!(post(&b, json!({ "on": false })).await, (200, json!({ "ok": true })));
        assert!(t.elapsed() < Duration::from_secs(2), "no wait on a drain");
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert!(notify.is_finished(), "the relay-side /api/notify stream ended");
        assert_eq!(sessions(c, r, "pat", &cookie).await, 503);
        assert_eq!(status(&b).await, json!({ "on": false, "name": "pat", "url": null, "connected": false, "error": null }));
        assert!(!saved(&b).await.on);

        // Back on with the saved password: the old relay session went with the tunnel.
        assert_eq!(post(&b, json!({ "on": true })).await.0, 200, "the saved name and password");
        assert!(until(|| async move { login(c, r, "pat", PW1).await.0 == 200 }).await);
        assert_eq!(sessions(c, r, "pat", &cookie).await, 401);
    }

    #[tokio::test]
    async fn a_change_posted_through_its_own_tunnel_still_lands() {
        // Same name: the relay drops the tunnel carrying this very request. The
        // late answer has it do so while the new dial is still waiting.
        let r = relay("ctl-self").await;
        let g = gate(&r).await;
        let b = agent(tempdir("ctl-self"), &g.url).await;
        assert_eq!(post(&b, on("pat", PW1)).await.0, 200);
        let (c, r) = (&browser(&r), &r);
        let cookie = login(c, r, "pat", PW1).await.1.unwrap();
        g.slow.store(true, SeqCst);
        // A dropped connection, a relay-made error or the agent's answer: any will do.
        let _ = c.post(at(r, "pat", "/api/relay")).header("cookie", &cookie).json(&on("pat", PW2)).send().await;
        assert!(until(|| async move { login(c, r, "pat", PW2).await.0 == 200 }).await);
        let hash = saved(&b).await.password_hash.unwrap();
        assert!(verify_password(PW2, &parse_hash(&hash).unwrap()), "the new hash is on disk");
    }

    async fn boot_with(tag: &str, url: &str, name: &str, byte: u8) -> Bound {
        let dir = tempdir(tag);
        let f = RelayFile { on: true, name: Some(name.into()), secret: secret(byte), password_hash: Some(hash_password(PW1).unwrap()) };
        state::save(&dir, &f).await.unwrap();
        agent(dir, url).await
    }

    #[tokio::test]
    async fn boot_brings_a_saved_tunnel_up_without_a_request() {
        let r = relay("ctl-boot").await;
        let b = boot_with("ctl-boot", &connect_url(&r), "pat", 1).await;
        let b = &b;
        assert!(until(|| async move { status(b).await["connected"] == true }).await);
        assert_eq!(login(&browser(&r), &r, "pat", PW1).await.0, 200);
    }

    #[tokio::test]
    async fn a_409_at_boot_is_reported_and_never_retried() {
        let r = relay("ctl-boot-taken").await;
        let _theirs = dial(&connect_url(&r), "pat", &secret(9)).await.unwrap();
        let g = gate(&r).await;
        let b = boot_with("ctl-boot-taken", &g.url, "pat", 1).await;
        let b = &b;
        assert!(until(|| async move { status(b).await["error"] == "name taken" }).await);
        let s = status(b).await;
        assert_eq!((&s["on"], &s["connected"]), (&json!(true), &json!(false)));
        tokio::time::sleep(Duration::from_secs(3)).await;
        assert_eq!(g.dials.load(SeqCst), 1, "a 409 ends the loop");
    }

    #[tokio::test]
    async fn an_unreadable_state_file_is_reported_at_boot() {
        let dir = tempdir("ctl-corrupt");
        std::fs::write(dir.join("cdash-relay.json"), b"{not json").unwrap();
        let b = serve(cfg_for(dir)).await.unwrap();
        assert_eq!(status(&b).await["error"], "relay state unreadable");
    }

    #[tokio::test]
    async fn logout_through_the_relay_revokes_the_relay_session() {
        // Local auth is `none`: `ctx.password` is unset, the relay's must be used.
        let r = relay("ctl-logout").await;
        let b = agent(tempdir("ctl-logout"), &connect_url(&r)).await;
        assert_eq!(post(&b, on("pat", PW1)).await.0, 200);
        let (c, r) = (&browser(&r), &r);
        let cookie = login(c, r, "pat", PW1).await.1.unwrap();
        let res = c.post(at(r, "pat", "/api/logout")).header("cookie", &cookie).json(&json!({})).send().await.unwrap();
        assert_eq!(res.status(), 200);
        assert_eq!(sessions(c, r, "pat", &cookie).await, 401);
    }

    #[tokio::test]
    async fn end_to_end_through_the_relay() {
        use crate::chat::notify::{Note, NoteKind};
        let r = relay("ctl-e2e").await;
        let b = agent(tempdir("ctl-e2e"), &connect_url(&r)).await;
        assert_eq!(post(&b, on("pat", PW1)).await, (200, json!({ "ok": true })));
        assert_eq!(status(&b).await["connected"], true);
        let (c, r) = (&browser(&r), &r);

        let res = c.get(at(r, "pat", "/login")).send().await.unwrap();
        assert_eq!(res.status(), 200);
        assert_eq!(res.text().await.unwrap(), crate::auth::login::LOGIN_HTML);
        let (st, cookie) = login(c, r, "pat", PW1).await;
        assert_eq!(st, 200);
        let cookie = cookie.expect("a session cookie");
        assert_eq!(sessions(c, r, "pat", &cookie).await, 200);
        assert_eq!(c.get(at(r, "pat", "/api/sessions")).send().await.unwrap().status(), 401, "no cookie");

        // The keep-alive is 25 s off, so a note is the first byte. `get_notify`
        // subscribes before it answers: once the headers are here, the note is seen.
        let mut res = c.get(at(r, "pat", "/api/notify")).header("cookie", &cookie).send().await.unwrap();
        assert_eq!(res.status(), 200);
        b.ctx.notes.send(Note { session: "cdash-a".into(), project: "proj".into(), kind: NoteKind::Done, at: 1 }).unwrap();
        let first = tokio::time::timeout(Duration::from_secs(5), res.chunk()).await.expect("the note within 5 s");
        assert!(!first.unwrap().unwrap().is_empty());

        let res = c.post(at(r, "pat", "/api/logout")).header("cookie", &cookie).json(&json!({})).send().await.unwrap();
        assert_eq!(res.status(), 200);
        assert_eq!(sessions(c, r, "pat", &cookie).await, 401);
    }
}
