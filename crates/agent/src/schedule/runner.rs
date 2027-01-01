//! The loop that starts what is due, follows every run and ends the ones that are over. `rules` decides; this acts.

use super::rules::{closable, decide, ending, going, progress, Progress, Step};
use super::start::{send_first, turn_began, READY_WITHIN, TURN_WITHIN};
use super::text::opening;
use super::{folder, is_id, load_all, load_state, missing, new_id, save_state, Outcome, Run, Schedule, State, DEFAULT_EFFORT};
use crate::chat::hub;
use crate::chat::notify::{Kept, NoteKind, Sink};
use crate::chat::{hub_for, last_component, tmux_io};
use crate::collect::ctx::Ctx;
use crate::collect::fsio::try_lock;
use crate::collect::lookup::session_file_for;
use crate::collect::rename::rename;
use crate::collect::sessions::now_ms;
use crate::collect::spawn::{kill_session, launch_run};
use crate::collect::validate::Refused;
use crate::collect::{codex, opencode};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::File;
use std::io;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{oneshot, watch};

const LOOK_EVERY: Duration = Duration::from_secs(5);
const KEEP_RUNS: usize = 50;
const NEVER_REACHED: &str = "The agent stopped before the job reached the session.";
const GONE: &str = "The session was gone before the job was done.";
const STILL_GOING: &str = "The previous run is still going.";
const NO_LOCK: &str = "The agent cannot use a file it needs, so no schedule starts. See Logs.";
const UNREAD: &str = "The previous run's session cannot be read yet. Try again in a moment.";

/// What the rest of the agent sees of the loop.
#[derive(Default)]
pub struct Shared {
    /// This agent runs the schedules; another one on the same folder only shows them.
    pub owner: AtomicBool,
    /// Nor can this one tell whether another does: the lock cannot be opened or taken.
    pub no_lock: AtomicBool,
    /// The sessions of the open runs, each with the id of its schedule.
    pub runs: Mutex<HashMap<String, String>>,
    /// The loop's own notes, for who is not there yet.
    pub kept: Kept,
    /// Whoever changes a state holds this until it is saved, the loop for a whole tick. So nobody writes over another.
    book: tokio::sync::Mutex<Book>,
    /// What went wrong and is in the log: the loop would repeat it every 5 s.
    said: Mutex<HashSet<String>>,
    /// Sessions the user ended, runs or not, until that is written down.
    ended: Mutex<HashSet<String>>,
}

#[derive(Default)]
struct Book {
    /// `cdash-schedules.lock`. A start that is under way holds it too, as it still writes.
    lock: Option<Arc<File>>,
    /// By schedule id.
    jobs: BTreeMap<String, Job>,
    /// Runs of deleted schedules and of damaged states, until their sessions carry no mark any more.
    // Not simply every mark of no open run: nothing in a session tells whether an agent on another folder started it.
    // shortcut: forgotten when the agent stops; have `delete` take the marks away if one is ever left.
    left: HashSet<String>,
    /// Schedules that could not be read at the last look.
    broken: HashSet<String>,
    /// One is in no job, as it or its state could not be read yet.
    unread: bool,
}

struct Job {
    schedule: Schedule,
    /// The one that counts, also while it cannot be saved.
    state: State,
    /// What `state.json` holds.
    saved: State,
    /// Runs whose message this agent is about to send.
    starting: HashSet<String>,
    /// The other open runs, by id.
    seen: HashMap<String, Seen>,
    /// The due time whose run could not be saved, and so did not start.
    unsaved: Option<i64>,
}

struct Seen {
    look: Look,
    /// Epoch ms.
    since: i64,
    /// The state agrees with it.
    counts: bool,
}

impl Seen {
    /// The stored state may be trusted. Also when the chat was silent for long, or the schedule would be quiet for good.
    fn settled(&self, now: i64) -> bool {
        self.counts || (self.look == Look::Silent && now - self.since >= ms(READY_WITHIN))
    }
}

#[derive(Debug, PartialEq)]
enum Look {
    /// Its chat was not read yet, or tmux does not answer.
    Silent,
    Gone,
    /// And whether something runs in the background: when that ends, the tool can begin another turn a moment later.
    Says(Progress, bool),
}

/// tmux sessions, each with the run it is marked with, and whether somebody is attached to it.
type Marks = Vec<(String, String, bool)>;

pub fn spawn(ctx: Arc<Ctx>, mut stop: watch::Receiver<bool>) {
    tokio::spawn(async move {
        let mut every = tokio::time::interval(LOOK_EVERY);
        every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                _ = stop.changed() => break,
                _ = every.tick() => tick(&ctx, now_ms() as i64).await,
            }
        }
        let mut book = ctx.schedules.book.lock().await;
        // A click while the last tick ran.
        // shortcut: `Bound::stop` does not wait for this task, so an app that quits during a tick can lose it; have it wait if that shows.
        book.write_ended(&ctx).await;
        // An app can start its server again in the same process.
        book.lock = None;
        ctx.schedules.owner.store(false, Ordering::Relaxed);
    });
}

/// One look at everything. Without a schedule and an open run it never calls tmux.
pub(crate) async fn tick(ctx: &Arc<Ctx>, now: i64) {
    let mut book = ctx.schedules.book.lock().await;
    let mut no_lock = false;
    if book.lock.is_none() {
        match try_lock(&ctx.claude_dir.join("cdash-schedules.lock")) {
            Ok(lock) => book.lock = lock.map(Arc::new),
            Err(e) => {
                no_lock = true;
                complain(ctx, format!("cannot take cdash-schedules.lock, so no schedule runs: {e}"));
            }
        }
    }
    ctx.schedules.owner.store(book.lock.is_some(), Ordering::Relaxed);
    ctx.schedules.no_lock.store(no_lock, Ordering::Relaxed);
    let Some(lock) = book.lock.clone() else {
        ctx.schedules.ended.lock().unwrap_or_else(|e| e.into_inner()).clear(); // nothing here will ask for them
        return;
    };
    let readable = book.read(ctx, now).await;
    let open = !book.left.is_empty() || book.jobs.values().any(|job| job.state.runs.iter().any(|r| r.open));
    let marks = if open { marks(ctx).await } else { None };
    if let Some(marks) = &marks {
        for (name, ..) in marks.iter().filter(|(_, mark, _)| book.left.contains(mark)) {
            unmark(ctx, name).await;
        }
        book.left.retain(|run| marks.iter().any(|(_, mark, _)| mark == run));
    }
    for (id, job) in &mut book.jobs {
        let settled = job.follow(ctx, marks.as_ref(), now).await;
        job.close(ctx, marks.as_ref(), now).await;
        let mut done = job.save(ctx).await;
        if settled && readable.contains(id) {
            done = done.and(job.decide(ctx, &lock, now).await);
        }
        if let Err(e) = done {
            complain(ctx, format!("schedule {id}: its runs cannot be saved, so none starts: {e}"));
        }
    }
    publish(ctx, &book);
}

/// Starts it now. The session's name, once launched.
pub async fn run_now(ctx: &Arc<Ctx>, id: &str) -> Result<String, Refused> {
    let refuse = |why: &str| Refused::BadRequest(why.into());
    let launched = {
        let mut book = ctx.schedules.book.lock().await;
        let lock = book.lock.clone().ok_or_else(|| {
            let no_lock = ctx.schedules.no_lock.load(Ordering::Relaxed);
            refuse(if no_lock { NO_LOCK } else { "Another agent on this computer runs the schedules." })
        })?;
        let now = now_ms() as i64;
        // It may have been saved a moment ago.
        let readable = book.read(ctx, now).await;
        let job = book.jobs.get_mut(id).filter(|_| readable.contains(id));
        let job = job.ok_or_else(|| refuse("There is no such schedule, or it cannot be read."))?;
        if let Some(why) = job.in_the_way(ctx, now).await {
            return Err(refuse(why));
        }
        job.start(ctx, &lock, None, now).await.map_err(|e| Refused::Failed(format!("Could not save the run: {e}")))?
    };
    launched.await.unwrap_or_else(|_| Err(Refused::Failed("The start broke off.".into())))
}

/// The user ended this session from the dashboard: if it was a run, that is no failure. Written down at once, as the agent
/// can be killed before the next look; only while a tick runs is it left to the next one, so that nobody waits.
// shortcut: ended through a second agent on this folder it still counts as one, leave it a note in the schedule's folder if that shows.
pub async fn ended_by_user(ctx: &Arc<Ctx>, session: &str) {
    ctx.schedules.ended.lock().unwrap_or_else(|e| e.into_inner()).insert(session.into());
    ctx.schedules.kept.forget(session);
    if let Ok(mut book) = ctx.schedules.book.try_lock() {
        book.write_ended(ctx).await;
        publish(ctx, &book);
    }
}

impl Book {
    /// Reads the schedules, the state of each new one, and what the user ended; from then on the state in memory counts.
    /// The ids of the schedules that can be read.
    async fn read(&mut self, ctx: &Arc<Ctx>, now: i64) -> HashSet<String> {
        let (schedules, broken) = load_all(&ctx.claude_dir).await;
        // Files are replaced in one step, so one that fails twice is not just being written.
        for id in broken.iter().filter(|id| self.broken.contains(*id)) {
            if complain(ctx, format!("schedule {id}: its schedule.json cannot be read, so it does not run")) {
                let project = self.jobs.get(id).map_or("Schedule".into(), |job| job.schedule.name.clone());
                Sink { ctx: Arc::clone(ctx), project }.note_and_keep(&format!("schedule-{id}"), NoteKind::Error);
            }
        }
        self.broken = broken.into_iter().collect();
        let readable: HashSet<String> = schedules.iter().map(|s| s.id.clone()).collect();
        for id in self.jobs.keys().filter(|id| !readable.contains(*id)).cloned().collect::<Vec<_>>() {
            // Only a folder that is gone is a deleted schedule: a file or a list that cannot be read says nothing.
            let Some(folder) = folder(&ctx.claude_dir, &id) else { continue };
            if !matches!(tokio::fs::try_exists(folder).await, Ok(false)) {
                continue;
            }
            // Their sessions go on as ordinary ones.
            self.left.extend(self.jobs.remove(&id).into_iter().flat_map(|job| job.state.runs).filter(|r| r.open).map(|r| r.id));
        }
        for s in schedules {
            if let Some(job) = self.jobs.get_mut(&s.id) {
                job.schedule = s;
                continue;
            }
            match first_state(ctx, &s, now, &mut self.left).await {
                Ok(state) => {
                    let (saved, starting, seen) = (state.clone(), HashSet::new(), HashMap::new());
                    self.jobs.insert(s.id.clone(), Job { schedule: s, state, saved, starting, seen, unsaved: None });
                }
                Err(e) => {
                    if complain(ctx, format!("schedule {}: its runs cannot be read, so none starts: {e}", s.id)) {
                        note(ctx, &s, None, NoteKind::Error);
                    }
                }
            }
        }
        self.unread = readable.iter().chain(&self.broken).any(|id| !self.jobs.contains_key(id));
        self.write_ended(ctx).await;
        readable
    }

    /// Writes down which runs the user ended. Without the lock the state is another agent's.
    async fn write_ended(&mut self, ctx: &Ctx) {
        if self.lock.is_none() {
            return;
        }
        {
            let mut ended = ctx.schedules.ended.lock().unwrap_or_else(|e| e.into_inner());
            for job in self.jobs.values_mut() {
                for run in job.state.runs.iter_mut().filter(|r| r.open && r.session.as_ref().is_some_and(|name| ended.remove(name))) {
                    if run.outcome.is_none() {
                        (run.outcome, run.ended) = (Some(Outcome::Stopped), Some(now_ms() as i64));
                    }
                    (run.open, run.blocked) = (false, false);
                    job.starting.remove(&run.id);
                }
            }
            // A later run could get the same name. But one of these may be a run that is just being launched, or not read yet.
            if !self.unread && self.jobs.values().all(|job| job.starting.is_empty()) {
                ended.clear();
            }
        }
        for job in self.jobs.values_mut() {
            let _ = job.save(ctx).await; // the loop tries again, and says so
        }
    }
}

/// The state a schedule left on disk. One that is damaged is set aside: with everything until now handled, the job
/// neither repeats nor stops for good.
async fn first_state(ctx: &Arc<Ctx>, s: &Schedule, now: i64, left: &mut HashSet<String>) -> io::Result<State> {
    let damage = match load_state(&ctx.claude_dir, &s.id).await {
        Err(e) if e.kind() == io::ErrorKind::InvalidData => e,
        read => return read,
    };
    // Copied, then written over: a crash in between must not leave a schedule without a state, which would run again.
    let folder = folder(&ctx.claude_dir, &s.id).ok_or_else(missing)?;
    let broken = folder.join("state.broken.json");
    tokio::fs::copy(folder.join("state.json"), &broken).await?;
    // Its runs are forgotten, so their sessions go on as ordinary ones. What is still there of the file names them.
    let text = tokio::fs::read(broken).await?;
    left.extend(String::from_utf8_lossy(&text).split('"').filter(|id| is_id(id)).map(String::from));
    let state = State { handled: now, runs: Vec::new() };
    save_state(&ctx.claude_dir, &s.id, &state).await?;
    ctx.host.log.push(format!("schedule {}: state.json was damaged and is now state.broken.json: {damage}", s.id));
    note(ctx, s, None, NoteKind::Error);
    Ok(state)
}

impl Job {
    async fn save(&mut self, ctx: &Ctx) -> io::Result<()> {
        if self.state != self.saved {
            save_state(&ctx.claude_dir, &self.schedule.id, &self.state).await?;
            self.saved = self.state.clone();
        }
        Ok(())
    }

    fn add(&mut self, run: Run) {
        let runs = &mut self.state.runs;
        runs.push(run);
        let mut extra = runs.len().saturating_sub(KEEP_RUNS);
        // One that is not over stays, or it would no longer hold up the next.
        runs.retain(|r| {
            let drop = extra > 0 && !r.open && r.outcome.is_some();
            extra -= usize::from(drop);
            !drop
        });
    }

    async fn decide(&mut self, ctx: &Arc<Ctx>, lock: &Arc<File>, now: i64) -> io::Result<()> {
        match decide(&self.schedule, &self.state, now) {
            Step::Wait => Ok(()),
            Step::Start { due } => self.start(ctx, lock, Some(due), now).await.map(drop),
            Step::Skip { due, reason, notify } => {
                // Too late by now, but nothing was off.
                let reason = if self.unsaved == Some(due) && !going(&self.state) { "the agent could not save the run".into() } else { reason };
                let (outcome, reason) = (Some(Outcome::Skipped), Some(reason));
                self.add(Run { id: new_id()?, due: Some(due), started: now, outcome, reason, ended: Some(now), ..Run::default() });
                self.state.handled = due;
                // Before the save: one that fails must not lose the note, and this due time is not looked at again.
                if notify {
                    note(ctx, &self.schedule, None, NoteKind::Missed);
                }
                self.save(ctx).await
            }
        }
    }

    /// Writes the run down, then starts it in a task of its own. The answer is the session's name, or why there is none.
    async fn start(&mut self, ctx: &Arc<Ctx>, lock: &Arc<File>, due: Option<i64>, now: i64) -> io::Result<oneshot::Receiver<Result<String, Refused>>> {
        let run = Run { id: new_id()?, due, started: now, open: true, ..Run::default() };
        let before = self.state.clone();
        self.state.handled = due.unwrap_or(before.handled);
        self.add(run.clone());
        // On disk before anything starts, or a crash would start it twice.
        if let Err(e) = self.save(ctx).await {
            self.state = before;
            self.unsaved = due.or(self.unsaved);
            return Err(e);
        }
        self.starting.insert(run.id.clone());
        let (launched, name) = oneshot::channel();
        tokio::spawn(launch(Arc::clone(ctx), Arc::clone(lock), self.schedule.clone(), run, launched));
        Ok(name)
    }

    /// Why none may be started by hand now. The state is up to 5 s old, so the open runs are asked once more.
    async fn in_the_way(&mut self, ctx: &Arc<Ctx>, now: i64) -> Option<&'static str> {
        if going(&self.state) {
            return Some(STILL_GOING);
        }
        let marks = if self.state.runs.iter().any(|r| r.open) { marks(ctx).await } else { None };
        for run in self.state.runs.iter_mut().filter(|r| r.open) {
            let (look, _) = look(ctx, run, marks.as_ref()).await;
            if matches!(look, Look::Says(Progress::Going, _)) {
                return Some(STILL_GOING);
            }
            let trusted = |seen: &Seen| seen.settled(now) && (look != Look::Silent || seen.look == Look::Silent);
            if !self.seen.get(&run.id).is_some_and(trusted) {
                return Some(UNREAD);
            }
        }
        None
    }

    /// Asks every open run how it is and writes that down. Whether the state agrees with all of them now.
    async fn follow(&mut self, ctx: &Arc<Ctx>, marks: Option<&Marks>, now: i64) -> bool {
        let (mut settled, mut seen, mut unmarked) = (true, HashMap::new(), Vec::new());
        for run in self.state.runs.iter_mut().filter(|r| r.open && !self.starting.contains(&r.id)) {
            let (look, chat) = look(ctx, run, marks).await;
            let before = self.seen.remove(&run.id);
            let same = before.as_ref().is_some_and(|b| b.look == look);
            let counts = match look {
                Look::Silent => false,
                // Not a chat's first answer: Claude's lacks its status, cards and tasks.
                Look::Says(Progress::Going | Progress::Blocked, _) => before.as_ref().is_some_and(|b| b.look != Look::Silent),
                // These end the run, so they must hold: between a subagent's end and the turn it triggers nothing seems
                // to run, and `ended_by_user` comes a moment after the session is gone.
                _ => same,
            };
            let since = before.filter(|_| same).map_or(now, |b| b.since);
            let marked = marks.into_iter().flatten().any(|(_, mark, _)| *mark == run.id);
            if counts {
                act(ctx, &self.schedule, run, &look, chat.as_ref(), marked).await;
            }
            // The mark refuses its prompts, which is right only while it works alone.
            let alone = match &look {
                Look::Says(Progress::Blocked | Progress::Regular, _) => false,
                Look::Says(Progress::Ended(outcome, _), background) if counts => *outcome != Outcome::Asked && *background,
                _ => true,
            };
            if marked && !alone {
                unmarked.extend(run.session.clone());
            }
            let now_seen = Seen { look, since, counts };
            settled &= now_seen.settled(now);
            seen.insert(run.id.clone(), now_seen);
        }
        self.seen = seen;
        if !unmarked.is_empty() {
            // Without its mark a run is found only by its name. A save that fails is tried again, and logged, by `tick`.
            let _ = self.save(ctx).await;
            for name in unmarked.iter().filter(|name| self.saved.runs.iter().any(|r| r.session.as_ref() == Some(name))) {
                unmark(ctx, name).await;
            }
        }
        settled
    }

    /// Ends the runs a later one made superfluous, unless somebody looks at one or something still runs in it.
    async fn close(&mut self, ctx: &Arc<Ctx>, marks: Option<&Marks>, now: i64) {
        let Some(marks) = marks else { return };
        for id in closable(&self.state.runs) {
            let Some(run) = self.state.runs.iter_mut().find(|r| r.id == id) else { continue };
            // Asked once more: if the user wrote since, it is theirs.
            let (look, _) = look(ctx, run, Some(marks)).await;
            let seen = self.seen.get(&id).filter(|s| s.look == look);
            let over = match look {
                Look::Says(Progress::Ended(..), false) => seen.is_some_and(|s| s.counts),
                // A tool that waits at its login has no chat to read, and the job never reached it.
                Look::Silent => run.sent.is_none() && seen.is_some_and(|s| s.settled(now)),
                _ => false,
            };
            let looks = |name: &String| ctx.focused(name) || marks.iter().any(|(n, _, attached)| n == name && *attached);
            let Some(name) = run.session.clone().filter(|name| over && !looks(name)) else { continue };
            if kill_session(ctx, &name).await.is_ok() {
                run.open = false;
            }
        }
    }
}

/// `None` when tmux did not answer.
async fn marks(ctx: &Ctx) -> Option<Marks> {
    let args = ["list-sessions", "-F", "#{session_name}|#{session_attached}|#{@cdash_schedule}"];
    let read = |l: &str| {
        let (rest, mark) = l.rsplit_once('|')?;
        let (name, attached) = rest.rsplit_once('|')?;
        Some((name.into(), mark.into(), attached.parse().is_ok_and(|n: u32| n > 0)))
    };
    match ctx.runner.run_checked("tmux", &args, "tmux list-sessions").await {
        Ok(out) => Some(out.lines().filter_map(read).collect()),
        // tmux's word for "no server runs", so no session does either.
        Err(e) if e.ends_with(": exit 1") => Some(Vec::new()),
        Err(_) => None,
    }
}

/// Removes the mark, so that Claude's permission prompts reach the user again. If that fails, the next list still shows it.
async fn unmark(ctx: &Ctx, name: &str) {
    ctx.runner.run("tmux", &["set-option", "-u", "-t", name, "@cdash_schedule"], "tmux set-option").await;
}

async fn look(ctx: &Arc<Ctx>, run: &mut Run, marks: Option<&Marks>) -> (Look, Option<hub::Now>) {
    let Some(marks) = marks else { return (Look::Silent, None) };
    // The mark first: an agent that stopped right after the launch did not save the name.
    let marked = marks.iter().find(|(_, mark, _)| *mark == run.id);
    let Some((name, ..)) = marked.or_else(|| marks.iter().find(|(name, ..)| run.session.as_ref() == Some(name))) else {
        return (Look::Gone, None);
    };
    run.session = Some(name.clone());
    // This also keeps its chat open when no device wants notes.
    let Some(chat) = hub_for(ctx, name).await.ok().and_then(|hub| hub.now()) else { return (Look::Silent, None) };
    read_times(run, &chat);
    (Look::Says(progress(run, &chat), chat.background), Some(chat))
}

/// What the chat tells of the run's own message, and of the newest end that a hub told the user of.
fn read_times(run: &mut Run, chat: &hub::Now) {
    let whole = |t: Option<f64>| t.map(|t| t as i64);
    let turn = &chat.turn;
    if run.sent.is_none() && run.outcome.is_none() && whole(turn.started).is_some_and(|t| t >= run.started) {
        // The agent stopped after the message went and before that was saved.
        run.sent = Some(run.started);
    }
    let Some(sent) = run.sent else { return };
    if run.prompted.is_none() {
        // A message that came later than the start waits for one is the user's, and has to count as newer than the run's.
        let within = if sent == run.started { READY_WITHIN + TURN_WITHIN } else { TURN_WITHIN };
        let since = |t: Option<f64>| whole(t).filter(|t| *t >= sent);
        run.prompted = since(turn.prompted).map(|newest| {
            // One the user sent mid-turn is newer than the turn, which the run's own began.
            let own = since(turn.started).map_or(newest, |started| newest.min(started));
            if own - sent <= ms(within) { own } else { sent }
        });
    }
    if turn.live {
        run.ended = whole(turn.ended).filter(|t| *t >= sent).or(run.ended);
    }
}

/// Writes down how a run is.
async fn act(ctx: &Arc<Ctx>, s: &Schedule, run: &mut Run, look: &Look, chat: Option<&hub::Now>, marked: bool) {
    let (Look::Says(progress, _), Some(chat)) = (look, chat) else {
        if run.outcome.is_none() {
            fail(ctx, s, run, if run.sent.is_some() { GONE } else { NEVER_REACHED });
        }
        (run.open, run.blocked) = (false, false);
        return;
    };
    let session = run.session.clone().unwrap_or_default();
    if run.sent.is_some() && run.sid.is_none() {
        run.sid = name_it(ctx, s, &session).await;
    }
    match progress {
        // The agent stopped while it was being started. As long as it works its message may still turn up; a dialog that
        // needs the user counts as busy too, and would hold up every later run.
        Progress::Going if run.sent.is_none() && (!chat.busy || chat.blocked.is_some()) => fail(ctx, s, run, NEVER_REACHED),
        Progress::Going => {
            run.answered |= run.blocked;
            (run.blocked, run.outcome, run.reason) = (false, None, None);
        }
        Progress::Blocked => (run.blocked, run.outcome, run.reason) = (true, None, None),
        Progress::Ended(outcome, reason) => {
            (run.outcome, run.reason) = (Some(*outcome), reason.clone());
            tell(ctx, s, run, chat);
        }
        Progress::Regular => {
            if run.outcome.is_none() {
                let (outcome, reason) = ending(&chat.turn);
                (run.outcome, run.reason) = (Some(outcome), reason);
                tell(ctx, s, run, chat);
            }
            // Not theirs yet as long as their prompts are refused.
            if !marked {
                (run.open, run.blocked) = (false, false);
            }
        }
    }
}

/// Sends the note of a turn that ended with no agent there: a chat that is read back sends none.
fn tell(ctx: &Arc<Ctx>, s: &Schedule, run: &mut Run, chat: &hub::Now) {
    let turn = &chat.turn;
    let Some(ended) = turn.ended.map(|t| t as i64).filter(|t| run.sent.is_some_and(|sent| *t >= sent)) else { return };
    // By when the turn began: Codex and OpenCode read an end back with another time.
    let told = run.ended.is_some_and(|told| turn.started.is_none_or(|t| t as i64 <= told));
    // In a turn that runs by now the user is there.
    if !told && !chat.busy {
        let kind = match run.outcome {
            Some(Outcome::Failed) => NoteKind::Error,
            Some(Outcome::Asked) => NoteKind::Ask,
            _ => NoteKind::Done,
        };
        note(ctx, s, run.session.as_deref(), kind);
    }
    run.ended = Some(ended);
}

fn fail(ctx: &Arc<Ctx>, s: &Schedule, run: &mut Run, reason: &str) {
    ctx.host.log.push(format!("schedule {}: run {} failed: {reason}", s.id, run.id));
    (run.outcome, run.reason, run.ended) = (Some(Outcome::Failed), Some(reason.into()), Some(now_ms() as i64));
    note(ctx, s, run.session.as_deref(), NoteKind::Error);
}

/// Without a session the note is the schedule's.
fn note(ctx: &Arc<Ctx>, s: &Schedule, session: Option<&str>, kind: NoteKind) {
    let own = format!("schedule-{}", s.id);
    let project = session.and_then(|_| last_component(&s.dir)).unwrap_or_else(|| s.name.clone());
    Sink { ctx: Arc::clone(ctx), project }.note_and_keep(session.unwrap_or(&own), kind);
}

/// Gives the session the schedule's name. The id of its conversation, once that worked.
async fn name_it(ctx: &Ctx, s: &Schedule, session: &str) -> Option<String> {
    let pid = tmux_io::pane(&ctx.runner, session).await?.pid;
    let (tool, sid) = if let Some(o) = opencode::snapshot(ctx, session, pid).await {
        ("opencode", o.sid?)
    } else if let Some(c) = codex::snapshot(ctx, session, pid).await {
        ("codex", c.sid?)
    } else {
        ("claude", session_file_for(&ctx.claude_dir, pid).await?.session_id?)
    };
    // Claude has no conversation before its first message was written.
    rename(ctx, tool, &sid, &s.dir, &s.name).await.ok()?;
    Some(sid)
}

/// Launches a run that was written down and sends its message.
async fn launch(ctx: Arc<Ctx>, _lock: Arc<File>, s: Schedule, run: Run, launched: oneshot::Sender<Result<String, Refused>>) {
    let effort = s.effort.as_deref().unwrap_or(DEFAULT_EFFORT);
    let name = match launch_run(&ctx, &s.dir, &s.model, effort, s.variant.as_deref(), &run.id).await {
        Ok(name) => name,
        Err(e) => {
            let (Refused::BadRequest(why) | Refused::Failed(why)) = &e;
            // Left open: if a slow tmux made the session after all, the loop finds it by its mark.
            change(&ctx, &s, &run.id, |run| fail(&ctx, &s, run, why)).await;
            let _ = launched.send(Err(e));
            return;
        }
    };
    ctx.forget_running();
    change(&ctx, &s, &run.id, |run| run.session = Some(name.clone())).await;
    let _ = launched.send(Ok(name.clone()));
    let began = match send_first(&ctx, &name, &opening(&s, &run)).await {
        Ok((hub, sent)) => {
            change(&ctx, &s, &run.id, |run| run.sent = Some(sent)).await;
            let began = turn_began(&hub, sent).await;
            if let Some(chat) = hub.now().filter(|_| began.is_ok()) {
                // Before the user writes: OpenCode does not tell a message sent mid-turn from the one that began it.
                change(&ctx, &s, &run.id, |run| read_times(run, &chat)).await;
            }
            began
        }
        Err(e) => Err(e),
    };
    if let Err(why) = began {
        // Not when the user ended it: the loop writes that down.
        let ended = ctx.schedules.ended.lock().unwrap_or_else(|e| e.into_inner()).contains(&name);
        change(&ctx, &s, &run.id, |run| if run.outcome.is_none() && !ended { fail(&ctx, &s, run, &why) }).await;
    }
}

/// Changes a run that is being started; the loop follows it once its message went or it failed.
async fn change(ctx: &Arc<Ctx>, s: &Schedule, run: &str, f: impl FnOnce(&mut Run)) {
    let mut book = ctx.schedules.book.lock().await;
    let Some(job) = book.jobs.get_mut(&s.id) else {
        book.left.insert(run.into()); // its schedule was deleted meanwhile
        return;
    };
    if let Some(run) = job.state.runs.iter_mut().find(|r| r.id == run) {
        f(run);
        if run.sent.is_some() || run.outcome.is_some() {
            job.starting.remove(&run.id);
        }
    }
    if let Err(e) = job.save(ctx).await {
        complain(ctx, format!("schedule {}: {e}", s.id)); // the loop tries again
    }
    publish(ctx, &book);
}

/// Tells the session list which sessions are runs.
fn publish(ctx: &Ctx, book: &Book) {
    let open = |job: &Job| job.state.runs.iter().filter(|r| r.open).filter_map(|r| r.session.clone()).collect::<Vec<_>>();
    let runs = book.jobs.iter().flat_map(|(id, job)| open(job).into_iter().map(|name| (name, id.clone()))).collect();
    let mut shown = ctx.schedules.runs.lock().unwrap_or_else(|e| e.into_inner());
    if *shown != runs {
        *shown = runs;
        ctx.changed();
    }
}

/// Logs it once. Whether this was the first time.
fn complain(ctx: &Ctx, what: String) -> bool {
    let first = ctx.schedules.said.lock().unwrap_or_else(|e| e.into_inner()).insert(what.clone());
    if first {
        ctx.host.log.push(what);
    }
    first
}

fn ms(d: Duration) -> i64 {
    d.as_millis() as i64
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chat::claude::tests::ctx_with_path;
    use crate::chat::hub::{Attachment, Engine, EngineMsg, Hub, NotSent, Sent};
    use crate::chat::notify::Note;
    use crate::chat::tmux_io::tests::{eventually, install_stub, tempfile_path};
    use crate::collect::ctx::FocusGuard;
    use crate::collect::lookup::custom_title;
    use crate::parse::paths::project_dir_name;
    use crate::schedule::clock::tests::jakarta;
    use crate::schedule::{create, delete, load, Day, Late, When};
    use jiff::Timestamp;
    use serde_json::{json, Value};
    use std::path::PathBuf;
    use std::sync::atomic::AtomicUsize;
    use tokio::sync::{broadcast, mpsc};

    const ID: &str = "0a1b2c3d";
    const MINUTE: i64 = 60_000;

    /// Its sessions are files: `tmux/<name>` holds the mark, `pid/<name>` the pid. A new one is a Claude that is idle.
    const TMUX: &str = r##"#!/bin/sh
PATH=/usr/bin:/bin
cd 'DIR' || exit 1
printf '%s\n' "$*" >> tmux-args
t=${3#=}
case "$1" in
new-session)
    cat cdash-schedules/*/state.json >> at-launch
    [ -e slow ] && sleep 0.5
    echo >> pids; pid=$((4000 + $(wc -l < pids)))
    for mark do :; done
    name=$4 dir=$6
    while [ "$1" != --session-id ]; do shift; done
    printf '{"sessionId":"%s","cwd":"%s","status":"idle"}' "$2" "$dir" > "sessions/$pid.json"
    [ -e late ] && mv "sessions/$pid.json" .
    echo "$pid" > "pid/$name"; printf %s "$mark" > "tmux/$name" ;;
list-sessions)
    [ -e silent ] && exit 2
    [ -n "$(ls tmux)" ] || exit 1
    [ -e attached ] && read -r looks < attached
    for f in tmux/*; do n=${f#tmux/}; [ "$n" = "$looks" ]; printf '%s|%s|%s\n' "$n" $((1 - $?)) "$(cat "$f")"; done ;;
display-message) t=${4#=}; t=${t%:}; [ -e "tmux/$t" ] || exit 1; echo "$(cat "pid/$t")|||DIR/proj" ;;
has-session) [ -e "tmux/$t" ] || exit 1 ;;
kill-session) rm "tmux/$t" ;;
set-option) [ -e busy ] && exit 1; : > "tmux/$4" ;;
esac
"##;

    /// An agent on a folder of its own, with that tmux.
    struct Rig {
        ctx: Arc<Ctx>,
        dir: PathBuf,
        notes: broadcast::Receiver<Note>,
        /// When the schedules of these tests are due first, epoch ms.
        due: i64,
        /// The time of the next tick.
        now: i64,
    }

    fn agent_on(dir: PathBuf, due: i64, now: i64) -> Rig {
        let ctx = ctx_with_path(dir.clone(), dir.join("bin").to_string_lossy().into_owned());
        Rig { notes: ctx.notes.subscribe(), ctx, dir, due, now }
    }

    fn rig(tag: &str) -> Rig {
        let dir = tempfile_path(&format!("runner-{tag}"));
        std::fs::create_dir_all(&dir).unwrap();
        let dir = dir.canonicalize().unwrap();
        for sub in ["sessions", "tmux", "pid", "proj"] {
            std::fs::create_dir_all(dir.join(sub)).unwrap();
        }
        install_stub(&dir, "tmux", &TMUX.replace("DIR", &dir.to_string_lossy()));
        let due = now_ms() as i64 / MINUTE * MINUTE;
        agent_on(dir, due, due + 1_000)
    }

    fn typed(text: &str) -> Value {
        json!({"type":"user","promptSource":"typed","message":{"role":"user","content":text}})
    }

    fn says(text: &str) -> Value {
        json!({"type":"assistant","message":{"id":"m","role":"assistant","content":[{"type":"text","text":text}]}})
    }

    fn end() -> Value {
        json!({"type":"system","subtype":"turn_duration","durationMs":5})
    }

    fn overloaded() -> Value {
        let mut v = says("API Error: overloaded");
        v["isApiErrorMessage"] = json!(true);
        v
    }

    /// Something runs in the background, or is over.
    fn task(kind: &str, runs: bool) -> Value {
        if runs {
            return json!({"type":"attachment","attachment":{"type":"task_status","status":"running","taskId":"b1","taskType":kind,"description":"x"}});
        }
        let text = "<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>";
        json!({"type":"user","promptSource":"system","message":{"role":"user","content":text}})
    }

    impl Rig {
        async fn tick(&mut self) {
            tick(&self.ctx, self.now).await;
            self.now += 5_000;
        }

        async fn ticks(&mut self, n: usize) {
            for _ in 0..n {
                self.tick().await;
            }
        }

        /// To the moment the schedules are due the `n`th time after the first.
        fn at_due(&mut self, n: i64) {
            self.now = self.due + n * MINUTE + 1_000;
        }

        /// A schedule that is due in this minute and the next three.
        async fn schedule(&self, id: &str, change: impl FnOnce(&mut Schedule)) -> Schedule {
            let at = |n| Timestamp::from_millisecond(self.due + n * MINUTE).unwrap().strftime("%H:%M").to_string();
            let mut times: Vec<String> = (0..4).map(at).collect();
            times.sort();
            let days = vec![Day::Mon, Day::Tue, Day::Wed, Day::Thu, Day::Fri, Day::Sat, Day::Sun];
            let mut s = Schedule {
                id: id.into(),
                name: format!("Job {id}"),
                dir: self.dir.join("proj").to_string_lossy().into_owned(),
                instructions: "Fetch the data.".into(),
                when: When::Weekly { days, times },
                time_zone: "UTC".into(),
                since: self.due - 1,
                ..jakarta()
            };
            change(&mut s);
            create(&self.dir, &s).await.unwrap();
            s
        }

        fn folder(&self) -> PathBuf {
            self.dir.join("cdash-schedules").join(ID)
        }

        /// What `state.json` holds.
        async fn state(&self) -> State {
            load_state(&self.dir, ID).await.unwrap()
        }

        async fn last(&self) -> Run {
            self.state().await.runs.last().cloned().expect("a run")
        }

        /// Waits until the newest run is on disk like this.
        async fn until(&self, what: &str, f: impl Fn(&Run) -> bool) -> Run {
            for _ in 0..600 {
                if let Some(run) = self.state().await.runs.last().filter(|r| f(r)) {
                    return run.clone();
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            panic!("never happened: {what}: {:?}", self.state().await);
        }

        fn tmux(&self) -> String {
            std::fs::read_to_string(self.dir.join("tmux-args")).unwrap_or_default()
        }

        /// How often tmux was called with a line like this.
        fn called(&self, line: &str) -> usize {
            self.tmux().lines().filter(|l| l.starts_with(line)).count()
        }

        fn alive(&self, name: &str) -> bool {
            self.dir.join("tmux").join(name).exists()
        }

        /// Its prompts are refused.
        fn marked(&self, name: &str) -> bool {
            std::fs::read_to_string(self.dir.join("tmux").join(name)).is_ok_and(|mark| !mark.is_empty())
        }

        /// tmux refuses to take a mark away.
        fn keeps_marks(&self, keeps: bool) {
            let flag = self.dir.join("busy");
            if keeps { std::fs::write(flag, "").unwrap() } else { std::fs::remove_file(flag).unwrap() }
        }

        fn runs(&self) -> HashMap<String, String> {
            self.ctx.schedules.runs.lock().unwrap().clone()
        }

        /// Session and kind of each note since the last call.
        fn noted(&mut self) -> Vec<(String, &'static str)> {
            std::iter::from_fn(|| self.notes.try_recv().ok()).map(|n| (n.session, n.kind.as_str())).collect()
        }

        fn session_file(&self, name: &str) -> (PathBuf, Value) {
            let pid = std::fs::read_to_string(self.dir.join("pid").join(name)).unwrap();
            let file = self.dir.join("sessions").join(format!("{}.json", pid.trim()));
            let v = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
            (file, v)
        }

        /// Claude's own word for what it does.
        fn status(&self, name: &str, status: &str) {
            let (file, mut v) = self.session_file(name);
            v["status"] = json!(status);
            std::fs::write(file.with_extension("tmp"), v.to_string()).unwrap();
            std::fs::rename(file.with_extension("tmp"), file).unwrap();
        }

        /// Claude writes these records into the conversation, at `at`.
        fn writes_at(&self, name: &str, at: i64, records: &[Value]) {
            static N: AtomicUsize = AtomicUsize::new(0);
            let (_, v) = self.session_file(name);
            let dir = self.dir.join("projects").join(project_dir_name(v["cwd"].as_str().unwrap()));
            std::fs::create_dir_all(&dir).unwrap();
            let file = dir.join(format!("{}.jsonl", v["sessionId"].as_str().unwrap()));
            let old = std::fs::read_to_string(&file).unwrap_or_default();
            let mut parent = old.lines().filter_map(|l| serde_json::from_str::<Value>(l).unwrap()["uuid"].as_str().map(String::from)).next_back();
            let mut text = String::new();
            for r in records {
                let mut r = r.clone();
                let uuid = format!("u{}", N.fetch_add(1, Ordering::Relaxed));
                r["parentUuid"] = json!(parent);
                r["uuid"] = json!(uuid);
                r["timestamp"] = json!(Timestamp::from_millisecond(at).unwrap().to_string());
                parent = Some(uuid);
                text += &format!("{r}\n");
            }
            crate::chat::claude::tests::append(&{ if old.is_empty() { std::fs::write(&file, "").unwrap(); } file }, &text);
        }

        fn writes(&self, name: &str, records: &[Value]) {
            self.writes_at(name, now_ms() as i64, records);
        }

        /// Waits until the session's chat says so.
        async fn sees(&self, name: &str, what: &str, f: impl Fn(&hub::Now) -> bool) {
            let now = || self.ctx.chats.try_lock().ok().and_then(|chats| chats.get(name)?.now());
            eventually(what, || now().is_some_and(|n| f(&n))).await;
        }

        /// Ticks once, and gives the run that starts its session. Claude takes the message and works.
        async fn starts(&mut self) -> String {
            self.tick().await;
            self.takes().await
        }

        async fn takes(&self) -> String {
            let name = self.until("it is launched", |r| r.session.is_some() && r.outcome.is_none()).await.session.unwrap();
            self.until("its message went", |r| r.sent.is_some()).await;
            self.writes(&name, &[typed("Fetch the data.")]);
            self.status(&name, "busy");
            self.sees(&name, "the turn began", |n| n.busy && n.turn.started.is_some()).await;
            name
        }

        /// Its turn ends with that reply.
        async fn ends(&self, name: &str, reply: Value) {
            let at = now_ms() - 2.0; // read from text, a time is off by a fraction
            self.writes(name, &[reply, end()]);
            self.status(name, "idle");
            self.sees(name, "the turn ended", |n| !n.busy && n.turn.ended.is_some_and(|t| t >= at)).await;
        }

        /// The agent stops, and another one starts on the same folder.
        async fn restarts(self) -> Rig {
            self.ctx.schedules.book.lock().await.lock = None;
            let (path, mut lock) = (self.dir.join("cdash-schedules.lock"), None);
            eventually("the starts are through", || { lock = try_lock(&path).unwrap(); lock.is_some() }).await;
            let next = agent_on(self.dir, self.due, self.now);
            // Handed on, not let go: a process that another test starts just now has it too until its `exec`, and the one tick that follows would do nothing.
            next.ctx.schedules.book.lock().await.lock = lock.map(Arc::new);
            next
        }

        /// Ticks until the chat of a session from before the restart was read, and then as often as an end takes.
        async fn catches_up(&mut self, name: &str) {
            self.tick().await;
            self.sees(name, "its chat was read", |_| true).await;
            self.ticks(2).await;
        }

        /// A session as an earlier agent left it.
        fn session(&self, name: &str, mark: &str) {
            let pid = 5000 + std::fs::read_dir(self.dir.join("pid")).unwrap().count();
            let sid = format!("2f8a1c94-3b7e-4d51-9a02-6c5f8e1b{pid}");
            let v = json!({"sessionId":sid,"cwd":self.dir.join("proj"),"status":"idle"});
            std::fs::write(self.dir.join(format!("sessions/{pid}.json")), v.to_string()).unwrap();
            std::fs::write(self.dir.join("pid").join(name), pid.to_string()).unwrap();
            std::fs::write(self.dir.join("tmux").join(name), mark).unwrap();
        }

        /// A run that finished before this agent started, in a session that is still there. The next one is due a minute later.
        async fn finished_before(&mut self, name: &str, more: &[Value]) {
            self.session(name, "11111111");
            self.writes_at(name, self.due - 9_000, &[typed("Fetch the data."), says("Done."), end()]);
            self.writes_at(name, self.due - 9_000, more);
            self.stored(self.due, vec![finished("11111111", name, self.due - 9_005)]).await;
            self.catches_up(name).await;
            assert_eq!((self.last().await.outcome, self.alive(name)), (Some(Outcome::Finished), true));
        }

        async fn stored(&self, handled: i64, runs: Vec<Run>) {
            save_state(&self.dir, ID, &State { handled, runs }).await.unwrap();
        }

        /// A chat of this session whose tool the test plays, message by message.
        async fn plays(&self, name: &str) -> mpsc::Sender<EngineMsg> {
            let (tx, rx) = mpsc::channel(64);
            let notes = Sink { ctx: Arc::clone(&self.ctx), project: "proj".into() };
            let hub = Hub::spawn_with("claude", Played, rx, Arc::clone(&self.ctx.host.log), name.into(), Some(notes));
            self.ctx.chats.lock().await.insert(name.into(), hub);
            tx
        }
    }

    struct Played;
    impl Engine for Played {
        async fn send(&self, _: &str, _: bool, _: &str, _: &[Attachment]) -> Result<Sent, NotSent> {
            Ok(Sent::Unconfirmed)
        }
        async fn stop(&self) -> Result<(), String> {
            Ok(())
        }
    }

    /// A card with a question.
    fn card() -> EngineMsg {
        EngineMsg::Asks(vec![json!({"id":"a1","kind":"question","tool":"claude","questions":[{"id":"q","question":"Which?","options":[]}]})])
    }

    /// The hub's own form of an event, at `at`.
    fn ev(kind: Value, at: i64) -> EngineMsg {
        let mut v = kind;
        v["ts"] = json!(Timestamp::from_millisecond(at).unwrap().to_string());
        EngineMsg::Ev(v)
    }

    fn success() -> Value {
        json!({"type":"result","subtype":"success"})
    }

    fn working(working: bool) -> EngineMsg {
        EngineMsg::Status { working, waiting: false, waiting_for: None }
    }

    /// An open run whose message went at `sent`.
    fn went(id: &str, session: &str, sent: i64) -> Run {
        Run { id: id.into(), started: sent - 1_000, sent: Some(sent), session: Some(session.into()), open: true, ..Run::default() }
    }

    fn finished(id: &str, session: &str, sent: i64) -> Run {
        Run { outcome: Some(Outcome::Finished), ended: Some(sent + 2_000), prompted: Some(sent + 5), ..went(id, session, sent) }
    }

    #[tokio::test]
    async fn a_run_is_followed_with_nobody_watching() {
        let mut r = rig("followed");
        r.schedule(ID, |_| {}).await;
        let name = r.starts().await;
        assert!(crate::chat::push::subscriptions(&r.ctx).await.is_empty() && r.ctx.changes.receiver_count() == 0);
        r.ticks(2).await;
        assert_eq!(r.last().await.outcome, None);
        assert_eq!(r.runs(), HashMap::from([(name.clone(), ID.to_string())]));
        r.ends(&name, says("Done.")).await;
        r.ticks(2).await;
        let run = r.last().await;
        assert_eq!((run.outcome, run.reason, run.open), (Some(Outcome::Finished), None, true));
        assert_eq!(run.due, Some(r.due));
        let (sent, prompted, ended) = (run.sent.unwrap(), run.prompted.unwrap(), run.ended.unwrap());
        assert!(run.started > 0 && sent <= prompted && prompted <= ended, "{sent} {prompted} {ended}");
        assert_eq!(r.noted(), [(name.clone(), "done")], "the hub's, and no second one");
        assert_eq!(r.ctx.opened_at(&name), r.ctx.opened_at("cdash-other"), "nobody opened it, so it reads Finished until the user looks");
        assert!(r.alive(&name));
    }

    #[tokio::test]
    async fn a_due_run_starts_once() {
        let mut r = rig("once");
        r.schedule(ID, |_| {}).await;
        r.starts().await; // no second tick before the launch: it would save what the first did not
        r.ticks(2).await;
        assert_eq!(r.called("new-session"), 1);
        let args = r.tmux();
        assert!(args.contains("--model sonnet --effort medium"), "no effort is medium, as from the page: {args}");
        let at_launch: State = serde_json::from_str(&std::fs::read_to_string(r.dir.join("at-launch")).unwrap()).unwrap();
        assert_eq!((at_launch.handled, at_launch.runs.len()), (r.due, 1), "written down before tmux was asked");
        let mut r = r.restarts().await;
        r.ticks(2).await;
        assert_eq!(r.called("new-session"), 1);
    }

    #[tokio::test]
    async fn two_agents_start_it_once() {
        let mut a = rig("two-agents");
        a.schedule(ID, |_| {}).await;
        let mut b = agent_on(a.dir.clone(), a.due, a.now);
        a.tick().await;
        b.tick().await;
        a.takes().await;
        b.ticks(2).await;
        assert_eq!(a.called("new-session"), 1);
        let owners = [&a, &b].map(|r| r.ctx.schedules.owner.load(Ordering::Relaxed));
        assert_eq!(owners, [true, false]);
        let e = run_now(&b.ctx, ID).await.unwrap_err();
        assert!(matches!(e, Refused::BadRequest(m) if m == "Another agent on this computer runs the schedules."));
    }

    #[tokio::test]
    async fn the_next_agent_takes_over_once_the_server_stops() {
        use crate::http::serve::{serve, tests::cfg_for};
        let mut next = rig("stop");
        let owner = |ctx: &Ctx| ctx.schedules.owner.load(Ordering::Relaxed);
        let server = serve(cfg_for(next.dir.clone())).await.unwrap();
        let first = Arc::clone(&server.ctx);
        eventually("it runs the schedules", || owner(&first)).await;
        next.tick().await;
        assert!(!owner(&next.ctx));
        server.stop().await;
        for _ in 0..100 {
            next.tick().await;
            if owner(&next.ctx) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!((owner(&first), owner(&next.ctx)), (false, true), "though the first one's chats may live on");
    }

    #[tokio::test]
    async fn two_schedules_in_one_folder_both_start() {
        let mut r = rig("two");
        r.schedule(ID, |_| {}).await;
        r.schedule("ffffffff", |_| {}).await;
        r.tick().await;
        let a = r.until("the first is launched", |r| r.session.is_some()).await.session.unwrap();
        eventually("both are", || r.runs().len() == 2).await;
        let runs = r.runs();
        assert_eq!((runs.len(), runs[&a].as_str()), (2, ID));
        assert!(runs.values().any(|id| id == "ffffffff"));
    }

    #[tokio::test]
    async fn a_missing_folder_fails_the_run() {
        let mut r = rig("no-folder");
        r.schedule(ID, |s| s.dir = "/no/such/cdash-folder".into()).await;
        let mut notes = r.ctx.notes.subscribe();
        r.tick().await;
        let run = r.until("it failed", |r| r.outcome.is_some()).await;
        assert_eq!(run.outcome, Some(Outcome::Failed));
        assert!(run.reason.unwrap().contains("/no/such/cdash-folder"));
        let note = notes.recv().await.unwrap();
        assert_eq!((note.session.as_str(), note.project.as_str(), note.kind), ("schedule-0a1b2c3d", "Job 0a1b2c3d", NoteKind::Error));
        r.ticks(3).await;
        assert_eq!(r.noted().len(), 1);
        assert_eq!(r.called("new-session"), 0);
        assert!(!r.last().await.open);
        assert!(load(&r.dir, ID).await.unwrap().unwrap().on, "the next one is tried");
    }

    #[tokio::test]
    async fn a_skipped_run_is_told_once_a_day_behind_one_that_goes() {
        // Too late to start: the computer was off.
        let mut r = rig("missed");
        r.schedule(ID, |s| s.late = Late { run: false, minutes: 30 }).await;
        r.at_due(6);
        r.tick().await;
        let n = r.notes.try_recv().unwrap();
        assert_eq!((n.session.as_str(), n.project.as_str(), n.kind.as_str()), ("schedule-0a1b2c3d", "Job 0a1b2c3d", "missed"));
        r.ticks(3).await;
        assert_eq!((r.noted(), r.last().await.outcome), (vec![], Some(Outcome::Skipped)));
        // Held up by a run that goes: the day's first skip is told, the next is not. Noon, so that both are on one day.
        let mut r = rig("missed-held-up");
        r.due += 12 * 60 * MINUTE - r.due % (24 * 60 * MINUTE);
        r.now = r.due + 1_000;
        r.schedule(ID, |_| {}).await;
        r.session("cdash-a", "11111111");
        r.writes_at("cdash-a", r.due - 9_000, &[typed("Fetch the data.")]);
        r.status("cdash-a", "busy");
        r.stored(r.due - MINUTE, vec![went("11111111", "cdash-a", r.due - 9_500)]).await;
        r.catches_up("cdash-a").await;
        assert_eq!(r.noted(), [("schedule-0a1b2c3d".into(), "missed")]);
        r.at_due(1);
        r.ticks(2).await;
        let st = r.state().await;
        assert_eq!((st.handled, st.runs.len(), st.runs[0].outcome, r.noted()), (r.due + MINUTE, 3, None, vec![]));
    }

    #[tokio::test]
    async fn a_crash_before_the_message_is_a_failure() {
        for tag in ["crash-early", "crash-late"] {
            let mut r = rig(tag);
            r.schedule(ID, |_| {}).await;
            let launched = tag == "crash-late";
            if launched {
                r.session("cdash-a", "11111111"); // and the agent stopped before it saved the name
            }
            r.stored(r.due, vec![Run { id: "11111111".into(), started: r.due, open: true, ..Run::default() }]).await;
            r.tick().await;
            if launched {
                r.sees("cdash-a", "its chat was read", |_| true).await;
            }
            r.ticks(4).await;
            let run = r.last().await;
            assert_eq!(run.outcome, Some(Outcome::Failed));
            assert_eq!(run.reason.as_deref(), Some("The agent stopped before the job reached the session."));
            assert_eq!((run.session.as_deref(), run.open), if launched { (Some("cdash-a"), true) } else { (None, false) });
            assert_eq!(r.noted(), [(if launched { "cdash-a" } else { "schedule-0a1b2c3d" }.into(), "error")]);
            assert_eq!(r.called("new-session"), 0);
        }
    }

    #[tokio::test]
    async fn a_crash_right_after_the_message_is_none() {
        let mut r = rig("crash-sent");
        r.schedule(ID, |_| {}).await;
        r.session("cdash-a", "11111111");
        // Ready took over a minute, so the message is that much later than the start.
        let (started, own) = (r.due - 200_000, r.due - 100_000);
        r.writes_at("cdash-a", own, &[typed("Fetch the data."), says("On it.")]);
        r.status("cdash-a", "busy");
        r.stored(r.due, vec![Run { id: "11111111".into(), started, open: true, ..Run::default() }]).await;
        r.catches_up("cdash-a").await;
        let run = r.last().await;
        assert_eq!((run.sent, run.prompted, run.outcome), (Some(started), Some(own), None));
        r.ends("cdash-a", says("Done.")).await;
        r.ticks(2).await;
        assert_eq!((r.last().await.outcome, r.last().await.open), (Some(Outcome::Finished), true));
        assert_eq!(r.noted(), [("cdash-a".into(), "done")]);
    }

    #[tokio::test]
    async fn after_a_restart() {
        let mut r = rig("restart-goes-on");
        r.schedule(ID, |_| {}).await;
        let name = r.starts().await;
        r.tick().await;
        let mut r = r.restarts().await;
        r.catches_up(&name).await;
        r.tick().await;
        assert_eq!((r.last().await.outcome, r.noted().len()), (None, 0), "it goes on");
        assert_eq!(r.runs().len(), 1);
        r.ends(&name, says("Done.")).await;
        r.ticks(3).await;
        assert_eq!((r.last().await.outcome, r.noted()), (Some(Outcome::Finished), vec![(name, "done")]));
    }

    #[tokio::test]
    async fn after_a_restart_what_ended_meanwhile_is_told_once() {
        let cases = [
            ("done", vec![says("Done."), end()], Outcome::Finished, None, "done"),
            ("asks", vec![says("Merge it?"), end()], Outcome::Asked, Some("Merge it?"), "ask"),
            ("fails", vec![overloaded()], Outcome::Failed, Some("API Error: overloaded"), "error"),
        ];
        for (tag, meanwhile, outcome, reason, kind) in cases {
            let mut r = rig(&format!("restart-{tag}"));
            r.schedule(ID, |_| {}).await;
            r.session("cdash-a", "11111111");
            r.writes_at("cdash-a", r.due - 9_000, &[typed("Fetch the data.")]);
            r.writes_at("cdash-a", r.due - 5_000, &meanwhile);
            r.stored(r.due, vec![went("11111111", "cdash-a", r.due - 9_500)]).await;
            r.catches_up("cdash-a").await;
            r.ticks(2).await;
            let run = r.last().await;
            assert_eq!((run.outcome, run.reason.as_deref(), run.ended), (Some(outcome), reason, Some(r.due - 5_000)), "{tag}");
            assert_eq!(r.noted(), [("cdash-a".into(), kind)], "{tag}");
            let mut r = r.restarts().await;
            r.catches_up("cdash-a").await;
            assert_eq!(r.noted().len(), 0, "{tag}: told before");
        }
    }

    #[tokio::test]
    async fn a_run_whose_session_is_gone_failed() {
        let mut r = rig("gone");
        r.schedule(ID, |_| {}).await;
        r.stored(r.due, vec![went("11111111", "cdash-a", r.due - 9_000), finished("22222222", "cdash-b", r.due - 8_000)]).await;
        r.ticks(3).await;
        let runs = r.state().await.runs;
        assert_eq!((runs[0].outcome, runs[0].open), (Some(Outcome::Failed), false));
        assert_eq!(runs[0].reason.as_deref(), Some("The session was gone before the job was done."));
        assert_eq!((runs[1].outcome, runs[1].open), (Some(Outcome::Finished), false), "that one was done");
        assert_eq!(r.noted(), [("cdash-a".into(), "error")]);
        assert_eq!(r.called("new-session"), 0);
    }

    #[tokio::test]
    async fn a_tmux_that_does_not_answer_is_no_session_that_is_gone() {
        let mut r = rig("silent");
        r.schedule(ID, |_| {}).await;
        r.session("cdash-a", "11111111");
        r.writes_at("cdash-a", r.due - 9_000, &[typed("Fetch the data.")]);
        r.status("cdash-a", "busy");
        r.stored(r.due - MINUTE, vec![went("11111111", "cdash-a", r.due - 9_500)]).await;
        std::fs::write(r.dir.join("silent"), "").unwrap();
        r.ticks(3).await;
        let st = r.state().await;
        assert_eq!((st.runs.len(), st.runs[0].outcome, st.handled), (1, None, r.due - MINUTE), "nothing is known, so nothing is decided");
        r.now += 90_000;
        r.tick().await;
        let st = r.state().await;
        assert_eq!(st.runs[0].outcome, None);
        assert_eq!(st.runs[1].reason.as_deref(), Some("the previous run was still going"), "but not kept quiet for good");
        assert_eq!((r.called("new-session"), r.noted()), (0, vec![("schedule-0a1b2c3d".into(), "missed")]));
    }

    #[tokio::test]
    async fn a_run_ended_by_the_user_is_no_failure() {
        use crate::http::serve::tests::{cfg_for, http_post, serve_router};
        let mut r = rig("by-user");
        r.schedule(ID, |_| {}).await;
        let name = r.starts().await;
        r.tick().await;
        let auth = Arc::clone(&cfg_for(r.dir.clone()).auth);
        let addr = serve_router(crate::http::serve::router(Arc::clone(&r.ctx), auth, None, None)).await;
        let (status, _) = http_post(&format!("http://{addr}/api/kill"), &json!({"name":name}).to_string()).await;
        assert_eq!((status, r.alive(&name)), (200, false));
        r.ticks(3).await;
        let run = r.last().await;
        assert_eq!((run.outcome, run.open), (Some(Outcome::Stopped), false));
        assert_eq!((r.noted().len(), r.runs().len()), (0, 0));

        // Once it is over that is how it ended, whoever closes it.
        let mut r = rig("by-user-late");
        r.schedule(ID, |_| {}).await;
        r.finished_before("cdash-a", &[]).await;
        kill_session(&r.ctx, "cdash-a").await.unwrap();
        ended_by_user(&r.ctx, "cdash-a").await;
        r.tick().await;
        let run = r.last().await;
        assert_eq!((run.outcome, run.open), (Some(Outcome::Finished), false));
    }

    #[tokio::test]
    async fn closing() {
        let mut r = rig("closing");
        r.schedule(ID, |_| {}).await;
        let first = "cdash-a".to_string();
        r.finished_before(&first, &[task("local_bash", true)]).await; // a server it leaves running
        r.at_due(1);
        let second = r.starts().await;
        r.ticks(2).await;
        assert!(r.alive(&first));
        r.ends(&second, says("Done.")).await;
        r.ticks(3).await;
        assert_eq!(r.last().await.outcome, Some(Outcome::Finished));
        assert!(r.alive(&first), "something runs in it");
        r.writes(&first, &[task("local_bash", false)]);
        r.sees(&first, "that is over", |n| !n.background).await;
        let ctx = Arc::clone(&r.ctx);
        let mut look = FocusGuard::new(&ctx, &first);
        look.set(true);
        r.ticks(2).await;
        assert!(r.alive(&first), "somebody looks at it");
        drop(look);
        std::fs::write(r.dir.join("attached"), format!("{first}\n")).unwrap();
        r.ticks(2).await;
        assert!(r.alive(&first), "somebody looks at it with tmux itself");
        std::fs::remove_file(r.dir.join("attached")).unwrap();
        r.tick().await;
        assert!(!r.alive(&first) && r.alive(&second));
        assert_eq!(r.called(&format!("kill-session -t ={first}")), 1);
        r.ticks(3).await;
        let runs = r.state().await.runs;
        assert_eq!((runs[0].outcome, runs[0].open), (Some(Outcome::Finished), false), "ended by the loop, not by the user");
        assert_eq!(r.runs(), HashMap::from([(second.clone(), ID.to_string())]));
        assert_eq!(r.noted(), [(second, "done")]);
    }

    #[tokio::test]
    async fn a_failed_run_whose_chat_was_never_read_is_closed_too() {
        let mut r = rig("closing-login");
        r.schedule(ID, |s| s.on = false).await;
        let started = r.due - 9_000;
        let failed = |id: &str, name: &str| Run { id: id.into(), session: Some(name.into()), started, outcome: Some(Outcome::Failed), open: true, ..Run::default() };
        let reached = Run { sent: Some(r.due - 8_000), ..failed("33333333", "cdash-c") };
        let runs = vec![failed("11111111", "cdash-a"), failed("22222222", "cdash-b"), reached, failed("44444444", "cdash-d")];
        for run in &runs {
            let name = run.session.as_deref().unwrap();
            r.session(name, &run.id);
            std::fs::remove_file(r.session_file(name).0).unwrap(); // Claude waits at its login
        }
        r.stored(r.due, runs).await;
        let alive = |r: &Rig| ["cdash-a", "cdash-b", "cdash-c", "cdash-d"].map(|name| r.alive(name));
        let ctx = Arc::clone(&r.ctx);
        let mut look = FocusGuard::new(&ctx, "cdash-b");
        look.set(true);
        r.ticks(3).await;
        assert_eq!(alive(&r), [true; 4], "a chat needs a moment after a restart, and may show what the user wrote");
        r.now += 91_000;
        r.tick().await;
        assert_eq!(alive(&r), [false, true, true, true], "somebody looks at the second, the job reached the third");
        drop(look);
        r.ticks(2).await;
        assert_eq!(alive(&r), [false, false, true, true]);
        assert_eq!(r.state().await.runs.iter().map(|r| r.open).collect::<Vec<_>>(), [false, false, true, true]);
    }

    #[tokio::test]
    async fn a_message_makes_it_a_regular_session() {
        let mut r = rig("regular");
        r.schedule(ID, |_| {}).await;
        let first = "cdash-a".to_string();
        r.finished_before(&first, &[]).await;
        r.at_due(1);
        let second = r.starts().await;
        r.tick().await;
        r.ends(&second, says("Done.")).await;
        r.tick().await;
        // The user writes in the first just before the second counts as finished, which would close the first.
        r.status(&first, "busy");
        r.writes(&first, &[typed("And the docs?")]);
        r.sees(&first, "the user's turn", |n| n.busy).await;
        r.tick().await;
        assert_eq!(r.last().await.outcome, Some(Outcome::Finished));
        assert!(r.alive(&first), "its latest answer is not the stored one");
        assert_eq!(r.runs().len(), 2, "one answer is not enough");
        r.tick().await;
        assert_eq!(r.called(&format!("set-option -u -t {first} @cdash_schedule")), 1);
        let run = r.state().await.runs[0].clone();
        assert_eq!((run.outcome, run.open), (Some(Outcome::Finished), false));
        assert_eq!(r.runs().into_keys().collect::<Vec<_>>(), [second]);
        r.ends(&first, says("Those too.")).await;
        r.ticks(4).await;
        assert!(r.alive(&first));
    }

    #[tokio::test]
    async fn a_deleted_schedule_leaves_its_run_alone() {
        let mut r = rig("deleted");
        r.schedule(ID, |_| {}).await;
        let name = r.starts().await;
        r.tick().await;
        // A file that cannot be read is no deleted schedule: its run is still followed.
        let file = r.folder().join("schedule.json");
        let good = std::fs::read_to_string(&file).unwrap();
        std::fs::write(&file, "{").unwrap();
        r.ends(&name, says("Done.")).await;
        r.ticks(2).await;
        assert_eq!((r.last().await.outcome, r.runs().len()), (Some(Outcome::Finished), 1));
        std::fs::write(&file, good).unwrap();
        delete(&r.dir, ID).await.unwrap();
        r.ticks(2).await;
        assert!(r.alive(&name) && !r.folder().exists());
        assert_eq!((r.called("kill-session"), r.runs().len()), (0, 0));
        assert_eq!(r.called(&format!("set-option -u -t {name} @cdash_schedule")), 1, "an ordinary session asks its user");
    }

    #[tokio::test]
    async fn a_schedule_deleted_while_its_run_starts() {
        let mut r = rig("deleted-early");
        r.schedule(ID, |_| {}).await;
        std::fs::write(r.dir.join("slow"), "").unwrap();
        r.keeps_marks(true);
        r.tick().await;
        eventually("tmux is asked", || r.called("new-session") == 1).await;
        delete(&r.dir, ID).await.unwrap();
        r.tick().await;
        for _ in 0..200 {
            r.tick().await;
            if r.called("set-option -u") > 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        r.keeps_marks(false);
        r.tick().await;
        assert!(r.called("set-option -u") > 1, "tried again");
        assert!(std::fs::read_dir(r.dir.join("tmux")).unwrap().all(|f| std::fs::metadata(f.unwrap().path()).unwrap().len() == 0), "an ordinary session");
        assert!(!r.folder().exists() && r.runs().is_empty());
    }

    #[tokio::test]
    async fn run_now_is_refused_while_one_goes() {
        let mut r = rig("run-now");
        r.now = r.due - 30_000; // nothing is due
        let refused = |r: Result<String, Refused>| match r {
            Err(Refused::BadRequest(m)) => m,
            other => panic!("{other:?}"),
        };
        assert_eq!(refused(run_now(&r.ctx, ID).await), "Another agent on this computer runs the schedules.", "the lock is not taken yet");
        r.tick().await;
        // Saved since the last tick, switched off, and due only tomorrow.
        r.schedule(ID, |s| (s.on, s.since) = (false, now_ms() as i64)).await;
        let name = run_now(&r.ctx, ID).await.unwrap();
        assert!(r.alive(&name));
        assert_eq!(refused(run_now(&r.ctx, ID).await), "The previous run is still going.");
        r.takes().await;
        r.ticks(2).await;
        assert_eq!(refused(run_now(&r.ctx, ID).await), "The previous run is still going.");
        assert_eq!((r.called("new-session"), r.last().await.due), (1, None));
        assert!(refused(run_now(&r.ctx, "ffffffff").await).contains("no such schedule"));
        r.ends(&name, says("Done.")).await;
        r.ticks(2).await;
        r.schedule("ffffffff", |s| (s.on, s.dir) = (false, "/no/such/cdash-folder".into())).await;
        assert!(refused(run_now(&r.ctx, "ffffffff").await).contains("/no/such/cdash-folder"));
        assert!(run_now(&r.ctx, ID).await.is_ok());
    }

    #[tokio::test]
    async fn the_session_gets_the_schedules_name() {
        let mut r = rig("name");
        let s = r.schedule(ID, |_| {}).await;
        let name = r.starts().await;
        r.ticks(4).await;
        let (_, session) = r.session_file(&name);
        let sid = session["sessionId"].as_str().unwrap();
        assert_eq!(custom_title(&r.dir, &s.dir, sid).await.as_deref(), Some("Job 0a1b2c3d"));
        assert_eq!(r.last().await.sid.as_deref(), Some(sid));
        let transcript = r.dir.join("projects").join(project_dir_name(&s.dir)).join(format!("{sid}.jsonl"));
        assert_eq!(std::fs::read_to_string(transcript).unwrap().matches("custom-title").count(), 1, "once, or the user's own name goes");
    }

    #[tokio::test]
    async fn a_run_that_is_not_over_is_never_trimmed() {
        let mut r = rig("trim");
        r.schedule(ID, |_| {}).await;
        r.session("cdash-a", "aaaaaaaa");
        r.session("cdash-b", "bbbbbbbb");
        r.writes_at("cdash-a", r.due - 9_000, &[typed("Fetch the data.")]);
        r.status("cdash-a", "busy");
        r.writes_at("cdash-b", r.due - 9_000, &[typed("Fetch the data."), says("Merge it?"), end()]);
        let asked = Run { outcome: Some(Outcome::Asked), reason: Some("Merge it?".into()), ..finished("bbbbbbbb", "cdash-b", r.due - 9_005) };
        let mut runs = vec![went("aaaaaaaa", "cdash-a", r.due - 9_500), asked];
        runs.extend((0..55).map(|n| Run { id: format!("{n:08x}"), outcome: Some(Outcome::Skipped), ..Run::default() }));
        r.stored(r.due - MINUTE, runs).await;
        r.tick().await;
        for name in ["cdash-a", "cdash-b"] {
            r.sees(name, "its chat was read", |_| true).await;
        }
        r.ticks(2).await;
        let runs = r.state().await.runs;
        assert_eq!(runs.last().unwrap().reason.as_deref(), Some("the previous run was still going"));
        let ids: Vec<&str> = runs.iter().map(|r| r.id.as_str()).take(3).collect();
        assert_eq!((runs.len(), ids), (50, vec!["aaaaaaaa", "bbbbbbbb", "00000008"]), "the oldest that are over went");
        assert_eq!(r.called("new-session"), 0);
    }

    #[tokio::test]
    async fn a_turn_of_its_own_replaces_the_outcome() {
        let mut r = rig("own-turn");
        r.schedule(ID, |_| {}).await;
        let first = "cdash-a".to_string();
        r.finished_before(&first, &[]).await;
        r.status(&first, "busy");
        r.writes(&first, &[says("The build is through.")]);
        r.sees(&first, "it goes on by itself", |n| n.busy).await;
        r.tick().await;
        assert_eq!(r.last().await.outcome, None, "so it holds up the next");
        r.ends(&first, says("Merge it?")).await;
        r.ticks(2).await;
        let run = r.last().await;
        assert_eq!((run.outcome, run.reason.as_deref()), (Some(Outcome::Asked), Some("Merge it?")));
        r.at_due(1);
        let second = r.starts().await;
        r.ends(&second, says("Done.")).await;
        r.ticks(3).await;
        assert_eq!(r.last().await.outcome, Some(Outcome::Finished));
        assert!(r.alive(&first), "it needs the user");
    }

    #[tokio::test]
    async fn a_damaged_state_neither_repeats_nor_stops_the_job() {
        let mut r = rig("damaged");
        r.schedule(ID, |_| {}).await;
        let (file, aside) = (r.folder().join("state.json"), r.folder().join("state.broken.json"));
        let damaged = r#"{"handled":17,"runs":[{"id":"11111111","due":17,"started":17,"session":"cdash-a"#;
        std::fs::write(&file, damaged).unwrap();
        r.session("cdash-a", "11111111");
        r.session("cdash-other", "99999999"); // the run of an agent on another folder, for all we know
        let at = r.now;
        r.ticks(2).await;
        assert!(!r.marked("cdash-a"), "nobody follows it any more, so its prompts have to reach the user");
        assert!(r.marked("cdash-other"));
        let calls = r.tmux();
        r.tick().await;
        assert_eq!(r.tmux(), calls, "then tmux is left alone");
        assert_eq!(r.state().await, State { handled: at, runs: Vec::new() });
        assert_eq!(std::fs::read_to_string(aside).unwrap(), damaged);
        assert_eq!(r.noted(), [("schedule-0a1b2c3d".into(), "error")]);
        assert!(r.ctx.host.log.lines().iter().any(|l| l.contains("state.broken.json")));
        assert_eq!(r.called("new-session"), 0);
        r.at_due(1);
        r.starts().await;
    }

    #[tokio::test]
    async fn a_state_that_cannot_be_read_now_is_left_alone() {
        let mut r = rig("unreadable");
        r.schedule(ID, |_| {}).await;
        let file = r.folder().join("state.json");
        std::fs::create_dir(&file).unwrap(); // reading it fails, and it is not damaged
        r.ticks(2).await;
        assert!(file.is_dir() && !r.folder().join("state.broken.json").exists());
        let note = r.notes.try_recv().expect("nothing runs, so it is told");
        assert_eq!((note.session.as_str(), note.project.as_str(), note.kind), ("schedule-0a1b2c3d", "Job 0a1b2c3d", NoteKind::Error));
        assert_eq!((r.called("new-session"), r.noted().len()), (0, 0), "once is enough");
        std::fs::remove_dir(&file).unwrap();
        r.starts().await;
    }

    #[tokio::test]
    async fn what_cannot_be_written_down_does_not_start() {
        let mut r = rig("full");
        r.schedule(ID, |s| s.late = Late { run: true, minutes: 2 }).await;
        // In the way of the file every save writes first, as a full disk would be.
        let block = r.folder().join("state.json.tmp");
        std::fs::create_dir(&block).unwrap();
        r.ticks(3).await;
        assert_eq!((r.called("new-session"), r.state().await), (0, State::default()));
        assert_eq!(r.ctx.host.log.lines().iter().filter(|l| l.contains("cannot be saved")).count(), 1);
        std::fs::remove_dir(&block).unwrap();
        r.starts().await;
        assert_eq!((r.called("new-session"), r.state().await.runs.len()), (1, 1));

        let mut r = rig("full-late");
        r.schedule(ID, |s| (s.late, s.when) = (Late { run: true, minutes: 2 }, once(r.due))).await;
        std::fs::create_dir(r.folder().join("state.json.tmp")).unwrap();
        r.tick().await;
        std::fs::remove_dir(r.folder().join("state.json.tmp")).unwrap();
        r.now = r.due + 3 * MINUTE;
        r.tick().await;
        let run = r.last().await;
        assert_eq!((run.outcome, r.called("new-session")), (Some(Outcome::Skipped), 0), "by then it is too late");
        assert_eq!(run.reason.as_deref(), Some("the agent could not save the run"), "neither was off");
    }

    fn once(at: i64) -> When {
        When::Once { once: Timestamp::from_millisecond(at).unwrap().strftime("%Y-%m-%dT%H:%M").to_string() }
    }

    #[tokio::test]
    async fn an_answered_question_goes_on_and_ends_as_a_regular_session() {
        let mut r = rig("answered");
        r.schedule(ID, |_| {}).await;
        r.session("cdash-a", "11111111");
        let sent = now_ms() as i64;
        r.stored(r.due, vec![went("11111111", "cdash-a", sent)]).await;
        let tool = r.plays("cdash-a").await;
        for m in [EngineMsg::Ready, working(true), ev(typed("Fetch the data."), sent + 5), ev(says("On it."), sent + 10)] {
            tool.send(m).await.unwrap();
        }
        r.sees("cdash-a", "it works", |n| n.busy && n.turn.prompted.is_some()).await;
        r.ticks(2).await;
        tool.send(card()).await.unwrap();
        r.sees("cdash-a", "it asks", |n| n.blocked.is_some()).await;
        assert!(r.marked("cdash-a"));
        r.tick().await;
        let run = r.last().await;
        assert_eq!((run.blocked, run.answered, run.outcome), (true, false, None));
        assert!(!r.marked("cdash-a"), "what the answer sets off may ask its user again");
        tool.send(EngineMsg::Asks(Vec::new())).await.unwrap();
        r.sees("cdash-a", "it was answered", |n| n.blocked.is_none()).await;
        r.tick().await;
        let run = r.last().await;
        assert_eq!((run.blocked, run.answered), (false, true));
        r.at_due(1);
        r.tick().await;
        let st = r.state().await;
        assert_eq!(st.runs[1].reason.as_deref(), Some("the previous run was still going"));
        for m in [ev(says("Done."), now_ms() as i64), ev(success(), now_ms() as i64), working(false)] {
            tool.send(m).await.unwrap();
        }
        r.sees("cdash-a", "it ended", |n| !n.busy && n.turn.ended.is_some()).await;
        r.ticks(2).await;
        let run = r.state().await.runs[0].clone();
        assert_eq!((run.outcome, run.open, run.answered), (Some(Outcome::Finished), false, true));
        assert_eq!(r.called("set-option -u -t cdash-a"), 1);
        assert_eq!(r.noted(), [("schedule-0a1b2c3d".into(), "missed"), ("cdash-a".into(), "done")]);
        r.at_due(2);
        r.starts().await;
    }

    #[tokio::test]
    async fn yesterdays_run_that_ended_meanwhile_does_not_hold_up_todays() {
        let mut r = rig("yesterday");
        r.schedule(ID, |_| {}).await;
        r.session("cdash-a", "11111111");
        r.writes_at("cdash-a", r.due - 9_000, &[typed("Fetch the data."), says("Done."), end()]);
        r.stored(r.due - MINUTE, vec![went("11111111", "cdash-a", r.due - 9_500)]).await;
        r.tick().await;
        r.sees("cdash-a", "its chat was read", |_| true).await;
        for _ in 0..2 {
            let st = r.state().await;
            assert_eq!((st.runs.len(), st.runs[0].outcome, st.handled), (1, None, r.due - MINUTE), "not known yet");
            r.tick().await;
        }
        let st = r.state().await;
        assert_eq!((st.runs[0].outcome, st.runs.len(), st.handled), (Some(Outcome::Finished), 2, r.due));
        r.takes().await;
    }

    #[tokio::test]
    async fn the_first_answer_of_a_chat_does_not_count() {
        let mut r = rig("first-answer");
        r.schedule(ID, |_| {}).await;
        r.session("cdash-a", "11111111");
        let sent = r.due - 9_500;
        // A question was open, and it still is: the card only comes after the history.
        r.stored(r.due, vec![Run { blocked: true, ..went("11111111", "cdash-a", sent) }]).await;
        let tool = r.plays("cdash-a").await;
        for m in [ev(typed("Fetch the data."), sent + 5), ev(says("On it."), sent + 10), EngineMsg::Ready] {
            tool.send(m).await.unwrap();
        }
        r.sees("cdash-a", "its chat was read", |_| true).await;
        r.tick().await;
        let run = r.last().await;
        assert_eq!((run.blocked, run.answered), (true, false));
        tool.send(card()).await.unwrap();
        r.sees("cdash-a", "the card is there", |n| n.blocked.is_some()).await;
        r.ticks(2).await;
        let run = r.last().await;
        assert_eq!((run.blocked, run.answered), (true, false));
    }

    #[tokio::test]
    async fn an_end_counts_when_two_ticks_agree() {
        let mut r = rig("twice");
        r.schedule(ID, |_| {}).await;
        r.session("cdash-a", "11111111");
        let sent = now_ms() as i64;
        r.stored(r.due, vec![went("11111111", "cdash-a", sent)]).await;
        let tool = r.plays("cdash-a").await;
        let subagent = |runs: bool| EngineMsg::Tasks(if runs { vec![json!({"id":"b1","kind":"agent","title":"x"})] } else { Vec::new() });
        for m in [EngineMsg::Ready, working(true), ev(typed("Fetch the data."), sent + 5), subagent(true), ev(success(), sent + 10), working(false)] {
            tool.send(m).await.unwrap();
        }
        r.sees("cdash-a", "only its subagent works", |n| !n.busy && n.subagent).await;
        r.ticks(2).await;
        assert_eq!(r.last().await.outcome, None);
        // The subagent is done, and Claude's next turn begins a moment later; the next run is due in between.
        tool.send(subagent(false)).await.unwrap();
        r.sees("cdash-a", "nothing seems to run", |n| !n.subagent).await;
        r.at_due(1);
        r.tick().await;
        let st = r.state().await;
        assert_eq!((st.runs.len(), st.runs[0].outcome, st.handled), (1, None, r.due), "neither ended nor going: it waits one more");
        for m in [working(true), ev(says("The subagent found it."), sent + 20)] {
            tool.send(m).await.unwrap();
        }
        r.sees("cdash-a", "the next turn", |n| n.busy).await;
        r.tick().await;
        let st = r.state().await;
        assert_eq!((st.runs[0].outcome, st.runs[1].outcome), (None, Some(Outcome::Skipped)));
        assert_eq!(r.called("new-session"), 0);
        // It ends in the tick the third is due: that one starts a tick later.
        for m in [ev(success(), sent + 30), working(false)] {
            tool.send(m).await.unwrap();
        }
        r.sees("cdash-a", "the end", |n| !n.busy && n.turn.ended.is_some_and(|t| t as i64 > sent + 20)).await;
        r.at_due(2);
        r.tick().await;
        assert_eq!(r.state().await.runs.len(), 2);
        r.tick().await;
        let st = r.state().await;
        assert_eq!((st.runs[0].outcome, st.runs.len(), st.handled), (Some(Outcome::Finished), 3, r.due + 2 * MINUTE));
    }

    #[tokio::test]
    async fn a_turn_that_ends_while_its_chat_is_opened_is_told_once() {
        for (tag, live) in [("told-history", false), ("told-live", true)] {
            let mut r = rig(tag);
            r.schedule(ID, |_| {}).await;
            r.session("cdash-a", "11111111");
            let sent = r.due - 9_500;
            r.stored(r.due, vec![went("11111111", "cdash-a", sent)]).await;
            let tool = r.plays("cdash-a").await;
            let mut messages = vec![ev(typed("Fetch the data."), sent + 5), ev(success(), sent + 10), EngineMsg::Ready];
            if live {
                messages.swap(1, 2);
            }
            for m in messages {
                tool.send(m).await.unwrap();
            }
            r.sees("cdash-a", "its end", |n| n.turn.ended.is_some()).await;
            r.ticks(4).await;
            assert_eq!(r.last().await.outcome, Some(Outcome::Finished));
            assert_eq!(r.noted(), [("cdash-a".into(), "done")], "{tag}");
        }
    }

    #[tokio::test]
    async fn an_end_the_agent_stopped_on_is_not_told_again() {
        let mut r = rig("told-twice");
        r.schedule(ID, |_| {}).await;
        let name = r.starts().await;
        r.ends(&name, says("Done.")).await;
        r.tick().await; // seen once, so without an outcome yet
        assert_eq!((r.last().await.outcome, r.noted().len()), (None, 1));
        let mut r = r.restarts().await;
        r.catches_up(&name).await;
        assert_eq!((r.last().await.outcome, r.noted().len()), (Some(Outcome::Finished), 0));
        // A turn it began and ended by itself meanwhile is news.
        let mut r = r.restarts().await;
        r.writes(&name, &[says("The build is through."), end()]);
        r.catches_up(&name).await;
        assert_eq!(r.noted(), [(name, "done")]);
    }

    #[tokio::test]
    async fn nothing_is_told_to_somebody_who_looks() {
        let mut r = rig("looks");
        r.schedule(ID, |_| {}).await;
        r.session("cdash-a", "11111111");
        r.writes_at("cdash-a", r.due - 9_000, &[typed("Fetch the data."), says("Done."), end()]);
        r.stored(r.due, vec![went("11111111", "cdash-a", r.due - 9_500)]).await;
        let ctx = Arc::clone(&r.ctx);
        FocusGuard::new(&ctx, "cdash-a").set(false);
        let mut look = FocusGuard::new(&ctx, "cdash-a");
        look.set(true);
        r.catches_up("cdash-a").await;
        assert_eq!((r.last().await.outcome, r.noted().len()), (Some(Outcome::Finished), 0));
    }

    #[tokio::test]
    async fn a_first_message_long_after_the_start_is_the_users() {
        // The agent was down when the run's own message came, which its chat no longer shows as the newest.
        for (after, own) in [(59_000, true), (61_000, false)] {
            let mut r = rig(&format!("prompted-{own}"));
            r.schedule(ID, |_| {}).await;
            r.session("cdash-a", "11111111");
            let sent = r.due - 100_000;
            r.writes_at("cdash-a", sent + 5, &[says("Done."), end()]);
            r.writes_at("cdash-a", sent + after, &[typed("Which one?"), says("That one."), end()]);
            r.stored(r.due, vec![went("11111111", "cdash-a", sent)]).await;
            r.catches_up("cdash-a").await;
            let run = r.last().await;
            assert_eq!(run.prompted, Some(if own { sent + after } else { sent }));
            assert_eq!((run.outcome, run.open), (Some(Outcome::Finished), own), "{after}");
        }
    }

    #[tokio::test]
    async fn a_message_without_a_turn_fails_the_run_but_went() {
        let mut r = rig("no-turn");
        r.schedule(ID, |_| {}).await;
        r.tick().await;
        let run = r.until("its message went", |r| r.sent.is_some()).await;
        assert_eq!(run.outcome, None, "saved before the wait for its turn is over");
        tokio::time::pause();
        tokio::time::sleep(TURN_WITHIN + Duration::from_secs(1)).await;
        tokio::time::resume();
        let run = r.until("it failed", |r| r.outcome.is_some()).await;
        assert_eq!(run.reason.as_deref(), Some("No turn began after the message was sent."));
        assert_eq!((run.sent.is_some(), run.open), (true, true));
        assert_eq!(r.noted(), [(run.session.unwrap(), "error")]);
    }

    #[tokio::test]
    async fn a_start_and_a_tick_keep_what_the_other_saved() {
        let mut r = rig("both-save");
        r.schedule(ID, |_| {}).await;
        std::fs::write(r.dir.join("slow"), "").unwrap();
        r.tick().await;
        eventually("tmux is asked", || r.called("new-session") == 1).await;
        r.at_due(1);
        r.tick().await; // while the first is launched: this one is skipped
        let st = r.state().await;
        assert_eq!((st.runs.len(), st.runs[0].session.as_deref(), st.handled), (2, None, r.due + MINUTE));
        for _ in 0..600 {
            if r.state().await.runs[0].sent.is_some() {
                break;
            }
            r.tick().await;
            r.now -= 5_000;
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let st = r.state().await;
        assert!(st.runs[0].session.is_some() && st.runs[0].sent.is_some());
        assert_eq!((st.runs.len(), st.runs[1].outcome, st.handled), (2, Some(Outcome::Skipped), r.due + MINUTE));
    }

    #[tokio::test]
    async fn the_state_is_written_only_when_something_changed() {
        use std::os::unix::fs::MetadataExt;
        let mut r = rig("quiet");
        r.schedule(ID, |s| s.since = r.due + 9 * MINUTE).await;
        r.ticks(2).await;
        assert!(!r.folder().join("state.json").exists());
        assert_eq!(r.tmux(), "", "nothing is open, so tmux is not asked");
        r.session("cdash-a", "11111111");
        r.writes_at("cdash-a", r.due - 9_000, &[typed("Fetch the data."), says("Done."), end()]);
        r.stored(r.due, vec![went("11111111", "cdash-a", r.due - 9_500)]).await;
        let mut r = r.restarts().await;
        r.catches_up("cdash-a").await;
        r.tick().await;
        let written = || std::fs::metadata(r.folder().join("state.json")).unwrap().ino();
        let before = written();
        let folder = r.folder();
        r.ticks(5).await;
        assert_eq!(std::fs::metadata(folder.join("state.json")).unwrap().ino(), before);
    }

    #[tokio::test]
    async fn the_mark_goes_when_the_run_no_longer_works_alone() {
        // It ended with a question, though something still runs in it. Its user says yes.
        let mut r = rig("mark-asked");
        r.schedule(ID, |_| {}).await;
        r.session("cdash-a", "11111111");
        r.writes_at("cdash-a", r.due - 9_000, &[typed("Tidy up."), task("local_bash", true), says("Shall I delete these?"), end()]);
        r.stored(r.due, vec![went("11111111", "cdash-a", r.due - 9_500)]).await;
        r.tick().await;
        r.sees("cdash-a", "its chat was read", |_| true).await;
        r.tick().await;
        assert!(r.marked("cdash-a"), "an end that does not count yet");
        r.tick().await;
        assert!(!r.marked("cdash-a"));
        assert_eq!((r.last().await.outcome, r.last().await.open, r.runs().len()), (Some(Outcome::Asked), true, 1), "still followed, by its name");
        r.ticks(3).await;
        assert_eq!(r.called("set-option"), 1, "one that is gone costs nothing");

        // It finished, but a server it left runs on. The user gives it a new order.
        let mut r = rig("mark-order");
        r.schedule(ID, |_| {}).await;
        r.finished_before("cdash-a", &[task("local_bash", true)]).await;
        r.ticks(2).await;
        assert!(r.marked("cdash-a"), "what still runs may go on by itself");
        r.status("cdash-a", "busy");
        r.writes("cdash-a", &[typed("Restart it.")]);
        r.sees("cdash-a", "the user's turn", |n| n.busy).await;
        r.keeps_marks(true);
        r.ticks(3).await;
        assert!(r.last().await.open, "not theirs as long as their prompts are refused");
        assert_eq!(r.called("set-option"), 3, "from the first look on, and again at each");
        r.keeps_marks(false);
        r.tick().await;
        assert!(!r.marked("cdash-a"));
        r.tick().await;
        assert_eq!((r.last().await.open, r.called("set-option")), (false, 4));

        // It finished and nothing runs.
        let mut r = rig("mark-done");
        r.schedule(ID, |_| {}).await;
        r.finished_before("cdash-a", &[]).await;
        assert!(!r.marked("cdash-a") && r.last().await.open);
    }

    #[tokio::test]
    async fn the_mark_stays_until_the_name_is_saved() {
        let mut r = rig("mark-name");
        r.schedule(ID, |_| {}).await;
        r.session("cdash-a", "11111111"); // and the agent stopped before it saved the name
        r.writes_at("cdash-a", r.due - 9_000, &[typed("Fetch the data."), says("Done."), end()]);
        r.stored(r.due, vec![Run { id: "11111111".into(), started: r.due - 9_500, open: true, ..Run::default() }]).await;
        let block = r.folder().join("state.json.tmp");
        std::fs::create_dir(&block).unwrap();
        r.catches_up("cdash-a").await;
        r.ticks(2).await;
        assert!(r.marked("cdash-a"), "without it the next agent could not find the session");
        std::fs::remove_dir(&block).unwrap();
        r.tick().await;
        assert!(!r.marked("cdash-a"));
        assert_eq!(r.last().await.session.as_deref(), Some("cdash-a"));
    }

    #[tokio::test]
    async fn a_deleted_schedule_takes_its_mark_away_in_the_end() {
        let mut r = rig("deleted-busy");
        r.schedule(ID, |_| {}).await;
        r.finished_before("cdash-a", &[task("local_bash", true)]).await;
        assert!(r.marked("cdash-a"));
        delete(&r.dir, ID).await.unwrap();
        r.keeps_marks(true);
        r.ticks(2).await;
        assert!(r.marked("cdash-a"));
        r.keeps_marks(false);
        r.ticks(2).await;
        assert!(!r.marked("cdash-a") && r.alive("cdash-a") && !r.folder().exists());
        let asked = |r: &Rig| r.called("list-sessions") + r.called("set-option"); // its chat, still open, has questions of its own
        let before = asked(&r);
        r.ticks(2).await;
        assert_eq!(asked(&r), before, "then tmux is left alone");
    }

    #[tokio::test]
    async fn run_now_asks_the_open_runs_again() {
        let refused = |r: Result<String, Refused>| match r {
            Err(Refused::BadRequest(m)) => m,
            other => panic!("{other:?}"),
        };
        let mut r = rig("again");
        r.schedule(ID, |_| {}).await;
        r.finished_before("cdash-a", &[]).await;
        r.status("cdash-a", "busy");
        r.writes("cdash-a", &[says("The build is through.")]);
        r.sees("cdash-a", "it goes on by itself", |n| n.busy).await;
        assert_eq!(refused(run_now(&r.ctx, ID).await), "The previous run is still going.", "though no tick saw it");
        let mut r = r.restarts().await;
        let (pid, away) = (r.dir.join("pid/cdash-a"), r.dir.join("away"));
        std::fs::rename(&pid, &away).unwrap(); // no chat without it
        r.tick().await;
        assert_eq!(refused(run_now(&r.ctx, ID).await), "The previous run's session cannot be read yet. Try again in a moment.");
        assert_eq!(r.called("new-session"), 0);
        std::fs::rename(&away, &pid).unwrap();
        r.tick().await;
        r.ends("cdash-a", says("Done.")).await;
        r.ticks(2).await;
        assert!(run_now(&r.ctx, ID).await.is_ok());

        // A chat that is never read must not refuse for good.
        let mut r = rig("again-silent");
        r.schedule(ID, |s| s.since = i64::MAX).await;
        r.session("cdash-a", "11111111");
        r.stored(r.due, vec![finished("11111111", "cdash-a", r.due - 200_000)]).await;
        let _tool = r.plays("cdash-a").await;
        r.now = r.due - 95_000;
        r.tick().await;
        assert!(run_now(&r.ctx, ID).await.is_ok());
    }

    #[tokio::test]
    async fn a_run_without_its_job_that_waits_in_a_dialog_failed() {
        let mut r = rig("dialog");
        r.schedule(ID, |_| {}).await;
        r.session("cdash-a", "11111111");
        r.stored(r.due, vec![Run { id: "11111111".into(), started: r.due, open: true, ..Run::default() }]).await;
        let tool = r.plays("cdash-a").await;
        for m in [EngineMsg::Ready, EngineMsg::Status { working: false, waiting: true, waiting_for: None }, card()] {
            tool.send(m).await.unwrap();
        }
        r.sees("cdash-a", "it waits", |n| n.busy && n.blocked.is_some()).await;
        r.ticks(3).await;
        let run = r.last().await;
        assert_eq!((run.outcome, run.reason.as_deref()), (Some(Outcome::Failed), Some(NEVER_REACHED)));
        r.at_due(1);
        r.starts().await;
    }

    #[tokio::test]
    async fn a_quick_message_of_the_user_is_not_the_runs_own() {
        // Into the turn of the run, before the loop looked. Claude and Codex mark one.
        let mut r = rig("quick");
        r.schedule(ID, |_| {}).await;
        r.session("cdash-a", "11111111");
        let sent = now_ms() as i64;
        r.stored(r.due, vec![went("11111111", "cdash-a", sent)]).await;
        let tool = r.plays("cdash-a").await;
        let mut steered = typed("And the docs.");
        steered["src"] = json!("steer");
        for m in [EngineMsg::Ready, working(true), ev(typed("Fetch the data."), sent + 5), ev(steered, sent + 50)] {
            tool.send(m).await.unwrap();
        }
        r.sees("cdash-a", "both messages", |n| n.turn.prompted.is_some_and(|t| t as i64 >= sent + 49)).await;
        r.ticks(2).await;
        let own = r.last().await.prompted.unwrap() - sent; // read from text, a time is off by a fraction
        assert!((4..=5).contains(&own), "{own}");
        for m in [ev(success(), sent + 60), working(false)] {
            tool.send(m).await.unwrap();
        }
        r.sees("cdash-a", "it ended", |n| !n.busy && n.turn.ended.is_some()).await;
        r.ticks(3).await;
        assert_eq!((r.last().await.outcome, r.last().await.open), (Some(Outcome::Finished), false), "theirs");

        // OpenCode does not, so the start itself takes the time down, before the loop looks.
        let mut r = rig("quick-unmarked");
        r.schedule(ID, |_| {}).await;
        let name = r.starts().await;
        let own = r.until("its own message is known", |r| r.prompted.is_some()).await.prompted;
        r.writes_at(&name, now_ms() as i64 + 50, &[typed("And the docs.")]);
        r.sees(&name, "the second message", |n| n.turn.prompted.map(|t| t as i64) > own).await;
        r.ticks(2).await;
        assert_eq!(r.last().await.prompted, own);
    }

    #[tokio::test]
    async fn a_click_on_end_waits_for_no_tick() {
        use crate::http::serve::tests::{cfg_for, http_post, serve_router};
        let mut r = rig("end-waits");
        r.schedule(ID, |_| {}).await;
        r.session("cdash-other", "");
        std::fs::write(r.dir.join("slow"), "").unwrap();
        r.tick().await;
        let ctx = Arc::clone(&r.ctx);
        let tick = ctx.schedules.book.lock().await; // as long as one runs
        let auth = Arc::clone(&cfg_for(r.dir.clone()).auth);
        let addr = serve_router(crate::http::serve::router(Arc::clone(&ctx), auth, None, None)).await;
        let ends = |name: String| async move {
            let (url, body) = (format!("http://{addr}/api/kill"), json!({"name":name}).to_string());
            let answer = tokio::time::timeout(Duration::from_secs(30), http_post(&url, &body)).await; // the tick would never end
            assert_eq!(answer.expect("it waits for the tick").0, 200);
        };
        ends("cdash-other".into()).await;
        // Nor does one whose launch the loop has not taken down yet, and it still is no failure.
        let there = || std::fs::read_dir(r.dir.join("tmux")).unwrap().next();
        eventually("the run's session is there", || there().is_some()).await;
        ends(there().unwrap().unwrap().file_name().into_string().unwrap()).await;
        drop(tick);
        // The start gives up on that session before the loop looks again.
        r.until("its name is taken down", |r| r.session.is_some()).await;
        tokio::time::pause();
        tokio::time::sleep(READY_WITHIN + Duration::from_secs(1)).await;
        tokio::time::resume();
        let lock = || ctx.schedules.book.try_lock().ok().and_then(|book| book.lock.as_ref().map(Arc::strong_count));
        eventually("the start is over", || lock() == Some(1)).await;
        r.tick().await;
        assert_eq!((r.last().await.outcome, r.last().await.open), (Some(Outcome::Stopped), false));
        assert_eq!((r.noted().len(), r.runs().len()), (0, 0));
        assert!(ctx.schedules.ended.lock().unwrap().is_empty(), "no start is under way any more");
        // Nor is one that is ended before the agent's first look.
        let mut r = rig("end-early");
        r.schedule(ID, |_| {}).await;
        r.session("cdash-a", "11111111");
        r.stored(r.due, vec![went("11111111", "cdash-a", r.due - 9_500)]).await;
        kill_session(&r.ctx, "cdash-a").await.unwrap();
        ended_by_user(&r.ctx, "cdash-a").await;
        r.ticks(3).await;
        assert_eq!((r.last().await.outcome, r.noted().len()), (Some(Outcome::Stopped), 0));
    }

    #[tokio::test]
    async fn run_now_knows_what_the_user_just_ended() {
        let mut r = rig("end-run-now");
        r.schedule(ID, |_| {}).await;
        let name = r.starts().await;
        r.tick().await;
        kill_session(&r.ctx, &name).await.unwrap();
        ended_by_user(&r.ctx, &name).await;
        assert!(run_now(&r.ctx, ID).await.is_ok());
        assert_eq!(r.state().await.runs[0].outcome, Some(Outcome::Stopped));
    }

    #[tokio::test]
    async fn a_click_after_the_server_stopped_writes_nothing() {
        let mut r = rig("late-click");
        r.schedule(ID, |_| {}).await;
        let name = r.starts().await;
        r.until("its own message is known", |r| r.prompted.is_some()).await; // the start writes no more
        r.tick().await;
        r.ctx.schedules.book.lock().await.lock = None;
        let next = State { handled: r.due + MINUTE, runs: Vec::new() }; // what the next agent wrote
        r.stored(next.handled, Vec::new()).await;
        ended_by_user(&r.ctx, &name).await;
        assert!(run_now(&r.ctx, ID).await.is_err());
        assert_eq!(r.state().await, next);
    }

    #[tokio::test]
    async fn a_schedule_that_cannot_be_read_says_so_once() {
        let mut r = rig("broken-schedule");
        r.schedule(ID, |_| {}).await;
        let file = r.folder().join("schedule.json");
        let good = std::fs::read_to_string(&file).unwrap();
        let said = |r: &Rig| r.ctx.host.log.lines().iter().filter(|l| l.contains("schedule.json")).count();
        std::fs::write(&file, "{").unwrap();
        r.tick().await;
        assert_eq!((said(&r), r.noted().len()), (0, 0), "it may be in the middle of being written");
        r.tick().await;
        let note = r.notes.try_recv().unwrap();
        assert_eq!((note.session.as_str(), note.project.as_str(), note.kind), ("schedule-0a1b2c3d", "Schedule", NoteKind::Error));
        r.ticks(3).await;
        std::fs::write(&file, good).unwrap();
        r.tick().await;
        std::fs::write(&file, "{").unwrap();
        r.ticks(3).await;
        assert_eq!((said(&r), r.noted().len()), (1, 0), "once is enough");

        // One the loop knows is called by its name.
        let mut r = rig("broken-known");
        r.schedule(ID, |s| s.on = false).await;
        r.tick().await;
        std::fs::write(r.folder().join("schedule.json"), "{").unwrap();
        r.ticks(2).await;
        assert_eq!(r.notes.try_recv().unwrap().project, "Job 0a1b2c3d");
    }

    #[tokio::test]
    async fn a_run_that_goes_on_by_itself_says_finished_at_both_ends() {
        let mut r = rig("goes-on");
        r.schedule(ID, |_| {}).await;
        r.session("cdash-a", "11111111");
        let sent = now_ms() as i64;
        r.stored(r.due, vec![went("11111111", "cdash-a", sent)]).await;
        let tool = r.plays("cdash-a").await;
        let agent = EngineMsg::Tasks(vec![json!({"id":"b1","kind":"agent","title":"x"})]);
        for m in [EngineMsg::Ready, working(true), ev(typed("Fetch the data."), sent + 5), agent, ev(says("Waiting."), sent + 9), ev(success(), sent + 10), working(false)] {
            tool.send(m).await.unwrap();
        }
        r.sees("cdash-a", "only its subagent works", |n| !n.busy && n.subagent).await;
        r.ticks(3).await;
        // Held back, it would never come for a subagent that does not report its end.
        let done = || vec![("cdash-a".to_string(), "done")];
        assert_eq!((r.last().await.outcome, r.noted()), (None, done()));
        for m in [EngineMsg::Tasks(Vec::new()), working(true), ev(says("Done."), sent + 20), ev(success(), sent + 30), working(false)] {
            tool.send(m).await.unwrap();
        }
        r.sees("cdash-a", "its last end", |n| !n.busy && n.turn.ended.is_some_and(|t| t as i64 > sent + 20)).await;
        r.ticks(4).await;
        let run = r.last().await;
        assert_eq!((run.outcome, run.ended.is_some_and(|t| t > sent + 20), r.noted()), (Some(Outcome::Finished), true, done()));
    }

    #[tokio::test]
    async fn a_note_names_the_folder_though_claude_wrote_no_file_yet() {
        let mut r = rig("late-file");
        r.schedule(ID, |_| {}).await;
        std::fs::write(r.dir.join("late"), "").unwrap();
        r.tick().await;
        let name = r.until("it is launched", |r| r.session.is_some()).await.session.unwrap();
        eventually("its chat is open", || r.ctx.chats.try_lock().is_ok_and(|chats| chats.contains_key(&name))).await;
        let file = format!("{}.json", std::fs::read_to_string(r.dir.join("pid").join(&name)).unwrap().trim());
        std::fs::rename(r.dir.join(&file), r.dir.join("sessions").join(&file)).unwrap();
        r.takes().await;
        r.ends(&name, says("Done.")).await;
        let note = r.notes.try_recv().unwrap();
        assert_eq!((note.session, note.project.as_str()), (name, "proj"));
    }

    #[tokio::test]
    async fn background_work_that_just_ended_may_set_off_a_turn() {
        let mut r = rig("just-ended");
        r.schedule(ID, |_| {}).await;
        for (name, id, more) in [("cdash-a", "11111111", vec![task("local_bash", true)]), ("cdash-b", "22222222", vec![])] {
            r.session(name, id);
            r.writes_at(name, r.due - 9_000, &[typed("Fetch the data."), says("Done."), end()]);
            r.writes_at(name, r.due - 9_000, &more);
        }
        r.stored(r.due, vec![finished("11111111", "cdash-a", r.due - 9_005), finished("22222222", "cdash-b", r.due - 9_005)]).await;
        r.tick().await;
        for name in ["cdash-a", "cdash-b"] {
            r.sees(name, "its chat was read", |_| true).await;
        }
        r.ticks(3).await;
        r.writes("cdash-a", &[task("local_bash", false)]);
        r.sees("cdash-a", "nothing runs", |n| !n.background && !n.busy).await;
        r.tick().await;
        assert!(r.alive("cdash-a") && r.marked("cdash-a"), "one look can fall between the two");
        r.tick().await;
        assert!(!r.alive("cdash-a") && r.alive("cdash-b"));
    }

    #[tokio::test]
    async fn what_the_user_ended_is_on_disk_before_the_agent_stops() {
        // The agent can be killed at any time, so it is written down at once.
        let mut r = rig("stop-click");
        r.schedule(ID, |_| {}).await;
        r.session("cdash-a", "11111111");
        r.writes_at("cdash-a", r.due - 9_000, &[typed("Fetch the data.")]);
        r.status("cdash-a", "busy");
        r.stored(r.due, vec![went("11111111", "cdash-a", r.due - 9_500)]).await;
        r.catches_up("cdash-a").await;
        assert_eq!(r.runs().len(), 1);
        kill_session(&r.ctx, "cdash-a").await.unwrap();
        ended_by_user(&r.ctx, "cdash-a").await;
        assert_eq!((r.last().await.outcome, r.last().await.open, r.runs().len()), (Some(Outcome::Stopped), false, 0));

        // Not while a tick runs, so a server that stops looks once more.
        let r = rig("stop-look");
        r.schedule(ID, |s| s.since = i64::MAX).await;
        r.session("cdash-a", "11111111");
        r.stored(r.due, vec![went("11111111", "cdash-a", r.due - 9_500)]).await;
        let (stop, stopped) = watch::channel(false);
        spawn(Arc::clone(&r.ctx), stopped);
        eventually("the first tick is over", || r.runs().len() == 1).await;
        let tick = r.ctx.schedules.book.lock().await;
        ended_by_user(&r.ctx, "cdash-a").await;
        stop.send(true).unwrap();
        drop(tick);
        eventually("it lets go", || !r.ctx.schedules.owner.load(Ordering::Relaxed)).await;
        assert_eq!(r.last().await.outcome, Some(Outcome::Stopped));
    }

    #[tokio::test]
    async fn what_the_user_ended_waits_for_a_file_that_cannot_be_read() {
        for name in ["state.json", "schedule.json"] {
            let mut r = rig(&format!("unread-{name}"));
            r.schedule(ID, |_| {}).await;
            r.session("cdash-a", "11111111");
            r.stored(r.due, vec![went("11111111", "cdash-a", r.due - 9_500)]).await;
            let (file, aside) = (r.folder().join(name), r.folder().join("aside"));
            std::fs::rename(&file, &aside).unwrap();
            std::fs::create_dir(&file).unwrap(); // reading it fails, and it is not damaged
            r.tick().await;
            kill_session(&r.ctx, "cdash-a").await.unwrap();
            ended_by_user(&r.ctx, "cdash-a").await;
            ended_by_user(&r.ctx, "cdash-other").await;
            r.ticks(2).await;
            std::fs::remove_dir(&file).unwrap();
            std::fs::rename(&aside, &file).unwrap();
            r.ticks(3).await;
            assert_eq!(r.last().await.outcome, Some(Outcome::Stopped), "{name}");
            assert!(r.noted().iter().all(|(session, _)| session != "cdash-a"), "{name}");
            assert!(r.ctx.schedules.ended.lock().unwrap().is_empty(), "{name}");
        }
    }

    #[tokio::test]
    async fn the_name_of_an_ended_session_is_forgotten() {
        let kept = |r: &Rig| r.ctx.schedules.ended.lock().unwrap().len();
        let mut a = rig("forgets");
        let mut b = agent_on(a.dir.clone(), a.due, a.now);
        for r in [&mut a, &mut b] {
            r.tick().await;
            ended_by_user(&r.ctx, "cdash-other").await;
            r.tick().await;
            assert_eq!(kept(r), 0);
        }
        // One that is just being launched is in no list yet, so then every name counts.
        std::fs::write(a.dir.join("slow"), "").unwrap();
        a.schedule(ID, |_| {}).await;
        a.tick().await;
        ended_by_user(&a.ctx, "cdash-other").await;
        a.tick().await;
        assert_eq!(kept(&a), 1);
        a.takes().await;
        a.tick().await;
        assert_eq!(kept(&a), 0);
    }

    fn waits_on_its_server() -> Vec<Value> {
        vec![
            json!({"type":"assistant","message":{"id":"m1","role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Agent","input":{"description":"Check the page","prompt":"x"}}]}}),
            json!({"type":"user","toolUseResult":{"isAsync":true,"agentId":"a1b2"},"message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"Async agent launched"}]}}),
            says("A subagent checks the page."),
            end(),
        ]
    }

    #[tokio::test]
    async fn a_server_that_a_subagent_left_running_does_not_stop_the_schedule() {
        let mut r = rig("server");
        r.schedule(ID, |_| {}).await;
        let name = r.starts().await;
        r.writes(&name, &waits_on_its_server());
        r.status(&name, "shell");
        r.sees(&name, "the subagent works", |n| !n.busy && n.subagent).await;
        // The subagent replied; the dev server it started stays. Claude tells the main conversation, which finishes the job.
        let text = "<task-notification>\n<task-id>a1b2</task-id>\n<status>completed</status>\n<summary>Agent \"Check the page\" is waiting on its own background work</summary>\n<result>The page works.</result>\n</task-notification>";
        r.writes(&name, &[json!({"type":"user","promptSource":"system","message":{"role":"user","content":text}}), says("All done: the page works."), end()]);
        r.sees(&name, "only the server runs", |n| !n.busy && !n.subagent && n.background).await;
        r.ticks(3).await;
        assert_eq!(r.last().await.outcome, Some(Outcome::Finished));
        r.at_due(1);
        assert_ne!(r.starts().await, name, "the next run starts");
        assert!(r.alive(&name), "and leaves the server alone");
    }

    #[tokio::test]
    async fn a_run_that_fails_while_nobody_can_be_told_is_told_later() {
        let mut r = rig("kept");
        r.schedule(ID, |_| {}).await;
        let name = r.starts().await;
        r.ticks(2).await;
        r.writes(&name, &[overloaded(), end()]);
        r.status(&name, "idle");
        r.sees(&name, "it failed", |n| !n.busy && n.turn.error.is_some()).await;
        r.ticks(3).await;
        assert_eq!(r.last().await.outcome, Some(Outcome::Failed));
        assert_eq!(r.noted(), [(name.clone(), "error")]);
        // The app opens its stream a moment later; a push that found no network asks the same list.
        let (waiting, _) = r.ctx.schedules.kept.listen(&r.ctx.notes);
        assert_eq!(waiting.iter().map(|n| (n.session.as_str(), n.kind.as_str())).collect::<Vec<_>>(), [(name.as_str(), "error")]);
    }

    #[tokio::test]
    async fn a_run_that_waits_for_a_monitor_is_not_ended() {
        let mut r = rig("monitor");
        r.schedule(ID, |_| {}).await;
        let name = r.starts().await;
        // The shape Claude writes (keys of 45 real results: persistent, taskId, timeoutMs).
        r.writes(&name, &[
            json!({"type":"assistant","message":{"id":"m1","role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Monitor","input":{"description":"The client file","command":"until [ -e in.csv ]; do sleep 5; done; echo here"}}]}}),
            json!({"type":"user","toolUseResult":{"taskId":"b7","timeoutMs":3600000,"persistent":false},"message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"Monitor started"}]}}),
        ]);
        r.ends(&name, says("The file is not there yet. I go on when it arrives.")).await;
        r.ticks(3).await;
        r.at_due(1);
        let second = r.starts().await;
        r.ends(&second, says("Done.")).await;
        r.ticks(3).await;
        assert!(r.alive(&name), "something still runs in it");
    }

    #[tokio::test]
    async fn a_question_that_was_answered_is_not_announced_again() {
        let mut r = rig("answered-note");
        r.schedule(ID, |_| {}).await;
        let name = r.starts().await;
        r.ticks(2).await;
        r.ends(&name, says("Merge it?")).await;
        r.ticks(3).await;
        assert_eq!((r.last().await.outcome, r.noted()), (Some(Outcome::Asked), vec![(name.clone(), "ask")]));
        tokio::time::sleep(Duration::from_millis(1100)).await;
        // The user opens the chat, answers, and goes; Claude works on it.
        r.ctx.open_session(&name);
        r.writes(&name, &[typed("Yes.")]);
        r.status(&name, "busy");
        r.sees(&name, "the answer", |n| n.busy && n.turn.question.is_some()).await;
        r.ticks(3).await;
        assert!(!r.last().await.open, "it is the user's session by now");
        // A phone comes back from another network.
        let (waiting, _) = r.ctx.schedules.kept.listen(&r.ctx.notes);
        assert_eq!(waiting.iter().map(|n| (n.session.as_str(), n.kind.as_str())).collect::<Vec<_>>(), []);
    }

    #[tokio::test]
    async fn a_session_the_user_ended_is_not_announced_again() {
        let mut r = rig("ended-note");
        r.schedule(ID, |_| {}).await;
        let name = r.starts().await;
        r.ticks(2).await;
        r.ends(&name, says("Merge it?")).await;
        r.ticks(3).await;
        kill_session(&r.ctx, &name).await.unwrap();
        ended_by_user(&r.ctx, &name).await;
        r.ticks(2).await;
        let (waiting, _) = r.ctx.schedules.kept.listen(&r.ctx.notes);
        assert_eq!(waiting.iter().map(|n| (n.session.as_str(), n.kind.as_str())).collect::<Vec<_>>(), []);
    }

    #[tokio::test]
    async fn a_subagent_that_works_again_by_itself_holds_up_the_next_run() {
        let mut r = rig("wakes-again");
        r.schedule(ID, |_| {}).await;
        let name = r.starts().await;
        r.writes(&name, &waits_on_its_server());
        r.status(&name, "shell");
        r.sees(&name, "the subagent works", |n| !n.busy && n.subagent).await;
        let text = "<task-notification>\n<task-id>a1b2</task-id>\n<status>completed</status>\n<summary>Agent \"Check the page\" is waiting on its own background work</summary>\n<result>The build runs.</result>\n</task-notification>";
        let first = r.ctx.chats.try_lock().unwrap().get(&name).unwrap().now().unwrap().turn.ended;
        tokio::time::sleep(Duration::from_millis(20)).await;
        r.writes(&name, &[json!({"type":"user","promptSource":"system","message":{"role":"user","content":text}}), says("The build still runs."), end()]);
        r.sees(&name, "it waits", |n| !n.busy && n.background && n.turn.ended > first).await;
        r.ticks(3).await;
        // The build is over: Claude Code wakes the subagent, which only its own transcript shows, and it edits files for minutes.
        let (_, v) = r.session_file(&name);
        let dir = r.dir.join("projects").join(project_dir_name(v["cwd"].as_str().unwrap())).join(v["sessionId"].as_str().unwrap()).join("subagents");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("agent-a1b2.jsonl"), says("Now I fix what the build found.").to_string() + "\n").unwrap();
        r.sees(&name, "the subagent works again", |n| n.subagent).await;
        r.at_due(1);
        r.ticks(2).await;
        tokio::time::sleep(Duration::from_millis(500)).await;
        let last = r.last().await;
        assert_eq!((last.outcome, last.open), (Some(Outcome::Skipped), false), "a second run works beside the subagent: {last:?}");
        // It is quiet again, and says nothing: what it left running holds up nothing. Nor does a time from a clock that was ahead.
        let log = std::fs::File::options().append(true).open(dir.join("agent-a1b2.jsonl")).unwrap();
        let now = std::time::SystemTime::now();
        for (wrote, works) in [(now + Duration::from_secs(3600), false), (now, true), (now - Duration::from_secs(61), false)] {
            log.set_modified(wrote).unwrap();
            r.sees(&name, "it waits again", |n| n.subagent == works).await;
        }
        r.ticks(3).await;
        r.at_due(2);
        assert_ne!(r.starts().await, name);
    }

    #[tokio::test]
    async fn a_failure_stays_kept_when_the_chat_ends_after_it() {
        let mut r = rig("failed-then-ended");
        r.schedule(ID, |_| {}).await;
        let name = r.starts().await;
        r.ticks(2).await;
        let tx = r.plays(&name).await;
        let at = now_ms() as i64;
        for m in [EngineMsg::Ready, working(true), ev(typed("Fetch the data."), at), ev(says("On it."), at + 5)] {
            tx.send(m).await.unwrap();
        }
        r.sees(&name, "it works", |n| n.busy && n.turn.prompted.is_some()).await;
        r.tick().await;
        r.noted();
        // The session is gone; its Claude takes a while to shut down, so the chat has not noticed yet.
        std::fs::remove_file(r.dir.join("tmux").join(&name)).unwrap();
        r.ticks(3).await;
        assert_eq!(r.noted(), [(name.clone(), "error")]);
        tx.send(EngineMsg::Ended).await.unwrap();
        eventually("the chat ends", || r.ctx.chats.try_lock().is_ok_and(|c| c.get(&name).is_none_or(|h| h.now().is_none()))).await;
        let (waiting, _) = r.ctx.schedules.kept.listen(&r.ctx.notes);
        assert_eq!(waiting.iter().map(|n| (n.session.as_str(), n.kind.as_str())).collect::<Vec<_>>(), [(name.as_str(), "error")]);
    }
}
