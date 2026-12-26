//! The folders that hold a session, and when each was last used.

use super::cache::enough_replies;
use super::ctx::Ctx;
use super::external::Session;
use serde::Serialize;
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// How long an answer stands without a change in the history. Claude deletes the transcripts of 30 idle days and leaves the history,
/// and a session can get its third reply without a new line there.
const RECHECK: Duration = Duration::from_secs(24 * 60 * 60);

/// A past session as the histories list it. `transcript` is set for Claude's that are not pinned, which count only with enough replies.
pub struct PastRef {
    pub dir: String,
    pub ts: f64,
    pub transcript: Option<PathBuf>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Project {
    /// "" for the sessions without a folder.
    pub dir: String,
    /// When it was last used, in epoch ms.
    pub ts: f64,
}

/// Which folders hold a past Claude session that counts, as far as their transcripts were read.
#[derive(Default)]
pub struct Folders(Mutex<State>);

#[derive(Default)]
struct State {
    known: HashMap<String, Folder>,
    /// The one background check runs.
    checking: bool,
}

struct Folder {
    /// How many past sessions it had and when the newest was used: with other values it is checked like a new one.
    past: (usize, f64),
    /// Newest first.
    transcripts: Arc<[PathBuf]>,
    /// The last answer; listed until there is one.
    listed: bool,
    checked: Option<Instant>,
}

impl Folder {
    fn due(&self) -> bool {
        self.checked.is_none_or(|at| at.elapsed() >= RECHECK)
    }
}

impl Folders {
    /// After a deletion, which leaves the history as it was. A folder that is out cannot come back by one, unless it is being checked.
    pub fn forget(&self) {
        self.lock().known.retain(|_, f| !f.listed && !f.due());
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// The last used first. Reads no transcript: a folder that needs it is listed, and checked in the background.
pub fn projects(ctx: &Arc<Ctx>, mut past: Vec<PastRef>, running: &[Session]) -> Vec<Project> {
    #[derive(Default)]
    struct Entry {
        ts: f64,
        counts: bool,
        transcripts: Vec<PathBuf>,
    }
    past.sort_by(|a, b| b.ts.total_cmp(&a.ts));
    // Ordered, so folders last used at the same time keep their places.
    let mut folders: BTreeMap<String, Entry> = BTreeMap::new();
    for p in past {
        let f = folders.entry(p.dir).or_default();
        f.ts = f.ts.max(p.ts);
        match p.transcript {
            Some(file) => f.transcripts.push(file),
            None => f.counts = true,
        }
    }
    for s in running {
        let f = folders.entry(s.dir.clone()).or_default();
        f.ts = f.ts.max(s.status.since);
        f.counts = true;
    }

    let mut list = Vec::new();
    let mut known = HashMap::new();
    let mut state = ctx.folders.lock();
    for (dir, f) in folders {
        let mut listed = true;
        if !f.counts {
            let past = (f.transcripts.len(), f.ts);
            let folder = state.known.remove(&dir).filter(|k| k.past == past);
            let folder = folder.unwrap_or_else(|| Folder { past, transcripts: f.transcripts.into(), listed: true, checked: None });
            listed = folder.listed;
            known.insert(dir.clone(), folder);
        }
        if listed {
            list.push(Project { dir, ts: f.ts });
        }
    }
    // Only what this list depends on is checked, so a report always means another list.
    state.known = known;
    if !state.checking && state.known.values().any(Folder::due) {
        state.checking = true;
        tokio::spawn(check(Arc::clone(ctx)));
    }
    list.sort_by(|a, b| b.ts.total_cmp(&a.ts));
    list
}

/// Checks folders, one file at a time, until none is due, also those that came in meanwhile.
async fn check(ctx: Arc<Ctx>) {
    let mut news = false;
    loop {
        let next = {
            let mut state = ctx.folders.lock();
            let next = state.known.iter().find(|(_, f)| f.due()).map(|(dir, f)| (dir.clone(), Arc::clone(&f.transcripts)));
            state.checking = next.is_some();
            next
        };
        let Some((dir, transcripts)) = next else { break };
        let mut counts = false;
        for file in transcripts.iter() {
            counts = enough_replies(file.clone()).await;
            if counts {
                break;
            }
        }
        // Another list there means the folder changed or lost a session meanwhile: this answer is not about it.
        if let Some(f) = ctx.folders.lock().known.get_mut(&dir).filter(|f| Arc::ptr_eq(&f.transcripts, &transcripts)) {
            news |= f.listed != counts;
            f.listed = counts;
            f.checked = Some(Instant::now());
        }
    }
    // Every page asks for the list again on this, so once, and only for something new.
    if news {
        ctx.changed();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chat::tmux_io::tests::eventually;
    use crate::collect::sessions::tests::{quiet, seed, tempdir};
    use crate::collect::sessions::{collect_sessions, SessionsResponse};
    use crate::parse::paths::project_dir_name;
    use crate::parse::search::Query;
    use serde_json::json;

    fn dirs(r: &SessionsResponse) -> Vec<(&str, f64)> { r.projects.iter().map(|p| (p.dir.as_str(), p.ts)).collect() }

    #[tokio::test]
    async fn folders_are_listed_at_once_and_the_empty_ones_leave_after_the_check() {
        let d = tempdir("folders");
        let hist = seed(&d, "a1", "/a", 100, 3) + &seed(&d, "a2", "/a", 300, 1) + &seed(&d, "b1", "/b", 200, 2)
            + "{\"sessionId\":\"g1\",\"project\":\"/ghost\",\"timestamp\":50,\"display\":\"x\"}\n";
        std::fs::write(d.join("history.jsonl"), hist).unwrap();
        let ctx = quiet(d, "");
        let mut changes = ctx.changes.subscribe();
        let first = collect_sessions(&ctx, 20, None).await;
        assert_eq!(dirs(&first), [("/a", 300.0), ("/b", 200.0), ("/ghost", 50.0)], "no conversation is read for this");
        tokio::time::timeout(Duration::from_secs(30), changes.changed()).await.expect("the check reports back").unwrap();
        assert_eq!(dirs(&collect_sessions(&ctx, 20, None).await), [("/a", 300.0)]);
        ctx.set_purged("a1", true).unwrap();
        changes.borrow_and_update();
        collect_sessions(&ctx, 20, None).await;
        tokio::time::timeout(Duration::from_secs(30), changes.changed()).await.expect("checked again").unwrap();
        assert!(collect_sessions(&ctx, 20, None).await.projects.is_empty(), "nothing left to resume");
    }

    #[tokio::test]
    async fn a_running_session_lists_its_folder_and_codex_ones_need_no_check() {
        let d = tempdir("folders-running");
        std::fs::write(d.join("history.jsonl"), "").unwrap();
        let ctx = quiet(d, "cdash-t|4242|1785050000|terminal|/proj");
        let thread = json!([{"sid": "c1", "dir": "/work", "ts": 100, "model": null, "effort": null}]);
        *ctx.codex_threads.lock().await = Some((Instant::now(), serde_json::from_value(thread).unwrap()));
        for _ in 0..2 {
            assert_eq!(dirs(&collect_sessions(&ctx, 20, None).await), [("/proj", 1_785_050_000_000.0), ("/work", 100.0)]);
        }
    }

    #[tokio::test]
    async fn a_hidden_session_lists_no_folder_and_one_without_a_folder_lists_the_empty_one() {
        let d = tempdir("folders-hidden");
        let hist = seed(&d, "h1", "/hidden", 300, 3) + &seed(&d, "n1", "", 200, 3).replace(r#""project":"","#, "") + &seed(&d, "a1", "/a", 100, 3);
        std::fs::write(d.join("history.jsonl"), hist).unwrap();
        let ctx = quiet(d, "");
        ctx.set_purged("h1", true).unwrap();
        assert_eq!(dirs(&collect_sessions(&ctx, 20, None).await), [("", 200.0), ("/a", 100.0)]);
    }

    #[tokio::test]
    async fn a_folder_with_a_past_and_a_running_session_takes_the_newer_time() {
        for (past, newer) in [(100, 1_785_050_000_000.0), (1_785_060_000_000, 1_785_060_000_000.0)] {
            let d = tempdir("folders-newer");
            std::fs::write(d.join("history.jsonl"), seed(&d, "a1", "/proj", past, 3)).unwrap();
            let ctx = quiet(d, "cdash-t|4242|1785050000|terminal|/proj");
            assert_eq!(dirs(&collect_sessions(&ctx, 20, None).await), [("/proj", newer)]);
        }
    }

    #[tokio::test]
    async fn what_follows_the_third_reply_does_not_matter_and_two_do_not_count() {
        let d = tempdir("folders-tail");
        let mut hist = String::new();
        for (sid, cwd, ts, replies, tail) in [
            ("a1", "/bytes", 400, 3, &b"\xff\xfe\n"[..]),
            ("b1", "/text", 300, 3, b"not json\n"),
            ("c1", "/two", 200, 2, b"not json\n"),
            ("d1", "/two-bytes", 100, 2, b"\xff\xfe\n"),
        ] {
            hist += &seed(&d, sid, cwd, ts, replies);
            let file = d.join("projects").join(project_dir_name(cwd)).join(format!("{sid}.jsonl"));
            std::fs::write(&file, [std::fs::read(&file).unwrap(), tail.to_vec()].concat()).unwrap();
        }
        std::fs::write(d.join("history.jsonl"), hist).unwrap();
        let ctx = quiet(d, "");
        let mut changes = ctx.changes.subscribe();
        collect_sessions(&ctx, 20, None).await;
        tokio::time::timeout(Duration::from_secs(30), changes.changed()).await.expect("checked").unwrap();
        assert_eq!(dirs(&collect_sessions(&ctx, 20, None).await), [("/bytes", 400.0), ("/text", 300.0)]);
    }

    #[tokio::test]
    async fn a_search_and_a_list_of_none_show_the_same_projects_and_start_no_second_check() {
        let d = tempdir("folders-search");
        std::fs::write(d.join("history.jsonl"), seed(&d, "a1", "/a", 200, 3) + &seed(&d, "b1", "/b", 100, 1)).unwrap();
        std::fs::write(d.join("cdash-pins.json"), r#"["a1"]"#).unwrap();
        let query = Query::parse("zzz");
        let asked = [(20, None), (20, query.as_ref()), (0, None)];
        for (limit, q) in asked {
            let ctx = quiet(d.clone(), "");
            let mut changes = ctx.changes.subscribe();
            assert_eq!(dirs(&collect_sessions(&ctx, limit, q).await), [("/a", 200.0), ("/b", 100.0)], "{limit}");
            tokio::join!(collect_sessions(&ctx, 20, None), collect_sessions(&ctx, 20, query.as_ref()), collect_sessions(&ctx, 0, None));
            tokio::time::timeout(Duration::from_secs(30), changes.changed()).await.expect("checked").unwrap();
            for (limit, q) in asked {
                assert_eq!(dirs(&collect_sessions(&ctx, limit, q).await), [("/a", 200.0)], "{limit}");
            }
            assert!(!ctx.folders.lock().checking, "all is known");
            assert_eq!(*ctx.changes.borrow(), 1, "a second report would make every page ask again");
        }
    }

    #[tokio::test]
    async fn a_pinned_session_lists_its_folder_however_short_but_not_without_a_conversation() {
        let d = tempdir("folders-pinned");
        let hist = seed(&d, "a1", "/a", 200, 1) + "{\"sessionId\":\"g1\",\"project\":\"/ghost\",\"timestamp\":100,\"display\":\"x\"}\n";
        std::fs::write(d.join("history.jsonl"), hist).unwrap();
        std::fs::write(d.join("cdash-pins.json"), r#"["a1","g1"]"#).unwrap();
        let ctx = quiet(d, "");
        let mut changes = ctx.changes.subscribe();
        assert_eq!(dirs(&collect_sessions(&ctx, 20, None).await), [("/a", 200.0), ("/ghost", 100.0)]);
        tokio::time::timeout(Duration::from_secs(30), changes.changed()).await.expect("checked").unwrap();
        assert_eq!(dirs(&collect_sessions(&ctx, 20, None).await), [("/a", 200.0)]);
    }

    #[tokio::test]
    async fn a_check_that_drops_no_folder_is_not_reported() {
        let d = tempdir("folders-kept");
        std::fs::write(d.join("history.jsonl"), seed(&d, "a1", "/a", 200, 3)).unwrap();
        let ctx = quiet(d, "");
        collect_sessions(&ctx, 20, None).await;
        eventually("it is checked", || !ctx.folders.lock().known["/a"].due()).await;
        assert_eq!(*ctx.changes.borrow(), 0);
    }

    #[tokio::test]
    async fn a_day_old_answer_stands_until_the_new_one_is_there() {
        let d = tempdir("folders-day");
        std::fs::write(d.join("history.jsonl"), seed(&d, "a1", "/a", 200, 3) + &seed(&d, "b1", "/b", 100, 2)).unwrap();
        let ctx = quiet(d.clone(), "");
        let mut changes = ctx.changes.subscribe();
        let a_day_later = || ctx.folders.lock().known.values_mut().for_each(|f| f.checked = Instant::now().checked_sub(RECHECK));
        collect_sessions(&ctx, 20, None).await;
        tokio::time::timeout(Duration::from_secs(30), changes.changed()).await.expect("checked").unwrap();
        // Claude cleans up /a, and /b gets its third reply: neither adds a line to the history.
        std::fs::remove_file(d.join("projects").join(project_dir_name("/a")).join("a1.jsonl")).unwrap();
        seed(&d, "b1", "/b", 100, 3);
        assert_eq!(dirs(&collect_sessions(&ctx, 20, None).await), [("/a", 200.0)]);
        assert!(!ctx.folders.lock().known.values().any(Folder::due), "not a day old yet");
        a_day_later();
        assert_eq!(dirs(&collect_sessions(&ctx, 20, None).await), [("/a", 200.0)], "nothing flickers");
        tokio::time::timeout(Duration::from_secs(30), changes.changed()).await.expect("checked again").unwrap();
        assert_eq!(dirs(&collect_sessions(&ctx, 20, None).await), [("/b", 100.0)]);
        a_day_later();
        collect_sessions(&ctx, 20, None).await;
        eventually("checked a third time", || !ctx.folders.lock().known.values().any(Folder::due)).await;
        assert_eq!(*ctx.changes.borrow(), 2, "the same answers are no news");
        projects(&ctx, Vec::new(), &[]);
        assert!(ctx.folders.lock().known.is_empty(), "a folder that is gone is not checked again");
    }

    #[tokio::test]
    async fn a_deleted_conversation_has_its_folder_checked_again_and_the_empty_ones_stay_away() {
        const SID: &str = "2f8a1c94-3b7e-4d51-9a02-6c5f8e1b7d34";
        let d = tempdir("folders-deleted");
        std::fs::write(d.join("history.jsonl"), seed(&d, SID, "/a", 200, 3) + &seed(&d, "b1", "/b", 100, 1)).unwrap();
        let ctx = quiet(d, "");
        let mut changes = ctx.changes.subscribe();
        collect_sessions(&ctx, 20, None).await;
        tokio::time::timeout(Duration::from_secs(30), changes.changed()).await.expect("checked").unwrap();
        crate::collect::spawn::delete_session(&ctx, SID).await.unwrap();
        assert!(changes.has_changed().unwrap(), "open pages hear of it");
        changes.borrow_and_update();
        assert_eq!(dirs(&collect_sessions(&ctx, 20, None).await), [("/a", 200.0)], "/b cannot have gained by it");
        tokio::time::timeout(Duration::from_secs(30), changes.changed()).await.expect("checked again").unwrap();
        assert!(collect_sessions(&ctx, 20, None).await.projects.is_empty(), "its history line is still there");
    }

    #[tokio::test]
    async fn an_answer_from_before_a_deletion_does_not_count_and_a_folder_that_comes_in_meanwhile_is_checked() {
        for was_out in [false, true] {
            let d = tempdir("folders-meanwhile");
            seed(&d, "a1", "/a", 100, 3);
            let file = d.join("projects").join(project_dir_name("/a")).join("a1.jsonl");
            let replies = std::fs::read(&file).unwrap();
            std::fs::remove_file(&file).unwrap();
            // A pipe: reading it takes until this test has written to it.
            #[allow(clippy::disallowed_types)] // test fixture
            let made = std::process::Command::new("mkfifo").arg(&file).status().unwrap();
            assert!(made.success());
            let ctx = quiet(d, "");
            let mut changes = ctx.changes.subscribe();
            let past = |dirs: &[&str]| dirs.iter().map(|dir| PastRef { dir: dir.to_string(), ts: 100.0, transcript: Some(file.clone()) }).collect();
            projects(&ctx, past(&["/a"]), &[]);
            if was_out {
                let mut state = ctx.folders.lock();
                let a = state.known.get_mut("/a").unwrap();
                (a.listed, a.checked) = (false, Instant::now().checked_sub(RECHECK));
            }
            let pipe = file.clone();
            let open = tokio::task::spawn_blocking(move || std::fs::OpenOptions::new().write(true).open(pipe));
            let mut pipe = tokio::time::timeout(Duration::from_secs(30), open).await.expect("the check asks for the file").unwrap().unwrap();
            std::fs::remove_file(&file).unwrap();
            ctx.folders.forget();
            assert_eq!(projects(&ctx, past(&["/a", "/new"]), &[]).len(), 2, "{was_out}");
            std::io::Write::write_all(&mut pipe, &replies).unwrap();
            drop(pipe);
            tokio::time::timeout(Duration::from_secs(30), changes.changed()).await.expect("checked").unwrap();
            assert!(projects(&ctx, past(&["/a", "/new"]), &[]).is_empty(), "{was_out}");
            assert_eq!(*changes.borrow(), 1, "one pass, one report");
        }
    }
}
