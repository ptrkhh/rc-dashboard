//! One background queue per agent; polling never waits for model inference.
//! Summaries and titles share it, so one model job runs at a time.
use super::{ctx::Ctx, sessions::Resumable};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

#[derive(Default)]
pub struct SummaryCache(Mutex<State>);
#[derive(Default)]
struct State {
    entries: HashMap<(PathBuf, Kind), Entry>,
    queue: VecDeque<Job>,
    running: bool,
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
struct Job {
    source: PathBuf,
    cache: PathBuf,
    kind: Kind,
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

impl SummaryCache {
    pub async fn attach(ctx: &Arc<Ctx>, sessions: &mut [Resumable]) {
        for session in sessions {
            let Some(source) = session.source_file.as_ref().filter(|p| p.is_absolute()) else {
                continue;
            };
            let Ok(meta) = tokio::fs::metadata(source).await else {
                continue;
            };
            let Ok(modified) = meta.modified() else {
                continue;
            };
            let observed = (modified, meta.len());
            session.summary = Self::lookup(ctx, source, Kind::Summary, observed).await;
            if let Some(name) = session.display_name.take() {
                session.display_name = Some(Self::titled(ctx, name, Some(source)).await);
            }
        }
    }

    /// The one place a session's name is settled: a manual rename, else its
    /// generated title, else the animal. `name` is what the session is called
    /// without a title and `source` its conversation. A renamed session costs
    /// no model call.
    pub async fn titled(ctx: &Arc<Ctx>, name: String, source: Option<&Path>) -> String {
        let (Some(source), Some(head)) = (source, super::names::untitled(&name)) else {
            return name;
        };
        let Ok(meta) = tokio::fs::metadata(source).await else {
            return name;
        };
        let Ok(modified) = meta.modified() else {
            return name;
        };
        match Self::lookup(ctx, source, Kind::Title, (modified, meta.len())).await {
            Some(title) => format!("{head} · {title}"),
            None => name,
        }
    }

    /// The cached text, after queuing the job that makes or refreshes it.
    async fn lookup(
        ctx: &Arc<Ctx>,
        source: &Path,
        kind: Kind,
        observed: (SystemTime, u64),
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
        let entry = state.entries.entry(key).or_insert_with(|| Entry {
            observed,
            settled: existing.as_ref().is_some_and(|(_, settled)| *settled),
            text: existing.map(|(text, _)| text),
            busy: false,
            failed: true,
            retry_at: Instant::now(),
        });
        let text = entry.text.clone();
        let due = match kind {
            Kind::Summary => !entry.failed || Instant::now() >= entry.retry_at,
            // A title is made at three prompts and once more at ten.
            Kind::Title => !entry.settled && Instant::now() >= entry.retry_at,
        };
        if has_room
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
            });
            if !state.running {
                state.running = true;
                tokio::spawn(worker(Arc::clone(ctx)));
            }
        }
        text
    }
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
    loop {
        let job = {
            let mut state = ctx.summaries.0.lock().unwrap_or_else(|e| e.into_inner());
            match state.queue.pop_front() {
                Some(job) => job,
                None => {
                    state.running = false;
                    return;
                }
            }
        };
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
    }
}

/// A final title as the worker leaves it, for tests of the cards that show one.
#[cfg(test)]
pub(crate) fn save_title(ctx: &Ctx, source: &Path, title: &str) {
    let cache = cache_file(ctx, source, Kind::Title);
    std::fs::create_dir_all(cache.parent().unwrap()).unwrap();
    std::fs::write(cache, json!({ "version": 1, "title": title, "final": true }).to_string()).unwrap();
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
}
