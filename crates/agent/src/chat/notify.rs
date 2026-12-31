//! What the notifier is told: a session finished, failed or wants an answer, or a scheduled run was skipped.

use crate::collect::ctx::Ctx;
use serde_json::json;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use tokio::sync::{broadcast, watch};
use tokio::time::Instant;

/// How long a note of the schedule loop is kept for who could not be told, and how often a push is tried again.
const KEEP: Duration = Duration::from_secs(600);
const AGAIN: Duration = Duration::from_secs(60);

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum NoteKind {
    Done,
    Error,
    Ask,
    Missed,
}

impl NoteKind {
    pub fn as_str(self) -> &'static str {
        match self {
            NoteKind::Done => "done",
            NoteKind::Error => "error",
            NoteKind::Ask => "ask",
            NoteKind::Missed => "missed",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Note {
    pub session: String,
    pub project: String,
    pub kind: NoteKind,
    pub at: u64,
}

impl Note {
    /// Exactly what a push carries: no message text, tool or file names.
    pub fn payload(&self) -> String {
        json!({"s":self.session,"p":self.project,"k":self.kind.as_str(),"t":self.at}).to_string()
    }
}

/// A hub's way to publish notes for its session.
pub struct Sink {
    pub ctx: Arc<Ctx>,
    pub project: String,
}

impl Sink {
    /// A run that failed or asks is kept too, as nobody watched it.
    pub fn note(&self, session: &str, kind: NoteKind) {
        let run = self.ctx.schedules.runs.lock().unwrap_or_else(|e| e.into_inner()).contains_key(session);
        self.tell(session, kind, run && kind != NoteKind::Done);
    }

    /// `note` for the schedule loop, which speaks up as soon as the computer is back on: the network or the app may come a
    /// little later, so the note is kept for them.
    pub fn note_and_keep(&self, session: &str, kind: NoteKind) {
        self.tell(session, kind, true);
    }

    fn tell(&self, session: &str, kind: NoteKind, keep: bool) {
        if self.ctx.focused(session) {
            return;
        }
        let at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_secs());
        let note = Note { session: session.into(), project: self.project.clone(), kind, at };
        // Locked until it is out: a stream that opens now must get it one way only.
        let mut kept = self.ctx.schedules.kept.recent();
        // A device shows one note for each session, so an older one must not come after this.
        kept.retain(|k| k.note.session != session);
        if keep {
            kept.push(KeptNote { note: note.clone(), since: Instant::now() });
        }
        let _ = self.ctx.notes.send(note);
    }
}

struct KeptNote {
    note: Note,
    since: Instant,
}

#[derive(Default)]
pub struct Kept(Mutex<Vec<KeptNote>>);

impl Kept {
    fn recent(&self) -> MutexGuard<'_, Vec<KeptNote>> {
        let mut kept = self.0.lock().unwrap_or_else(|e| e.into_inner());
        kept.retain(|k| k.since.elapsed() < KEEP);
        kept
    }

    fn has(&self, note: &Note) -> bool {
        self.recent().iter().any(|k| k.note == *note)
    }

    /// The session goes on or was ended by the user, so what was said of it is out of date.
    pub fn forget(&self, session: &str) {
        self.recent().retain(|k| k.note.session != session);
    }

    /// For a stream that opens: what is kept, and every note from now on. Also what an earlier stream got: that one may be
    /// from before the computer slept, with nobody there any more. A device that has the note replaces it.
    pub fn listen(&self, notes: &broadcast::Sender<Note>) -> (Vec<Note>, broadcast::Receiver<Note>) {
        let kept = self.recent();
        (kept.iter().map(|k| k.note.clone()).collect(), notes.subscribe())
    }
}

/// Pushes a kept note to the devices in `missed` until each got it or the note is out of date.
async fn push_again(ctx: Arc<Ctx>, http: reqwest::Client, note: Note, mut missed: Vec<String>, mut stop: watch::Receiver<bool>) {
    while !missed.is_empty() {
        tokio::select! {
            _ = stop.changed() => return,
            _ = tokio::time::sleep(AGAIN) => {}
        }
        if !ctx.schedules.kept.has(&note) || ctx.focused(&note.session) {
            return;
        }
        let subs = super::push::subscriptions(&ctx).await.into_iter().filter(|s| missed.contains(&s.endpoint)).collect();
        missed = super::push::send(&ctx, &http, &note, subs).await;
    }
}

/// Open a hub for every session that is not a bare terminal, so their notes
/// flow. Refusals (legacy sessions, vanished panes) are ignored. Returns the
/// names of all sessions, bare terminals too.
pub async fn ensure_hubs(ctx: &Arc<Ctx>) -> Vec<String> {
    let out = ctx.runner.run("tmux", &["list-panes", "-a", "-F", crate::parse::tmux::PANE_FORMAT], "notify-panes").await;
    let panes = crate::parse::tmux::parse_tmux_panes(&out);
    for pane in panes.iter().filter(|p| !p.terminal) {
        let _ = super::hub_for(ctx, &pane.name).await;
    }
    panes.into_iter().map(|p| p.name).collect()
}

/// The notifier: keeps hubs open while anyone could be told, pushes notes, and
/// tells live pages of a session that came or went without the agent's doing.
/// A `serve()`-based test must not hold a subscription or notify stream for 5 s
/// or more: the tick would list the real tmux server (P4-6). A live socket
/// (`/api/live`) lists it from the first moment, so such a test opens none.
pub fn spawn(ctx: Arc<Ctx>, mut stop: watch::Receiver<bool>) {
    let mut notes = ctx.notes.subscribe();
    tokio::spawn(async move {
        let http = super::push::client();
        let mut tick = tokio::time::interval(Duration::from_secs(5));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut last = Vec::new();
        loop {
            tokio::select! {
                _ = stop.changed() => return,
                _ = tick.tick() => {
                    let told = ctx.changes.receiver_count() > 0 || ctx.notes.receiver_count() > 1 || !super::push::subscriptions(&ctx).await.is_empty();
                    // With nobody to tell, the names are forgotten: old ones could match by chance and hide a change.
                    let names = if told { ensure_hubs(&ctx).await } else { Vec::new() };
                    // shortcut: a session that comes and goes between two ticks is not reported, compare with the names /api/sessions last returned if it shows
                    if names != last {
                        last = names;
                        ctx.changed();
                    }
                }
                note = notes.recv() => match note {
                    Ok(n) => {
                        let kept = ctx.schedules.kept.has(&n);
                        // Of its own: a connection from before the computer slept takes a push and never answers.
                        let http = if kept { super::push::client() } else { http.clone() };
                        let missed = super::push::send(&ctx, &http, &n, super::push::subscriptions(&ctx).await).await;
                        if kept && !missed.is_empty() {
                            tokio::spawn(push_again(Arc::clone(&ctx), http, n, missed, stop.clone()));
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => return,
                },
            }
        }
    });
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::chat::claude::tests::{append, ctx_with_path, fixture_lines, fixture_with, write_session};
    use crate::chat::push::{self, Sub};
    use crate::chat::tmux_io::tests::{eventually, install_stub, tempfile_path};
    use crate::chat::ece;
    use crate::collect::ctx::FocusGuard;
    use serde_json::{json, Value};
    use std::sync::Mutex;

    struct Req {
        id: String,
        headers: axum::http::HeaderMap,
        body: Vec<u8>,
    }
    impl Req {
        fn header(&self, k: &str) -> &str {
            self.headers.get(k).and_then(|v| v.to_str().ok()).unwrap_or("")
        }
    }

    #[derive(Clone)]
    struct Inbox {
        got: Arc<Mutex<Vec<Req>>>,
        base: String,
    }
    impl Inbox {
        fn take(&self) -> Vec<Req> {
            std::mem::take(&mut *self.got.lock().unwrap())
        }
        async fn wait(&self, n: usize) -> Vec<Req> {
            eventually("the pushes arrived", || self.got.lock().unwrap().len() >= n).await;
            self.take()
        }
    }

    async fn fake_push_service() -> Inbox {
        push_service(tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap())
    }

    /// 410 for id `gone`, 201 otherwise.
    fn push_service(l: tokio::net::TcpListener) -> Inbox {
        use axum::{extract::{Path, State}, http::{HeaderMap, StatusCode}, routing::post, Router};
        let got = Arc::new(Mutex::new(Vec::new()));
        let app = Router::new()
            .route(
                "/push/{id}",
                post(|State(g): State<Arc<Mutex<Vec<Req>>>>, Path(id): Path<String>, headers: HeaderMap, body: axum::body::Bytes| async move {
                    let code = if id == "gone" { StatusCode::GONE } else { StatusCode::CREATED };
                    g.lock().unwrap().push(Req { id, headers, body: body.to_vec() });
                    code
                }),
            )
            .with_state(Arc::clone(&got));
        let base = format!("http://{}", l.local_addr().unwrap());
        tokio::spawn(async move {
            let _ = axum::serve(l, app).await;
        });
        Inbox { got, base }
    }

    fn device() -> (ring::agreement::EphemeralPrivateKey, Vec<u8>, [u8; 16]) {
        use ring::{agreement, rand::{SecureRandom, SystemRandom}};
        let rng = SystemRandom::new();
        let k = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &rng).unwrap();
        let public = k.compute_public_key().unwrap().as_ref().to_vec();
        let mut auth = [0u8; 16];
        rng.fill(&mut auth).unwrap();
        (k, public, auth)
    }

    fn sub(inbox: &Inbox, id: &str, key: &[u8], auth: &[u8]) -> Sub {
        Sub { endpoint: format!("{}/push/{id}", inbox.base), p256dh: ece::b64(key), auth: ece::b64(auth), added: 1 }
    }

    /// `fixture_with`, with a tmux that lists one Claude pane `cdash-a` (pid 4242).
    pub(crate) fn notifier_fixture(tag: &str) -> (Arc<Ctx>, std::path::PathBuf) {
        let (ctx, dir) = fixture_with(tag, "");
        let script = "#!/bin/sh\ncase \"$1\" in\nlist-panes) echo 'cdash-a|4242|1785050000||/proj';;\ndisplay-message) echo '4242|';;\nesac\nexit 0\n";
        install_stub(&dir, "tmux", script);
        (ctx, dir)
    }

    #[test]
    fn the_payload_carries_session_project_kind_and_time_only() {
        let n = Note { session: "cdash-a".into(), project: "my \"proj\"".into(), kind: NoteKind::Ask, at: 1_789_000_000 };
        assert_eq!(
            serde_json::from_str::<Value>(&n.payload()).unwrap(),
            json!({"s":"cdash-a","p":"my \"proj\"","k":"ask","t":1_789_000_000u64})
        );
    }

    #[test]
    fn a_skipped_run_is_missed_under_its_stand_in_id() {
        let n = Note { session: "schedule-0a1b2c3d".into(), project: "Client data".into(), kind: NoteKind::Missed, at: 7 };
        assert_eq!(n.payload(), r#"{"k":"missed","p":"Client data","s":"schedule-0a1b2c3d","t":7}"#);
    }

    #[tokio::test]
    async fn a_note_reaches_every_device_encrypted_and_a_gone_device_is_dropped() {
        let dir = tempfile_path("push-send");
        std::fs::create_dir_all(&dir).unwrap();
        let ctx = ctx_with_path(dir, String::new());
        let inbox = fake_push_service().await;
        let (ka, pa, aa) = device();
        // A closed port, held so that no other test gets it: connecting to 127.0.0.1:1 hangs under WSL2.
        let closed = tokio::net::TcpSocket::new_v4().unwrap();
        closed.bind("127.0.0.1:0".parse().unwrap()).unwrap();
        let dead = Sub { endpoint: format!("http://{}/push/dead", closed.local_addr().unwrap()), p256dh: ece::b64(&pa), auth: ece::b64(&aa), added: 1 };
        push::add(&ctx, dead).await.unwrap();
        push::add(&ctx, sub(&inbox, "gone", &pa, &aa)).await.unwrap();
        push::add(&ctx, sub(&inbox, "a", &pa, &aa)).await.unwrap();
        push::send(&ctx, &push::client(), &Note { session: "cdash-a".into(), project: "proj".into(), kind: NoteKind::Ask, at: 7 }, push::subscriptions(&ctx).await).await;
        let got = inbox.take();
        let mut ids: Vec<_> = got.iter().map(|r| r.id.as_str()).collect();
        ids.sort();
        assert_eq!(ids, ["a", "gone"], "a dead or gone device does not stop the next");
        let got: Vec<_> = got.into_iter().filter(|r| r.id == "a").collect();
        let log = ctx.host.log.lines().join("\n");
        assert!(log.contains("push failed unreachable 127.0.0.1") && !log.contains("cdash-a"), "logs name the host only");
        let r = &got[0];
        assert_eq!((r.header("content-encoding"), r.header("ttl"), r.header("urgency")), ("aes128gcm", "86400", "high"));
        assert_eq!(r.header("topic").len(), 32);
        assert!(r.header("authorization").starts_with("vapid t="));
        assert_eq!(serde_json::from_slice::<Value>(&ece::decrypt(ka, &pa, &aa, &r.body)).unwrap(), json!({"s":"cdash-a","p":"proj","k":"ask","t":7}));
        assert_eq!(push::subscriptions(&ctx).await.len(), 2, "410 removed the gone one; an unreachable one stays");
    }

    #[tokio::test]
    async fn a_live_turn_end_and_a_long_wait_reach_every_device_but_not_while_someone_looks() {
        let (ctx, dir) = notifier_fixture("e2e");
        let transcript = dir.join("projects/-proj/sid-1.jsonl");
        let inbox = fake_push_service().await;
        let ((ka, pa, aa), (kb, pb, ab)) = (device(), device());
        push::add(&ctx, sub(&inbox, "a", &pa, &aa)).await.unwrap();
        push::add(&ctx, sub(&inbox, "b", &pb, &ab)).await.unwrap();
        let (_stop, stop) = tokio::sync::watch::channel(false);
        spawn(Arc::clone(&ctx), stop);
        eventually("the notifier opened a hub", || ctx.chats.try_lock().is_ok_and(|c| c.contains_key("cdash-a"))).await;
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert!(inbox.take().is_empty(), "finished turns in history never notify");
        append(&transcript, &(fixture_lines(13..14) + &fixture_lines(9..10)));
        let done = inbox.wait(2).await;
        assert_eq!(serde_json::from_slice::<Value>(&ece::decrypt(ka, &pa, &aa, &done.iter().find(|r| r.id == "a").unwrap().body)).unwrap()["k"], "done");
        write_session(&dir, r#"{"sessionId":"sid-1","cwd":"/proj","status":"waiting","waitingFor":"permission prompt"}"#);
        let ask = inbox.wait(2).await;
        assert_eq!(serde_json::from_slice::<Value>(&ece::decrypt(kb, &pb, &ab, &ask.iter().find(|r| r.id == "b").unwrap().body)).unwrap()["k"], "ask");
        let mut looking = FocusGuard::new(&ctx, "cdash-a");
        looking.set(true);
        write_session(&dir, r#"{"sessionId":"sid-1","cwd":"/proj","status":"idle"}"#);
        append(&transcript, &(fixture_lines(13..14) + &fixture_lines(9..10)));
        tokio::time::sleep(Duration::from_secs(2)).await;
        assert!(inbox.take().is_empty(), "a focused chat: nothing is pushed");
    }

    /// A device whose push service refuses to connect until `listen`.
    async fn away(ctx: &Ctx, id: &str) -> (tokio::net::TcpSocket, ring::agreement::EphemeralPrivateKey, Vec<u8>, [u8; 16]) {
        let port = tokio::net::TcpSocket::new_v4().unwrap();
        port.bind("127.0.0.1:0".parse().unwrap()).unwrap();
        let (private, public, auth) = device();
        let endpoint = format!("http://{}/push/{id}", port.local_addr().unwrap());
        push::add(ctx, Sub { endpoint, p256dh: ece::b64(&public), auth: ece::b64(&auth), added: 1 }).await.unwrap();
        (port, private, public, auth)
    }

    /// So many seconds go by, 5 at a time: what is under way meanwhile needs real time, or it runs into its own limit.
    async fn pass(secs: u64) {
        tokio::time::pause();
        for _ in 0..secs.div_ceil(5) {
            tokio::time::advance(Duration::from_secs(5)).await;
            tokio::task::spawn_blocking(|| std::thread::sleep(Duration::from_millis(15))).await.unwrap();
        }
        tokio::time::resume();
    }

    fn unreachable(ctx: &Ctx) -> usize {
        ctx.host.log.lines().iter().filter(|l| l.contains("push failed unreachable")).count()
    }

    #[tokio::test]
    async fn only_a_note_of_the_schedule_loop_is_pushed_again_and_only_where_it_did_not_arrive() {
        let (ctx, _) = notifier_fixture("again");
        let there = fake_push_service().await;
        let (_, public, auth) = device();
        push::add(&ctx, sub(&there, "a", &public, &auth)).await.unwrap();
        let (port, private, public, auth) = away(&ctx, "b").await;
        let (_stop, stop) = tokio::sync::watch::channel(false);
        spawn(Arc::clone(&ctx), stop);
        let sink = Sink { ctx: Arc::clone(&ctx), project: "Client data".into() };
        sink.note("cdash-b", NoteKind::Done);
        sink.note_and_keep("schedule-0a1b2c3d", NoteKind::Missed);
        eventually("both were tried", || unreachable(&ctx) == 2).await;
        assert_eq!(there.wait(2).await.len(), 2);
        let back = push_service(port.listen(16).unwrap()); // the network is there
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(back.take().is_empty(), "not at once");
        pass(61).await;
        let got = back.wait(1).await;
        assert_eq!(serde_json::from_slice::<Value>(&ece::decrypt(private, &public, &auth, &got[0].body)).unwrap()["k"], "missed");
        pass(700).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!((back.take().len(), there.take().len()), (0, 0), "each device got it once, and the ordinary note as it always was");
    }

    #[tokio::test]
    async fn a_note_of_the_schedule_loop_takes_no_connection_from_before_the_computer_slept() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (ctx, _) = notifier_fixture("slept");
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let (_, public, auth) = device();
        let endpoint = format!("http://{}/push/a", l.local_addr().unwrap());
        push::add(&ctx, Sub { endpoint, p256dh: ece::b64(&public), auth: ece::b64(&auth), added: 1 }).await.unwrap();
        // Takes one push on each connection and keeps it open, as one that broke without a word looks from here.
        let got = Arc::new(Mutex::new(Vec::new()));
        let connections = Arc::clone(&got);
        tokio::spawn(async move {
            while let Ok((mut c, _)) = l.accept().await {
                let _ = c.read(&mut [0; 4096]).await;
                let _ = c.write_all(b"HTTP/1.1 201 Created\r\ncontent-length: 0\r\n\r\n").await;
                connections.lock().unwrap().push(c);
            }
        });
        let (_stop, stop) = tokio::sync::watch::channel(false);
        spawn(Arc::clone(&ctx), stop);
        let sink = Sink { ctx: Arc::clone(&ctx), project: "Client data".into() };
        sink.note("cdash-b", NoteKind::Done);
        eventually("it is pushed", || got.lock().unwrap().len() == 1).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        sink.note_and_keep("schedule-0a1b2c3d", NoteKind::Missed);
        eventually("it comes by a connection of its own", || got.lock().unwrap().len() == 2).await;
    }

    #[tokio::test]
    async fn a_note_of_the_schedule_loop_is_pushed_again_for_ten_minutes_and_not_after_a_newer_one() {
        let (ctx, _) = notifier_fixture("again-ends");
        let (port, private, public, auth) = away(&ctx, "b").await;
        let (_stop, stop) = tokio::sync::watch::channel(false);
        spawn(Arc::clone(&ctx), stop);
        let sink = Sink { ctx: Arc::clone(&ctx), project: "proj".into() };
        sink.note_and_keep("schedule-0a1b2c3d", NoteKind::Missed);
        eventually("it was tried", || unreachable(&ctx) == 1).await;
        pass(660).await;
        let tried = unreachable(&ctx);
        assert!((6..=10).contains(&tried), "about each minute, not {tried} times");
        pass(300).await;
        assert_eq!(unreachable(&ctx), tried);

        // The device shows one note for each session: the older one would hide the newer.
        sink.note_and_keep("cdash-b", NoteKind::Error);
        eventually("it was tried", || unreachable(&ctx) == tried + 1).await;
        let back = push_service(port.listen(16).unwrap());
        sink.note("cdash-b", NoteKind::Done);
        let got = back.wait(1).await;
        assert_eq!(serde_json::from_slice::<Value>(&ece::decrypt(private, &public, &auth, &got[0].body)).unwrap()["k"], "done");
        pass(130).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(back.take().is_empty());
    }

    #[tokio::test]
    async fn a_live_page_keeps_hubs_open_and_hears_of_a_session_that_appears() {
        let (ctx, dir) = notifier_fixture("live-tick");
        let mut changes = ctx.changes.subscribe(); // no push subscription, no notify stream
        let (_stop, stop) = tokio::sync::watch::channel(false);
        spawn(Arc::clone(&ctx), stop);
        eventually("the notifier opened a hub", || ctx.chats.try_lock().is_ok_and(|c| c.contains_key("cdash-a"))).await;
        while tokio::time::timeout(Duration::from_secs(1), changes.changed()).await.is_ok() {}
        let two = "#!/bin/sh\ncase \"$1\" in\nlist-panes) echo 'cdash-a|4242|1785050000||/proj'; echo 'cdash-t|4343|1785050000|terminal|/proj';;\ndisplay-message) echo '4242|';;\nesac\nexit 0\n";
        install_stub(&dir, "tmux", two);
        tokio::time::timeout(Duration::from_secs(12), changes.changed()).await.expect("a new pane is a change").unwrap();
    }

    /// What a stream says within a moment: session and kind of each note.
    async fn heard(stream: &mut reqwest::Response) -> Vec<(String, String)> {
        let mut text = String::new();
        while let Ok(Ok(Some(part))) = tokio::time::timeout(Duration::from_millis(400), stream.chunk()).await {
            text.push_str(&String::from_utf8_lossy(&part));
        }
        let part = |v: &Value, k: &str| v[k].as_str().unwrap().to_string();
        text.lines().filter_map(|l| l.strip_prefix("data: ")).map(|l| serde_json::from_str(l).unwrap()).map(|v| (part(&v, "s"), part(&v, "k"))).collect()
    }

    #[tokio::test]
    async fn every_stream_that_opens_within_ten_minutes_gets_the_loops_notes() {
        use crate::http::serve::tests::{cfg_for, serve_router};
        let (ctx, dir) = fixture_with("sse-late", ""); // no notifier runs here, so tmux is never asked
        let addr = serve_router(crate::http::serve::router(Arc::clone(&ctx), Arc::clone(&cfg_for(dir).auth), None, None)).await;
        let open = || async { reqwest::get(format!("http://{addr}/api/notify")).await.unwrap() };
        let sink = Sink { ctx: Arc::clone(&ctx), project: "Client data".into() };
        let one = |s: &str, k: &str| vec![(s.to_string(), k.to_string())];
        sink.note_and_keep("schedule-0a1b2c3d", NoteKind::Missed);
        sink.note("cdash-a", NoteKind::Done); // an ordinary session's is for who is there
        let mut first = open().await;
        assert_eq!(heard(&mut first).await, one("schedule-0a1b2c3d", "missed"));
        let mut second = open().await;
        assert_eq!(heard(&mut second).await, one("schedule-0a1b2c3d", "missed"), "the first may be from before the computer slept, with nobody there");
        sink.note_and_keep("cdash-b", NoteKind::Error);
        assert_eq!((heard(&mut first).await, heard(&mut second).await), (one("cdash-b", "error"), one("cdash-b", "error")), "who is there hears it once");

        for (minutes, want) in [(9, one("schedule-0a1b2c3d", "missed")), (11, vec![])] {
            drop((first, second));
            eventually("they are gone", || { let _ = ctx.notes.send(Note { session: "x".into(), project: "x".into(), kind: NoteKind::Done, at: 0 }); ctx.notes.receiver_count() == 0 }).await;
            sink.note("cdash-b", NoteKind::Done); // in place of its error
            sink.note_and_keep("schedule-0a1b2c3d", NoteKind::Missed);
            tokio::time::pause();
            tokio::time::advance(Duration::from_secs(minutes * 60)).await;
            tokio::time::resume();
            (first, second) = (open().await, open().await);
            assert_eq!(heard(&mut first).await, want, "{minutes} minutes later");
        }
    }

    #[tokio::test]
    async fn the_stream_carries_each_note_as_one_data_line() {
        use crate::http::serve::tests::{cfg_for, serve_router};
        let (ctx, dir) = fixture_with("sse", "");
        let addr = serve_router(crate::http::serve::router(Arc::clone(&ctx), Arc::clone(&cfg_for(dir).auth), None, None)).await;
        let mut res = reqwest::get(format!("http://{addr}/api/notify")).await.unwrap();
        assert_eq!(res.headers()["content-type"], "text/event-stream");
        eventually("the stream subscribed", || ctx.notes.receiver_count() >= 1).await;
        for (s, k) in [("cdash-a", NoteKind::Done), ("cdash-b", NoteKind::Ask)] {
            ctx.notes.send(Note { session: s.into(), project: "proj".into(), kind: k, at: 1 }).unwrap();
        }
        let mut text = String::new();
        tokio::time::timeout(Duration::from_secs(30), async {
            while text.matches("data: ").count() < 2 {
                text.push_str(&String::from_utf8_lossy(&res.chunk().await.unwrap().unwrap()));
            }
        })
        .await
        .expect("two notes within 30 s");
        let notes: Vec<Value> = text.lines().filter_map(|l| l.strip_prefix("data: ")).map(|l| serde_json::from_str(l).unwrap()).collect();
        assert_eq!(notes, [json!({"s":"cdash-a","p":"proj","k":"done","t":1}), json!({"s":"cdash-b","p":"proj","k":"ask","t":1})]);
    }
}
