//! What the Schedules dialog calls.

use super::routes::{launch_for_user, ApiError};
use crate::chat::notify::{NoteKind, Sink};
use crate::chat::{hub_for, last_component, tmux_io};
use crate::collect::ctx::Ctx;
use crate::collect::sessions::now_ms;
use crate::collect::validate::{assert_path, Refused};
use crate::schedule::clock::{last_text, late_text, next_text, run_text, when_text};
use crate::schedule::rules::going;
use crate::schedule::runner::run_now;
use crate::schedule::start::{has_begun, send_first, turn_began};
use crate::schedule::text::{guide, Launch};
use crate::schedule::{delete, load, load_all, load_state, missing, switch, zone, DEFAULT_EFFORT};
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::io;
use std::sync::atomic::Ordering;
use std::sync::Arc;

const UNREAD: &str = "Its past runs cannot be read, so none starts. See Logs.";

#[derive(Serialize)]
struct RunRow {
    text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    session: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sid: Option<String>,
    open: bool,
}

#[derive(Deserialize)]
pub struct IdBody {
    #[serde(default)]
    pub id: String,
}

#[derive(Deserialize)]
pub struct SwitchBody {
    #[serde(default)]
    pub id: String,
    pub on: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupBody {
    #[serde(default)]
    pub dir: String,
    #[serde(default)]
    pub model: String,
    pub effort: Option<String>,
    pub variant: Option<String>,
    #[serde(default)]
    pub time_zone: String,
    /// The schedule to change: its folder and model count then.
    pub id: Option<String>,
}

fn failed(ctx: &Ctx, id: &str, e: io::Error) -> Refused {
    match e.kind() {
        io::ErrorKind::NotFound => Refused::BadRequest("There is no such schedule.".into()),
        // What is in the file. serde_json calls one that is cut off `UnexpectedEof`.
        io::ErrorKind::InvalidData | io::ErrorKind::UnexpectedEof => {
            ctx.host.log.push(format!("schedule {id}: its schedule.json cannot be read: {e}"));
            Refused::Failed("This schedule cannot be read.".into())
        }
        _ => Refused::Failed(format!("Could not read or change this schedule: {e}")),
    }
}

/// Read from disk, also by the agent that runs them: it writes a change down within 5 s. The newest run first.
pub async fn get_schedules(State(ctx): State<Arc<Ctx>>) -> Response {
    let now = now_ms() as i64;
    let (schedules, broken) = load_all(&ctx.claude_dir).await;
    let mut shown = Vec::new();
    for s in schedules {
        // Runs that cannot be read must not hide the schedule. The loop says so, and repairs what is only damaged.
        let read = load_state(&ctx.claude_dir, &s.id).await;
        let none_starts = read.as_ref().is_err_and(|e| e.kind() != io::ErrorKind::InvalidData);
        let state = read.unwrap_or_default();
        let runs: Vec<RunRow> = state
            .runs
            .iter()
            .rev()
            .map(|r| RunRow { text: run_text(&s, r, now), session: r.session.clone(), sid: r.sid.clone(), open: r.open })
            .collect();
        shown.push(json!({
            "id": s.id,
            "name": s.name,
            "on": s.on,
            "dir": s.dir,
            "model": s.model,
            "instructions": s.instructions,
            "when": when_text(&s),
            "late": late_text(s.late),
            "next": if none_starts { UNREAD.into() } else { next_text(&s, state.handled.max(s.since), now, false) },
            "last": last_text(&s, state.runs.last(), now),
            "going": going(&state),
            "runs": runs,
        }));
    }
    let no_lock = ctx.schedules.no_lock.load(Ordering::Relaxed);
    let other_agent = !no_lock && !ctx.schedules.owner.load(Ordering::Relaxed);
    Json(json!({ "schedules": shown, "broken": broken, "otherAgent": other_agent, "noLock": no_lock })).into_response()
}

pub async fn post_switch(State(ctx): State<Arc<Ctx>>, Json(body): Json<SwitchBody>) -> Result<Response, ApiError> {
    switch(&ctx.claude_dir, &body.id, body.on, now_ms() as i64).await.map_err(|e| failed(&ctx, &body.id, e))?;
    Ok(Json(json!({ "ok": true })).into_response())
}

pub async fn post_run(State(ctx): State<Arc<Ctx>>, Json(body): Json<IdBody>) -> Result<Response, ApiError> {
    // In a task of its own: one that ends with the connection can leave a run written down and never launched.
    let run = tokio::spawn(async move { run_now(&ctx, &body.id).await }).await;
    let name = run.unwrap_or_else(|_| Err(Refused::Failed("The start broke off.".into())))?;
    Ok(Json(json!({ "name": name })).into_response())
}

pub async fn post_delete(State(ctx): State<Arc<Ctx>>, Json(body): Json<IdBody>) -> Result<Response, ApiError> {
    delete(&ctx.claude_dir, &body.id).await.map_err(|e| failed(&ctx, &body.id, e))?;
    Ok(Json(json!({ "ok": true })).into_response())
}

/// Launches an ordinary session and answers; the guide follows once its tool is ready.
pub async fn post_setup(State(ctx): State<Arc<Ctx>>, Json(body): Json<SetupBody>) -> Result<Response, ApiError> {
    // The guide would go on with UTC, and nobody would notice.
    if zone(&body.time_zone).is_none() {
        return Err(Refused::BadRequest(format!("unknown time zone: {}", body.time_zone)).into());
    }
    let launch = match &body.id {
        Some(id) => {
            let s = load(&ctx.claude_dir, id).await.and_then(|s| s.ok_or_else(missing)).map_err(|e| failed(&ctx, id, e))?;
            Launch { dir: s.dir, model: s.model, effort: s.effort, variant: s.variant }
        }
        None => {
            // `save` takes no other, and gets this one from the guide.
            assert_path(&body.dir)?;
            // The page sends "" for "the default".
            let given = |v: Option<String>| v.filter(|v| !v.is_empty());
            Launch { dir: body.dir, model: body.model, effort: given(body.effort), variant: given(body.variant) }
        }
    };
    if launch.model == "terminal" {
        return Err(Refused::BadRequest("bad model: terminal".into()).into()); // a shell has nobody to set it up with
    }
    // In a task of its own, as in `post_run`: a connection that breaks would leave a session without its guide.
    let setup = tokio::spawn(async move {
        let effort = launch.effort.as_deref().unwrap_or(DEFAULT_EFFORT);
        let name = launch_for_user(&ctx, &launch.dir, &launch.model, effort, launch.variant.as_deref()).await?;
        let text = guide(&launch, &body.time_zone, body.id.as_deref());
        let project = last_component(&launch.dir).unwrap_or_default();
        tokio::spawn(send_guide(ctx, name.clone(), project, text));
        Ok(name)
    });
    let name = setup.await.unwrap_or_else(|_| Err(Refused::Failed("The start broke off.".into())))?;
    Ok(Json(json!({ "name": name })).into_response())
}

/// Nobody waits for this one, so a failure is told in the chat, and as a note to who does not look at it.
async fn send_guide(ctx: Arc<Ctx>, name: String, project: String, text: String) {
    let (began, guided) = match send_first(&ctx, &name, &text).await {
        Ok((hub, sent)) => (turn_began(&hub, sent).await, Some((hub, sent))),
        Err(e) => (Err(e), None),
    };
    if let Err(why) = began {
        ctx.host.log.push(format!("schedule setup {name}: {why}"));
        // Not when the user ended it meanwhile: that is no error, and the note would open nothing.
        let there = tmux_io::pane(&ctx.runner, &name).await.is_some();
        // Nor when the turn began after all.
        if there && !guided.is_some_and(|(hub, sent)| has_begun(&hub, sent)) {
            if let Ok(hub) = hub_for(&ctx, &name).await {
                hub.say("The setup did not start. End this session and try again.".into()).await;
            }
            Sink { ctx, project }.note(&name, NoteKind::Error);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{post_run, post_setup, IdBody, SetupBody};
    use crate::auth::config::{AuthConfig, GuardKind};
    use crate::chat::claude::tests::{ctx_with_path, write_session};
    use crate::chat::notify::NoteKind;
    use crate::chat::hub_for;
    use crate::chat::tmux_io::tests::{eventually, install_stub, tempfile_path};
    use crate::collect::ctx::{Ctx, FocusGuard};
    use crate::collect::sessions::now_ms;
    use crate::http::serve::router;
    use crate::http::serve::tests::{cfg_for, serve_router};
    use crate::schedule::runner::tick;
    use crate::schedule::text::command;
    use crate::schedule::{check, load, save, save_state, switch, Outcome, Run, Schedule, State};
    use jiff::Timestamp;
    use serde_json::{json, Value};
    use std::path::{Path, PathBuf};
    use std::sync::Arc;
    use std::time::Duration;

    const ROUTES: [&str; 5] = ["", "/switch", "/run", "/delete", "/setup"];

    /// Every session is a Claude with pid 4242. What is pasted lands in `pastes`; with a file `gone` no session is there.
    const TMUX: &str = r#"#!/bin/sh
PATH=/usr/bin:/bin
cd 'DIR' || exit 1
printf '%s\n' "$*" >> tmux-args
case "$1" in
list-sessions) exit 1 ;;
new-session) if [ -e slow ]; then sleep 0.5; fi ;;
display-message) [ -e gone ] && exit 1; while [ -e hold ]; do sleep 0.05; done; echo '4242||' ;;
load-buffer) cat "$4" >> pastes ;;
esac
"#;

    struct Rig {
        ctx: Arc<Ctx>,
        dir: PathBuf,
        url: String,
    }

    async fn rig(tag: &str) -> Rig {
        let dir = tempfile_path(&format!("schedules-{tag}"));
        std::fs::create_dir_all(dir.join("sessions")).unwrap();
        std::fs::create_dir_all(dir.join("proj")).unwrap();
        let dir = dir.canonicalize().unwrap();
        claude_is(&dir, "idle");
        let path = install_stub(&dir, "tmux", &TMUX.replace("DIR", &dir.to_string_lossy()));
        let ctx = ctx_with_path(dir.clone(), path);
        let auth = Arc::clone(&cfg_for(dir.clone()).auth);
        let addr = serve_router(router(Arc::clone(&ctx), auth, None, None)).await;
        Rig { ctx, dir, url: format!("http://{addr}/api/schedules") }
    }

    fn claude_is(dir: &Path, status: &str) {
        write_session(dir, &json!({"sessionId":"sid-1","cwd":dir.join("proj"),"status":status}).to_string());
    }

    impl Rig {
        async fn list(&self) -> Value {
            let res = reqwest::get(&self.url).await.unwrap();
            assert_eq!(res.status(), 200);
            res.json().await.unwrap()
        }

        /// Status and answer.
        async fn post(&self, route: &str, body: Value) -> (u16, Value) {
            let res = reqwest::Client::new().post(format!("{}{route}", self.url)).json(&body).send().await.unwrap();
            (res.status().as_u16(), res.json().await.unwrap_or_default())
        }

        /// Refused as the caller's mistake; the reason.
        async fn refused(&self, route: &str, body: Value) -> String {
            let (status, answer) = self.post(route, body.clone()).await;
            assert_eq!(status, 400, "{route} {body}: {answer}");
            answer["error"].as_str().unwrap().into()
        }

        /// Saved as the chat does it, and switched off, so that nothing is due.
        async fn schedule(&self) -> Schedule {
            let job = json!({
                "name": "Client data", "dir": self.dir.join("proj"), "model": "haiku", "effort": "low",
                "instructions": "Fetch `it`.\n",
                "when": {"days": ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], "times": ["03:00"]},
                "timeZone": "Asia/Jakarta",
            });
            let now = now_ms() as i64;
            let s = save(&self.dir, check(&self.dir, &job.to_string(), now).unwrap(), now).await.unwrap();
            switch(&self.dir, &s.id, false, now).await.unwrap();
            load(&self.dir, &s.id).await.unwrap().unwrap()
        }

        fn folder(&self, id: &str) -> PathBuf {
            self.dir.join("cdash-schedules").join(id)
        }

        /// A schedule whose file is cut off.
        fn broken(&self, id: &str) {
            std::fs::create_dir_all(self.folder(id)).unwrap();
            std::fs::write(self.folder(id).join("schedule.json"), "{").unwrap();
        }

        fn read(&self, file: &str) -> String {
            std::fs::read_to_string(self.dir.join(file)).unwrap_or_default()
        }

        fn launches(&self) -> usize {
            self.read("tmux-args").lines().filter(|l| l.starts_with("new-session")).count()
        }
    }

    /// A run of January 2026, so that its texts are the same whenever the test runs.
    fn run(started: &str) -> Run {
        let at = |t: &str| t.parse::<Timestamp>().unwrap().as_millisecond();
        Run { id: "11111111".into(), started: at(started), ..Run::default() }
    }

    #[tokio::test]
    async fn the_list_says_all_the_dialog_shows() {
        let r = rig("list").await;
        assert_eq!(r.list().await, json!({"schedules": [], "broken": [], "otherAgent": true, "noLock": false}));
        let s = r.schedule().await;
        r.broken("ffffffff");
        let sid = "2f8a1c94-3b7e-4d51-9a02-6c5f8e1b7d34";
        let finished = Run { session: Some("cdash-a".into()), sid: Some(sid.into()), outcome: Some(Outcome::Finished), ..run("2026-01-05T20:00Z") };
        let skipped = Run {
            due: Some(run("2026-01-06T20:00Z").started),
            outcome: Some(Outcome::Skipped),
            reason: Some("computer or agent was off until 03:41".into()),
            ..run("2026-01-06T20:41Z")
        };
        let going = Run { session: Some("cdash-b".into()), open: true, ..run("2026-01-07T20:00Z") };
        let handled = going.started;
        save_state(&r.dir, &s.id, &State { handled, runs: vec![finished, skipped, going] }).await.unwrap();

        let mut want = json!({
            "schedules": [{
                "id": s.id,
                "name": "Client data",
                "on": false,
                "dir": r.dir.join("proj"),
                "model": "haiku",
                "instructions": "Fetch `it`.\n",
                "when": "Every day at 03:00, Jakarta time",
                "late": "Starts up to 30 minutes late",
                "next": "Switched off, so there is no next run.",
                "last": "Last run: running since Thu 8 Jan at 03:00",
                "going": true,
                "runs": [
                    {"text": "Running since Thu 8 Jan at 03:00", "session": "cdash-b", "open": true},
                    {"text": "Skipped, Wed 7 Jan at 03:00: computer or agent was off until 03:41", "open": false},
                    {"text": "Finished, Tue 6 Jan at 03:00", "session": "cdash-a", "sid": sid, "open": false},
                ],
            }],
            "broken": ["ffffffff"],
            "otherAgent": true,
            "noLock": false,
        });
        assert_eq!(r.list().await, want);

        // Its runs cannot be read: it is there all the same.
        std::fs::write(r.folder(&s.id).join("state.json"), "{").unwrap();
        let shown = &mut want["schedules"][0];
        (shown["last"], shown["going"], shown["runs"]) = ("No runs yet".into(), false.into(), json!([]));
        assert_eq!(r.list().await, want);
        // For another reason than its content, which the loop does not repair.
        std::fs::remove_file(r.folder(&s.id).join("state.json")).unwrap();
        std::fs::create_dir(r.folder(&s.id).join("state.json")).unwrap();
        want["schedules"][0]["next"] = "Its past runs cannot be read, so none starts. See Logs.".into();
        assert_eq!(r.list().await, want);

        tick(&r.ctx, now_ms() as i64).await;
        assert_eq!(r.list().await["otherAgent"], false, "this one runs them now");
    }

    #[tokio::test]
    async fn a_lock_that_cannot_be_taken_is_not_another_agents() {
        let r = rig("no-lock").await;
        let s = r.schedule().await;
        let lock = r.dir.join("cdash-schedules.lock");
        std::fs::create_dir(&lock).unwrap();
        tick(&r.ctx, now_ms() as i64).await;
        let list = r.list().await;
        assert_eq!((&list["noLock"], &list["otherAgent"]), (&json!(true), &json!(false)));
        assert_eq!(r.refused("/run", json!({"id": s.id})).await, "The agent cannot use a file it needs, so no schedule starts. See Logs.");
        std::fs::remove_dir(&lock).unwrap();
        tick(&r.ctx, now_ms() as i64).await;
        let list = r.list().await;
        assert_eq!((&list["noLock"], &list["otherAgent"]), (&json!(false), &json!(false)));
    }

    #[tokio::test]
    async fn a_one_time_schedule_that_ran_is_done() {
        let r = rig("done").await;
        let mut s = r.schedule().await;
        (s.on, s.when) = (true, crate::schedule::When::Once { once: "2026-01-06T03:00".into() });
        s.since = 0;
        std::fs::write(r.folder(&s.id).join("schedule.json"), json!(s).to_string()).unwrap();
        let ran = Run { outcome: Some(Outcome::Finished), ..run("2026-01-05T20:00Z") };
        save_state(&r.dir, &s.id, &State { handled: ran.started, runs: vec![ran] }).await.unwrap();
        let list = r.list().await;
        let shown = &list["schedules"][0];
        assert_eq!((&shown["next"], &shown["when"]), (&json!("Done, no more runs."), &json!("Once on Tue 6 Jan at 03:00, Jakarta time")));

        // Its time passed before it was switched on, so it does not count, and switching it off changes nothing.
        save_state(&r.dir, &s.id, &State::default()).await.unwrap();
        for on in [false, true, false] {
            assert_eq!(r.post("/switch", json!({"id": s.id, "on": on})).await.0, 200);
        }
        assert_eq!(r.list().await["schedules"][0]["next"], "Done, no more runs.");
    }

    #[tokio::test]
    async fn a_page_that_opens_after_the_loop_skipped_a_run_still_hears_of_it() {
        let r = rig("late-page").await;
        let mut s = r.schedule().await;
        (s.on, s.since, s.when) = (true, 0, crate::schedule::When::Once { once: "2026-01-06T03:00".into() });
        std::fs::write(r.folder(&s.id).join("schedule.json"), json!(s).to_string()).unwrap();
        tick(&r.ctx, now_ms() as i64).await; // the computer is back on, and nobody is there yet
        let mut page = reqwest::get(r.url.replace("schedules", "notify")).await.unwrap();
        let note = tokio::time::timeout(Duration::from_secs(4), page.chunk()).await.expect("nothing came").unwrap().unwrap();
        let note = String::from_utf8_lossy(&note).into_owned();
        assert!(note.contains(r#""k":"missed""#) && note.contains(&format!("schedule-{}", s.id)), "{note}");
    }

    #[tokio::test]
    async fn the_switch_changes_only_the_switch() {
        let r = rig("switch").await;
        let s = r.schedule().await;
        save_state(&r.dir, &s.id, &State::default()).await.unwrap();
        let state = || std::fs::read(r.folder(&s.id).join("state.json")).unwrap();
        let before = state();
        assert_eq!(r.post("/switch", json!({"id": s.id, "on": true})).await, (200, json!({"ok": true})));
        let on = load(&r.dir, &s.id).await.unwrap().unwrap();
        assert!(on.since >= s.since, "what was due while it was off does not count");
        assert_eq!(on, Schedule { on: true, since: on.since, ..s.clone() });
        let next = r.list().await["schedules"][0]["next"].as_str().unwrap().to_string();
        assert!(next.starts_with("Next run in ") && !next.contains("Jakarta"), "{next}: the line above it names time and zone");
        // Once more, as from a second device.
        assert_eq!(r.post("/switch", json!({"id": s.id, "on": true})).await.0, 200);
        assert_eq!(load(&r.dir, &s.id).await.unwrap().unwrap(), on);
        assert_eq!(r.post("/switch", json!({"id": s.id, "on": false})).await.0, 200);
        assert!(!load(&r.dir, &s.id).await.unwrap().unwrap().on);
        assert_eq!(state(), before);

        r.broken("ffffffff");
        let file = r.folder("ffffffff").join("schedule.json");
        // Cut off, and no schedule at all.
        for (text, detail) in [("{", "EOF while parsing"), ("[1]", "invalid type")] {
            std::fs::write(&file, text).unwrap();
            for (route, body) in [("/switch", json!({"id": "ffffffff", "on": true})), ("/setup", json!({"id": "ffffffff", "timeZone": "UTC"}))] {
                assert_eq!(r.post(route, body).await, (500, json!({"error": "This schedule cannot be read."})), "{route} {text}");
            }
            let said = |l: &String| l.contains("schedule ffffffff: ") && l.contains(detail);
            assert_eq!(r.ctx.host.log.lines().iter().filter(|l| said(l)).count(), 2, "{text}");
            assert_eq!(std::fs::read_to_string(&file).unwrap(), text);
        }
    }

    #[tokio::test]
    async fn delete_removes_the_folder_also_of_a_broken_one() {
        let r = rig("delete").await;
        let s = r.schedule().await;
        r.broken("ffffffff");
        for id in [s.id.as_str(), "ffffffff"] {
            assert_eq!(r.post("/delete", json!({"id": id})).await, (200, json!({"ok": true})));
            assert_eq!(r.refused("/delete", json!({"id": id})).await, "There is no such schedule.", "a second tap");
        }
        assert_eq!(std::fs::read_dir(r.dir.join("cdash-schedules")).unwrap().count(), 0);
        assert_eq!(r.list().await["schedules"], json!([]));
        // On a page that still shows it.
        for (route, body) in [("/switch", json!({"id": s.id, "on": true})), ("/setup", json!({"id": s.id, "timeZone": "UTC"}))] {
            assert_eq!(r.refused(route, body).await, "There is no such schedule.");
        }
        assert!(!r.folder(&s.id).exists() && r.launches() == 0);
    }

    #[tokio::test]
    async fn what_is_no_id_reaches_no_other_folder() {
        let r = rig("ids").await;
        let s = r.schedule().await;
        tick(&r.ctx, now_ms() as i64).await;
        // One beside the schedules' own folder.
        std::fs::create_dir(r.dir.join("outside")).unwrap();
        let file = r.dir.join("outside/schedule.json");
        std::fs::copy(r.folder(&s.id).join("schedule.json"), &file).unwrap();
        let before = std::fs::read(&file).unwrap();
        for id in ["../outside", &format!("../cdash-schedules/{}", s.id), "", ".", "0A1B2C3D", "ffffffff"] {
            for route in &ROUTES[1..] {
                let why = r.refused(route, json!({"id": id, "on": true, "timeZone": "UTC"})).await;
                assert!(why.starts_with("There is no such schedule"), "{route} {id}: {why}");
            }
        }
        assert_eq!(std::fs::read(file).unwrap(), before);
        assert_eq!((load(&r.dir, &s.id).await.unwrap().unwrap(), r.launches()), (s, 0));
    }

    #[tokio::test]
    async fn run_now_is_refused_while_one_goes_and_by_an_agent_that_runs_none() {
        let r = rig("run").await;
        let s = r.schedule().await;
        assert_eq!(r.refused("/run", json!({"id": s.id})).await, "Another agent on this computer runs the schedules.");
        assert_eq!(r.launches(), 0);
        tick(&r.ctx, now_ms() as i64).await;
        let (status, answer) = r.post("/run", json!({"id": s.id})).await;
        let name = answer["name"].as_str().unwrap();
        assert_eq!((status, r.ctx.schedules.runs.lock().unwrap().get(name)), (200, Some(&s.id)));
        assert_eq!(r.refused("/run", json!({"id": s.id})).await, "The previous run is still going.");
        assert_eq!(r.launches(), 1);
        let shown = r.list().await["schedules"][0].clone();
        assert_eq!((&shown["going"], &shown["runs"][0]["session"], &shown["runs"][0]["open"]), (&json!(true), &json!(name), &json!(true)));
    }

    #[tokio::test]
    async fn a_run_whose_page_went_away_is_launched_all_the_same() {
        let r = rig("run-gone").await;
        let s = r.schedule().await;
        tick(&r.ctx, now_ms() as i64).await;
        let written = async {
            while !std::fs::read_to_string(r.folder(&s.id).join("state.json")).unwrap_or_default().contains("\"open\":true") {
                tokio::task::yield_now().await;
            }
        };
        // The server drops the answer it works on when the connection breaks.
        tokio::select! {
            biased;
            () = written => {}
            _ = post_run(axum::extract::State(Arc::clone(&r.ctx)), axum::Json(IdBody { id: s.id.clone() })) => panic!("it answered before the run was written down"),
        }
        eventually("it is launched", || r.launches() == 1).await;
        assert_eq!(r.list().await["schedules"][0]["going"], true);
    }

    #[tokio::test]
    async fn a_setup_chat_is_an_ordinary_session_that_gets_the_guide() {
        let r = rig("setup").await;
        let dir = r.dir.join("proj");
        let body = json!({"dir": dir, "model": "sonnet", "effort": "high", "variant": "", "timeZone": "Asia/Jakarta"});
        let (status, answer) = r.post("/setup", body).await;
        let name = answer["name"].as_str().unwrap();
        assert!(status == 200 && name.starts_with("cdash-proj-"), "{answer}");
        assert!(!r.read("tmux-args").contains("paste-buffer"), "it does not wait for the guide");
        let launch = r.read("tmux-args").lines().next().unwrap().to_string();
        assert!(launch.contains(&format!("-c {} claude ", dir.display())) && launch.contains("--model sonnet --effort high"), "{launch}");
        eventually("the guide is sent", || r.read("tmux-args").contains(&format!("send-keys -t ={name}: Enter"))).await;
        let guide = r.read("pastes");
        let mine = format!("  \"dir\": {},\n  \"model\": \"sonnet\",\n  \"effort\": \"high\",\n  \"instructions\"", json!(dir));
        assert!(guide.contains(&mine), "{guide}");
        assert!(guide.contains("time zone Asia/Jakarta") && guide.contains(&format!("{} save", command())), "{guide}");
        assert!(guide.ends_with("Send the user your first question now: step 1."), "{guide}");

        assert!(!r.read("tmux-args").contains("@cdash_schedule") && r.ctx.schedules.runs.lock().unwrap().is_empty());
        assert!(!r.dir.join("cdash-schedules").exists());
        eventually("its folder is a recent one", || r.read("cdash-places.json").contains("proj")).await;
    }

    #[tokio::test]
    async fn a_setup_whose_page_went_away_gets_its_guide_all_the_same() {
        let r = rig("setup-gone").await;
        std::fs::write(r.dir.join("slow"), "").unwrap();
        let body: SetupBody = serde_json::from_value(json!({"dir": r.dir.join("proj"), "model": "sonnet", "timeZone": "UTC"})).unwrap();
        // The server drops the answer it works on when the connection breaks.
        tokio::select! {
            biased;
            () = eventually("it is being launched", || r.launches() == 1) => {}
            _ = post_setup(axum::extract::State(Arc::clone(&r.ctx)), axum::Json(body)) => panic!("it answered before the session was there"),
        }
        eventually("the guide is sent", || std::fs::read_to_string(r.dir.join("tmux-args")).unwrap().contains(": Enter")).await;
    }

    #[tokio::test]
    async fn a_turn_that_begins_at_the_last_moment_is_no_failed_setup() {
        let r = rig("late-turn").await;
        let mut noted = r.ctx.notes.subscribe();
        let (_, answer) = r.post("/setup", json!({"dir": r.dir.join("proj"), "model": "sonnet", "timeZone": "UTC"})).await;
        let name = answer["name"].as_str().unwrap();
        eventually("the guide is sent", || r.ctx.host.log.lines().iter().any(|l| l.contains(&format!("chat send {name}")))).await;
        let hub = hub_for(&r.ctx, name).await.unwrap();
        std::fs::write(r.dir.join("hold"), "").unwrap(); // tmux takes its time to say that the session is there
        tokio::time::pause();
        for _ in 0..61 {
            tokio::time::advance(Duration::from_secs(1)).await;
            tokio::task::spawn_blocking(|| std::thread::sleep(Duration::from_millis(20))).await.unwrap(); // or tmux runs out of time
        }
        tokio::time::resume();
        assert_eq!(hub.now().map(|n| n.busy), Some(false));
        claude_is(&r.dir, "busy");
        eventually("a turn runs", || hub.now().is_some_and(|n| n.busy)).await;
        std::fs::remove_file(r.dir.join("hold")).unwrap();
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert!(noted.try_recv().is_err());
        let chat = hub.subscribe(None, None).await.unwrap().backlog;
        assert!(!chat.iter().any(|f| f.contains("did not start")), "{chat:?}");
    }

    #[tokio::test]
    async fn a_change_starts_with_what_the_schedule_has() {
        let r = rig("change").await;
        let s = r.schedule().await;
        let body = json!({"id": s.id, "dir": "/elsewhere", "model": "opus", "effort": "max", "timeZone": "Asia/Jakarta"});
        assert_eq!(r.post("/setup", body).await.0, 200);
        let launch = r.read("tmux-args").lines().next().unwrap().to_string();
        assert!(launch.contains(&format!("-c {} claude ", s.dir)) && launch.contains("--model haiku --effort low"), "{launch}");
        eventually("the guide is sent", || r.read("pastes").contains(&format!("{} show {}\n", command(), s.id))).await;
        assert!(r.read("pastes").contains("\"model\": \"haiku\",\n  \"effort\": \"low\""));
        assert_eq!(load(&r.dir, &s.id).await.unwrap().unwrap(), s, "the chat changes it, not this");
    }

    #[tokio::test]
    async fn a_setup_that_cannot_work_launches_nothing() {
        let r = rig("no-setup").await;
        let s = r.schedule().await;
        let dir = r.dir.join("proj");
        for (body, why) in [
            (json!({"dir": dir, "model": "sonnet", "timeZone": "Mars/Base"}), "unknown time zone: Mars/Base"),
            (json!({"dir": dir, "model": "sonnet", "timeZone": "Etc/Unknown"}), "unknown time zone: Etc/Unknown"),
            (json!({"dir": dir, "model": "sonnet"}), "unknown time zone: "),
            (json!({"id": s.id, "timeZone": "Mars/Base"}), "unknown time zone: Mars/Base"),
            // A shell is no tool to talk to, and the guide would run in it line by line.
            (json!({"dir": dir, "model": "terminal", "timeZone": "UTC"}), "bad model: terminal"),
            (json!({"dir": dir, "model": "gpt-4", "timeZone": "UTC"}), "bad model: gpt-4"),
            // The schedule needs the full path, and gets this one.
            (json!({"dir": "proj", "model": "sonnet", "timeZone": "UTC"}), "bad path: proj"),
            (json!({"dir": "/no/such/cdash-folder", "model": "sonnet", "timeZone": "UTC"}), "not a directory: /no/such/cdash-folder"),
        ] {
            assert_eq!(r.refused("/setup", body).await, why);
        }
        assert_eq!(r.launches(), 0);
    }

    #[tokio::test]
    async fn a_guide_that_does_not_arrive_is_told() {
        // Never ready; it takes the guide and does nothing; its chat cannot even be read, and the user looks at it;
        // ended by the user, who knows.
        for (tag, status, end, notes) in [("no-guide", "busy", "", 1), ("no-turn", "idle", "", 1), ("no-chat", "", "looks", 0), ("no-guide-gone", "busy", "gone", 0)] {
            let r = rig(tag).await;
            claude_is(&r.dir, status);
            if status.is_empty() {
                std::fs::remove_file(r.dir.join("sessions/4242.json")).unwrap();
            }
            let mut noted = r.ctx.notes.subscribe();
            let (_, answer) = r.post("/setup", json!({"dir": r.dir.join("proj"), "model": "sonnet", "timeZone": "UTC"})).await;
            let name = answer["name"].as_str().unwrap();
            let mut focus = FocusGuard::new(&r.ctx, name);
            focus.set(end == "looks");
            if end == "gone" {
                std::fs::write(r.dir.join("gone"), "").unwrap();
            } else {
                eventually("its chat is opened", || r.ctx.chats.try_lock().is_ok_and(|chats| chats.contains_key(name))).await;
            }
            if status == "idle" {
                eventually("the guide is sent", || r.ctx.host.log.lines().iter().any(|l| l.contains(&format!("chat send {name}")))).await;
            }
            tokio::time::pause();
            // A second past its limit and no more, or the paused clock also ends the last question to tmux.
            tokio::time::sleep(Duration::from_secs(if status == "idle" { 61 } else { 91 })).await;
            tokio::time::resume();
            eventually("it gives up", || r.ctx.host.log.lines().iter().any(|l| l.contains(&format!("schedule setup {name}: ")))).await;
            tokio::time::sleep(Duration::from_millis(300)).await;
            let got: Vec<_> = std::iter::from_fn(|| noted.try_recv().ok()).map(|n| (n.session, n.project, n.kind)).collect();
            assert_eq!(got, vec![(name.to_string(), "proj".to_string(), NoteKind::Error); notes], "{tag}");
            if end != "gone" {
                let hub = hub_for(&r.ctx, name).await.unwrap();
                let chat = tokio::time::timeout(Duration::from_secs(10), hub.subscribe(None, None)).await.expect(tag).unwrap();
                let said = "\"text\":\"The setup did not start. End this session and try again.\"";
                assert_eq!(chat.backlog.iter().filter(|f| f.contains(said)).count(), 1, "{tag}: {:?}", chat.backlog);
            }
        }
    }

    #[tokio::test]
    async fn they_are_guarded_as_launch_is() {
        let r = rig("guards").await;
        let s = r.schedule().await;
        let client = reqwest::Client::new();
        // A page of another site can send a form without asking first, but no JSON.
        let launch = r.url.replace("schedules", "launch");
        for url in ROUTES[1..].iter().map(|route| format!("{}{route}", r.url)).chain([launch.clone()]) {
            for kind in ["text/plain", "application/x-www-form-urlencoded"] {
                let res = client.post(&url).header("content-type", kind).body(json!({"id": s.id}).to_string()).send().await.unwrap();
                assert_eq!(res.status(), 415, "{url} {kind}");
            }
        }
        let auth = AuthConfig::build(vec![GuardKind::Bearer], Some("s3cret".into()), "X-Forwarded-Email".into(), vec![]).unwrap();
        let addr = serve_router(router(Arc::clone(&r.ctx), Arc::new(auth), None, None)).await;
        let url = format!("http://{addr}/api/schedules");
        assert_eq!(client.get(&url).send().await.unwrap().status(), 401);
        for route in ROUTES[1..].iter().map(|route| format!("{url}{route}")).chain([format!("http://{addr}/api/launch")]) {
            assert_eq!(client.post(&route).json(&json!({"id": s.id})).send().await.unwrap().status(), 401, "{route}");
        }
        assert!(r.folder(&s.id).exists() && r.launches() == 0);
    }
}
