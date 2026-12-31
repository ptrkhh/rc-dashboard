//! Managed Codex sessions share the tmux lifecycle; their bridge owns metadata.
use super::ctx::Ctx;
use super::fsio::{read_if, write_atomic};
use super::sessions::Resumable;
use super::spawn::tmux_name;
use super::validate::{assert_effort, assert_valid_sid, is_codex_model, Refused};
use crate::host::probe::has_binary;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelChoice {
    pub value: String,
    pub model: String,
    pub label: String,
    pub efforts: Vec<String>,
    pub default_effort: String,
}

pub async fn models(ctx: &Ctx) -> Result<Vec<ModelChoice>, Refused> {
    // ponytail: one catalog per agent; key by project if catalogs become project-specific.
    let mut cache = ctx.codex_models.lock().await;
    // The instant is when the catalog goes stale, not when it was read.
    if let Some((stale_at, choices)) = cache.as_ref() {
        if Instant::now() < *stale_at {
            return Ok(choices.clone());
        }
    }
    let (codex, claude) = tokio::join!(discover_models(ctx), query(ctx, "--claude-models"));
    let claude = claude.and_then(|value| {
        serde_json::from_value::<Vec<ModelChoice>>(value).map_err(|e| format!("Claude model catalog: {e}"))
    });
    let complete = codex.is_ok() && claude.is_ok();
    // A probe that fails once (a slow CLI start on a busy host) keeps that provider's last answer:
    // an empty one took the versions, or every Codex model, out of the pickers for a minute.
    let known = cache.is_some();
    let (last_codex, last_claude): (Vec<_>, Vec<_>) = cache
        .take()
        .map(|(_, choices)| choices)
        .unwrap_or_default()
        .into_iter()
        .partition(|choice| choice.value.starts_with("codex:"));
    let mut choices = match codex {
        Ok(choices) => choices,
        Err(error) if known => {
            ctx.host.log.push(format!("Codex model discovery failed, keeping the last catalog: {error:?}"));
            last_codex
        }
        Err(error) => return Err(error),
    };
    match claude {
        Ok(models) => choices.extend(models),
        // Older Claude CLIs keep the generic alias labels when discovery is unavailable.
        Err(error) => {
            if !last_claude.is_empty() {
                ctx.host.log.push(format!("Claude model discovery failed, keeping the last catalog: {error}"));
            }
            choices.extend(last_claude);
        }
    }
    // A partial answer is retried soon, never served as fresh for the whole minute.
    let fresh = Duration::from_secs(if complete { 60 } else { 10 });
    *cache = Some((Instant::now() + fresh, choices.clone()));
    Ok(choices)
}

async fn discover_models(ctx: &Ctx) -> Result<Vec<ModelChoice>, Refused> {
    serde_json::from_value(query(ctx, "--models").await.map_err(Refused::Failed)?)
        .map_err(|e| Refused::Failed(format!("Codex model catalog: {e}")))
}

pub(super) async fn query(ctx: &Ctx, mode: &str) -> Result<serde_json::Value, String> {
    // Codex and Node are optional: a Claude-only installation is healthy.
    let program = if mode == "--claude-models" { "claude" } else { "codex" };
    if !has_binary(&ctx.host.path, program) || !has_binary(&ctx.host.path, "node") {
        return Ok(serde_json::json!([]));
    }
    let json = ctx
        .runner
        .run_checked_with_timeout(
            "node",
            &[
                "--input-type=module",
                "-e",
                include_str!("codex-remote.mjs"),
                "--",
                mode,
            ],
            &format!("Codex metadata {mode}"),
            Duration::from_secs(15),
        )
        .await?;
    let value: serde_json::Value = serde_json::from_str(&json)
        .map_err(|_| "Codex metadata returned invalid JSON".to_string())?;
    if let Some(error) = value.get("error").and_then(|v| v.as_str()) {
        return Err(error.to_owned());
    }
    Ok(value)
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CodexSession {
    #[serde(default)]
    pub native_terminal: bool,
    #[serde(default)]
    pub rc_unavailable: bool,
    #[serde(default)]
    pub display_name: Option<String>,
    pub dir: String,
    pub pid: Option<i32>,
    pub sid: Option<String>,
    #[serde(default)]
    pub working: bool,
    /// Background shells and subagents still running, as the supervisor counts them.
    #[serde(default)]
    pub tasks: usize,
    pub last_message: Option<String>,
    #[serde(default)]
    pub ts: f64,
    pub effort: Option<String>,
    pub model: Option<String>,
    pub model_label: Option<String>,
    /// The supervisor's chat socket; absent for panes started before chat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat_sock: Option<String>,
}

pub(crate) fn root(ctx: &Ctx) -> PathBuf {
    ctx.claude_dir.join("cdash-codex")
}

/// A saved legacy bridge is not an interactive terminal. Missing state means
/// this is an ordinary Claude/tmux session; corrupt Codex state fails closed.
pub async fn terminal_supported(ctx: &Ctx, name: &str) -> bool {
    let Some(text) = read_if(&root(ctx).join(format!("{name}.json"))).await else { return true };
    let Ok(state) = serde_json::from_str::<CodexSession>(&text) else { return false };
    if state.native_terminal { return true; }
    let Some(pid) = state.pid else { return false };
    let target = format!("={name}:");
    ctx.runner.run_checked("tmux", &["display-message", "-p", "-t", &target, "#{pane_pid}"], "tmux terminal pane")
        .await.ok().and_then(|s| s.trim().parse::<i32>().ok()).is_some_and(|actual| actual != pid)
}

pub async fn snapshot(ctx: &Ctx, name: &str, pid: i32) -> Option<CodexSession> {
    let s: CodexSession =
        serde_json::from_str(&read_if(&root(ctx).join(format!("{name}.json"))).await?).ok()?;
    // An archived snapshot must not claim a later pane that reused its name. A new one has no pid until
    // node has started; read as Claude in that moment, the pane kept a chat hub that never got ready.
    if s.pid.is_some_and(|p| p != pid) { return None; }
    // Native metadata belongs to the supervisor, so an RC outage cannot freeze
    // it. The worker separately owns its remote delivery checkpoint.
    if s.native_terminal {
        if let Some(text) = read_if(&root(ctx).join(format!("{name}.native"))).await {
            if let Ok(native) = serde_json::from_str::<CodexSession>(&text) {
                if native.pid == s.pid && native.sid == s.sid { return Some(native); }
            }
        }
    }
    Some(s)
}

/// One dashboard-started Codex thread, as Codex's own state database records it.
#[derive(Debug, Clone, Deserialize)]
pub struct Thread {
    #[serde(default)]
    rollout_path: Option<PathBuf>,
    #[serde(default)]
    display_name: Option<String>,
    sid: String,
    dir: String,
    ts: f64,
    model: Option<String>,
    effort: Option<String>,
    #[serde(default)]
    branch: Option<String>,
}

async fn threads(ctx: &Ctx) -> Result<Vec<Thread>, String> {
    let mut rows: Vec<Thread> = serde_json::from_value(query(ctx, "--threads").await?)
        .map_err(|e| format!("Codex threads: {e}"))?;
    for thread in &mut rows {
        if assert_valid_sid(&thread.sid).is_ok() {
            thread.display_name = sid_name(ctx, &thread.sid).await;
        }
    }
    Ok(rows)
}

/// The per-sid name sidecar; a dashboard rename lands here and beats the snapshot.
pub async fn sid_name(ctx: &Ctx, sid: &str) -> Option<String> {
    assert_valid_sid(sid).ok()?;
    read_if(&root(ctx).join(format!("{sid}.name"))).await.filter(|n| !n.trim().is_empty())
}

pub async fn link(ctx: &Ctx, name: &str) -> Option<String> {
    read_if(&root(ctx).join(format!("{name}.link"))).await
}

/// Bare `codex` names no model, so there is no catalog to say what it supports.
pub(crate) fn assert_default_effort(effort: &str) -> Result<(), Refused> {
    assert_effort(effort)?;
    if effort == "max" {
        return Err(Refused::BadRequest("Choose a GPT model to select its supported efforts".into()));
    }
    Ok(())
}

/// The agent's own file, which a session starts again for its claude.ai side. The server asks for it as it starts: after
/// an update, Linux adds " (deleted)" to the path of a running executable.
pub fn executable() -> &'static std::io::Result<PathBuf> {
    static EXE: std::sync::OnceLock<std::io::Result<PathBuf>> = std::sync::OnceLock::new();
    EXE.get_or_init(std::env::current_exe)
}

pub async fn launch(
    ctx: &Arc<Ctx>,
    dir: &str,
    model: Option<&str>,
    effort: &str,
    previous: Option<CodexSession>,
    run: Option<&str>,
) -> Result<String, Refused> {
    for program in ["codex", "node"] {
        if !has_binary(&ctx.host.path, program) {
            return Err(Refused::BadRequest(format!(
                "{program} not installed or not on the agent's PATH"
            )));
        }
    }
    // Recheck credentials on every launch/resume; the picker catalog may be cached.
    let choices = discover_models(ctx).await?;
    if choices.is_empty() {
        return Err(Refused::BadRequest(
            "Codex unavailable: run codex login or check its provider configuration".into(),
        ));
    }
    let version = ctx.runner.run_checked("codex", &["--version"], "Codex version")
        .await.map_err(Refused::Failed)?;
    let numbers = version.trim().strip_prefix("codex-cli ").unwrap_or_default()
        .split('.').map(str::parse::<u32>).collect::<Result<Vec<_>, _>>();
    if !matches!(numbers.as_deref(), Ok([major, minor, patch]) if (*major, *minor, *patch) >= (0, 162, 1)) {
        return Err(Refused::BadRequest("Native terminals require Codex CLI 0.162.1 or later; update Codex on the agent host.".into()));
    }
    // A resume that keeps the saved pair is not re-checked: the catalog may
    // have dropped the model since, and that must not strand the session.
    let changed = previous.as_ref().is_none_or(|p| {
        p.model.as_deref() != model || p.effort.as_deref().unwrap_or("medium") != effort
    });
    let choice = if changed {
        if let Some(model) = model {
            let choice = choices
                .into_iter()
                .find(|m| m.model == model)
                .ok_or_else(|| Refused::BadRequest(format!("unknown Codex model: {model}")))?;
            if !choice.efforts.iter().any(|e| e == effort) {
                return Err(Refused::BadRequest(format!(
                    "unsupported effort for {}: {effort}",
                    choice.label
                )));
            }
            Some(choice)
        } else {
            assert_default_effort(effort)?;
            None
        }
    } else {
        None
    };
    if !tokio::fs::metadata(dir)
        .await
        .map(|m| m.is_dir())
        .unwrap_or(false)
    {
        return Err(Refused::BadRequest(format!("not a directory: {dir}")));
    }
    let absolute = std::path::absolute(dir).map_err(|e| Refused::BadRequest(e.to_string()))?;
    let dir = absolute
        .to_str()
        .ok_or_else(|| Refused::BadRequest("directory is not UTF-8".into()))?;
    for program in ["node", "codex"] {
        let version = ctx
            .runner
            .run_checked(program, &["--version"], program)
            .await
            .map_err(Refused::Failed)?;
        if program == "node"
            && version
                .trim()
                .trim_start_matches('v')
                .split('.')
                .next()
                .and_then(|n| n.parse::<u32>().ok())
                .unwrap_or(0)
                < 22
        {
            return Err(Refused::Failed(
                "Codex bridge requires Node.js 22 or newer".into(),
            ));
        }
    }
    let base = root(ctx);
    tokio::fs::create_dir_all(&base)
        .await
        .map_err(|e| Refused::Failed(e.to_string()))?;
    let name = tmux_name(dir);
    write_atomic(
        &base.join("claude-remote.mjs"),
        include_str!("claude-remote.mjs"),
        &format!(".{name}.remote.tmp"),
    )
    .await
    .map_err(|e| Refused::Failed(e.to_string()))?;
    write_atomic(
        &base.join("chat-feed.mjs"),
        include_str!("chat-feed.mjs"),
        &format!(".{name}.feed.tmp"),
    )
    .await
    .map_err(|e| Refused::Failed(e.to_string()))?;
    let script = base.join("bridge.mjs");
    write_atomic(
        &script,
        include_str!("codex-remote.mjs"),
        &format!(".{name}.tmp"),
    )
    .await
    .map_err(|e| Refused::Failed(e.to_string()))?;
    // Each pane needs its own runner directory: Claude otherwise reuses the
    // previous RC session for the cwd, attaching a fresh Codex thread to it.
    let control = base.join("controls").join(&name);
    tokio::fs::create_dir_all(&control)
        .await
        .map_err(|e| Refused::Failed(e.to_string()))?;
    let state = base.join(format!("{name}.json"));
    let display_name = match previous.as_ref().and_then(|s| s.display_name.clone()) {
        Some(name) => name,
        None => {
            let sid = previous.as_ref().and_then(|s| s.sid.clone())
                .map(Ok)
                .unwrap_or_else(super::names::new_sid)?;
            super::names::session_name("Codex", dir, &sid)
        }
    };
    let initial = CodexSession {
        native_terminal: true,
        display_name: Some(display_name),
        dir: dir.into(),
        effort: Some(effort.into()),
        model: model.map(str::to_owned),
        model_label: choice
            .map(|m| m.label)
            .or_else(|| previous.as_ref().and_then(|s| s.model_label.clone())),
        working: false,
        ..previous.unwrap_or_default()
    };
    write_atomic(&state, &serde_json::to_string(&initial).unwrap(), ".tmp")
        .await
        .map_err(|e| Refused::Failed(e.to_string()))?;
    super::spawn::trust(ctx, &control.to_string_lossy()).await;
    let agent = executable().as_ref().map_err(|e| Refused::Failed(format!("agent executable: {e}")))?;
    let agent_env = format!("CDASH_CODEX_AGENT={}", agent.display());
    let media_env = format!("CDASH_MEDIA_DIR={}", crate::chat::media::media_dir().display());
    let (script, state) = (script.to_string_lossy(), state.to_string_lossy());
    let mut args = vec![
        "new-session", "-d", "-e", &agent_env, "-e", &media_env, "-s", &name, "-c", dir,
        "node", &script, "--state", &state, "--name", &name,
    ];
    // Off: the bridge runs the session without its claude.ai runner.
    if !super::settings::remote_control(ctx).await {
        args.push("--no-remote-control");
    }
    if let Some(run) = run {
        args.extend_from_slice(&[";", "set-option", "-t", &name, "@cdash_schedule", run]);
    }
    ctx.runner.run_checked("tmux", &args, "tmux new-session").await.map_err(Refused::Failed)?;
    ctx.host.log.push(format!("launch Codex → {name}"));
    Ok(name)
}

pub async fn resume(
    ctx: &Arc<Ctx>,
    sid: &str,
    model: Option<&str>,
    effort: Option<&str>,
) -> Result<Option<String>, Refused> {
    assert_valid_sid(sid)?;
    // Fresh, not the poll's cache: this decides which model the thread resumes on.
    let Some(t) = threads(ctx).await.map_err(Refused::Failed)?.into_iter().find(|t| t.sid == sid)
    else {
        return Ok(None);
    };
    if model.is_some_and(|m| !is_codex_model(m)) {
        return Err(Refused::BadRequest(format!(
            "not a Claude session: cannot resume with {}",
            model.unwrap_or_default()
        )));
    }
    // Bare `codex` names no model, so it keeps the one Codex recorded.
    let model = model.and_then(|m| m.strip_prefix("codex:")).map(str::to_owned).or_else(|| t.model.clone());
    let effort = effort.map(str::to_owned).or_else(|| t.effort.clone()).unwrap_or_else(|| "medium".into());
    let dir = t.dir.clone();
    let previous = CodexSession {
        display_name: t.display_name,
        dir: t.dir,
        sid: Some(t.sid),
        ts: t.ts,
        model: t.model,
        effort: t.effort,
        ..Default::default()
    };
    let name = launch(ctx, &dir, model.as_deref(), &effort, Some(previous), None).await?;
    ctx.unpurge(sid);
    Ok(Some(name))
}

/// How long the poll reuses one read of Codex's thread list. Each read starts
/// node, which is real work on a phone host at a 4s poll.
const THREADS_TTL: Duration = Duration::from_secs(10);

async fn cached_threads(ctx: &Ctx) -> Vec<Thread> {
    let mut cache = ctx.codex_threads.lock().await;
    match cache.as_ref().filter(|(when, _)| when.elapsed() < THREADS_TTL) {
        Some((_, rows)) => rows.clone(),
        None => {
            // An unreadable Codex means no Codex rows, and is cached like a
            // good answer so a broken install is not retried every poll.
            let rows = threads(ctx).await.unwrap_or_default();
            *cache = Some((Instant::now(), rows.clone()));
            rows
        }
    }
}

/// The thread's conversation file, which its title is made from.
pub async fn rollout(ctx: &Ctx, sid: &str) -> Option<PathBuf> {
    cached_threads(ctx).await.into_iter().find(|t| t.sid == sid)?.rollout_path
}

/// Delete a dashboard thread with Codex itself, which owns its database rows and rollout file,
/// then the dashboard's own name for it. Only a thread the history lists can be deleted.
pub async fn delete(ctx: &Ctx, sid: &str) -> Result<(), Refused> {
    assert_valid_sid(sid)?;
    let thread = cached_threads(ctx)
        .await
        .into_iter()
        .find(|t| t.sid == sid)
        .ok_or_else(|| Refused::BadRequest("No conversation has that ID".into()))?;
    ctx.runner
        .run_checked_with_timeout("codex", &["delete", "--force", sid], "Codex delete", Duration::from_secs(30))
        .await
        .map_err(|e| Refused::Failed(format!("Could not delete that conversation: {e}")))?;
    if let Some(rollout) = &thread.rollout_path {
        super::summaries::forget(ctx, rollout);
    }
    super::spawn::deleted(tokio::fs::remove_file(root(ctx).join(format!("{sid}.name"))).await)?;
    // The list is cached for a few seconds; the poll right after this must not show the card.
    *ctx.codex_threads.lock().await = None;
    ctx.host.log.push(format!("delete {sid}"));
    Ok(())
}

/// When Codex last wrote this thread's rollout file: the same signal as a
/// Claude transcript's mtime. None for a thread Codex does not list yet.
pub async fn last_activity(ctx: &Ctx, sid: &str) -> Option<f64> {
    let t = cached_threads(ctx).await.into_iter().find(|t| t.sid == sid)?;
    let written = match &t.rollout_path {
        Some(p) => tokio::fs::metadata(p).await.ok().map(|m| super::cache::mtime_ms(&m)),
        None => None,
    };
    Some(written.unwrap_or(t.ts))
}

pub async fn history(ctx: &Ctx) -> Vec<Resumable> {
    let rows = cached_threads(ctx).await;
    // Labels only from a catalog already fetched: the poll must never wait on one.
    let catalog = ctx
        .codex_models
        .try_lock()
        .ok()
        .and_then(|c| c.as_ref().map(|(_, m)| m.clone()))
        .unwrap_or_default();
    rows.into_iter()
        .map(|t| {
            let label = t
                .model
                .as_ref()
                .and_then(|m| catalog.iter().find(|c| &c.model == m))
                .map(|c| c.label.clone());
            Resumable {
                display_name: Some(t.display_name.unwrap_or_else(||
                    super::names::session_name("Codex", &t.dir, &t.sid))),
                sid: t.sid,
                dir: Some(t.dir),
                ts: t.ts,
                branch: t.branch,
                // Bare `codex` still marks the provider when no model was recorded.
                model_id: Some(t.model.as_ref().map_or("codex".into(), |m| format!("codex:{m}"))),
                model: label.or(t.model).or_else(|| Some("Codex".into())),
                effort: t.effort,
                variant: None,
                prompts: Vec::new(),
                summary: None,
                source_file: t.rollout_path,
                matched: false,
                match_line: None,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::{cmd::Runner, init::Host, log::LogBuffer, sample::Sampler};
    use crate::chat::tmux_io::tests::install_stub;

    const SID: &str = "01234567-1234-1234-1234-0123456789ab";
    const CATALOG: &str = r#"[{"value":"codex:gpt-b","model":"gpt-b","label":"GPT B","efforts":["low","high"],"defaultEffort":"low"}]"#;

    fn row(dir: &std::path::Path) -> String {
        format!(
            r#"[{{"sid":"{SID}","dir":"{}","title":"Saved","ts":1792000000000,"model":"gpt-a","effort":"low"}}]"#,
            dir.display()
        )
    }

    /// A host whose `node` answers `--version`, `--threads` (from `threads.json`,
    /// which a test can rewrite) and `--models`; `codex`/`claude` only report a
    /// version. `tmux` records every call. `with_codex = false` leaves `codex` out.
    fn host_in(tag: &str, with_codex: bool, catalog: &str) -> (PathBuf, Arc<Ctx>) {
        let dir = std::env::temp_dir().join(format!("cdash-codex-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("bin")).unwrap();
        std::fs::write(dir.join("threads.json"), row(&dir)).unwrap();
        std::fs::write(dir.join("claude-models.json"), "[]").unwrap();
        let mut scripts = vec![
            ("tmux", format!("#!/bin/sh\nprintf '%s\\n' \"$*\" >> '{}/tmux-args'\n", dir.display())),
            (
                "node",
                format!(
                    "#!/bin/sh\nif [ \"$1\" = --version ]; then echo v22.1.0; exit; fi\nfor a; do last=$a; done\n\
                     if [ \"$last\" = --claude-models ]; then /bin/cat '{}/claude-models.json'; elif [ \"$last\" = --threads ]; then read -r line < '{}/threads.json'; echo \"$line\"; else echo '{catalog}'; fi\n",
                    dir.display(), dir.display()
                ),
            ),
            ("claude", "#!/bin/sh\necho 1.0.0\n".to_string()),
        ];
        if with_codex {
            scripts.push(("codex", "#!/bin/sh\necho codex-cli 0.162.1\n".to_string()));
        }
        for (name, body) in scripts {
            install_stub(&dir, name, &body);
        }
        let log = Arc::new(LogBuffer::new());
        let path = dir.join("bin").to_string_lossy().into_owned();
        let ctx = Arc::new(Ctx::new(
            Host {
                runner: Runner::new(path.clone(), log.clone()),
                log,
                path,
                sampler: std::sync::Mutex::new(Sampler::new()),
            },
            dir.join(".claude"),
            None,
        ));
        (dir, ctx)
    }

    fn codex_ctx(tag: &str) -> (PathBuf, Arc<Ctx>) {
        host_in(tag, true, CATALOG)
    }

    fn saved_state(dir: &std::path::Path) -> CodexSession {
        let args = std::fs::read_to_string(dir.join("tmux-args")).unwrap();
        let state = args.split("--state ").nth(1).unwrap().split_whitespace().next().unwrap();
        serde_json::from_str(&std::fs::read_to_string(state).unwrap()).unwrap()
    }

    #[tokio::test]
    async fn snapshot_uses_native_metadata_only_for_the_matching_pane_and_thread() {
        let (dir, ctx) = codex_ctx("native-snapshot");
        std::fs::create_dir_all(root(&ctx)).unwrap();
        let mut state = CodexSession { native_terminal: true, pid: Some(42), sid: Some(SID.into()), dir: dir.to_string_lossy().into_owned(), model: Some("old".into()), ..Default::default() };
        std::fs::write(root(&ctx).join("cdash-test.json"), serde_json::to_vec(&state).unwrap()).unwrap();
        state.model = Some("new".into()); state.effort = Some("high".into()); state.working = true;
        let path = root(&ctx).join("cdash-test.native");
        std::fs::write(&path, serde_json::to_vec(&state).unwrap()).unwrap();
        let native = snapshot(&ctx, "cdash-test", 42).await.unwrap();
        assert_eq!(native.model.as_deref(), Some("new"));
        assert!(native.working);
        assert!(snapshot(&ctx, "cdash-test", 43).await.is_none());
        state.sid = Some("other-thread".into());
        std::fs::write(&path, serde_json::to_vec(&state).unwrap()).unwrap();
        assert_eq!(snapshot(&ctx, "cdash-test", 42).await.unwrap().model.as_deref(), Some("old"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_starting_codex_pane_is_codex_without_chat_never_claude() {
        let (dir, ctx) = codex_ctx("starting");
        install_stub(&dir, "tmux", "#!/bin/sh\necho '42||'\n"); // pane pid 42, not a bare terminal
        std::fs::create_dir_all(root(&ctx)).unwrap();
        // What launch() writes before tmux starts the bridge. That adds its pid first, its chat socket once Codex is up.
        std::fs::write(root(&ctx).join("cdash-test.json"), r#"{"dir":"/tmp","native_terminal":true}"#).unwrap();
        assert!(snapshot(&ctx, "cdash-test", 42).await.is_some_and(|s| s.chat_sock.is_none()));
        assert!(crate::chat::hub_for(&ctx, "cdash-test").await.is_err(), "no chat until the bridge serves it");
        assert!(ctx.chats.lock().await.is_empty(), "no Claude hub is kept for the pane");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn last_activity_is_the_rollout_mtime_like_a_claude_transcript() {
        let (dir, ctx) = codex_ctx("activity");
        let rollout = dir.join("rollout.jsonl");
        std::fs::write(&rollout, "").unwrap();
        let thread = |rollout: Option<&std::path::Path>| -> Vec<Thread> {
            serde_json::from_value(serde_json::json!([{ "sid": SID, "dir": "/tmp", "ts": 5.0, "rollout_path": rollout }])).unwrap()
        };
        *ctx.codex_threads.lock().await = Some((Instant::now(), thread(Some(&rollout))));
        let written = super::super::cache::mtime_ms(&std::fs::metadata(&rollout).unwrap());
        assert_eq!(last_activity(&ctx, SID).await, Some(written));
        *ctx.codex_threads.lock().await = Some((Instant::now(), thread(None)));
        assert_eq!(last_activity(&ctx, SID).await, Some(5.0), "no rollout: Codex's own updated_at");
        assert_eq!(last_activity(&ctx, "unknown").await, None);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn history_lists_codex_threads_with_their_own_model_and_effort() {
        let (dir, ctx) = codex_ctx("history");
        let h = history(&ctx).await;
        assert_eq!(h.len(), 1);
        assert_eq!(h[0].sid, SID);
        assert_eq!(h[0].model_id.as_deref(), Some("codex:gpt-a"));
        assert_eq!(h[0].effort.as_deref(), Some("low"));
        assert_eq!(h[0].display_name, Some(super::super::names::session_name("Codex", dir.to_str().unwrap(), SID)));
        // Catalog not fetched yet: the chip falls back to the raw model id.
        assert_eq!(h[0].model.as_deref(), Some("gpt-a"));
    }

    #[tokio::test]
    async fn a_past_codex_session_carries_its_branch() {
        let (dir, ctx) = codex_ctx("branch");
        let other = "01234567-1234-1234-1234-0123456789ac";
        std::fs::write(
            dir.join("threads.json"),
            format!(
                r#"[{{"sid":"{SID}","dir":"/tmp","ts":2,"model":null,"effort":null,"branch":"feat/x"}},{{"sid":"{other}","dir":"/tmp","ts":1,"model":null,"effort":null}}]"#
            ),
        )
        .unwrap();
        let h = history(&ctx).await;
        assert_eq!(h[0].branch.as_deref(), Some("feat/x"));
        assert_eq!(h[1].branch, None);
    }

    #[tokio::test]
    async fn history_labels_the_model_from_a_warm_catalog_and_marks_a_modelless_thread_as_codex() {
        let (dir, ctx) = codex_ctx("labels");
        *ctx.codex_models.lock().await = Some((
            Instant::now(),
            vec![ModelChoice {
                value: "codex:gpt-a".into(),
                model: "gpt-a".into(),
                label: "GPT A".into(),
                efforts: vec!["low".into()],
                default_effort: "low".into(),
            }],
        ));
        assert_eq!(history(&ctx).await[0].model.as_deref(), Some("GPT A"));
        std::fs::write(
            dir.join("threads.json"),
            format!(r#"[{{"sid":"{SID}","dir":"/tmp","title":"t","ts":1,"model":null,"effort":null}}]"#),
        )
        .unwrap();
        ctx.codex_threads.lock().await.take();
        let h = history(&ctx).await;
        assert_eq!((h[0].model.as_deref(), h[0].model_id.as_deref()), (Some("Codex"), Some("codex")));
    }

    #[tokio::test]
    async fn history_is_cached_briefly_so_the_poll_does_not_spawn_node_every_time() {
        let (dir, ctx) = codex_ctx("cache");
        assert_eq!(history(&ctx).await.len(), 1);
        std::fs::write(dir.join("threads.json"), "[]").unwrap();
        assert_eq!(history(&ctx).await.len(), 1, "within the TTL the first answer stands");
        ctx.codex_threads.lock().await.take();
        assert!(history(&ctx).await.is_empty());
    }

    #[tokio::test]
    async fn an_unreadable_codex_state_hides_codex_threads_without_failing_the_list() {
        let (dir, ctx) = codex_ctx("unreadable");
        std::fs::write(dir.join("threads.json"), r#"{"error":"Codex threads unavailable"}"#).unwrap();
        assert!(history(&ctx).await.is_empty());
    }

    /// A `codex` that records its calls; on `delete` it takes the thread out of `threads.json`, as Codex does.
    fn codex_that_deletes(dir: &std::path::Path, exit: i32) {
        let d = dir.display();
        install_stub(dir, "codex", &format!(
            "#!/bin/sh\nprintf '%s\\n' \"$*\" >> '{d}/codex-calls'\nif [ \"$1\" = delete ] && [ {exit} = 0 ]; then echo '[]' > '{d}/threads.json'; fi\nexit {exit}\n"));
    }

    #[tokio::test]
    async fn delete_has_codex_remove_the_thread_and_the_card_goes_at_once() {
        let (dir, ctx) = codex_ctx("delete");
        let name = root(&ctx).join(format!("{SID}.name"));
        std::fs::create_dir_all(root(&ctx)).unwrap();
        std::fs::write(&name, "Renamed").unwrap();
        codex_that_deletes(&dir, 0);
        assert_eq!(history(&ctx).await.len(), 1);
        crate::collect::spawn::delete_session(&ctx, SID).await.unwrap();
        assert_eq!(*ctx.changes.borrow(), 1, "open pages hear of it");
        let calls = std::fs::read_to_string(dir.join("codex-calls")).unwrap();
        assert_eq!(calls.trim(), format!("delete --force {SID}"));
        assert!(!name.exists(), "the dashboard's name for it goes too");
        assert!(history(&ctx).await.is_empty(), "the cached list must not show the card again");
    }

    #[tokio::test]
    async fn a_launch_sits_in_the_real_folder_however_it_was_typed() {
        let (dir, ctx) = codex_ctx("real-folder");
        let folder = dir.join("proj");
        std::fs::create_dir(&folder).unwrap();
        std::os::unix::fs::symlink(&folder, dir.join("link")).unwrap();
        let real = std::fs::canonicalize(&folder).unwrap().display().to_string();
        for typed in [format!("{}/", folder.display()), dir.join("link").display().to_string()] {
            let name = crate::collect::spawn::launch_session(&ctx, &typed, "codex:gpt-b", "low", None).await.unwrap();
            assert!(name.starts_with("cdash-proj-"), "{name}");
            assert_eq!(saved_state(&dir).dir, real, "{typed}");
            assert!(std::fs::read_to_string(dir.join("tmux-args")).unwrap().contains(&format!(" -c {real} node ")), "{typed}");
            std::fs::remove_file(dir.join("tmux-args")).unwrap();
        }
    }

    #[tokio::test]
    async fn delete_asks_codex_only_about_threads_the_history_lists() {
        let (dir, ctx) = codex_ctx("delete-unlisted");
        codex_that_deletes(&dir, 0);
        for sid in ["ffffffff-ffff-ffff-ffff-ffffffffffff", "../x"] {
            assert!(matches!(delete(&ctx, sid).await, Err(Refused::BadRequest(_))), "{sid}");
        }
        assert!(!dir.join("codex-calls").exists(), "Codex was never asked");
    }

    #[tokio::test]
    async fn a_delete_codex_refuses_leaves_the_card_and_its_name() {
        let (dir, ctx) = codex_ctx("delete-refused");
        let name = root(&ctx).join(format!("{SID}.name"));
        std::fs::create_dir_all(root(&ctx)).unwrap();
        std::fs::write(&name, "Renamed").unwrap();
        codex_that_deletes(&dir, 1);
        assert!(matches!(delete(&ctx, SID).await, Err(Refused::Failed(_))));
        assert!(name.exists());
        assert_eq!(history(&ctx).await.len(), 1);
    }

    #[tokio::test]
    async fn resume_applies_a_chosen_model_and_effort_to_the_codex_session() {
        let (dir, ctx) = codex_ctx("pick");
        std::fs::create_dir_all(root(&ctx)).unwrap();
        let display_name = "[Codex] saved-project · elephant";
        std::fs::write(root(&ctx).join(format!("{SID}.name")), display_name).unwrap();
        assert_eq!(history(&ctx).await[0].display_name.as_deref(), Some(display_name));
        resume(&ctx, SID, Some("codex:gpt-b"), Some("high")).await.unwrap();
        let s = saved_state(&dir);
        assert_eq!(std::fs::read_to_string(root(&ctx).join("claude-remote.mjs")).unwrap(), include_str!("claude-remote.mjs"));
        assert_eq!(std::fs::read_to_string(root(&ctx).join("bridge.mjs")).unwrap(), include_str!("codex-remote.mjs"));
        assert_eq!(std::fs::read_to_string(root(&ctx).join("chat-feed.mjs")).unwrap(), include_str!("chat-feed.mjs"));
        assert_eq!(s.display_name.as_deref(), Some(display_name));
        assert_eq!((s.model.as_deref(), s.effort.as_deref()), (Some("gpt-b"), Some("high")));
        assert_eq!(s.model_label.as_deref(), Some("GPT B"));
        assert_eq!(s.sid.as_deref(), Some(SID), "the thread being resumed must survive");
        assert_eq!(serde_json::to_value(&s).unwrap()["native_terminal"], true);
        let args = std::fs::read_to_string(dir.join("tmux-args")).unwrap();
        assert!(args.contains("CDASH_CODEX_AGENT="));
        assert!(args.contains(&format!("-e CDASH_MEDIA_DIR={}", crate::chat::media::media_dir().display())));
    }

    #[tokio::test]
    async fn a_claude_configuration_that_cannot_be_read_stops_no_codex_session() {
        let (dir, ctx) = codex_ctx("trust-broken");
        std::fs::create_dir_all(&ctx.claude_dir).unwrap();
        std::fs::write(ctx.claude_dir.join(".claude.json"), "{,}").unwrap();
        resume(&ctx, SID, None, None).await.unwrap();
        assert!(std::fs::read_to_string(dir.join("tmux-args")).unwrap().contains("new-session"));
        assert_eq!(std::fs::read_to_string(ctx.claude_dir.join(".claude.json")).unwrap(), "{,}");
    }

    #[tokio::test]
    async fn with_remote_control_off_the_bridge_is_told_to_run_without_its_runner() {
        let (dir, ctx) = codex_ctx("rc-off");
        resume(&ctx, SID, None, None).await.unwrap();
        std::fs::create_dir_all(&ctx.claude_dir).unwrap();
        crate::collect::settings::set_remote_control(&ctx.claude_dir, false).await.unwrap();
        resume(&ctx, SID, None, None).await.unwrap();
        let args = std::fs::read_to_string(dir.join("tmux-args")).unwrap();
        let flagged: Vec<_> = args.lines().map(|l| l.ends_with(" --no-remote-control")).collect();
        assert_eq!(flagged, [false, true], "{args}");
    }

    #[tokio::test]
    async fn without_claude_installed_codex_still_starts_and_skips_the_claude_runner() {
        let (dir, ctx) = codex_ctx("no-claude");
        std::fs::remove_file(dir.join("bin/claude")).unwrap();
        resume(&ctx, SID, None, None).await.unwrap();
        let args = std::fs::read_to_string(dir.join("tmux-args")).unwrap();
        assert!(args.trim_end().ends_with(" --no-remote-control"), "{args}");
    }

    #[test]
    fn a_native_state_names_its_chat_socket_when_the_supervisor_serves_one() {
        let with: CodexSession = serde_json::from_str(r#"{"dir":"/p","pid":1,"sid":"s","chat_sock":"/tmp/x/chat.sock"}"#).unwrap();
        assert_eq!(with.chat_sock.as_deref(), Some("/tmp/x/chat.sock"));
        let without: CodexSession = serde_json::from_str(r#"{"dir":"/p","pid":1,"sid":"s"}"#).unwrap();
        assert_eq!(without.chat_sock, None);
    }

    #[tokio::test]
    async fn a_run_is_marked_in_the_same_tmux_call() {
        let (dir, ctx) = codex_ctx("run");
        let path = dir.to_str().unwrap();
        crate::collect::spawn::launch_session(&ctx, path, "codex:gpt-b", "low", None).await.unwrap();
        let name = crate::collect::spawn::launch_run(&ctx, path, "codex:gpt-b", "low", None, "0123abcd").await.unwrap();
        let args = std::fs::read_to_string(dir.join("tmux-args")).unwrap();
        let launches: Vec<_> = args.lines().filter(|l| l.starts_with("new-session")).collect();
        assert!(!launches[0].contains("@cdash_schedule"), "{args}");
        assert!(launches[1].ends_with(&format!(" ; set-option -t {name} @cdash_schedule 0123abcd")), "{args}");
    }

    #[tokio::test]
    async fn an_old_codex_version_is_refused_before_creating_a_session() {
        let (dir, ctx) = codex_ctx("old-cli");
        install_stub(&dir, "codex", "#!/bin/sh\necho codex-cli 0.161.0\n");
        let error = launch(&ctx, dir.to_str().unwrap(), Some("gpt-b"), "low", None, None).await.unwrap_err();
        assert!(matches!(error, Refused::BadRequest(ref m) if m.contains("0.162.1")));
        assert!(!dir.join("tmux-args").exists());
        assert!(!root(&ctx).exists());
    }

    #[tokio::test]
    async fn resume_with_no_choice_keeps_codexs_model_even_if_the_catalog_dropped_it() {
        let (dir, ctx) = codex_ctx("keep");
        resume(&ctx, SID, None, None).await.unwrap();
        let s = saved_state(&dir);
        assert_eq!((s.model.as_deref(), s.effort.as_deref()), (Some("gpt-a"), Some("low")));
        assert!(!dir.join(".claude/cdash-codex/history").exists(), "the bridge keeps no history copy");
    }

    #[tokio::test]
    async fn resume_reads_codex_fresh_rather_than_from_the_poll_cache() {
        let (dir, ctx) = codex_ctx("fresh");
        assert_eq!(history(&ctx).await.len(), 1);
        std::fs::write(
            dir.join("threads.json"),
            row(&dir).replace("gpt-a", "gpt-moved-on"),
        )
        .unwrap();
        resume(&ctx, SID, None, None).await.unwrap();
        assert_eq!(saved_state(&dir).model.as_deref(), Some("gpt-moved-on"));
    }

    #[tokio::test]
    async fn resume_of_a_sid_codex_does_not_know_falls_through() {
        let (dir, ctx) = codex_ctx("unknown");
        let other = "99999999-1234-1234-1234-0123456789ab";
        assert!(resume(&ctx, other, None, None).await.unwrap().is_none());
        assert!(!dir.join("tmux-args").exists());
    }

    #[tokio::test]
    async fn resume_rejects_a_foreign_unknown_or_unsupported_pick_before_spawning() {
        let (dir, ctx) = codex_ctx("reject");
        for (model, effort) in [
            (Some("sonnet"), None),
            (Some("codex:nope"), None),
            (Some("codex:gpt-b"), Some("max")),
        ] {
            let e = resume(&ctx, SID, model, effort).await.unwrap_err();
            assert!(matches!(e, Refused::BadRequest(_)), "{model:?} {effort:?}: {e:?}");
        }
        assert!(!dir.join("tmux-args").exists());
    }

    #[tokio::test]
    async fn picker_catalog_includes_claude_versions_without_requiring_codex() {
        let (dir, ctx) = host_in("claude-model-labels", false, "[]");
        let claude = serde_json::json!([{
            "value": "opus", "model": "claude-opus-5-5", "label": "Claude Opus 5.5",
            "efforts": ["low", "medium", "high"], "defaultEffort": "medium"
        }]);
        std::fs::write(dir.join("claude-models.json"), claude.to_string()).unwrap();
        let choices = models(&ctx).await.unwrap();
        assert_eq!(choices.len(), 1);
        assert_eq!(choices[0].label, "Claude Opus 5.5");
        assert_eq!(choices[0].value, "opus");
        // A cached catalog survives a failed subsequent probe.
        std::fs::write(dir.join("claude-models.json"), "invalid").unwrap();
        assert_eq!(models(&ctx).await.unwrap()[0].label, "Claude Opus 5.5");
        *ctx.codex_models.lock().await = None;
        assert!(models(&ctx).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_failed_probe_keeps_the_last_catalog_and_is_retried_soon() {
        let (dir, ctx) = codex_ctx("stale-catalog");
        let claude = r#"[{"value":"opus","model":"claude-opus-5-5","label":"Claude Opus 5.5","efforts":["low"],"defaultEffort":"low"}]"#;
        std::fs::write(dir.join("claude-models.json"), claude).unwrap();
        let labels = |choices: Vec<ModelChoice>| choices.into_iter().map(|c| c.label).collect::<Vec<_>>();
        let good = labels(models(&ctx).await.unwrap());
        assert_eq!(good, ["GPT B", "Claude Opus 5.5"]);
        // Claude alone fails once the catalog is stale: its versions stay next to the Codex answer.
        std::fs::write(dir.join("claude-models.json"), r#"{"error":"timed out"}"#).unwrap();
        ctx.codex_models.lock().await.as_mut().unwrap().0 = Instant::now();
        assert_eq!(labels(models(&ctx).await.unwrap()), good);
        let stale_at = ctx.codex_models.lock().await.as_ref().unwrap().0;
        assert!(stale_at < Instant::now() + Duration::from_secs(30), "a partial answer is not fresh for the full minute");
        // Both providers fail: the whole last catalog stays.
        install_stub(&dir, "node", "#!/bin/sh\nif [ \"$1\" = --version ]; then echo v22.1.0; exit; fi\necho '{\"error\":\"offline\"}'\n");
        ctx.codex_models.lock().await.as_mut().unwrap().0 = Instant::now();
        assert_eq!(labels(models(&ctx).await.unwrap()), good);
        let log = ctx.host.log.lines().join("\n");
        assert!(log.contains("Codex model discovery failed") && log.contains("Claude model discovery failed"), "{log}");
        // With nothing to fall back on, a Codex failure is still an error and is not cached.
        *ctx.codex_models.lock().await = None;
        assert!(models(&ctx).await.is_err());
        assert!(ctx.codex_models.lock().await.is_none());
    }

    #[tokio::test]
    async fn unavailable_codex_does_not_block_claude_or_spawn_phantom_panes() {
        for installed in [false, true] {
            // Codex signed out: node answers every catalog query with an empty list.
            let (dir, ctx) = host_in(&format!("signedout-{installed}"), installed, "[]");
            assert!(models(&ctx).await.unwrap().is_empty());
            assert!(super::super::usage::fetch_codex_usage(&ctx).await.unwrap().is_empty());
            let start = Instant::now();
            assert!(ctx.codex_usage.get_codex(&ctx).is_none());
            assert!(start.elapsed() < Duration::from_secs(1));
            tokio::time::timeout(Duration::from_secs(3), async {
                loop {
                    if let Some(tiles) = ctx.codex_usage.get_codex(&ctx) {
                        assert!(tiles.is_empty());
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap();
            assert!(ctx.host.log.lines().is_empty(), "unavailable optional Codex should not log failures");
            // A previously signed-in picker must not bypass the fresh launch check.
            *ctx.codex_models.lock().await = Some((
                Instant::now(),
                vec![ModelChoice {
                    value: "codex:gpt-check".into(),
                    model: "gpt-check".into(),
                    label: "GPT Check".into(),
                    efforts: vec!["low".into()],
                    default_effort: "low".into(),
                }],
            ));
            let err = launch(&ctx, dir.to_str().unwrap(), Some("gpt-check"), "low", None, None)
                .await
                .unwrap_err();
            let reason = if installed { "codex login" } else { "not installed" };
            assert!(matches!(err, Refused::BadRequest(ref m) if m.contains(reason)));
            assert!(!dir.join(".claude/cdash-codex").exists());
            if installed {
                // Codex's thread stays listed; resume refuses before creating a pane.
                assert_eq!(history(&ctx).await.len(), 1);
                let err = resume(&ctx, SID, None, None).await.unwrap_err();
                assert!(matches!(err, Refused::BadRequest(ref m) if m.contains(reason)));
            } else {
                // Without the codex binary its threads cannot be resumed, so they are not offered.
                assert!(history(&ctx).await.is_empty());
                assert!(resume(&ctx, SID, None, None).await.unwrap().is_none());
            }
            assert!(!dir.join("tmux-args").exists());
            assert!(super::super::spawn::launch_session(&ctx, dir.to_str().unwrap(), "sonnet", "medium", None)
                .await
                .is_ok());
            std::fs::remove_dir_all(dir).unwrap();
        }
    }
}
