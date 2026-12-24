//! One background queue per agent; polling never waits for model inference.
//! Summaries and titles share it, so one model job runs at a time.
use super::{cache::enough_replies, ctx::Ctx, sessions::Resumable};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

#[derive(Default)]
pub struct SummaryCache(Mutex<State>);
#[derive(Default)]
struct State {
    entries: HashMap<(PathBuf, Kind), Entry>,
    queue: VecDeque<Job>,
    /// Sessions that may lack a summary, made only when `queue` is empty.
    fill: VecDeque<Candidate>,
    /// Sessions whose summary was attempted this run: each gets one try.
    tried: HashSet<PathBuf>,
    running: bool,
}
/// A past session the agent may write a summary for in the background.
#[derive(Debug, Clone, PartialEq)]
pub struct Candidate {
    pub source: PathBuf,
    pub claude: bool,
}
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Kind {
    Summary,
    Title,
}
struct Entry {
    observed: (SystemTime, u64),
    text: Option<String>,
    /// A title that is final. Until then it is made again as the session grows.
    settled: bool,
    busy: bool,
    failed: bool,
    retry_at: Instant,
}
impl Entry {
    fn new(observed: (SystemTime, u64), existing: Option<(String, bool)>) -> Self {
        Entry {
            observed,
            settled: existing.as_ref().is_some_and(|(_, settled)| *settled),
            text: existing.map(|(text, _)| text),
            busy: false,
            failed: true,
            retry_at: Instant::now(),
        }
    }
}
struct Job {
    source: PathBuf,
    cache: PathBuf,
    kind: Kind,
    /// A list shows the session, so its pages want to hear of the text. Not for a fill-in: hundreds can run in a row.
    listed: bool,
}

impl Kind {
    /// The key of the text, in the cache file and in the worker's reply.
    fn field(self) -> &'static str {
        match self {
            Kind::Summary => "summary",
            Kind::Title => "title",
        }
    }
}

fn cache_file(ctx: &Ctx, source: &Path, kind: Kind) -> PathBuf {
    let key = format!(
        "{:x}",
        Sha256::digest(source.as_os_str().as_encoded_bytes())
    );
    let suffix = if kind == Kind::Title { ".title" } else { "" };
    ctx.claude_dir
        .join("cdash-summaries")
        .join(format!("{key}{suffix}.json"))
}

/// Drop the summary and title saved for a conversation that is being deleted.
pub(crate) fn forget(ctx: &Ctx, source: &Path) {
    for kind in [Kind::Summary, Kind::Title] {
        let _ = std::fs::remove_file(cache_file(ctx, source, kind));
    }
}

/// The saved text, and whether it is final.
async fn saved(path: &Path, kind: Kind) -> Option<(String, bool)> {
    let value: Value = serde_json::from_str(&tokio::fs::read_to_string(path).await.ok()?).ok()?;
    let text = value.get(kind.field())?.as_str()?;
    let fits = match kind {
        Kind::Summary => (80..=2000).contains(&text.len()),
        // One short line: a card splits its name on the first line only.
        Kind::Title => !text.is_empty() && text.chars().count() <= 60 && !text.chars().any(char::is_control),
    };
    let settled = value.get("final") == Some(&Value::Bool(true));
    (value.get("version")?.as_u64()? == 1 && fits).then(|| (text.to_owned(), settled))
}

/// How soon a session whose title is not final is read again once it has
/// grown: each look starts node.
const TITLE_RECHECK: Duration = Duration::from_secs(if cfg!(test) { 0 } else { 30 });

/// The size and change time a cached text is judged against, or `None` when
/// the file cannot be read.
async fn observed(source: &Path) -> Option<(SystemTime, u64)> {
    let meta = tokio::fs::metadata(source).await.ok()?;
    Some((meta.modified().ok()?, meta.len()))
}

impl SummaryCache {
    pub async fn attach(ctx: &Arc<Ctx>, sessions: &mut [Resumable]) {
        Self::attached(ctx, sessions, true).await
    }

    /// `attach` for matching: what is saved, queuing no job.
    pub async fn attach_saved(ctx: &Arc<Ctx>, sessions: &mut [Resumable]) {
        Self::attached(ctx, sessions, false).await
    }

    async fn attached(ctx: &Arc<Ctx>, sessions: &mut [Resumable], queue: bool) {
        for session in sessions {
            let Some(source) = session.source_file.as_ref().filter(|p| p.is_absolute()) else {
                continue;
            };
            let Some(observed) = observed(source).await else {
                continue;
            };
            session.summary = Self::lookup(ctx, source, Kind::Summary, observed, queue).await;
            if let Some(name) = session.display_name.take() {
                session.display_name = Some(Self::named(ctx, name, Some(source), queue).await);
            }
        }
    }

    /// The one place a session's name is settled: a manual rename, else its
    /// generated title, else the animal. `name` is what the session is called
    /// without a title and `source` its conversation. A renamed session costs
    /// no model call.
    pub async fn titled(ctx: &Arc<Ctx>, name: String, source: Option<&Path>) -> String {
        Self::named(ctx, name, source, true).await
    }

    /// `titled` for matching: the saved title, queuing no job.
    pub async fn saved_name(ctx: &Arc<Ctx>, name: String, source: Option<&Path>) -> String {
        Self::named(ctx, name, source, false).await
    }

    async fn named(ctx: &Arc<Ctx>, name: String, source: Option<&Path>, queue: bool) -> String {
        let (Some(source), Some(head)) = (source, super::names::untitled(&name)) else {
            return name;
        };
        let Some(observed) = observed(source).await else {
            return name;
        };
        match Self::lookup(ctx, source, Kind::Title, observed, queue).await {
            Some(title) => format!("{head} · {title}"),
            None => name,
        }
    }

    /// The saved summary, outdated or not, queuing no job.
    pub async fn saved_summary(ctx: &Arc<Ctx>, source: &Path) -> Option<String> {
        Self::lookup(ctx, source, Kind::Summary, observed(source).await?, false).await
    }

    /// Replaces the sessions to summarize when no on-screen job is waiting.
    /// Each session is tried once per agent run.
    pub fn fill_in(ctx: &Arc<Ctx>, candidates: Vec<Candidate>) {
        let mut state = ctx.summaries.0.lock().unwrap_or_else(|e| e.into_inner());
        let state = &mut *state;
        state.fill = candidates
            .into_iter()
            .filter(|c| !state.tried.contains(&c.source))
            .collect();
        if !state.fill.is_empty() && crate::host::probe::has_binary(&ctx.host.path, "node") {
            wake(ctx, state);
        }
    }

    /// The cached text, after queuing the job that makes or refreshes it when
    /// `queue` is set.
    async fn lookup(
        ctx: &Arc<Ctx>,
        source: &Path,
        kind: Kind,
        observed: (SystemTime, u64),
        queue: bool,
    ) -> Option<String> {
        let key = (source.to_owned(), kind);
        let cache = cache_file(ctx, source, kind);
        let missing = !ctx
            .summaries
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entries
            .contains_key(&key);
        let existing = if missing { saved(&cache, kind).await } else { None };
        let mut state = ctx.summaries.0.lock().unwrap_or_else(|e| e.into_inner());
        let has_room = state.queue.len() < super::sessions::RESUMABLE_CEILING;
        let entry = state.entries.entry(key).or_insert_with(|| Entry::new(observed, existing));
        let text = entry.text.clone();
        let due = match kind {
            Kind::Summary => !entry.failed || Instant::now() >= entry.retry_at,
            // A title is made at three prompts and once more at ten.
            Kind::Title => !entry.settled && Instant::now() >= entry.retry_at,
        };
        if queue
            && has_room
            && !entry.busy
            && due
            && (entry.observed != observed || entry.failed)
            && crate::host::probe::has_binary(&ctx.host.path, "node")
        {
            entry.busy = true;
            entry.observed = observed;
            state.queue.push_back(Job {
                source: source.to_owned(),
                cache,
                kind,
                listed: true,
            });
            wake(ctx, &mut state);
        }
        text
    }
}

/// Starts the worker unless it runs. Not inlined into `lookup`: the worker
/// awaits `lookup`, and a future that spawns its own caller cannot prove it is `Send`.
fn wake(ctx: &Arc<Ctx>, state: &mut State) {
    if !state.running {
        state.running = true;
        tokio::spawn(worker(Arc::clone(ctx)));
    }
}

/// The next job: an on-screen one, else a session that has no summary yet.
/// `None`, with `running` cleared in the same lock, once both lists are empty.
async fn next_job(ctx: &Arc<Ctx>) -> Option<Job> {
    loop {
        let candidate = {
            let mut state = ctx.summaries.0.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(job) = state.queue.pop_front() {
                if job.kind == Kind::Summary {
                    state.tried.insert(job.source.clone());
                }
                return Some(job);
            }
            let Some(candidate) = state.fill.pop_front() else {
                state.running = false;
                return None;
            };
            if !state.tried.insert(candidate.source.clone()) {
                continue;
            }
            candidate
        };
        if let Some(job) = fill_job(ctx, candidate).await {
            return Some(job);
        }
    }
}

/// The job that summarizes `candidate`, unless it has a summary, cannot be
/// read, is a Claude session without enough replies, or its summary is already in
/// the works. A direct read, not the transcript cache: `tried` already keeps
/// it to one read per session per run.
async fn fill_job(ctx: &Arc<Ctx>, candidate: Candidate) -> Option<Job> {
    let Candidate { source, claude } = candidate;
    let observed = observed(&source).await?;
    if SummaryCache::lookup(ctx, &source, Kind::Summary, observed, false).await.is_some() {
        return None;
    }
    if claude && !enough_replies(source.clone()).await {
        return None;
    }
    // Checked and marked in one lock: a card that queued this job meanwhile must not run it twice.
    let mut state = ctx.summaries.0.lock().unwrap_or_else(|e| e.into_inner());
    // A card's job queued while this one was prepared goes first; the candidate waits at the front.
    if !state.queue.is_empty() {
        state.tried.remove(&source);
        state.fill.push_front(Candidate { source, claude });
        return None;
    }
    let entry = state
        .entries
        .entry((source.clone(), Kind::Summary))
        .or_insert_with(|| Entry::new(observed, None));
    if entry.busy {
        return None;
    }
    entry.busy = true;
    entry.observed = observed;
    Some(Job {
        cache: cache_file(ctx, &source, Kind::Summary),
        source,
        kind: Kind::Summary,
        listed: false,
    })
}

async fn worker(ctx: Arc<Ctx>) {
    let root = ctx.claude_dir.join("cdash-summaries");
    let initialized = async {
        use std::os::unix::fs::PermissionsExt;
        tokio::fs::create_dir_all(&root).await?;
        tokio::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).await?;
        tokio::fs::write(root.join("bridge.mjs"), include_str!("codex-remote.mjs")).await?;
        tokio::fs::write(root.join("summary.mjs"), include_str!("summary.mjs")).await
    }
    .await
    .is_ok();
    while let Some(job) = next_job(&ctx).await {
        let reply = if initialized {
            let payload = json!({ "source": job.source, "cache": job.cache,
                "claudeDir": ctx.claude_dir, "kind": job.kind.field() })
            .to_string();
            let result = ctx
                .runner
                .run_checked_with_timeout(
                    "node",
                    &[
                        &root.join("bridge.mjs").to_string_lossy(),
                        "--summary",
                        &payload,
                    ],
                    "session summary",
                    Duration::from_secs(300),
                )
                .await;
            result
                .ok()
                .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        } else {
            None
        };
        let text = reply
            .as_ref()
            .and_then(|v| v.get(job.kind.field()).and_then(Value::as_str).map(str::to_owned));
        // No title yet, or not the final one: nothing failed, the session is read again once it has grown.
        let pending = reply.is_some_and(|v| v.get("pending") == Some(&Value::Bool(true)));
        let news = job.listed && text.is_some();
        let mut state = ctx.summaries.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = state.entries.get_mut(&(job.source, job.kind)) {
            entry.busy = false;
            entry.failed = text.is_none() && !pending;
            entry.settled = text.is_some() && !pending;
            entry.retry_at = Instant::now() + if pending { TITLE_RECHECK } else { Duration::from_secs(300) };
            if text.is_some() {
                entry.text = text;
            }
        }
        drop(state);
        if news {
            ctx.changed();
        }
    }
}

/// A final title as the worker leaves it, for tests of the cards that show one.
#[cfg(test)]
pub(crate) fn save_title(ctx: &Ctx, source: &Path, title: &str) {
    let cache = cache_file(ctx, source, Kind::Title);
    std::fs::create_dir_all(cache.parent().unwrap()).unwrap();
    std::fs::write(cache, json!({ "version": 1, "title": title, "final": true }).to_string()).unwrap();
}

/// A saved summary as the worker leaves it, for tests of what search reads.
#[cfg(test)]
pub(crate) fn save_summary(ctx: &Ctx, source: &Path, summary: &str) {
    let cache = cache_file(ctx, source, Kind::Summary);
    std::fs::create_dir_all(cache.parent().unwrap()).unwrap();
    std::fs::write(cache, json!({ "version": 1, "summary": summary }).to_string()).unwrap();
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::{init::Host, log::LogBuffer, sample::Sampler};
    use crate::chat::tmux_io::tests::install_stub;

    #[tokio::test]
    async fn polling_deduplicates_work_preserves_preview_on_failure_and_reloads_disk_cache() {
        let dir = std::env::temp_dir().join(format!("cdash-summary-queue-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("bin")).unwrap();
        install_stub(&dir, "node", &format!("#!/bin/sh\necho run >> '{}/calls'\nsleep 0.2\necho '{{\"error\":\"unavailable\"}}'\n", dir.display()));
        let make_ctx = || {
            Arc::new(Ctx::new(
                Host {
                    path: format!("{}:/usr/bin:/bin", dir.join("bin").display()),
                    runner: crate::host::cmd::Runner::new(
                        format!("{}:/usr/bin:/bin", dir.join("bin").display()),
                        Arc::new(LogBuffer::new()),
                    ),
                    log: Arc::new(LogBuffer::new()),
                    sampler: Mutex::new(Sampler::new()),
                },
                dir.clone(),
                None,
            ))
        };
        let ctx = make_ctx();
        let source = dir.join("session.jsonl");
        std::fs::write(&source, "history").unwrap();
        let cache = cache_file(&ctx, &source, Kind::Summary);
        std::fs::create_dir_all(cache.parent().unwrap()).unwrap();
        let preview = "A previous summary remains readable when the provider fails. ".repeat(3);
        std::fs::write(
            &cache,
            json!({ "version": 1, "summary": preview }).to_string(),
        )
        .unwrap();
        let mut sessions = vec![Resumable {
            display_name: None,
            sid: "test".into(),
            dir: None,
            ts: 0.,
            branch: None,
            prompts: vec![],
            model: None,
            effort: None,
            variant: None,
            model_id: None,
            source_file: Some(source),
            summary: None,
            matched: false,
            match_line: None,
        }];
        for _ in 0..5 {
            SummaryCache::attach(&ctx, &mut sessions).await;
        }
        assert_eq!(sessions[0].summary.as_deref(), Some(preview.as_str()));
        tokio::time::sleep(Duration::from_millis(500)).await;
        SummaryCache::attach(&ctx, &mut sessions).await;
        assert_eq!(
            std::fs::read_to_string(dir.join("calls"))
                .unwrap()
                .lines()
                .count(),
            1
        );
        assert_eq!(sessions[0].summary.as_deref(), Some(preview.as_str()));
        std::fs::write(
            sessions[0].source_file.as_ref().unwrap(),
            "history with a metadata change",
        )
        .unwrap();
        SummaryCache::attach(&ctx, &mut sessions).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(
            std::fs::read_to_string(dir.join("calls"))
                .unwrap()
                .lines()
                .count(),
            1,
            "metadata changes must not bypass provider failure backoff"
        );
        let restarted = make_ctx();
        SummaryCache::attach(&restarted, &mut sessions).await;
        assert_eq!(sessions[0].summary.as_deref(), Some(preview.as_str()));
        tokio::time::sleep(Duration::from_millis(500)).await;
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn a_title_is_made_off_the_poll_updated_once_survives_a_restart_and_never_replaces_a_rename() {
        let dir = std::env::temp_dir().join(format!("cdash-title-queue-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("bin")).unwrap();
        let make_ctx = || {
            let path = format!("{}:/usr/bin:/bin", dir.join("bin").display());
            Arc::new(Ctx::new(
                Host {
                    runner: crate::host::cmd::Runner::new(path.clone(), Arc::new(LogBuffer::new())),
                    path,
                    log: Arc::new(LogBuffer::new()),
                    sampler: Mutex::new(Sampler::new()),
                },
                dir.clone(),
                None,
            ))
        };
        let ctx = make_ctx();
        let source = dir.join("session.jsonl");
        std::fs::write(&source, "one prompt").unwrap();
        // Node answers with `reply`; an answer that holds a title is also what it saved.
        install_stub(&dir, "node", &format!(
            "#!/bin/sh\necho run >> '{d}/calls'\nsleep 0.2\ncat '{d}/reply'\nif grep -q title '{d}/reply'; then cp '{d}/reply' '{cache}'; fi\n",
            d = dir.display(),
            cache = cache_file(&ctx, &source, Kind::Title).display(),
        ));
        let reply = |text: &str| std::fs::write(dir.join("reply"), text).unwrap();
        let calls = || std::fs::read_to_string(dir.join("calls")).map_or(0, |c| c.lines().count());
        let settle = || tokio::time::sleep(Duration::from_millis(600));
        let animal = "[Claude] proj · turtle";
        let name = |ctx: &Arc<Ctx>| {
            let (ctx, source) = (Arc::clone(ctx), source.clone());
            async move { SummaryCache::titled(&ctx, animal.into(), Some(&source)).await }
        };

        // Fewer than three prompts: the animal stays, and the session is not read again until it grows.
        reply(r#"{"pending":true}"#);
        for _ in 0..3 {
            assert_eq!(name(&ctx).await, animal);
        }
        settle().await;
        assert_eq!(name(&ctx).await, animal);
        settle().await;
        assert_eq!(calls(), 1);

        // It grew, but the model fails: still the animal, and no retry before the backoff ends.
        reply(r#"{"error":"unavailable"}"#);
        std::fs::write(&source, "three prompts by now").unwrap();
        assert_eq!(name(&ctx).await, animal);
        settle().await;
        std::fs::write(&source, "three prompts and one more").unwrap();
        assert_eq!(name(&ctx).await, animal);
        settle().await;
        assert_eq!(calls(), 2, "a failed title must wait out its backoff");

        // A restart forgets the backoff. The poll gets the animal at once and the title when it is ready.
        let ctx = make_ctx();
        reply(r#"{"version":1,"title":"Fix model menu flicker","pending":true}"#);
        assert_eq!(name(&ctx).await, animal, "the poll must not wait for the model");
        settle().await;
        let titled = "[Claude] proj · Fix model menu flicker";
        assert_eq!(name(&ctx).await, titled);
        settle().await;
        assert_eq!(calls(), 3, "a first title is not read again until the session grows");
        // At ten prompts the title is made once more; the first one shows until the new one is ready.
        reply(r#"{"version":1,"title":"Keep model versions in menu","final":true}"#);
        std::fs::write(&source, "ten prompts by now").unwrap();
        assert_eq!(name(&ctx).await, titled);
        settle().await;
        let titled = "[Claude] proj · Keep model versions in menu";
        assert_eq!(name(&ctx).await, titled);
        std::fs::write(&source, "the session went on").unwrap();
        assert_eq!(name(&ctx).await, titled);
        // A renamed session keeps its name, and one without a title is never sent to the model.
        assert_eq!(SummaryCache::titled(&ctx, "Renamed by hand".into(), Some(&source)).await, "Renamed by hand");
        let other = dir.join("other.jsonl");
        std::fs::write(&other, "three prompts").unwrap();
        assert_eq!(SummaryCache::titled(&ctx, "[Claude] proj · Renamed".into(), Some(&other)).await, "[Claude] proj · Renamed");
        settle().await;
        assert_eq!(calls(), 4, "a final title is never made again");

        // The next agent reads the saved title and asks nobody.
        let ctx = make_ctx();
        assert_eq!(name(&ctx).await, titled);
        settle().await;
        assert_eq!(calls(), 4);
        std::fs::remove_dir_all(dir).unwrap();
    }

    const SUMMARY: &str = "Falls back from AV1 to H.264 and then JPEG when the browser cannot decode the stream.";

    /// A scratch dir for one test, with an empty `bin`. Tests share a process, so each names its own.
    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cdash-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("bin")).unwrap();
        dir
    }

    fn ctx_on(dir: &Path, path: String) -> Arc<Ctx> {
        Arc::new(Ctx::new(
            Host {
                runner: crate::host::cmd::Runner::new(path.clone(), Arc::new(LogBuffer::new())),
                path,
                log: Arc::new(LogBuffer::new()),
                sampler: Mutex::new(Sampler::new()),
            },
            dir.to_owned(),
            None,
        ))
    }

    /// A ctx whose only `node` appends each payload to `<dir>/log`; with `gated` it then waits for `<dir>/go`.
    fn logging_ctx(dir: &Path, gated: bool) -> Arc<Ctx> {
        let wait = if gated { format!("while [ ! -e '{}/go' ]; do sleep 0.02; done\n", dir.display()) } else { String::new() };
        install_stub(dir, "node", &format!("#!/bin/sh\necho \"$3\" >> '{}/log'\n{wait}", dir.display()));
        ctx_on(dir, format!("{}:/usr/bin:/bin", dir.join("bin").display()))
    }

    /// The file names of the sources the worker was asked to make a `kind` for.
    fn logged(dir: &Path, kind: &str) -> Vec<String> {
        std::fs::read_to_string(dir.join("log"))
            .unwrap_or_default()
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .filter(|payload| payload["kind"] == kind)
            .map(|payload| Path::new(payload["source"].as_str().unwrap()).file_name().unwrap().to_string_lossy().into_owned())
            .collect()
    }

    async fn until(what: &str, mut done: impl FnMut() -> bool) {
        for _ in 0..200 {
            if done() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("gave up waiting for {what}");
    }

    async fn idle(ctx: &Arc<Ctx>) {
        until("the worker to stop", || !ctx.summaries.0.lock().unwrap().running).await;
    }

    /// `turns` assistant lines, as the sessions tests seed them.
    fn transcript(turns: usize) -> String {
        (0..turns)
            .map(|i| format!("{{\"type\":\"assistant\",\"message\":{{\"content\":[{{\"type\":\"text\",\"text\":\"t{i}\"}}]}}}}\n"))
            .collect()
    }

    fn resumable(sid: &str, source: &Path, name: Option<String>) -> Resumable {
        Resumable {
            display_name: name,
            sid: sid.into(),
            dir: None,
            ts: 0.,
            branch: None,
            prompts: vec![],
            model: None,
            effort: None,
            variant: None,
            model_id: None,
            source_file: Some(source.to_owned()),
            summary: None,
            matched: false,
            match_line: None,
        }
    }

    #[tokio::test]
    async fn reads_for_search_never_queue_a_job() {
        let dir = scratch("summary-saved");
        let ctx = logging_ctx(&dir, false);
        let (a, b) = (dir.join("a.jsonl"), dir.join("b.jsonl"));
        std::fs::write(&a, "history").unwrap();
        std::fs::write(&b, "history").unwrap();
        save_summary(&ctx, &a, SUMMARY);
        save_title(&ctx, &a, "Codec fallback");

        assert_eq!(SummaryCache::saved_summary(&ctx, &a).await.as_deref(), Some(SUMMARY));
        assert_eq!(SummaryCache::saved_summary(&ctx, &b).await, None);
        assert_eq!(SummaryCache::saved_summary(&ctx, &dir.join("gone.jsonl")).await, None);
        let name = |sid| crate::collect::names::session_name("Claude", "/p", sid);
        assert_eq!(SummaryCache::saved_name(&ctx, name("sid-a"), Some(&a)).await, "[Claude] p · Codec fallback");
        assert_eq!(SummaryCache::saved_name(&ctx, name("sid-b"), Some(&b)).await, name("sid-b"));
        let mut rs = vec![resumable("sid-a", &a, Some(name("sid-a"))), resumable("sid-b", &b, Some(name("sid-b")))];
        SummaryCache::attach_saved(&ctx, &mut rs).await;
        assert_eq!(rs[0].summary.as_deref(), Some(SUMMARY));
        assert_eq!(rs[1].summary, None);
        assert_eq!(rs[0].display_name.as_deref(), Some("[Claude] p · Codec fallback"));
        assert_eq!(rs[1].display_name, Some(name("sid-b")));
        {
            let state = ctx.summaries.0.lock().unwrap();
            assert!(state.queue.is_empty() && !state.running);
        }
        assert!(!dir.join("log").exists(), "node was never started");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn the_fill_in_summarizes_only_sessions_without_one_skipping_short_claude_ones_once_per_run() {
        let dir = scratch("summary-fill");
        let ctx = logging_ctx(&dir, false);
        let file = |name: &str, body: String| {
            std::fs::write(dir.join(name), body).unwrap();
            dir.join(name)
        };
        let (a, b) = (file("a.jsonl", "history".into()), file("b.jsonl", "history".into()));
        let (c, d) = (file("c.jsonl", transcript(2)), file("d.jsonl", transcript(3)));
        save_summary(&ctx, &a, SUMMARY);
        let candidates = vec![
            Candidate { source: a, claude: false },
            Candidate { source: b, claude: false },
            Candidate { source: c, claude: true },
            Candidate { source: d, claude: true },
        ];

        SummaryCache::fill_in(&ctx, candidates.clone());
        idle(&ctx).await;
        assert_eq!(logged(&dir, "summary"), ["b.jsonl", "d.jsonl"]);

        SummaryCache::fill_in(&ctx, candidates);
        idle(&ctx).await;
        assert_eq!(logged(&dir, "summary"), ["b.jsonl", "d.jsonl"]);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn on_screen_jobs_run_before_fill_in_jobs() {
        let dir = scratch("summary-order");
        let ctx = logging_ctx(&dir, true);
        let [f1, f2, s] = ["f1.jsonl", "f2.jsonl", "s.jsonl"].map(|name| {
            std::fs::write(dir.join(name), "history").unwrap();
            dir.join(name)
        });
        SummaryCache::fill_in(&ctx, vec![Candidate { source: f1, claude: false }, Candidate { source: f2, claude: false }]);
        until("the first fill-in job", || logged(&dir, "summary") == ["f1.jsonl"]).await;

        SummaryCache::attach(&ctx, &mut [resumable("sid-s", &s, None)]).await;
        std::fs::write(dir.join("go"), "").unwrap();
        idle(&ctx).await;
        assert_eq!(logged(&dir, "summary"), ["f1.jsonl", "s.jsonl", "f2.jsonl"]);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn a_fill_in_job_gives_way_to_a_card_job_queued_while_it_was_prepared() {
        let dir = scratch("summary-recheck");
        let ctx = ctx_on(&dir, dir.join("bin").to_string_lossy().into_owned());
        let (a, card) = (dir.join("a.jsonl"), dir.join("card.jsonl"));
        std::fs::write(&a, "history").unwrap();
        let candidate = Candidate { source: a.clone(), claude: false };
        let key = (a.clone(), Kind::Summary);
        {
            let mut state = ctx.summaries.0.lock().unwrap();
            state.queue.push_back(Job { cache: dir.join("card.json"), source: card, kind: Kind::Summary, listed: true });
            state.tried.insert(a.clone()); // `next_job` marks it before `fill_job` runs
        }
        assert!(fill_job(&ctx, candidate.clone()).await.is_none());
        {
            let mut state = ctx.summaries.0.lock().unwrap();
            assert_eq!(state.fill.front(), Some(&candidate));
            assert!(!state.tried.contains(&a));
            // `lookup` has made an entry by now; what must not happen is that it is marked busy.
            assert!(state.entries.get(&key).is_none_or(|e| !e.busy));
            state.queue.clear();
        }
        assert!(fill_job(&ctx, candidate).await.is_some());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn a_summary_a_list_asked_for_is_reported_when_it_is_saved() {
        let dir = scratch("summary-report");
        install_stub(&dir, "node", &format!("#!/bin/sh\necho '{}'\n", json!({ "summary": SUMMARY })));
        let ctx = ctx_on(&dir, format!("{}:/usr/bin:/bin", dir.join("bin").display()));
        let [filled, listed, failed] = ["filled.jsonl", "listed.jsonl", "failed.jsonl"].map(|name| {
            std::fs::write(dir.join(name), "history").unwrap();
            dir.join(name)
        });
        SummaryCache::fill_in(&ctx, vec![Candidate { source: filled.clone(), claude: false }]);
        idle(&ctx).await;
        assert_eq!(SummaryCache::saved_summary(&ctx, &filled).await.as_deref(), Some(SUMMARY));
        assert_eq!(*ctx.changes.borrow(), 0, "hundreds of these can run in a row");

        SummaryCache::attach(&ctx, &mut [resumable("sid-l", &listed, None)]).await;
        idle(&ctx).await;
        assert_eq!(SummaryCache::saved_summary(&ctx, &listed).await.as_deref(), Some(SUMMARY));
        assert_eq!(*ctx.changes.borrow(), 1);

        install_stub(&dir, "node", "#!/bin/sh\necho '{\"error\":\"unavailable\"}'\n");
        SummaryCache::attach(&ctx, &mut [resumable("sid-f", &failed, None)]).await;
        idle(&ctx).await;
        assert_eq!(*ctx.changes.borrow(), 1, "nothing new to show");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn a_page_leaves_the_summaries_queue_alone() {
        use crate::collect::sessions::tests::{quiet, seed, tempdir};
        let dir = tempdir("summary-page");
        std::fs::write(dir.join("history.jsonl"), seed(&dir, "new", "/a", 200, 3) + &seed(&dir, "old", "/b", 100, 3)).unwrap();
        let ctx = quiet(dir, ""); // without node nothing takes from the list
        let waiting = || ctx.summaries.0.lock().unwrap().fill.iter().map(|c| c.source.clone()).collect::<Vec<_>>();
        crate::collect::sessions::collect_sessions(&ctx, 20, None).await;
        let listed = waiting();
        assert_eq!(listed.len(), 2);
        assert_eq!(crate::collect::past::page(&ctx, None, Some(150.0)).await.sessions.len(), 1);
        assert_eq!(waiting(), listed);
    }

    #[tokio::test]
    async fn without_node_the_fill_in_never_starts() {
        let dir = scratch("summary-no-node");
        let ctx = ctx_on(&dir, dir.join("bin").to_string_lossy().into_owned());
        let b = dir.join("b.jsonl");
        std::fs::write(&b, "history").unwrap();
        SummaryCache::fill_in(&ctx, vec![Candidate { source: b, claude: false }]);
        assert!(!ctx.summaries.0.lock().unwrap().running);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
