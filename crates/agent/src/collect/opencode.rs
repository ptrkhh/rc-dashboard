//! Dashboard-owned OpenCode sessions use one private server per native pane.
use super::ctx::Ctx;
use super::fsio::{read_if, write_atomic};
use super::sessions::Resumable;
use super::validate::{assert_kill_name, assert_opencode_sid, assert_path, Refused};
use crate::host::probe::has_binary;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelChoice {
    pub value: String,
    pub model: String,
    pub label: String,
    pub provider: String,
    pub variants: Vec<String>,
    pub default_variant: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct OpenCodeSession {
    pub dir: String,
    pub sid: Option<String>,
    pub pid: Option<i32>,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub model_label: Option<String>,
    #[serde(default)]
    pub variant: Option<String>,
    #[serde(default)]
    pub native_terminal: bool,
    #[serde(default)]
    pub working: bool,
    /// Background shells and subagents still running, as the supervisor counts them.
    #[serde(default)]
    pub tasks: usize,
    #[serde(default)]
    pub rc_unavailable: bool,
    #[serde(default)]
    pub last_message: Option<String>,
    #[serde(default)]
    pub ts: f64,
    /// The supervisor's chat socket; absent for panes started before chat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat_sock: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Thread {
    sid: String,
    dir: String,
    ts: f64,
    display_name: Option<String>,
    model: Option<String>,
    model_label: Option<String>,
    variant: Option<String>,
    #[serde(default)]
    prompts: Vec<String>,
    source_file: Option<PathBuf>,
}

static INSTALL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub(crate) fn root(ctx: &Ctx) -> PathBuf {
    ctx.claude_dir.join("cdash-opencode")
}

/// `display_name` from `<sid>.owned.json`; a dashboard rename lands here and beats the snapshot.
pub async fn owned_name(ctx: &Ctx, sid: &str) -> Option<String> {
    assert_opencode_sid(sid).ok()?;
    let owned: serde_json::Value =
        serde_json::from_str(&read_if(&root(ctx).join(format!("{sid}.owned.json"))).await?).ok()?;
    if owned["sid"] != sid { return None; }
    owned["display_name"].as_str().filter(|n| !n.trim().is_empty()).map(str::to_owned)
}

async fn private_write(path: &Path, contents: &str, suffix: &str) -> Result<(), Refused> {
    write_atomic(path, contents, suffix)
        .await
        .map_err(|e| Refused::Failed(e.to_string()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tokio::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
            .await
            .map_err(|e| Refused::Failed(e.to_string()))?;
    }
    Ok(())
}

async fn install(ctx: &Ctx) -> Result<PathBuf, Refused> {
    let _guard = INSTALL.lock().await;
    let base = root(ctx);
    tokio::fs::create_dir_all(&base)
        .await
        .map_err(|e| Refused::Failed(e.to_string()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tokio::fs::set_permissions(&base, std::fs::Permissions::from_mode(0o700))
            .await
            .map_err(|e| Refused::Failed(e.to_string()))?;
    }
    for (name, contents) in [
        ("opencode-api.mjs", include_str!("opencode-api.mjs")),
        ("claude-remote.mjs", include_str!("claude-remote.mjs")),
        ("opencode-remote.mjs", include_str!("opencode-remote.mjs")),
        ("chat-feed.mjs", include_str!("chat-feed.mjs")),
    ] {
        let file = base.join(name);
        if read_if(&file).await.as_deref() != Some(contents) {
            private_write(&file, contents, &format!(".{}.tmp", std::process::id())).await?;
        }
    }
    Ok(base.join("opencode-remote.mjs"))
}

async fn versions(ctx: &Ctx) -> Result<(), Refused> {
    for program in ["node", "opencode"] {
        if !has_binary(&ctx.host.path, program) {
            return Err(Refused::BadRequest(format!(
                "{program} not installed or not on the agent's PATH"
            )));
        }
    }
    let node = ctx
        .runner
        .run_checked("node", &["--version"], "Node version")
        .await
        .map_err(Refused::Failed)?;
    if node
        .trim()
        .trim_start_matches('v')
        .split('.')
        .next()
        .and_then(|v| v.parse::<u32>().ok())
        .unwrap_or(0)
        < 22
    {
        return Err(Refused::BadRequest(
            "OpenCode bridge requires Node.js 22 or newer".into(),
        ));
    }
    let version = ctx
        .runner
        .run_checked("opencode", &["--version"], "OpenCode version")
        .await
        .map_err(Refused::Failed)?;
    let numbers = version
        .trim()
        .strip_prefix("opencode v")
        .unwrap_or_default()
        .split('.')
        .map(str::parse::<u32>)
        .collect::<Result<Vec<_>, _>>();
    if !matches!(numbers.as_deref(), Ok([2, minor, patch]) if (*minor, *patch) >= (1, 4)) {
        return Err(Refused::BadRequest(
            "OpenCode 2.1.4 or newer within major version 2 is required".into(),
        ));
    }
    Ok(())
}

async fn query(ctx: &Ctx, args: &[&str]) -> Result<serde_json::Value, Refused> {
    let script = install(ctx).await?;
    let script = script.to_string_lossy().into_owned();
    let mut command = vec![script.as_str()];
    command.extend_from_slice(args);
    let output = ctx
        .runner
        .run_checked_with_timeout(
            "node",
            &command,
            "OpenCode metadata",
            Duration::from_secs(20),
        )
        .await
        .map_err(Refused::Failed)?;
    let value: serde_json::Value = serde_json::from_str(&output)
        .map_err(|_| Refused::Failed("OpenCode metadata returned invalid JSON".into()))?;
    match value.get("error").and_then(|v| v.as_str()) {
        Some(error) => Err(Refused::Failed(error.to_owned())),
        None => Ok(value),
    }
}

async fn discover_models(ctx: &Ctx, dir: &str) -> Result<Vec<ModelChoice>, Refused> {
    serde_json::from_value(query(ctx, &["--models", "--dir", dir]).await?)
        .map_err(|_| Refused::Failed("Invalid OpenCode model catalog".into()))
}

pub async fn models(ctx: &Ctx, dir: &str) -> Result<Vec<ModelChoice>, Refused> {
    assert_path(dir)?;
    if !tokio::fs::metadata(dir)
        .await
        .map(|m| m.is_dir())
        .unwrap_or(false)
    {
        return Err(Refused::BadRequest(format!("not a directory: {dir}")));
    }
    if !has_binary(&ctx.host.path, "node") || !has_binary(&ctx.host.path, "opencode") {
        return Ok(Vec::new());
    }
    let mut cache = ctx.opencode_models.lock().await;
    // The instant is when the project's catalog goes stale, not when it was read.
    if let Some((_, values)) = cache
        .get(dir)
        .filter(|(stale_at, _)| Instant::now() < *stale_at)
    {
        return Ok(values.clone());
    }
    let discovered = async {
        versions(ctx).await?;
        discover_models(ctx, dir).await
    }
    .await;
    let (choices, fresh) = match (discovered, cache.get(dir)) {
        (Ok(choices), _) => (choices, 60),
        // A probe that fails once keeps the project's last catalog and is retried soon:
        // without it the picker lost every OpenCode model until the next good probe.
        (Err(error), Some((_, last))) => {
            ctx.host.log.push(format!(
                "OpenCode model discovery failed, keeping the last catalog: {error:?}"
            ));
            (last.clone(), 10)
        }
        (Err(error), None) => return Err(error),
    };
    if cache.len() >= 32 && !cache.contains_key(dir) {
        if let Some(oldest) = cache
            .iter()
            .min_by_key(|(_, (stale_at, _))| *stale_at)
            .map(|(key, _)| key.clone())
        {
            cache.remove(&oldest);
        }
    }
    cache.insert(
        dir.to_owned(),
        (Instant::now() + Duration::from_secs(fresh), choices.clone()),
    );
    Ok(choices)
}

async fn threads(ctx: &Ctx) -> Result<Vec<Thread>, Refused> {
    if !has_binary(&ctx.host.path, "node") || !has_binary(&ctx.host.path, "opencode") {
        return Ok(Vec::new());
    }
    let base = root(ctx);
    if !base.is_dir() {
        return Ok(Vec::new());
    }
    versions(ctx).await?;
    serde_json::from_value(
        query(
            ctx,
            &[
                "--threads",
                "--root",
                &base.to_string_lossy(),
                "--limit",
                "1000",
            ],
        )
        .await?,
    )
    .map_err(|_| Refused::Failed("Invalid OpenCode history".into()))
}

async fn cached_threads(ctx: &Ctx) -> Vec<Thread> {
    let mut cache = ctx.opencode_threads.lock().await;
    if let Some((_, rows)) = cache
        .as_ref()
        .filter(|(when, _)| when.elapsed() < Duration::from_secs(10))
    {
        rows.clone()
    } else {
        let rows = threads(ctx).await.unwrap_or_default();
        *cache = Some((Instant::now(), rows.clone()));
        rows
    }
}

/// Delete a dashboard conversation in OpenCode itself, then the dashboard's own files for it.
/// Only one the dashboard owns (it has an `.owned.json`) can be deleted.
pub async fn delete(ctx: &Ctx, sid: &str) -> Result<(), Refused> {
    assert_opencode_sid(sid)?;
    let base = root(ctx);
    let owned = base.join(format!("{sid}.owned.json"));
    if !tokio::fs::try_exists(&owned).await.unwrap_or(false) {
        return Err(Refused::BadRequest("No conversation has that ID".into()));
    }
    query(ctx, &["--delete", "--root", &base.to_string_lossy(), "--session", sid])
        .await
        .map_err(|e| match e {
            Refused::Failed(why) => Refused::Failed(format!("Could not delete that conversation: {why}")),
            other => other,
        })?;
    let snapshot = base.join(format!("{sid}.jsonl"));
    super::summaries::forget(ctx, &snapshot);
    super::spawn::deleted(tokio::fs::remove_file(&snapshot).await)?;
    // Last: without its marker the list stops asking OpenCode about it, so a failure above can be retried.
    super::spawn::deleted(tokio::fs::remove_file(&owned).await)?;
    // The list is cached for a few seconds; the poll right after this must not show the card.
    *ctx.opencode_threads.lock().await = None;
    ctx.host.log.push(format!("delete {sid}"));
    Ok(())
}

/// OpenCode keeps every chat in one database, so there is no per-chat file to
/// stat; its own `time.updated` for the session is the equivalent signal.
pub async fn last_activity(ctx: &Ctx, sid: &str) -> Option<f64> {
    cached_threads(ctx).await.into_iter().find(|t| t.sid == sid).map(|t| t.ts).filter(|ts| *ts > 0.0)
}

pub async fn history(ctx: &Ctx) -> Vec<Resumable> {
    let rows = cached_threads(ctx).await;
    rows.into_iter()
        .filter(|t| assert_opencode_sid(&t.sid).is_ok())
        .map(|t| Resumable {
            display_name: Some(
                t.display_name
                    .unwrap_or_else(|| super::names::session_name("OpenCode", &t.dir, &t.sid)),
            ),
            sid: t.sid,
            dir: Some(t.dir),
            ts: t.ts,
            branch: None,
            prompts: t.prompts,
            model_id: t.model.as_ref().map(|m| format!("opencode:{m}")),
            model: t.model_label.or(t.model),
            effort: None,
            variant: t.variant,
            summary: None,
            source_file: t.source_file,
            matched: false,
            match_line: None,
        })
        .collect()
}

pub async fn snapshot(ctx: &Ctx, name: &str, pid: i32) -> Option<OpenCodeSession> {
    assert_kill_name(name).ok()?;
    let base = root(ctx);
    let state: OpenCodeSession =
        serde_json::from_str(&read_if(&base.join(format!("{name}.json"))).await?).ok()?;
    // The bridge writes `.native` seconds after launch, once OpenCode is up. Until then the
    // pane is still OpenCode, without chat: read as Claude, its chat hub never got ready.
    let Some(native) = read_if(&base.join(format!("{name}.native"))).await else {
        return state.pid.is_none_or(|p| p == pid).then_some(state);
    };
    let native: OpenCodeSession = serde_json::from_str(&native).ok()?;
    if native.pid != Some(pid)
        || native.sid.is_none()
        || native.sid != state.sid
        || !native.native_terminal
    {
        return None;
    }
    Some(native)
}

pub async fn link(ctx: &Ctx, name: &str) -> Option<String> {
    assert_kill_name(name).ok()?;
    read_if(&root(ctx).join(format!("{name}.link"))).await
}

pub async fn launch(
    ctx: &Arc<Ctx>,
    dir: &str,
    model: &str,
    variant: Option<&str>,
    previous: Option<OpenCodeSession>,
    run: Option<&str>,
) -> Result<String, Refused> {
    assert_path(dir)?;
    if !tokio::fs::metadata(dir)
        .await
        .map(|m| m.is_dir())
        .unwrap_or(false)
    {
        return Err(Refused::BadRequest(format!("not a directory: {dir}")));
    }
    versions(ctx).await?;
    let variant = variant.filter(|v| !v.is_empty());
    let changed = previous
        .as_ref()
        .is_none_or(|p| p.model.as_deref() != Some(model) || p.variant.as_deref() != variant);
    let choice = if changed {
        let choice = discover_models(ctx, dir)
            .await?
            .into_iter()
            .find(|m| m.model == model)
            .ok_or_else(|| Refused::BadRequest("Unknown OpenCode model for this project".into()))?;
        if variant.is_some_and(|v| !choice.variants.iter().any(|item| item == v)) {
            return Err(Refused::BadRequest("Unsupported OpenCode variant".into()));
        }
        Some(choice)
    } else {
        None
    };
    let script = install(ctx).await?;
    let base = root(ctx);
    let name = super::spawn::tmux_name(dir);
    let state_path = base.join(format!("{name}.json"));
    let display_name = match previous.as_ref().and_then(|p| p.display_name.clone()) {
        Some(name) => name,
        None => super::names::session_name("OpenCode", dir, &super::names::new_sid()?),
    };
    let state = OpenCodeSession {
        dir: dir.into(),
        display_name: Some(display_name),
        model: Some(model.into()),
        variant: variant.map(str::to_owned),
        model_label: choice
            .map(|m| m.label)
            .or_else(|| previous.as_ref().and_then(|p| p.model_label.clone())),
        native_terminal: true,
        pid: None,
        working: false,
        ..previous.unwrap_or_default()
    };
    private_write(
        &state_path,
        &serde_json::to_string(&state).map_err(|e| Refused::Failed(e.to_string()))?,
        ".tmp",
    )
    .await?;
    let control = base.join("controls").join(&name);
    tokio::fs::create_dir_all(&control)
        .await
        .map_err(|e| Refused::Failed(e.to_string()))?;
    super::spawn::trust(ctx, &control.to_string_lossy()).await;
    let media_env = format!("CDASH_MEDIA_DIR={}", crate::chat::media::media_dir().display());
    let (script, state_path) = (script.to_string_lossy(), state_path.to_string_lossy());
    let mut args = vec![
        "new-session", "-d", "-e", &media_env, "-s", &name, "-c", dir,
        "node", &script, "--state", &state_path, "--name", &name,
    ];
    // Off: the bridge runs the session without its claude.ai runner.
    if !super::settings::remote_control(ctx).await {
        args.push("--no-remote-control");
    }
    if let Some(run) = run {
        args.extend_from_slice(&[";", "set-option", "-t", &name, "@cdash_schedule", run]);
    }
    ctx.runner.run_checked("tmux", &args, "tmux new-session").await.map_err(Refused::Failed)?;
    ctx.host.log.push(format!("launch OpenCode → {name}"));
    Ok(name)
}

pub async fn resume(
    ctx: &Arc<Ctx>,
    sid: &str,
    model: Option<&str>,
    variant: Option<&str>,
) -> Result<String, Refused> {
    assert_opencode_sid(sid)?;
    if model.is_some_and(|m| !m.starts_with("opencode:")) {
        return Err(Refused::BadRequest(
            "Cannot resume an OpenCode session with another tool's model".into(),
        ));
    }
    let row = threads(ctx)
        .await?
        .into_iter()
        .find(|row| row.sid == sid)
        .ok_or_else(|| Refused::BadRequest(format!("Unknown OpenCode session: {sid}")))?;
    let old_model = row
        .model
        .clone()
        .ok_or_else(|| Refused::BadRequest("OpenCode session has no model".into()))?;
    let selected = model
        .and_then(|m| m.strip_prefix("opencode:"))
        .unwrap_or(&old_model)
        .to_owned();
    let chosen_variant = variant
        .map(|v| {
            if v.is_empty() {
                None
            } else {
                Some(v.to_owned())
            }
        })
        .unwrap_or_else(|| row.variant.clone());
    let dir = row.dir.clone();
    let previous = OpenCodeSession {
        sid: Some(row.sid),
        dir: row.dir,
        display_name: row.display_name,
        model: Some(old_model),
        model_label: row.model_label,
        variant: row.variant,
        ts: row.ts,
        ..Default::default()
    };
    let name = launch(
        ctx,
        &dir,
        &selected,
        chosen_variant.as_deref(),
        Some(previous),
        None,
    )
    .await?;
    ctx.unpurge(sid);
    Ok(name)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::{cmd::Runner, init::Host, log::LogBuffer, sample::Sampler};
    use crate::chat::tmux_io::tests::install_stub;
    use std::os::unix::fs::PermissionsExt;

    fn fixture(tag: &str, installed: bool) -> (std::path::PathBuf, Arc<Ctx>) {
        let dir = std::env::temp_dir().join(format!("cdash-opencode-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("bin")).unwrap();
        std::fs::write(dir.join("catalog.json"), r#"[{"value":"opencode:nvidia/deepseek-ai/deepseek-v4.1-flash","model":"nvidia/deepseek-ai/deepseek-v4.1-flash","label":"OpenCode: DeepSeek","provider":"opencode","variants":["fast","deep"],"defaultVariant":null}]"#).unwrap();
        std::fs::write(dir.join("threads.json"), format!(r#"[{{"sid":"ses_saved","dir":"{}","ts":1000,"display_name":"Saved","model":"nvidia/old-model","model_label":"Old","variant":"deep","prompts":["First"],"source_file":null}}]"#, dir.display())).unwrap();
        let mut programs = vec![
            ("node", format!("#!/bin/sh\nif [ \"$1\" = --version ]; then echo v22.1.0; exit; fi\nprintf '%s\\n' \"$*\" >> '{}/calls'\ncase \"$2\" in --models) read -r line < '{}/catalog.json';; --threads) read -r line < '{}/threads.json';; --delete) echo '[]' > '{}/threads.json'; line='{{\"ok\":true}}';; esac\nprintf '%s\\n' \"$line\"\n", dir.display(), dir.display(), dir.display(), dir.display())),
            ("tmux", format!("#!/bin/sh\nprintf '%s\\n' \"$*\" >> '{}/tmux-args'\n", dir.display())),
            ("claude", "#!/bin/sh\necho 1.0.0\n".to_string()),
        ];
        if installed {
            programs.push(("opencode", "#!/bin/sh\necho opencode v2.1.4\n".to_string()));
        }
        for (name, body) in programs {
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

    #[tokio::test]
    async fn opencode_catalog_keeps_slashes_and_uses_project_cache() {
        let (dir, ctx) = fixture("catalog", true);
        let choices = models(&ctx, dir.to_str().unwrap()).await.unwrap();
        assert_eq!(choices[0].model, "nvidia/deepseek-ai/deepseek-v4.1-flash");
        assert_eq!(choices[0].variants, ["fast", "deep"]);
        models(&ctx, dir.to_str().unwrap()).await.unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.join("calls"))
                .unwrap()
                .lines()
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn a_failed_opencode_probe_keeps_the_project_catalog_and_is_retried_soon() {
        let (dir, ctx) = fixture("stale-catalog", true);
        let project = dir.to_str().unwrap();
        let good = models(&ctx, project).await.unwrap();
        std::fs::write(dir.join("catalog.json"), r#"{"error":"offline"}"#).unwrap();
        ctx.opencode_models.lock().await.get_mut(project).unwrap().0 = Instant::now();
        assert_eq!(models(&ctx, project).await.unwrap()[0].value, good[0].value);
        let stale_at = ctx.opencode_models.lock().await[project].0;
        assert!(stale_at < Instant::now() + Duration::from_secs(30), "a failure is not fresh for the full minute");
        assert!(ctx.host.log.lines().join("\n").contains("OpenCode model discovery failed"));
        // A project with nothing to fall back on still reports the failure.
        let other = dir.join("other");
        std::fs::create_dir_all(&other).unwrap();
        assert_eq!(models(&ctx, other.to_str().unwrap()).await.unwrap_err(), Refused::Failed("offline".into()));
        // So does a run: nobody sits at its terminal to look.
        let run = launch(&ctx, other.to_str().unwrap(), "nvidia/any", None, None, Some("0a1b2c3d")).await;
        assert_eq!(run, Err(Refused::Failed("offline".into())));
    }

    #[tokio::test]
    async fn opencode_launch_keeps_full_model_identity_and_validates_variant() {
        let (dir, ctx) = fixture("launch", true);
        let model = "nvidia/deepseek-ai/deepseek-v4.1-flash";
        assert!(
            launch(&ctx, dir.to_str().unwrap(), model, Some("missing"), None, None)
                .await
                .is_err()
        );
        assert!(!dir.join("tmux-args").exists());
        launch(&ctx, dir.to_str().unwrap(), model, Some("deep"), None, None)
            .await
            .unwrap();
        let args = std::fs::read_to_string(dir.join("tmux-args")).unwrap();
        assert!(args.contains(&format!("-e CDASH_MEDIA_DIR={}", crate::chat::media::media_dir().display())));
        let state_path = args
            .split("--state ")
            .nth(1)
            .unwrap()
            .split_whitespace()
            .next()
            .unwrap();
        let state: OpenCodeSession =
            serde_json::from_str(&std::fs::read_to_string(state_path).unwrap()).unwrap();
        assert_eq!(state.model.as_deref(), Some(model));
        assert_eq!(state.variant.as_deref(), Some("deep"));
        assert_eq!(
            std::fs::metadata(state_path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(
            std::fs::metadata(root(&ctx)).unwrap().permissions().mode() & 0o777,
            0o700
        );
    }

    #[tokio::test]
    async fn a_run_is_marked_in_the_same_tmux_call() {
        let (dir, ctx) = fixture("run", true);
        let (path, model) = (dir.to_str().unwrap(), "opencode:nvidia/deepseek-ai/deepseek-v4.1-flash");
        crate::collect::spawn::launch_session(&ctx, path, model, "", None).await.unwrap();
        let name = crate::collect::spawn::launch_run(&ctx, path, model, "", None, "0123abcd").await.unwrap();
        let args = std::fs::read_to_string(dir.join("tmux-args")).unwrap();
        let launches: Vec<_> = args.lines().filter(|l| l.starts_with("new-session")).collect();
        assert!(!launches[0].contains("@cdash_schedule"), "{args}");
        assert!(launches[1].ends_with(&format!(" ; set-option -t {name} @cdash_schedule 0123abcd")), "{args}");
    }

    #[tokio::test]
    async fn a_claude_configuration_that_cannot_be_read_stops_no_opencode_session() {
        let (dir, ctx) = fixture("trust-broken", true);
        std::fs::create_dir_all(&ctx.claude_dir).unwrap();
        std::fs::write(ctx.claude_dir.join(".claude.json"), "{,}").unwrap();
        launch(&ctx, dir.to_str().unwrap(), "nvidia/deepseek-ai/deepseek-v4.1-flash", None, None, None).await.unwrap();
        assert!(std::fs::read_to_string(dir.join("tmux-args")).unwrap().contains("new-session"));
        assert_eq!(std::fs::read_to_string(ctx.claude_dir.join(".claude.json")).unwrap(), "{,}");
    }

    #[tokio::test]
    async fn with_remote_control_off_the_bridge_is_told_to_run_without_its_runner() {
        let (dir, ctx) = fixture("rc-off", true);
        let model = "nvidia/deepseek-ai/deepseek-v4.1-flash";
        launch(&ctx, dir.to_str().unwrap(), model, None, None, None).await.unwrap();
        std::fs::create_dir_all(&ctx.claude_dir).unwrap();
        crate::collect::settings::set_remote_control(&ctx.claude_dir, false).await.unwrap();
        launch(&ctx, dir.to_str().unwrap(), model, None, None, None).await.unwrap();
        let args = std::fs::read_to_string(dir.join("tmux-args")).unwrap();
        let flagged: Vec<_> = args.lines().map(|l| l.ends_with(" --no-remote-control")).collect();
        assert_eq!(flagged, [false, true], "{args}");
    }

    #[tokio::test]
    async fn a_launch_sits_in_the_real_folder_and_a_refusal_names_the_typed_one() {
        let (dir, ctx) = fixture("real-folder", true);
        let launch = |typed: String| {
            let ctx = Arc::clone(&ctx);
            async move { crate::collect::spawn::launch_session(&ctx, &typed, "opencode:nvidia/deepseek-ai/deepseek-v4.1-flash", "", None).await }
        };
        std::fs::create_dir(dir.join("proj")).unwrap();
        for (target, link) in [("proj", "link"), ("catalog.json", "file")] {
            std::os::unix::fs::symlink(dir.join(target), dir.join(link)).unwrap();
        }
        let typed = |name: &str| dir.join(name).display().to_string();
        for (wrong, why) in [(".".into(), "bad path: .".to_string()), (typed("file"), format!("not a directory: {}", typed("file")))] {
            assert!(matches!(launch(wrong).await, Err(Refused::BadRequest(m)) if m == why), "{why}");
        }
        let real = std::fs::canonicalize(dir.join("proj")).unwrap().display().to_string();
        for typed in [typed("link"), typed("proj/")] {
            let name = launch(typed.clone()).await.unwrap();
            let state: OpenCodeSession = serde_json::from_str(&std::fs::read_to_string(root(&ctx).join(format!("{name}.json"))).unwrap()).unwrap();
            assert_eq!(state.dir, real, "{typed}");
        }
        assert_eq!(std::fs::read_to_string(dir.join("tmux-args")).unwrap().matches(&format!(" -c {real} node ")).count(), 2);
    }

    #[tokio::test]
    async fn without_claude_installed_the_bridge_skips_the_claude_runner() {
        let (dir, ctx) = fixture("no-claude", true);
        std::fs::remove_file(dir.join("bin/claude")).unwrap();
        launch(&ctx, dir.to_str().unwrap(), "nvidia/deepseek-ai/deepseek-v4.1-flash", None, None, None).await.unwrap();
        let args = std::fs::read_to_string(dir.join("tmux-args")).unwrap();
        assert!(args.trim_end().ends_with(" --no-remote-control"), "{args}");
    }

    #[tokio::test]
    async fn history_lists_every_past_session() {
        let (dir, ctx) = fixture("cap", true);
        std::fs::create_dir_all(root(&ctx)).unwrap();
        let rows: Vec<_> = (0..101)
            .map(|i| format!(r#"{{"sid":"ses_{i}","dir":"{}","ts":{},"display_name":"S{i}","model":null,"model_label":null,"variant":null,"prompts":[],"source_file":null}}"#, dir.display(), 1000 + i))
            .collect();
        std::fs::write(dir.join("threads.json"), format!("[{}]", rows.join(","))).unwrap();
        assert_eq!(history(&ctx).await.len(), 101);
        assert!(std::fs::read_to_string(dir.join("calls")).unwrap().contains("--limit 1000"));
    }

    #[tokio::test]
    async fn delete_has_opencode_drop_the_session_then_removes_the_dashboards_files() {
        let (dir, ctx) = fixture("delete", true);
        let base = root(&ctx);
        std::fs::create_dir_all(&base).unwrap();
        for file in ["ses_saved.owned.json", "ses_saved.jsonl", "ses_other.owned.json"] {
            std::fs::write(base.join(file), "{}").unwrap();
        }
        assert_eq!(history(&ctx).await.len(), 1);
        crate::collect::spawn::delete_session(&ctx, "ses_saved").await.unwrap();
        assert_eq!(*ctx.changes.borrow(), 1, "open pages hear of it");
        let calls = std::fs::read_to_string(dir.join("calls")).unwrap();
        assert!(calls.contains("--delete --root") && calls.contains("--session ses_saved"), "{calls}");
        assert!(!base.join("ses_saved.owned.json").exists() && !base.join("ses_saved.jsonl").exists());
        assert!(base.join("ses_other.owned.json").exists(), "another conversation keeps its files");
        assert!(history(&ctx).await.is_empty(), "the cached list must not show the card again");
    }

    #[tokio::test]
    async fn delete_asks_opencode_only_about_sessions_the_dashboard_owns() {
        let (dir, ctx) = fixture("delete-unowned", true);
        std::fs::create_dir_all(root(&ctx)).unwrap();
        for sid in ["ses_nope", "ses_../bad", "ses_"] {
            assert!(matches!(delete(&ctx, sid).await, Err(Refused::BadRequest(_))), "{sid}");
        }
        assert!(!dir.join("calls").exists(), "OpenCode was never asked");
    }

    #[tokio::test]
    async fn a_delete_opencode_fails_leaves_the_files_and_the_card() {
        let (dir, ctx) = fixture("delete-fails", true);
        let base = root(&ctx);
        std::fs::create_dir_all(&base).unwrap();
        std::fs::write(base.join("ses_saved.owned.json"), "{}").unwrap();
        install_stub(&dir, "node", "#!/bin/sh\nif [ \"$1\" = --version ]; then echo v22.1.0; exit; fi\nexit 1\n");
        assert!(matches!(delete(&ctx, "ses_saved").await, Err(Refused::Failed(_))));
        assert!(base.join("ses_saved.owned.json").exists(), "still there to try again");
    }

    #[tokio::test]
    async fn opencode_models_are_cached_per_directory_with_a_bound() {
        let (dir, ctx) = fixture("cache", true);
        for index in 0..33 {
            let project = dir.join(format!("project-{index}"));
            std::fs::create_dir_all(&project).unwrap();
            assert_eq!(
                models(&ctx, project.to_str().unwrap()).await.unwrap().len(),
                1
            );
        }
        assert_eq!(ctx.opencode_models.lock().await.len(), 32);
        assert_eq!(
            std::fs::read_to_string(dir.join("calls"))
                .unwrap()
                .lines()
                .count(),
            33
        );
    }

    #[tokio::test]
    async fn unsupported_opencode_version_is_rejected_before_tmux() {
        let (dir, ctx) = fixture("version", true);
        for version in ["opencode v1.9.0", "opencode v2.1.3", "opencode v3.0.0"] {
            install_stub(&dir, "opencode", &format!("#!/bin/sh\necho {version}\n"));
            assert!(
                launch(&ctx, dir.to_str().unwrap(), "nvidia/model", None, None, None)
                    .await
                    .is_err()
            );
            assert!(!dir.join("tmux-args").exists());
        }
    }

    #[tokio::test]
    async fn opencode_concurrent_contexts_materialize_scripts_without_corruption() {
        let (dir, first) = fixture("install-race", true);
        let log = Arc::new(LogBuffer::new());
        let path = dir.join("bin").to_string_lossy().into_owned();
        let second = Arc::new(Ctx::new(
            Host {
                runner: Runner::new(path.clone(), log.clone()),
                log,
                path,
                sampler: std::sync::Mutex::new(Sampler::new()),
            },
            first.claude_dir.clone(),
            None,
        ));
        let (a, b) = tokio::join!(
            models(&first, dir.to_str().unwrap()),
            models(&second, dir.to_str().unwrap())
        );
        assert_eq!(a.unwrap().len(), 1);
        assert_eq!(b.unwrap().len(), 1);
        assert_eq!(
            std::fs::read_to_string(root(&first).join("opencode-remote.mjs")).unwrap(),
            include_str!("opencode-remote.mjs")
        );
        assert_eq!(
            std::fs::read_to_string(root(&first).join("chat-feed.mjs")).unwrap(),
            include_str!("chat-feed.mjs")
        );
    }

    #[test]
    fn a_native_state_names_its_chat_socket_when_the_supervisor_serves_one() {
        let with: OpenCodeSession = serde_json::from_str(r#"{"dir":"/p","pid":1,"sid":"s","chat_sock":"/tmp/x/chat.sock"}"#).unwrap();
        assert_eq!(with.chat_sock.as_deref(), Some("/tmp/x/chat.sock"));
        let without: OpenCodeSession = serde_json::from_str(r#"{"dir":"/p","pid":1,"sid":"s"}"#).unwrap();
        assert_eq!(without.chat_sock, None);
    }

    #[tokio::test]
    async fn unavailable_opencode_does_not_spawn_a_pane() {
        let (dir, ctx) = fixture("missing", false);
        assert!(models(&ctx, dir.to_str().unwrap())
            .await
            .unwrap()
            .is_empty());
        assert!(
            launch(&ctx, dir.to_str().unwrap(), "nvidia/model", None, None, None)
                .await
                .is_err()
        );
        assert!(!dir.join("tmux-args").exists());
    }

    #[tokio::test]
    async fn opencode_pane_names_cannot_escape_private_state() {
        let (dir, ctx) = fixture("bad-name", true);
        std::fs::create_dir_all(root(&ctx).join("cdash-x")).unwrap();
        std::fs::write(ctx.claude_dir.join("secret.link"), "outside").unwrap();
        assert!(link(&ctx, "cdash-x/../../secret").await.is_none());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn opencode_snapshot_requires_matching_pane_and_session() {
        let (dir, ctx) = fixture("snapshot", true);
        std::fs::create_dir_all(root(&ctx)).unwrap();
        std::fs::write(
            root(&ctx).join("cdash-test.json"),
            r#"{"sid":"ses_a","dir":"/tmp"}"#,
        )
        .unwrap();
        std::fs::write(
            root(&ctx).join("cdash-test.native"),
            r#"{"sid":"ses_a","dir":"/tmp","pid":42,"native_terminal":true}"#,
        )
        .unwrap();
        assert!(snapshot(&ctx, "cdash-test", 42).await.is_some());
        assert!(snapshot(&ctx, "cdash-test", 99).await.is_none());
        std::fs::write(
            root(&ctx).join("cdash-test.json"),
            r#"{"sid":"ses_b","dir":"/tmp"}"#,
        )
        .unwrap();
        assert!(snapshot(&ctx, "cdash-test", 42).await.is_none());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn a_starting_opencode_pane_is_opencode_without_chat_never_claude() {
        let (dir, ctx) = fixture("starting", true);
        install_stub(&dir, "tmux", "#!/bin/sh\necho '42||'\n"); // pane pid 42, not a bare terminal
        std::fs::create_dir_all(root(&ctx)).unwrap();
        // What launch() writes before tmux starts the bridge; `.native` follows once OpenCode is up.
        std::fs::write(root(&ctx).join("cdash-test.json"), r#"{"sid":"ses_a","dir":"/tmp","native_terminal":true}"#).unwrap();
        let s = snapshot(&ctx, "cdash-test", 42).await.expect("still OpenCode while its bridge starts");
        assert_eq!((s.sid.as_deref(), s.chat_sock), (Some("ses_a"), None));
        assert!(crate::chat::hub_for(&ctx, "cdash-test").await.is_err(), "no chat until the bridge serves it");
        assert!(ctx.chats.lock().await.is_empty(), "no Claude hub is kept for the pane");
        // The bridge wrote its pid, not `.native` yet: an old pane's state never claims a new pane.
        std::fs::write(root(&ctx).join("cdash-test.json"), r#"{"sid":"ses_a","dir":"/tmp","pid":42}"#).unwrap();
        assert!(snapshot(&ctx, "cdash-test", 42).await.is_some());
        assert!(snapshot(&ctx, "cdash-test", 99).await.is_none());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn opencode_resume_route_distinguishes_omitted_variant_and_default() {
        let (dir, ctx) = fixture("resume-variant", true);
        std::fs::create_dir_all(root(&ctx)).unwrap();
        std::fs::write(dir.join("catalog.json"), r#"[{"value":"opencode:nvidia/old-model","model":"nvidia/old-model","label":"Old","provider":"opencode","variants":["deep"],"defaultVariant":null}]"#).unwrap();
        let call = |variant: Option<&str>| crate::http::routes::ResumeBody {
            sid: "ses_saved".into(),
            model: None,
            effort: None,
            variant: variant.map(str::to_owned),
        };
        crate::http::routes::post_resume(axum::extract::State(ctx.clone()), axum::Json(call(None)))
            .await
            .ok()
            .unwrap();
        let args = std::fs::read_to_string(dir.join("tmux-args")).unwrap();
        let path = args
            .lines()
            .last()
            .unwrap()
            .split("--state ")
            .nth(1)
            .unwrap()
            .split_whitespace()
            .next()
            .unwrap();
        let state: OpenCodeSession =
            serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        assert_eq!(state.variant.as_deref(), Some("deep"));
        ctx.resumed.lock().unwrap().clear(); // that session ended, or it would be the answer again
        crate::http::routes::post_resume(axum::extract::State(ctx), axum::Json(call(Some(""))))
            .await
            .ok()
            .unwrap();
        let args = std::fs::read_to_string(dir.join("tmux-args")).unwrap();
        let path = args
            .lines()
            .last()
            .unwrap()
            .split("--state ")
            .nth(1)
            .unwrap()
            .split_whitespace()
            .next()
            .unwrap();
        let state: OpenCodeSession =
            serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        assert_eq!(state.variant, None);
    }

    #[tokio::test]
    async fn opencode_resume_keeps_missing_model_and_rejects_cross_tool_choices() {
        let (dir, ctx) = fixture("resume", true);
        std::fs::create_dir_all(root(&ctx)).unwrap();
        std::fs::write(dir.join("catalog.json"), "[]\n").unwrap();
        assert!(resume(&ctx, "ses_saved", Some("codex:gpt-x"), None)
            .await
            .is_err());
        assert!(!dir.join("tmux-args").exists());
        resume(&ctx, "ses_saved", None, None).await.unwrap();
        let args = std::fs::read_to_string(dir.join("tmux-args")).unwrap();
        assert!(args.contains("--state"));
        let state_path = args
            .split("--state ")
            .nth(1)
            .unwrap()
            .split_whitespace()
            .next()
            .unwrap();
        let state: OpenCodeSession =
            serde_json::from_str(&std::fs::read_to_string(state_path).unwrap()).unwrap();
        assert_eq!(state.sid.as_deref(), Some("ses_saved"));
        assert_eq!(state.model.as_deref(), Some("nvidia/old-model"));
        assert_eq!(state.variant.as_deref(), Some("deep"));
        assert!(resume(&ctx, "ses_saved", None, Some("other"))
            .await
            .is_err());
        assert!(resume(&ctx, "ses_unowned", None, None).await.is_err());
    }
}
