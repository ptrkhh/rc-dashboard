use super::ctx::{Ctx, Meta, Resumed};
use super::fsio::write_atomic_keeping_mode;
use super::lookup::{rc_link_for, session_file_for};
use super::sessions::collect_sessions;
use super::validate::{
    assert_effort, assert_kill_name, assert_model, assert_path, assert_valid_sid, assert_opencode_sid, is_codex_model, model_tool,
    Refused, Tool,
};
use crate::parse::tmux::{parse_tmux_panes, PANE_FORMAT};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::OwnedMutexGuard;

/// 60 × 500 ms = the 30 s budget from `lib/collect.js:143`.
pub const RC_POLL_ATTEMPTS: u32 = 60;
pub const RC_POLL_INTERVAL: Duration = Duration::from_millis(500);
/// How long a resumed session may take to report which conversation it holds. Until then it counts as the resumed one.
const RESUMED_FOR: Duration = Duration::from_secs(30);
// ponytail: serialize settings writes; per-file locks if launch throughput matters.
static TRUST_WRITE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// `trust_dir` for a launch, which goes on without it: the session may then open on the trust prompt.
pub(super) async fn trust(ctx: &Ctx, dir: &str) {
    if let Err(e) = trust_dir(&claude_json_path(&ctx.claude_dir), dir).await {
        ctx.host.log.push(format!("trust write failed for {dir}: {e}"));
    }
}

/// Mark a directory trusted in `~/.claude.json` so `claude` does not open on a
/// trust prompt no one is sitting in front of. Read-modify-write: every other
/// key in the file is preserved, and the write is atomic. A file that cannot be
/// read or parsed is an error and stays as it is.
async fn trust_dir(claude_json: &Path, dir: &str) -> std::io::Result<()> {
    use std::io::ErrorKind::NotFound;
    let _write = TRUST_WRITE.lock().await;
    // Behind a symlink the file it names is replaced, not the link; one that names nothing is an error.
    let file = match tokio::fs::canonicalize(claude_json).await {
        Err(e) if e.kind() == NotFound && tokio::fs::symlink_metadata(claude_json).await.is_err() => claude_json.to_owned(),
        file => file?,
    };
    let mut cfg: serde_json::Map<String, serde_json::Value> = match tokio::fs::read(&file).await {
        Err(e) if e.kind() == NotFound => Default::default(),
        text => serde_json::from_slice(&text?)?,
    };
    let projects = cfg
        .entry("projects")
        .or_insert_with(|| serde_json::json!({}));
    if !projects.is_object() {
        *projects = serde_json::json!({});
    }
    let entry = projects
        .as_object_mut()
        .expect("projects is an object")
        .entry(dir)
        .or_insert_with(|| serde_json::json!({}));
    if !entry.is_object() {
        *entry = serde_json::json!({});
    }
    entry
        .as_object_mut()
        .expect("entry is an object")
        .insert("hasTrustDialogAccepted".into(), serde_json::Value::Bool(true));

    write_atomic_keeping_mode(&file, &serde_json::to_string_pretty(&cfg)?, ".cdash.tmp").await
}

/// `~/.claude.json` lives in `$HOME` even when `CLAUDE_DIR` is overridden, but
/// for testability it is derived from `claude_dir`'s parent when the override
/// is set — the same rule as `lib/collect.js:114-116`.
pub fn claude_json_path(claude_dir: &Path) -> PathBuf {
    if cfg!(test) {
        claude_dir.join(".claude.json") // a test's launch must not write to the developer's home
    } else if std::env::var("CLAUDE_DIR").is_ok() {
        claude_dir.parent().unwrap_or(Path::new("/")).join(".claude.json")
    } else {
        PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| "/".into())).join(".claude.json")
    }
}

/// `cdash-<base>-<HHMM>-<xxx>`. The shape is load-bearing: it is what the pane
/// filter matches and what the kill guard admits.
pub fn tmux_name(dir: &str) -> String {
    let base: String = Path::new(dir)
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '-' })
        .take(30)
        .collect();

    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs_of_day = now.as_secs() % 86_400;
    let hhmm = format!("{:02}{:02}", secs_of_day / 3600, (secs_of_day % 3600) / 60);

    // ponytail: nanosecond entropy stands in for Math.random()'s 3 base36
    // chars and avoids a `rand` dependency. Collisions need the same directory,
    // the same minute, and the same nanosecond bucket.
    let n = now.subsec_nanos();
    let suffix: String = (0..3)
        .map(|i| char::from_digit((n >> (i * 6)) % 36, 36).unwrap_or('0'))
        .collect();

    format!("cdash-{base}-{hhmm}-{suffix}")
}

/// Wait for `claude` to publish its remote-control session id, then record the
/// link. Two guards, both required: the session can be killed while this
/// sleeps, and again between the read and the write.
pub async fn poll_rc_link(
    ctx: Arc<Ctx>,
    name: String,
    pid: i32,
    attempts: u32,
    interval: Duration,
) {
    for i in 0..attempts {
        tokio::time::sleep(interval).await;
        if !ctx.meta_has(&name) {
            return; // killed while polling
        }
        if let Some(link) = rc_link_for(&ctx.claude_dir, pid).await {
            if !ctx.meta_update(&name, |m| m.rc_link = Some(link.clone())) {
                return; // killed between the check and the write
            }
            ctx.host.log.push(format!(
                "rc-link captured {name} ({}s)",
                (i + 1) as f64 * interval.as_secs_f64()
            ));
            return;
        }
    }
    ctx.host.log.push(format!(
        "rc-link timeout {name} ({}s)",
        attempts as f64 * interval.as_secs_f64()
    ));
}

/// A scheduled run's `PermissionRequest` entries. Nobody can answer, so what would ask is refused, except what
/// Claude's own check for risky deletes stops although the session bypasses permissions: that goes ahead. Commands,
/// so they hold without the agent. The question and plan tools must still reach the user. The settings outlive the
/// run, so they say nothing once tmux names this very pane with no `@cdash_schedule`: the user has taken over.
// A request of that check ends in empty `permission_suggestions`; one under an "always ask" rule has none (seen on
// 2.1.354, not documented). Only the very end counts, so nothing inside a tool's input can pass for it.
fn run_asks() -> [String; 2] {
    const RISKY: &str = r#"*'"permission_mode":"bypassPermissions"'*',"permission_suggestions":[]}'"#;
    const ALLOW: &str = r#"echo '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}'"#;
    const REFUSE: &str = r#"echo '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"Refused: this is a scheduled run and nobody can answer. Go on without it and say so at the end."}}}'"#;
    // `show-options -q` and `display-message` both exit 0 for a pane that is not there, so the pane id must come back.
    // The watchdog is for a tmux that does not answer: Claude asks when a hook times out, and macOS has no `timeout`.
    // The answer goes through a file: the tmux server holds its client's stdout, so a `$(…)` of a hung one never ends.
    const TAKEN_OVER: &str = r##"f=$(mktemp) && [ -n "$TMUX_PANE" ] && { tmux display-message -p -t "$TMUX_PANE" "#{pane_id}|#{@cdash_schedule}" >"$f" 2>/dev/null & p=$!; (sleep 5; kill -9 $p) >/dev/null 2>&1 & w=$!; wait $p && kill $w; } && [ "$(cat "$f")" = "$TMUX_PANE|" ]"##;
    let entry = |matcher: &str, command: String| {
        format!(r#"{{"matcher":"{matcher}","hooks":[{{"type":"command","command":{}}}]}}"#, serde_json::Value::from(command))
    };
    [
        entry("^(Bash|Monitor)$", format!(r#"j=$(cat); {TAKEN_OVER} || case "$j" in {RISKY}) {ALLOW};; *) {REFUSE};; esac; rm -f "$f"; :"#)),
        entry("^(?!(Bash|Monitor|AskUserQuestion|ExitPlanMode)$).*", format!(r#"{TAKEN_OVER} || {REFUSE}; rm -f "$f"; :"#)),
    ]
}

/// The `--settings` JSON for a dashboard launch, with the permission hook when
/// the hook listener runs, and with `run_asks` for a scheduled run.
pub fn hook_settings(hook: Option<(u16, &str)>, remote_control: bool, refuse: bool) -> String {
    // Written out, not built with `json!`, which would sort the keys.
    // On, the env override lets the explicit Remote Control request win over a
    // user-level opt-out. Off, that opt-out stands and no user or organization
    // default may start Remote Control anyway.
    let base = if remote_control {
        r#"{"tui":"fullscreen","env":{"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC":""}"#
    } else {
        r#"{"tui":"fullscreen","remoteControlAtStartup":false"#
    };
    let ask = hook.map(|(port, name)| {
        // A pane name is what keeps the JSON and the URL below well formed.
        debug_assert!(assert_kill_name(name).is_ok(), "not a pane name");
        format!(
            r#"{{"matcher":"*","hooks":[{{"type":"http","url":"http://127.0.0.1:{port}/hook/claude?pane={name}","headers":{{"Authorization":"Bearer $CDASH_HOOK_TOKEN"}},"allowedEnvVars":["CDASH_HOOK_TOKEN"],"timeout":604800}}]}}"#
        )
    });
    let asks: Vec<String> = ask.into_iter().chain(refuse.then(run_asks).into_iter().flatten()).collect();
    if asks.is_empty() {
        format!("{base}}}")
    } else {
        format!(r#"{base},"hooks":{{"PermissionRequest":[{}]}}}}"#, asks.join(","))
    }
}

/// The first tmux whose `new-session` takes `-e`.
const TMUX_ENV_MIN: (u32, u32) = (3, 2);

/// `(major, minor)` from `tmux -V`: `tmux 3.4`, `tmux 2.9a`, `tmux next-3.5`.
// ponytail: other spellings (`tmux master`, distro tags) read as unknown, so those launch without the hook.
fn tmux_version(out: &str) -> Option<(u32, u32)> {
    let v = out.trim().strip_prefix("tmux ")?;
    let v = v.strip_prefix("next-").unwrap_or(v);
    let (major, rest) = v.split_once('.')?;
    let minor: String = rest.chars().take_while(char::is_ascii_digit).collect();
    Some((major.parse().ok()?, minor.parse().ok()?))
}

/// The hook port for a launch: none without the listener, or when tmux is
/// older than `TMUX_ENV_MIN` and has no `new-session -e`. `tmux -V` runs once; a failed
/// run is not cached and that launch goes without the hook.
async fn launch_hook_port(ctx: &Ctx) -> Option<u16> {
    let port = ctx.hook_port?;
    let env = ctx
        .tmux_env
        .get_or_try_init(|| async {
            let out = ctx.runner.run_checked("tmux", &["-V"], "tmux -V").await?;
            let ok = tmux_version(&out).is_some_and(|v| v >= TMUX_ENV_MIN);
            if !ok {
                ctx.host.log.push(format!(
                    "hook off: {:?} has no new-session -e (needs tmux 3.2); Claude sessions launch without the hook",
                    out.trim()
                ));
            }
            Ok::<_, String>(ok)
        })
        .await;
    env.is_ok_and(|ok| *ok).then_some(port)
}

/// 32 random hex characters: the token Claude's hook sends for one launch.
fn hook_token() -> Result<String, Refused> {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).map_err(|e| Refused::Failed(format!("hook token randomness: {e}")))?;
    Ok(b.iter().map(|x| format!("{x:02x}")).collect())
}

async fn spawn_claude(
    ctx: &Arc<Ctx>,
    dir: &str,
    claude_args: &[&str],
    meta: Meta,
    run: Option<&str>,
) -> Result<String, Refused> {
    trust(ctx, dir).await;
    let name = tmux_name(dir);
    let sid = claude_args
        .windows(2)
        .find(|pair| pair[0] == "--resume")
        .map(|pair| pair[1].to_string())
        .map(Ok)
        .unwrap_or_else(super::names::new_sid)?;
    // A renamed session keeps its name on resume; new sessions have no title file yet.
    let display_name = match super::lookup::custom_title(&ctx.claude_dir, dir, &sid).await {
        Some(title) => title,
        None => super::names::session_name("Claude", dir, &sid),
    };
    // A resumed session registers with Remote Control under the title its card shows.
    let transcript = ctx.claude_dir.join("projects").join(crate::parse::paths::project_dir_name(dir)).join(format!("{sid}.jsonl"));
    let display_name = super::summaries::SummaryCache::titled(ctx, display_name, Some(&transcript)).await;

    // The hook's token reaches Claude through the pane's environment (tmux
    // runs a multi-argument command with execvp, so `$CDASH_HOOK_TOKEN` in the
    // settings stays literal for Claude to fill in) and the `@cdash_hook`
    // option, never through `claude`'s own arguments.
    let hook = match launch_hook_port(ctx).await {
        Some(port) => Some((port, hook_token()?)),
        None => None,
    };
    let env = hook.as_ref().map(|(_, token)| format!("CDASH_HOOK_TOKEN={token}"));
    let remote_control = super::settings::remote_control(ctx).await;
    let settings = hook_settings(hook.as_ref().map(|(port, _)| (*port, name.as_str())), remote_control, run.is_some());
    // Per dashboard child only; the user's settings file stays untouched.
    // The fullscreen renderer is what makes PgUp/PgDn scroll the conversation
    // from the phone's terminal key bar.
    let mut args: Vec<&str> = vec!["new-session", "-d", "-s", &name, "-c", dir];
    if let Some(env) = &env {
        // The variable: a delete prompt would answer itself with no after two minutes, and after three of those Claude
        // stops asking. Claude reads it from its environment only, never from settings.
        args.extend_from_slice(&["-e", env, "-e", "CLAUDE_CODE_DISABLE_DANGEROUS_RM_TIMEOUT=1"]);
    }
    args.extend_from_slice(&["claude", "--settings", &settings]);
    args.extend_from_slice(claude_args);
    if !claude_args.contains(&"--resume") {
        args.extend_from_slice(&["--session-id", &sid]);
    }
    args.push("--dangerously-skip-permissions");
    if remote_control {
        args.extend_from_slice(&["--remote-control", &display_name]);
    }
    // Same tmux call, as `spawn_terminal` marks its pane: no poll sees the
    // pane without its token.
    if let Some((_, token)) = &hook {
        args.extend_from_slice(&[";", "set-option", "-t", &name, "@cdash_hook", token]);
    }
    if let Some(run) = run {
        args.extend_from_slice(&[";", "set-option", "-t", &name, "@cdash_schedule", run]);
    }
    // Checked: without this a failed `tmux new-session` still answered 200
    // with a session name, and left a meta entry for a session that does not
    // exist. The pid lookup below stays best-effort — losing it costs the
    // rc-link poll, not the session.
    ctx.runner.run_checked("tmux", &args, "tmux new-session").await.map_err(Refused::Failed)?;

    ctx.meta_set(&name, meta);
    ctx.host.log.push(format!(
        "launch {} → {name}",
        Path::new(dir)
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default()
    ));
    if !remote_control {
        return Ok(name); // not registered with claude.ai: no link to wait for
    }

    let pid_out = ctx
        .runner
        .run(
            "tmux",
            &["display-message", "-p", "-t", &name, "#{pane_pid}"],
            "tmux display-message",
        )
        .await;
    if let Ok(pid) = pid_out.trim().parse::<i32>() {
        tokio::spawn(poll_rc_link(
            Arc::clone(ctx),
            name.clone(),
            pid,
            RC_POLL_ATTEMPTS,
            RC_POLL_INTERVAL,
        ));
    } else {
        ctx.host.log.push(format!("rc-poll skipped {name}: no pane pid"));
    }

    Ok(name)
}

/// A bare shell for first-time setup such as signing in to a CLI. No command
/// is passed, so tmux starts its `default-shell` as a login shell and honors
/// the user's tmux.conf. The `@cdash_kind` session option is how the pane
/// list tells it apart from an agent, across agent restarts too; it is set in
/// the same tmux invocation so no poll sees the session unmarked.
async fn spawn_terminal(ctx: &Arc<Ctx>, dir: &str) -> Result<String, Refused> {
    let name = tmux_name(dir);
    let args = ["new-session", "-d", "-s", &name, "-c", dir, ";", "set-option", "-t", &name, "@cdash_kind", "terminal"];
    ctx.runner.run_checked("tmux", &args, "tmux new-session").await.map_err(Refused::Failed)?;
    ctx.host.log.push(format!("launch terminal → {name}"));
    Ok(name)
}

pub async fn launch_session(
    ctx: &Arc<Ctx>,
    dir: &str,
    model: &str,
    effort: &str,
    variant: Option<&str>,
) -> Result<String, Refused> {
    launch(ctx, dir, model, effort, variant, None).await
}

/// `launch_session` for a scheduled run: the session is marked with the id of the run in the same tmux
/// call, and a Claude one answers by itself what would ask for permission.
pub async fn launch_run(
    ctx: &Arc<Ctx>,
    dir: &str,
    model: &str,
    effort: &str,
    variant: Option<&str>,
    run: &str,
) -> Result<String, Refused> {
    // It goes into a tmux command line.
    if !crate::schedule::is_id(run) {
        return Err(Refused::BadRequest(format!("bad run id: {run}")));
    }
    launch(ctx, dir, model, effort, variant, Some(run)).await
}

async fn launch(
    ctx: &Arc<Ctx>,
    dir: &str,
    model: &str,
    effort: &str,
    variant: Option<&str>,
    run: Option<&str>,
) -> Result<String, Refused> {
    // Claude reports the resolved folder, the others the one they are given, and a project is one folder.
    // A path that is no folder stays as typed, for the refusal that names it.
    let resolved = tokio::fs::canonicalize(dir).await.ok().filter(|p| p.is_dir()).and_then(|p| p.into_os_string().into_string().ok());
    let typed = dir;
    let dir = resolved.as_deref().unwrap_or(typed);
    match model_tool(model) {
        Tool::OpenCode(model) => {
            assert_path(typed)?; // a resolved path is always absolute
            return super::opencode::launch(ctx, dir, model, variant, None, run).await;
        }
        Tool::Codex(model) => return super::codex::launch(ctx, dir, model, effort, None, run).await,
        Tool::Other => {}
    }
    let terminal = model == "terminal" && run.is_none(); // a run needs a chat, so a shell is no model for one
    if !terminal {
        assert_model(model)?;
        assert_effort(effort)?;
    }
    // A6: the directory must exist and be a directory before it reaches `-c`.
    let is_dir = tokio::fs::metadata(dir).await.map(|m| m.is_dir()).unwrap_or(false);
    if !is_dir {
        return Err(Refused::BadRequest(format!("not a directory: {dir}")));
    }
    if terminal {
        return spawn_terminal(ctx, dir).await;
    }
    spawn_claude(
        ctx,
        dir,
        &["--model", model, "--effort", effort],
        Meta { model: Some(model.into()), effort: Some(effort.into()), rc_link: None },
        run,
    )
    .await
}

/// Waits for whoever resumes, hides or deletes this conversation, and keeps the next one out. Its value: the last Resume.
async fn lock_conversation(ctx: &Ctx, sid: &str) -> Result<OwnedMutexGuard<Resumed>, Refused> {
    if sid.starts_with("ses_") { assert_opencode_sid(sid)?; } else { assert_valid_sid(sid)?; }
    let resumed = Arc::clone(ctx.resumed.lock().unwrap_or_else(|e| e.into_inner()).entry(sid.to_owned()).or_default());
    Ok(resumed.lock_owned().await)
}

/// The session that holds the conversation and whether that is one in another terminal: the row with its id, else the tmux
/// session of its last Resume, as long as that lives and does not report another conversation.
async fn holder(ctx: &Arc<Ctx>, sid: &str, resumed: &Resumed) -> Option<(String, bool)> {
    let mut last = None;
    if let Some((at, name)) = resumed {
        if ctx.runner.run_checked("tmux", &["has-session", "-t", &format!("={name}")], "tmux has-session").await.is_ok() {
            if at.elapsed() < RESUMED_FOR {
                return Some((name.clone(), false));
            }
            last = Some(name);
        }
    }
    // shortcut: a `tmux list-panes` that fails or times out reads as "nothing runs", so a second copy starts or one in use is deleted; have the list say so if that shows.
    let running = collect_sessions(ctx, 0, None).await.running;
    if let Some(row) = running.iter().find(|r| r.sid.as_deref() == Some(sid)) {
        return Some((row.name.clone(), row.external));
    }
    let name = last?;
    let reported = match running.iter().find(|r| !r.external && r.name == *name) {
        // This row's id may be a guess, so ask Claude's own file.
        Some(r) if r.provider.is_none() => session_file_for(&ctx.claude_dir, r.pid).await.and_then(|f| f.session_id),
        row => row.and_then(|r| r.sid.clone()),
    };
    reported.is_none_or(|own| own == sid).then(|| (name.clone(), false))
}

/// The tmux session that holds the conversation: the one it already runs in, else a new one. Two on
/// one conversation would write over each other.
pub async fn resume_session(
    ctx: &Arc<Ctx>,
    sid: &str,
    model: Option<&str>,
    effort: Option<&str>,
    variant: Option<&str>,
) -> Result<String, Refused> {
    // Held to the end, so a second tap waits and gets the session of the first.
    let mut resumed = lock_conversation(ctx, sid).await?;
    match holder(ctx, sid, &resumed).await {
        Some((_, true)) => return Err(Refused::BadRequest("This session is open in another terminal.".into())),
        Some((name, false)) => return Ok(name),
        None => {}
    }
    let name = start_resumed(ctx, sid, model, effort, variant).await?;
    *resumed = Some((Instant::now(), name.clone()));
    Ok(name)
}

/// The lock on a conversation that nothing runs, for what must not happen to one in use.
async fn lock_ended(ctx: &Arc<Ctx>, sid: &str) -> Result<OwnedMutexGuard<Resumed>, Refused> {
    let resumed = lock_conversation(ctx, sid).await?;
    match holder(ctx, sid, &resumed).await {
        Some(_) => Err(Refused::BadRequest("This session is running. End it first.".into())),
        None => Ok(resumed),
    }
}

/// `model`/`effort` override what the session last used; `None` keeps it. A
/// model from the other provider is refused: a Claude transcript and a Codex
/// thread cannot resume each other.
async fn start_resumed(
    ctx: &Arc<Ctx>,
    sid: &str,
    model: Option<&str>,
    effort: Option<&str>,
    variant: Option<&str>,
) -> Result<String, Refused> {
    if sid.starts_with("ses_") { return super::opencode::resume(ctx, sid, model, variant).await; }
    let cwd = super::sessions::claude_history(ctx).await.into_iter().find(|g| g.sid == sid).and_then(|g| g.cwd).filter(|c| !c.is_empty());
    // Codex only for what Claude does not know: where Codex cannot be read, Claude's sessions still resume.
    if cwd.is_none() {
        if let Some(name) = super::codex::resume(ctx, sid, model, effort).await? {
            return Ok(name);
        }
    }
    if let Some(m) = model {
        if is_codex_model(m) {
            return Err(Refused::BadRequest(format!("not a Claude session: cannot resume with {m}")));
        }
        assert_model(m)?;
    }
    if let Some(e) = effort {
        assert_effort(e)?;
    }
    let cwd = cwd.ok_or_else(|| Refused::BadRequest(format!("unknown session: {sid}")))?;

    // D6: un-purge before spawning, so the resumed session is not filtered
    // straight back out of the resumable list it came from.
    ctx.unpurge(sid);

    let mut args = vec!["--resume", sid];
    if let Some(m) = model {
        args.extend(["--model", m]);
    }
    if let Some(e) = effort {
        args.extend(["--effort", e]);
    }
    let meta = Meta { model: model.map(Into::into), effort: effort.map(Into::into), rc_link: None };
    spawn_claude(ctx, &cwd, &args, meta, None).await
}

/// Kill a session this dashboard owns. The name is guarded first — it becomes
/// a `tmux` argument — and the meta entry is dropped whether or not tmux
/// agreed, which is what stops a poll still in flight from resurrecting it.
pub async fn kill_session(ctx: &Arc<Ctx>, name: &str) -> Result<(), Refused> {
    assert_kill_name(name)?;
    let panes = ctx.runner.run("tmux", &["list-panes", "-s", "-t", &format!("={name}:"), "-F", PANE_FORMAT], "tmux list-panes").await;
    // Checked, and the meta entry is dropped only after the kill succeeds:
    // reporting a kill that did not happen removes the card from the UI while
    // the session keeps running. Node's route threw here; ours swallowed.
    ctx.runner
        .run_checked("tmux", &["kill-session", "-t", &format!("={name}")], "tmux kill-session")
        .await
        .map_err(Refused::Failed)?;
    ctx.ending(parse_tmux_panes(&panes).iter().map(|p| p.pid));
    ctx.meta_delete(name);
    ctx.forget_running();
    ctx.changed();
    ctx.host.log.push(format!("end {name}"));
    Ok(())
}

/// Hide a resumable session from the list for good (until it is resumed). Only
/// a note to ourselves in `cdash-purged.json`: the transcript is not deleted.
pub async fn purge_session(ctx: &Arc<Ctx>, sid: &str) -> Result<(), Refused> {
    let _ended = lock_ended(ctx, sid).await?;
    ctx.set_purged(sid, true).map_err(|e| {
        Refused::Failed(format!("Hidden until the agent restarts; could not save it: {e}"))
    })
}

fn failed(e: std::io::Error) -> Refused {
    Refused::Failed(format!("Could not delete that conversation: {e}"))
}

/// A path that is already gone is what a delete wants; any other error is a failure.
pub(super) fn deleted(result: std::io::Result<()>) -> Result<(), Refused> {
    result.or_else(|e| if e.kind() == std::io::ErrorKind::NotFound { Ok(()) } else { Err(failed(e)) })
}

/// Where Claude keeps this conversation, if it has it.
pub(super) async fn claude_transcript(ctx: &Ctx, sid: &str) -> Result<Option<PathBuf>, Refused> {
    let (projects, name) = (ctx.claude_dir.join("projects"), format!("{sid}.jsonl"));
    // One task for all the folders: there can be hundreds, and a list waits for this.
    let look = move || -> std::io::Result<Option<PathBuf>> {
        for dir in std::fs::read_dir(projects)? {
            let file = dir?.path().join(&name);
            if file.exists() {
                return Ok(Some(file));
            }
        }
        Ok(None)
    };
    match tokio::task::spawn_blocking(look).await.unwrap_or_else(|e| Err(e.into())) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        found => found.map_err(failed),
    }
}

/// Delete a past conversation for good, whichever tool it belongs to. An OpenCode id and a UUID
/// that Claude has no transcript for go to that tool's own delete, since each owns its store.
/// For Claude it removes the transcript, the folder Claude keeps beside it, and the folders kept
/// under the same id elsewhere in the Claude directory. `history.jsonl` is left alone: Claude
/// appends to it, so rewriting it could drop a line, and a card needs the transcript, not that line.
pub async fn delete_session(ctx: &Arc<Ctx>, sid: &str) -> Result<(), Refused> {
    let _ended = lock_ended(ctx, sid).await?;
    delete_conversation(ctx, sid).await?;
    ctx.folders.forget();
    ctx.changed();
    Ok(())
}

async fn delete_conversation(ctx: &Ctx, sid: &str) -> Result<(), Refused> {
    if sid.starts_with("ses_") {
        return super::opencode::delete(ctx, sid).await;
    }
    let Some(transcript) = claude_transcript(ctx, sid).await? else {
        return super::codex::delete(ctx, sid).await;
    };
    let folders = [
        transcript.with_extension(""),
        ctx.claude_dir.join("file-history").join(sid),
        ctx.claude_dir.join("session-env").join(sid),
    ];
    for folder in folders {
        deleted(tokio::fs::remove_dir_all(folder).await)?;
    }
    super::summaries::forget(ctx, &transcript);
    // Last, so a failure above leaves the card in the list to try again.
    deleted(tokio::fs::remove_file(&transcript).await)?;
    ctx.host.log.push(format!("delete {sid}"));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::cmd::Runner;
    use crate::host::log::LogBuffer;

    fn tempdir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cdash-spawn-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("sessions")).unwrap();
        std::fs::canonicalize(dir).unwrap() // what a launch makes of it: macOS has its temp folder behind a symlink
    }

    async fn ctx_for(claude_dir: PathBuf) -> Arc<Ctx> {
        ctx_on_path(claude_dir, std::env::var("PATH").unwrap_or_default())
    }

    fn ctx_on_path(claude_dir: PathBuf, path: String) -> Arc<Ctx> {
        let log = Arc::new(LogBuffer::new());
        let host = crate::host::init::Host {
            runner: Runner::new(path.clone(), Arc::clone(&log)),
            log,
            path,
            sampler: std::sync::Mutex::new(crate::host::sample::Sampler::new()),
        };
        Arc::new(Ctx::new(host, claude_dir, None))
    }

    /// A stub `tmux` whose exit status the test chooses, so both sides of the
    /// checked-subprocess branch are reachable without a real tmux server.
    fn stub_tmux(dir: &Path, exit: i32, version: &str) -> String {
        crate::chat::tmux_io::tests::install_stub(dir, "claude", "#!/bin/sh\necho 1.0.0\n");
        crate::chat::tmux_io::tests::install_stub(
            dir,
            "tmux",
            &format!(
                "#!/bin/sh\nprintf '%s\\n' \"$*\" >> '{}/tmux-args'\nif [ \"$1\" = -V ]; then echo '{version}'; else echo 4242; fi\nexit {exit}\n",
                dir.display()
            ),
        )
    }

    /// What the stub `tmux` was asked, a line each.
    fn tmux_log(dir: &Path) -> String {
        std::fs::read_to_string(dir.join("tmux-args")).unwrap_or_default()
    }

    /// The first `new-session` among them.
    fn launched(dir: &Path) -> String {
        tmux_log(dir).lines().find(|l| l.starts_with("new-session")).expect("a session was started").to_owned()
    }

    /// `stub_tmux` again, now with these `panes`, and with `has-session` failing unless `kept`.
    fn stub_panes(dir: &Path, panes: &str, kept: bool) {
        crate::chat::tmux_io::tests::install_stub(dir, "tmux", &format!(
            "#!/bin/sh\nprintf '%s\\n' \"$*\" >> '{}/tmux-args'\ncase \"$1\" in\nlist-panes) echo '{panes}' ;;\nhas-session) exit {} ;;\n*) echo 4242 ;;\nesac\n",
            dir.display(), i32::from(!kept),
        ));
    }

    async fn ctx_with_tmux(claude_dir: PathBuf, exit: i32) -> Arc<Ctx> {
        tmux_ctx(claude_dir, exit, None, "tmux 3.4")
    }

    async fn ctx_with_hook(claude_dir: PathBuf, port: u16) -> Arc<Ctx> {
        tmux_ctx(claude_dir, 0, Some(port), "tmux 3.4")
    }

    fn tmux_ctx(claude_dir: PathBuf, exit: i32, hook_port: Option<u16>, version: &str) -> Arc<Ctx> {
        let path = stub_tmux(&claude_dir, exit, version);
        let log = Arc::new(LogBuffer::new());
        let host = crate::host::init::Host {
            runner: Runner::new(path.clone(), Arc::clone(&log)),
            log,
            path,
            sampler: std::sync::Mutex::new(crate::host::sample::Sampler::new()),
        };
        let mut ctx = Ctx::new(host, claude_dir, None);
        ctx.hook_port = hook_port;
        Arc::new(ctx)
    }

    #[test]
    fn tmux_name_is_prefixed_munged_and_length_capped() {
        let n = tmux_name("/mnt/d/git/a project.with-dots");
        assert!(n.starts_with("cdash-"));
        assert!(!n.contains(' ') && !n.contains('.'));
        // B7: the base is capped at 30 chars, before the time and suffix.
        let base: &str = n.split('-').nth(1).unwrap();
        assert!(base.len() <= 30);
        // The result must survive the kill-target guard it will later be given to.
        crate::collect::validate::assert_kill_name(&n).unwrap();
    }

    #[test]
    fn two_names_for_the_same_directory_differ() {
        assert_ne!(tmux_name("/x/y"), tmux_name("/x/y"));
    }

    #[test]
    fn the_poll_budget_is_thirty_seconds() {
        // C4: the attempt count and interval are separately adjustable, so the
        // product is what actually needs pinning.
        assert_eq!(RC_POLL_INTERVAL * RC_POLL_ATTEMPTS, Duration::from_secs(30));
    }

    #[tokio::test]
    async fn the_write_step_alone_refuses_a_session_that_is_already_gone() {
        // D4 in isolation. The pair test below cannot prove this guard on its
        // own — the first guard returns before the second is ever reached — so
        // the write step is exercised directly.
        let d = tempdir("commit-gone");
        let ctx = ctx_for(d).await;
        assert!(!ctx.meta_update("cdash-vanished", |m| m.rc_link = Some("https://claude.ai/code/x".into())));
        assert!(ctx.meta_get("cdash-vanished").is_none());

        ctx.meta_set("cdash-here", Meta::default());
        assert!(ctx.meta_update("cdash-here", |m| m.rc_link = Some("https://claude.ai/code/y".into())));
        assert_eq!(
            ctx.meta_get("cdash-here").unwrap().rc_link.as_deref(),
            Some("https://claude.ai/code/y")
        );
    }

    #[tokio::test]
    async fn trust_dir_marks_the_directory_and_preserves_every_other_key() {
        // D8: this file is the user's real ~/.claude.json. Losing an unrelated
        // key here is data loss, not a cosmetic bug.
        let d = tempdir("trust");
        let f = d.join(".claude.json");
        tokio::fs::write(
            &f,
            r#"{"theme":"dark","projects":{"/other":{"hasTrustDialogAccepted":true,"note":"keep me"}}}"#,
        )
        .await
        .unwrap();

        trust_dir(&f, "/new").await.unwrap();

        let v: serde_json::Value =
            serde_json::from_str(&tokio::fs::read_to_string(&f).await.unwrap()).unwrap();
        assert_eq!(v["theme"], "dark", "unrelated top-level keys survive");
        assert_eq!(v["projects"]["/other"]["note"], "keep me", "other projects survive");
        assert_eq!(v["projects"]["/new"]["hasTrustDialogAccepted"], true);
        assert!(!d.join(".claude.json.cdash.tmp").exists(), "D1: temp file renamed away");
    }

    #[tokio::test]
    async fn trust_dir_creates_the_file_when_it_does_not_exist_yet() {
        let d = tempdir("trust-fresh");
        let f = d.join(".claude.json");
        trust_dir(&f, "/new").await.unwrap();
        let v: serde_json::Value =
            serde_json::from_str(&tokio::fs::read_to_string(&f).await.unwrap()).unwrap();
        assert_eq!(v["projects"]["/new"]["hasTrustDialogAccepted"], true);
    }

    #[tokio::test]
    async fn a_claude_configuration_that_cannot_be_read_is_left_alone_and_the_launch_goes_on() {
        let d = tempdir("trust-broken");
        let f = d.join(".claude.json");
        for broken in [&b"{\"theme\":\"dark\",}"[..], b"{\"theme\":\"\xff\"}", b"[]", b""] {
            std::fs::write(&f, broken).unwrap();
            assert!(trust_dir(&f, "/new").await.is_err());
            assert_eq!(std::fs::read(&f).unwrap(), broken);
        }
        let ctx = ctx_with_tmux(d.clone(), 0).await;
        launch_session(&ctx, d.to_str().unwrap(), "sonnet", "medium", None).await.unwrap();
        assert!(ctx.host.log.lines().iter().any(|l| l.contains("trust write failed")));
        assert_eq!(std::fs::read(&f).unwrap(), b"");
    }

    #[tokio::test]
    async fn trust_dir_keeps_the_mode_and_a_new_file_is_private() {
        use std::os::unix::fs::PermissionsExt;
        let f = tempdir("trust-mode").join(".claude.json");
        let mode = || std::fs::metadata(&f).unwrap().permissions().mode() & 0o777;
        trust_dir(&f, "/new").await.unwrap();
        assert_eq!(mode(), 0o600);
        for want in [0o600, 0o644, 0o660] {
            std::fs::set_permissions(&f, std::fs::Permissions::from_mode(want)).unwrap();
            trust_dir(&f, "/newer").await.unwrap();
            assert_eq!(mode(), want);
        }
    }

    #[tokio::test]
    async fn trust_dir_writes_through_a_symlink_and_never_replaces_it() {
        let d = tempdir("trust-link");
        let (link, dotfiles) = (d.join(".claude.json"), d.join("dotfiles"));
        std::fs::create_dir(&dotfiles).unwrap();
        std::os::unix::fs::symlink("dotfiles/claude.json", &link).unwrap();
        assert!(trust_dir(&link, "/new").await.is_err(), "it points to nothing");
        std::fs::write(dotfiles.join("claude.json"), r#"{"theme":"dark"}"#).unwrap();
        trust_dir(&link, "/new").await.unwrap();
        assert!(std::fs::symlink_metadata(&link).unwrap().is_symlink());
        let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(dotfiles.join("claude.json")).unwrap()).unwrap();
        assert_eq!((&v["theme"], &v["projects"]["/new"]["hasTrustDialogAccepted"]), (&"dark".into(), &true.into()));
        assert_eq!(std::fs::read_dir(&dotfiles).unwrap().count(), 1, "no temp file stays there");
    }

    #[tokio::test]
    async fn the_rc_poll_writes_the_link_it_finds() {
        let d = tempdir("rc-ok");
        let ctx = ctx_for(d.clone()).await;
        ctx.meta_set("cdash-x", Meta::default());
        tokio::fs::write(
            d.join("sessions/99.json"),
            r#"{"bridgeSessionId":"session_found"}"#,
        )
        .await
        .unwrap();

        poll_rc_link(Arc::clone(&ctx), "cdash-x".into(), 99, 3, Duration::from_millis(10)).await;

        assert_eq!(
            ctx.meta_get("cdash-x").unwrap().rc_link.as_deref(),
            Some("https://claude.ai/code/session_found")
        );
    }

    #[tokio::test]
    async fn a_session_killed_during_the_poll_is_not_resurrected() {
        // D4: the guard with no test in Node. Without it, a poll that started
        // before the kill writes the entry back after `meta.delete`, and a dead
        // session reappears in the UI holding a live-looking RC link.
        let d = tempdir("rc-killed");
        let ctx = ctx_for(d.clone()).await;
        tokio::fs::write(
            d.join("sessions/98.json"),
            r#"{"bridgeSessionId":"session_ghost"}"#,
        )
        .await
        .unwrap();
        // meta deliberately NOT set — this stands for "killed before the tick".

        poll_rc_link(Arc::clone(&ctx), "cdash-dead".into(), 98, 3, Duration::from_millis(10)).await;

        assert!(
            ctx.meta_get("cdash-dead").is_none(),
            "the poll must not create an entry for a session that is gone"
        );
    }

    #[tokio::test]
    async fn the_poll_gives_up_after_its_attempt_budget() {
        // B6/C4: bounded, so a session that never publishes a link does not
        // leave a task polling forever.
        let d = tempdir("rc-timeout");
        let ctx = ctx_for(d).await;
        ctx.meta_set("cdash-y", Meta::default());
        let started = std::time::Instant::now();

        poll_rc_link(Arc::clone(&ctx), "cdash-y".into(), 1, 3, Duration::from_millis(10)).await;

        assert!(started.elapsed() < Duration::from_secs(1));
        assert_eq!(ctx.meta_get("cdash-y").unwrap().rc_link, None);
        assert!(ctx.host.log.lines().iter().any(|l| l.contains("rc-link timeout")));
    }

    #[tokio::test]
    async fn launch_rejects_a_bad_model_effort_or_directory_before_spawning() {
        let d = tempdir("launch-guard");
        let ctx = ctx_for(d.clone()).await;
        assert!(launch_session(&ctx, "/tmp", "gpt-4", "medium", None).await.is_err());
        assert!(launch_session(&ctx, "/tmp", "sonnet", "ludicrous", None).await.is_err());
        // A6: a path that is not a directory never reaches `tmux -c`.
        assert!(launch_session(&ctx, "/no/such/dir/cdash", "sonnet", "medium", None).await.is_err());
    }

    #[tokio::test]
    async fn a_terminal_launch_starts_a_marked_bare_shell_in_the_directory() {
        let d = tempdir("launch-terminal");
        let ctx = ctx_with_tmux(d.clone(), 0).await;
        assert!(launch_session(&ctx, "/no/such/dir/cdash", "terminal", "", None).await.is_err());
        let folder = d.join("proj");
        std::fs::create_dir(&folder).unwrap();
        std::os::unix::fs::symlink(&folder, d.join("link")).unwrap();
        let real = |p: &Path| std::fs::canonicalize(p).unwrap().display().to_string();
        // tmux reports a terminal's folder as it was given, so it is given the resolved one.
        for (dir, resolved) in [
            ("/tmp".into(), real(Path::new("/tmp"))),
            (format!("{}/", folder.display()), real(&folder)),
            (d.join("link").display().to_string(), real(&folder)),
        ] {
            let name = launch_session(&ctx, &dir, "terminal", "", None).await.unwrap();
            let args = std::fs::read_to_string(d.join("tmux-args")).unwrap();
            assert_eq!(args.lines().last(), Some(&*format!("new-session -d -s {name} -c {resolved} ; set-option -t {name} @cdash_kind terminal")), "{dir}");
        }
    }

    #[tokio::test]
    async fn resume_rejects_a_bad_sid_before_touching_the_shell() {
        let d = tempdir("resume-guard");
        let ctx = ctx_for(d).await;
        assert!(resume_session(&ctx, "not-a-uuid; rm -rf /", None, None, None).await.is_err());
        assert!(resume_session(&ctx, "", None, None, None).await.is_err());
    }

    #[tokio::test]
    async fn resume_rejects_a_sid_that_history_does_not_know() {
        let d = tempdir("resume-unknown");
        let ctx = ctx_with_tmux(d.clone(), 0).await; // PATH without codex: never reads this machine's ~/.codex
        tokio::fs::write(d.join("history.jsonl"), "").await.unwrap();
        let e = resume_session(&ctx, "2f8a1c94-3b7e-4d51-9a02-6c5f8e1b7d34", None, None, None).await.unwrap_err();
        // An unknown sid is the caller's input, not our subprocess: 400, not 500.
        assert!(matches!(&e, Refused::BadRequest(m) if m.contains("unknown session")), "got {e:?}");
    }

    #[tokio::test]
    async fn resume_un_purges_the_session_it_is_bringing_back() {
        // D6: without this the resumed session is filtered straight back out
        // of the list it was resumed from, and the row never reappears.
        // A stub tmux that exits 0, so this test never starts a real session.
        // It cannot point PATH at nothing any more: resume is checked now, and
        // a tmux that fails to spawn is a failed resume rather than a no-op.
        let d = tempdir("resume-unpurge");
        let ctx = ctx_with_tmux(d.clone(), 0).await;

        let sid = "2f8a1c94-3b7e-4d51-9a02-6c5f8e1b7d34";
        tokio::fs::write(
            d.join("history.jsonl"),
            format!("{{\"sessionId\":\"{sid}\",\"project\":\"/tmp\",\"timestamp\":1,\"display\":\"x\"}}\n"),
        )
        .await
        .unwrap();
        purge_session(&ctx, sid).await.unwrap();
        assert!(ctx.purged.lock().unwrap().contains(sid));

        resume_session(&ctx, sid, None, None, None).await.unwrap();
        let args = launched(&d);
        assert!(args.ends_with(
            &format!("--remote-control {}", super::super::names::session_name("Claude", "/tmp", sid))
        ));
        assert!(!args.contains("--session-id"), "resume keeps the existing session ID");
        assert!(
            !ctx.purged.lock().unwrap().contains(sid),
            "a resumed session must stop being hidden"
        );
    }

    const SID: &str = "2f8a1c94-3b7e-4d51-9a02-6c5f8e1b7d34";

    async fn ctx_with_history(tag: &str) -> (PathBuf, Arc<Ctx>) {
        let d = tempdir(tag);
        let ctx = ctx_with_tmux(d.clone(), 0).await;
        tokio::fs::write(
            d.join("history.jsonl"),
            format!("{{\"sessionId\":\"{SID}\",\"project\":\"/tmp\",\"timestamp\":1,\"display\":\"x\"}}\n"),
        )
        .await
        .unwrap();
        (d, ctx)
    }

    #[tokio::test]
    async fn resume_passes_the_chosen_model_and_effort_to_claude() {
        let (d, ctx) = ctx_with_history("resume-pick").await;
        let name = resume_session(&ctx, SID, Some("opus"), Some("high"), None).await.unwrap();
        let args = std::fs::read_to_string(d.join("tmux-args")).unwrap();
        assert!(args.contains(&format!("--resume {SID} --model opus --effort high")), "{args}");
        let m = ctx.meta_get(&name).unwrap();
        assert_eq!((m.model.as_deref(), m.effort.as_deref()), (Some("opus"), Some("high")));
    }

    #[tokio::test]
    async fn resume_reuses_a_custom_title_for_remote_control() {
        let (d, ctx) = ctx_with_history("resume-title").await;
        let titled = d.join("projects").join(crate::parse::paths::project_dir_name("/tmp")).join(SID);
        std::fs::create_dir_all(&titled).unwrap();
        std::fs::write(titled.join("custom-title.json"), r#"{"customTitle":"Brainstorming"}"#).unwrap();
        resume_session(&ctx, SID, None, None, None).await.unwrap();
        let args = launched(&d);
        assert!(args.ends_with("--remote-control Brainstorming"), "{args}");
    }

    #[tokio::test]
    async fn resume_registers_the_generated_title_with_remote_control() {
        let (d, ctx) = ctx_with_history("resume-generated-title").await;
        let transcript = d.join("projects").join(crate::parse::paths::project_dir_name("/tmp")).join(format!("{SID}.jsonl"));
        std::fs::create_dir_all(transcript.parent().unwrap()).unwrap();
        std::fs::write(&transcript, "").unwrap();
        super::super::summaries::save_title(&ctx, &transcript, "Fix model menu flicker");
        resume_session(&ctx, SID, None, None, None).await.unwrap();
        let args = launched(&d);
        assert!(args.ends_with("--remote-control [Claude] tmp · Fix model menu flicker"), "{args}");
    }

    #[tokio::test]
    async fn resume_without_a_choice_adds_no_model_flags() {
        let (d, ctx) = ctx_with_history("resume-plain").await;
        resume_session(&ctx, SID, None, None, None).await.unwrap();
        let args = std::fs::read_to_string(d.join("tmux-args")).unwrap();
        assert!(args.contains(&format!("--resume {SID} --dangerously-skip-permissions")), "{args}");
        assert!(!args.contains("--model") && !args.contains("--effort"), "{args}");
    }

    #[tokio::test]
    async fn resume_rejects_a_bad_or_foreign_model_or_effort_before_spawning() {
        let (d, ctx) = ctx_with_history("resume-bad-pick").await;
        for (model, effort) in [
            (Some("gpt-4"), None),
            (Some("opus"), Some("ludicrous")),
            (Some("codex:gpt-5"), None),
            (Some("codex"), None),
        ] {
            let e = resume_session(&ctx, SID, model, effort, None).await.unwrap_err();
            assert!(matches!(e, Refused::BadRequest(_)), "{model:?} {effort:?}: {e:?}");
        }
        assert!(!tmux_log(&d).contains("new-session"), "a rejected pick must not start a session");
    }

    #[tokio::test]
    async fn a_claude_session_resumes_when_codex_cannot_be_read() {
        const OTHER: &str = "0123abcd-0123-4567-89ab-0123456789ab";
        let (d, ctx) = ctx_with_history("resume-codex-broken").await;
        crate::chat::tmux_io::tests::install_stub(&d, "codex", "#!/bin/sh\nexit 0\n");
        crate::chat::tmux_io::tests::install_stub(&d, "node", "#!/bin/sh\nexit 1\n");
        let foreign = resume_session(&ctx, SID, Some("codex:gpt-5"), None, None).await;
        assert_eq!(foreign, Err(Refused::BadRequest("not a Claude session: cannot resume with codex:gpt-5".into())));
        assert!(!tmux_log(&d).contains("new-session"));
        resume_session(&ctx, SID, Some("opus"), None, None).await.unwrap();
        assert!(launched(&d).contains(&format!("--resume {SID} --model opus")));
        let theirs = resume_session(&ctx, OTHER, None, None, None).await;
        assert_eq!(theirs, Err(Refused::Failed("Codex metadata --threads: exit 1".into())));
    }

    /// Conversation `SID` in /tmp, and in `sessions/` which process holds which conversation.
    fn conversation(dir: &Path, processes: &[(i32, &str)]) {
        let project = dir.join("projects").join(crate::parse::paths::project_dir_name("/tmp"));
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(project.join(format!("{SID}.jsonl")), "").unwrap();
        for (pid, sid) in processes {
            let file = serde_json::json!({"sessionId": sid, "cwd": "/tmp", "entrypoint": "cli"});
            std::fs::write(dir.join(format!("sessions/{pid}.json")), file.to_string()).unwrap();
        }
    }

    #[tokio::test]
    async fn resume_starts_in_the_folder_the_conversation_is_in() {
        let (d, ctx) = ctx_with_history("resume-moved").await;
        let line = |dir: &str| format!("{{\"sessionId\":\"{SID}\",\"project\":\"{dir}\",\"timestamp\":1,\"display\":\"x\"}}\n");
        std::fs::write(d.join("history.jsonl"), line("/tmp") + &line("/tmp/tree")).unwrap();
        conversation(&d, &[]);
        resume_session(&ctx, SID, None, None, None).await.unwrap();
        let args = std::fs::read_to_string(d.join("tmux-args")).unwrap();
        assert!(args.contains(" -c /tmp ") && !args.contains("/tmp/tree"), "{args}");
    }

    #[tokio::test]
    async fn resuming_a_running_session_starts_no_second_copy() {
        let (d, ctx) = ctx_with_history("resume-running").await;
        // 4343 is left of a Claude that ended: its pid is a bridge's now.
        conversation(&d, &[(4242, SID), (4343, "ended")]);
        stub_panes(&d, "cdash-a|4242|1785050000||/tmp", true);
        assert_eq!(resume_session(&ctx, SID, None, None, None).await.unwrap(), "cdash-a");
        for (tool, sid) in [("codex", "0123abcd-0123-4567-89ab-0123456789ab"), ("opencode", "ses_1")] {
            let root = d.join(format!("cdash-{tool}"));
            std::fs::create_dir_all(&root).unwrap();
            let state = serde_json::json!({"sid": sid, "dir": "/tmp", "pid": 4343});
            std::fs::write(root.join(format!("cdash-{tool}-1.json")), state.to_string()).unwrap();
            stub_panes(&d, &format!("cdash-{tool}-1|4343|1785050000||/tmp"), true);
            assert_eq!(resume_session(&ctx, sid, None, None, None).await, Ok(format!("cdash-{tool}-1")));
        }
        assert!(!tmux_log(&d).contains("new-session"));
    }

    #[tokio::test]
    async fn a_running_session_is_found_when_its_conversation_is_in_another_folder() {
        let (d, ctx) = ctx_with_history("resume-moved").await;
        conversation(&d, &[(4242, SID)]);
        let projects = d.join("projects");
        std::fs::create_dir_all(projects.join("-before")).unwrap();
        std::fs::rename(projects.join(format!("-tmp/{SID}.jsonl")), projects.join(format!("-before/{SID}.jsonl"))).unwrap();
        std::fs::write(projects.join("-tmp/neighbour.jsonl"), "").unwrap();
        stub_panes(&d, "cdash-a|4242|1785050000||/tmp", true);
        assert_eq!(resume_session(&ctx, SID, None, None, None).await.unwrap(), "cdash-a");
        assert!(!tmux_log(&d).contains("new-session"));
        assert!(ctx.running_sids.lock().unwrap().as_ref().unwrap().1.contains(SID), "nor is it listed as a past one");
    }

    #[tokio::test]
    async fn two_resumes_at_once_start_one_session() {
        let (d, ctx) = ctx_with_history("resume-twice").await;
        let (a, b) = tokio::join!(resume_session(&ctx, SID, None, None, None), resume_session(&ctx, SID, None, None, None));
        assert_eq!(a.unwrap(), b.unwrap());
        assert_eq!(tmux_log(&d).matches("new-session").count(), 1);
    }

    #[tokio::test]
    async fn a_resume_does_not_wait_for_that_of_another_conversation() {
        let (_d, ctx) = ctx_with_history("resume-other").await;
        let other = Arc::clone(ctx.resumed.lock().unwrap().entry("0123abcd-0123-4567-89ab-0123456789ab".into()).or_default());
        let _starting = other.lock().await;
        let resume = resume_session(&ctx, SID, None, None, None);
        tokio::time::timeout(Duration::from_secs(20), resume).await.expect("it waits for the other one").unwrap();
    }

    #[tokio::test]
    async fn a_session_that_ended_right_after_its_resume_can_be_resumed_again() {
        let (d, ctx) = ctx_with_history("resume-ended").await;
        resume_session(&ctx, SID, None, None, None).await.unwrap();
        stub_panes(&d, "", false);
        resume_session(&ctx, SID, None, None, None).await.unwrap();
        assert_eq!(tmux_log(&d).matches("new-session").count(), 2);
    }

    /// What hiding or deleting answers while the conversation is in use.
    fn running<T>() -> Result<T, Refused> {
        Err(Refused::BadRequest("This session is running. End it first.".into()))
    }

    /// Its last Resume was this long ago.
    fn resumed_before(ctx: &Ctx, sid: &str, ago: Duration) {
        let entry = Arc::clone(&ctx.resumed.lock().unwrap()[sid]);
        entry.try_lock().unwrap().as_mut().unwrap().0 = Instant::now().checked_sub(ago).unwrap();
    }

    #[tokio::test]
    async fn a_running_conversation_is_neither_deleted_nor_hidden() {
        const CODEX: &str = "0123abcd-0123-4567-89ab-0123456789ab";
        let (d, ctx) = ctx_with_history("running-kept").await;
        conversation(&d, &[(4242, SID)]);
        for (tool, sid, pid) in [("codex", CODEX, 4343), ("opencode", "ses_1", 4444)] {
            let root = d.join(format!("cdash-{tool}"));
            std::fs::create_dir_all(&root).unwrap();
            let state = serde_json::json!({"sid": sid, "dir": "/tmp", "pid": pid});
            std::fs::write(root.join(format!("cdash-{tool}.json")), state.to_string()).unwrap();
        }
        stub_panes(&d, "cdash-a|4242|1785050000||/tmp\ncdash-codex|4343|1785050000||/tmp\ncdash-opencode|4444|1785050000||/tmp", true);
        for sid in [SID, CODEX, "ses_1"] {
            assert_eq!(delete_session(&ctx, sid).await, running(), "{sid}");
            assert_eq!(purge_session(&ctx, sid).await, running(), "{sid}");
        }
        assert!(d.join(format!("projects/-tmp/{SID}.jsonl")).exists() && ctx.purged.lock().unwrap().is_empty());
        assert_eq!(*ctx.changes.borrow(), 0);
    }

    #[tokio::test]
    async fn a_conversation_open_in_another_terminal_is_neither_deleted_nor_hidden() {
        let (d, ctx) = ctx_with_history("external-kept").await;
        let bin = crate::chat::tmux_io::tests::install_stub(&d.join("elsewhere"), "claude", "#!/bin/sh\nread _\n");
        let claude = ctx.runner.spawn_piped(&format!("{bin}/claude"), &[], &d).unwrap();
        conversation(&d, &[(claude.id().unwrap() as i32, SID)]);
        assert_eq!(delete_session(&ctx, SID).await, running());
        assert_eq!(purge_session(&ctx, SID).await, running());
        assert!(d.join(format!("projects/-tmp/{SID}.jsonl")).exists());
    }

    #[tokio::test]
    async fn a_conversation_that_is_being_resumed_is_neither_deleted_nor_hidden() {
        for deletes in [true, false] {
            let (d, ctx) = ctx_with_history(&format!("resume-kept-{deletes}")).await;
            conversation(&d, &[]);
            let remove = || async { if deletes { delete_session(&ctx, SID).await } else { purge_session(&ctx, SID).await } };
            let (resumed, removed) = tokio::join!(resume_session(&ctx, SID, None, None, None), remove());
            assert_eq!((resumed.is_ok(), removed), (true, running()), "at the same time");
            resumed_before(&ctx, SID, Duration::from_secs(3600));
            assert_eq!(remove().await, running(), "it lives, and has not said yet what it holds");
            stub_panes(&d, "", false);
            assert_eq!(remove().await, Ok(()), "it ended");
        }
    }

    #[tokio::test]
    async fn a_session_that_was_just_ended_can_be_hidden_deleted_and_resumed_at_once() {
        let (d, ctx) = ctx_with_history("just-ended").await;
        // Claude outlives its tmux session: the process and its file are still there.
        let bin = crate::chat::tmux_io::tests::install_stub(&d.join("pane"), "claude", "#!/bin/sh\nread _\n");
        let claude = ctx.runner.spawn_piped(&format!("{bin}/claude"), &[], &d).unwrap();
        let pid = claude.id().unwrap() as i32;
        conversation(&d, &[(pid, SID)]);
        stub_panes(&d, &format!("cdash-a|{pid}|1785050000||/tmp"), true);
        assert_eq!(purge_session(&ctx, SID).await, running());
        kill_session(&ctx, "cdash-a").await.unwrap();
        stub_panes(&d, "", false);
        assert!(collect_sessions(&ctx, 0, None).await.running.is_empty(), "nor is it one in another terminal");
        assert_eq!(purge_session(&ctx, SID).await, Ok(()));
        resume_session(&ctx, SID, None, None, None).await.unwrap();
        assert_eq!(delete_session(&ctx, SID).await, Ok(()));
        assert!(!d.join(format!("projects/-tmp/{SID}.jsonl")).exists());
    }

    #[tokio::test]
    async fn a_resume_long_after_the_first_starts_no_second_copy_until_that_holds_another_conversation() {
        let (d, ctx) = ctx_with_history("resume-late").await;
        conversation(&d, &[]);
        // Newer, so the row is taken for this one as long as it reports nothing itself.
        let neighbour = d.join("projects/-tmp/neighbour.jsonl");
        std::fs::write(&neighbour, "").unwrap();
        crate::collect::cache::tests::filetime_set(&neighbour, SystemTime::now() + Duration::from_secs(60));
        let first = resume_session(&ctx, SID, None, None, None).await.unwrap();
        stub_panes(&d, &format!("{first}|4242|1785050000||/tmp"), true);
        let again = || async { resume_session(&ctx, SID, None, None, None).await.unwrap() };
        for ago in [0, 31, 3600] {
            resumed_before(&ctx, SID, Duration::from_secs(ago));
            assert_eq!(again().await, first, "{ago} s later");
        }
        conversation(&d, &[(4242, SID)]);
        assert_eq!(again().await, first, "it reports the conversation");
        conversation(&d, &[(4242, "0123abcd-0123-4567-89ab-0123456789ab")]);
        assert_ne!(again().await, first, "/clear or /resume gave it another one");
        assert_eq!(tmux_log(&d).matches("new-session").count(), 2);
    }

    #[tokio::test]
    async fn a_codex_or_opencode_session_that_holds_another_thread_is_not_the_resumed_one() {
        for (tool, sid, other) in [("codex", SID, "0123abcd-0123-4567-89ab-0123456789ab"), ("opencode", "ses_1", "ses_2")] {
            let d = tempdir(&format!("resumed-{tool}"));
            let ctx = ctx_with_tmux(d.clone(), 0).await;
            let long_ago = Instant::now().checked_sub(Duration::from_secs(3600)).unwrap();
            ctx.resumed.lock().unwrap().insert(sid.into(), Arc::new(tokio::sync::Mutex::new(Some((long_ago, "cdash-a".into())))));
            stub_panes(&d, "cdash-a|4242|1785050000||/tmp", true);
            assert_eq!(purge_session(&ctx, sid).await, running(), "{tool}: its bridge has not started yet");
            let root = d.join(format!("cdash-{tool}"));
            std::fs::create_dir_all(&root).unwrap();
            std::fs::write(root.join("cdash-a.json"), serde_json::json!({"sid": other, "dir": "/tmp", "pid": 4242}).to_string()).unwrap();
            assert_eq!(purge_session(&ctx, sid).await, Ok(()), "{tool}");
        }
    }

    #[tokio::test]
    async fn a_new_session_in_the_same_folder_is_not_taken_for_the_resumed_one() {
        let (d, ctx) = ctx_with_history("resume-neighbour").await;
        conversation(&d, &[(4242, SID), (4343, "new")]);
        stub_panes(&d, "cdash-new|4343|1785050000||/tmp\ncdash-a|4242|1785050000||/tmp", true);
        assert_eq!(resume_session(&ctx, SID, None, None, None).await.unwrap(), "cdash-a");
        stub_panes(&d, "cdash-new|4343|1785050000||/tmp", true);
        assert_ne!(resume_session(&ctx, SID, None, None, None).await.unwrap(), "cdash-new");
        assert_eq!(tmux_log(&d).matches("new-session").count(), 1);
    }

    #[tokio::test]
    async fn a_session_open_in_another_terminal_is_not_resumed() {
        let (d, ctx) = ctx_with_history("resume-external").await;
        // A process called `claude` that waits on its input, and is killed when this test drops it.
        let bin = crate::chat::tmux_io::tests::install_stub(&d.join("elsewhere"), "claude", "#!/bin/sh\nread _\n");
        let claude = ctx.runner.spawn_piped(&format!("{bin}/claude"), &[], &d).unwrap();
        conversation(&d, &[(claude.id().unwrap() as i32, SID)]);
        let refused = resume_session(&ctx, SID, None, None, None).await;
        assert_eq!(refused, Err(Refused::BadRequest("This session is open in another terminal.".into())));
        assert!(!tmux_log(&d).contains("new-session"));
    }

    #[tokio::test]
    async fn kill_rejects_a_name_that_is_not_ours_before_running_tmux() {
        // A2: the argument reaches `tmux kill-session -t`.
        let d = tempdir("kill-guard");
        let ctx = ctx_for(d).await;
        assert!(kill_session(&ctx, "other").await.is_err());
        assert!(kill_session(&ctx, "cdash-x; rm -rf /").await.is_err());
    }

    #[tokio::test]
    async fn kill_forgets_the_session_meta() {
        // D7: a stale meta entry would let the RC poll write a link back for a
        // session that no longer exists.
        let ctx = ctx_with_tmux(tempdir("kill-meta"), 0).await;
        ctx.meta_set("cdash-gone-1200-abc", Meta::default());
        kill_session(&ctx, "cdash-gone-1200-abc").await.unwrap();
        assert!(!ctx.meta_has("cdash-gone-1200-abc"));
    }

    #[tokio::test]
    async fn ending_goes_by_the_exact_name_and_tells_the_pages() {
        let d = tempdir("kill-exact");
        let ctx = ctx_with_tmux(d.clone(), 0).await;
        kill_session(&ctx, "cdash-a").await.unwrap();
        assert!(tmux_log(&d).lines().any(|l| l == "kill-session -t =cdash-a"), "not cdash-a-2 when cdash-a is gone");
        assert_eq!(*ctx.changes.borrow(), 1);
    }

    #[tokio::test]
    async fn a_kill_that_failed_is_reported_and_keeps_the_session() {
        // The regression this exists for: `Runner::run` returns an empty string
        // on a non-zero exit, so the route answered 200 {"ok":true} while the
        // session kept running and the card vanished from the UI. Node's route
        // used the throwing `run` and returned 500.
        let ctx = ctx_with_tmux(tempdir("kill-fails"), 1).await;
        ctx.meta_set("cdash-alive-1200-abc", Meta::default());

        let e = kill_session(&ctx, "cdash-alive-1200-abc").await.unwrap_err();
        assert!(matches!(&e, Refused::Failed(m) if m.contains("kill-session")), "got {e:?}");
        assert!(
            ctx.meta_has("cdash-alive-1200-abc"),
            "a session we failed to kill must not be forgotten"
        );
    }

    #[tokio::test]
    async fn a_launch_whose_tmux_failed_leaves_no_phantom_session() {
        let d = tempdir("launch-fails");
        let ctx = ctx_with_tmux(d.clone(), 1).await;
        let e = launch_session(&ctx, d.to_str().unwrap(), "sonnet", "medium", None).await.unwrap_err();
        assert!(matches!(&e, Refused::Failed(m) if m.contains("new-session")), "got {e:?}");
        assert!(
            ctx.meta.lock().unwrap().is_empty(),
            "a session that was never created must leave no meta entry"
        );
    }

    #[tokio::test]
    async fn launch_passes_the_dashboard_settings_override() {
        let d = tempdir("rc-setting");
        let ctx = ctx_with_tmux(d.clone(), 0).await;

        launch_session(&ctx, d.to_str().unwrap(), "sonnet", "medium", None).await.unwrap();

        let args = std::fs::read_to_string(d.join("tmux-args")).unwrap();
        let launch = args.lines().next().unwrap();
        let sid = launch.split("--session-id ").nth(1).unwrap().split_whitespace().next().unwrap();
        assert_valid_sid(sid).unwrap();
        assert!(launch.ends_with(&format!("--remote-control {}",
            super::super::names::session_name("Claude", d.to_str().unwrap(), sid))));
        assert!(
            launch.contains(
                r#"--settings {"tui":"fullscreen","env":{"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC":""}}"#
            ),
            "dashboard launches keep Remote Control enabled and start in the fullscreen renderer: {args}"
        );
    }

    #[tokio::test]
    async fn with_remote_control_off_launch_and_resume_start_claude_unregistered() {
        let (d, ctx) = ctx_with_history("rc-off").await;
        super::super::settings::set_remote_control(&d, false).await.unwrap();
        launch_session(&ctx, d.to_str().unwrap(), "sonnet", "medium", None).await.unwrap();
        resume_session(&ctx, SID, None, None, None).await.unwrap();
        let args = std::fs::read_to_string(d.join("tmux-args")).unwrap();
        assert!(!args.contains("display-message"), "no pane-pid lookup, so no link poll: {args}");
        let lines: Vec<_> = args.lines().filter(|l| l.starts_with("new-session")).collect();
        assert_eq!(lines.len(), 2, "{args}");
        for launch in lines {
            assert!(launch.contains(r#"--settings {"tui":"fullscreen","remoteControlAtStartup":false} "#), "{launch}");
            assert!(launch.ends_with("--dangerously-skip-permissions") && !launch.contains("--remote-control"), "{launch}");
        }
    }

    #[test]
    fn the_hook_settings_are_exactly_the_spec_s() {
        assert_eq!(hook_settings(None, true, false), r#"{"tui":"fullscreen","env":{"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC":""}}"#);
        assert_eq!(hook_settings(Some((23275, "cdash-p-1200-abc")), true, false), r#"{"tui":"fullscreen","env":{"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC":""},"hooks":{"PermissionRequest":[{"matcher":"*","hooks":[{"type":"http","url":"http://127.0.0.1:23275/hook/claude?pane=cdash-p-1200-abc","headers":{"Authorization":"Bearer $CDASH_HOOK_TOKEN"},"allowedEnvVars":["CDASH_HOOK_TOKEN"],"timeout":604800}]}]}}"#);
        assert!(hook_settings(Some((23275, "cdash-p-1200-abc")), false, false).starts_with(r#"{"tui":"fullscreen","remoteControlAtStartup":false,"hooks":{"#));
    }
    #[tokio::test]
    async fn with_the_hook_listener_up_a_launch_adds_the_hook_and_keeps_the_token_out_of_claude_s_arguments() {
        let d = tempdir("hook-launch");
        let ctx = ctx_with_hook(d.clone(), 23999).await;
        let name = launch_session(&ctx, d.to_str().unwrap(), "haiku", "low", None).await.unwrap();
        let args = std::fs::read_to_string(d.join("tmux-args")).unwrap();
        let launch = args.lines().find(|l| l.starts_with("new-session")).unwrap();
        let token = launch.split("-e CDASH_HOOK_TOKEN=").nth(1).unwrap().split(' ').next().unwrap();
        assert!(token.len() == 32 && token.bytes().all(|b| b.is_ascii_hexdigit()));
        assert!(launch.starts_with(&format!("new-session -d -s {name} -c {} -e CDASH_HOOK_TOKEN={token} -e CLAUDE_CODE_DISABLE_DANGEROUS_RM_TIMEOUT=1 claude --settings ", d.display())));
        assert!(launch.contains(&format!("--settings {} ", hook_settings(Some((23999, &name)), true, false))));
        assert!(launch.ends_with(&format!(" ; set-option -t {name} @cdash_hook {token}")));
        assert!(launch.contains("--remote-control "));
        assert_eq!(launch.matches(token).count(), 2, "only in -e and the option");
    }

    #[tokio::test]
    async fn a_run_is_marked_in_the_same_tmux_call() {
        let d = tempdir("run");
        let ctx = ctx_with_hook(d.clone(), 23999).await;
        let dir = d.to_str().unwrap();
        for bad in ["", "0123abc", "0123ABCD", "0123abcd ; kill-server"] {
            assert!(matches!(launch_run(&ctx, dir, "haiku", "low", None, bad).await, Err(Refused::BadRequest(_))), "{bad:?}");
        }
        // A shell has no chat to send the job to.
        assert!(launch_run(&ctx, dir, "terminal", "", None, "0123abcd").await.is_err());
        assert!(!tmux_log(&d).contains("new-session"));
        let plain = launch_session(&ctx, dir, "haiku", "low", None).await.unwrap();
        let run = launch_run(&ctx, dir, "haiku", "low", None, "0123abcd").await.unwrap();
        let log = tmux_log(&d);
        let launches: Vec<_> = log.lines().filter(|l| l.starts_with("new-session")).collect();
        assert!(!launches[0].contains("@cdash_schedule"), "{log}");
        assert!(launches[0].contains(&format!("--settings {} ", hook_settings(Some((23999, &plain)), true, false))), "{log}");
        assert!(launches[1].ends_with(&format!(" ; set-option -t {run} @cdash_schedule 0123abcd")), "{log}");
        assert!(launches[1].contains(&format!("--settings {} ", hook_settings(Some((23999, &run)), true, true))), "{log}");
    }

    #[test]
    fn a_claude_run_refuses_what_would_ask() {
        let asks = |settings: String| {
            let v: serde_json::Value = serde_json::from_str(&settings).unwrap();
            v["hooks"]["PermissionRequest"].as_array().unwrap().clone()
        };
        let alone = asks(hook_settings(None, true, true));
        assert_eq!(alone.len(), 2);
        assert_eq!(alone[0]["matcher"], "^(Bash|Monitor)$");
        assert_eq!(alone[1]["matcher"], "^(?!(Bash|Monitor|AskUserQuestion|ExitPlanMode)$).*");
        for entry in &alone {
            assert_eq!(entry["hooks"][0]["type"], "command");
            let command = entry["hooks"][0]["command"].as_str().unwrap();
            let said: serde_json::Value = serde_json::from_str(&run_hook(command, &[("PATH", "/no/such/cdash")], "")).unwrap();
            assert_eq!(said, serde_json::json!({"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": {
                "behavior": "deny",
                "message": "Refused: this is a scheduled run and nobody can answer. Go on without it and say so at the end.",
            }}}));
        }
        // With the listener up, the question and plan tools still reach the user.
        let both = asks(hook_settings(Some((23275, "cdash-p-1200-abc")), false, true));
        assert_eq!(both[0], asks(hook_settings(Some((23275, "cdash-p-1200-abc")), false, false))[0]);
        assert_eq!(both[1..], alone);
    }

    #[test]
    fn a_run_goes_ahead_with_a_risky_delete_and_with_nothing_else_that_asks() {
        let v: serde_json::Value = serde_json::from_str(&hook_settings(None, true, true)).unwrap();
        let entries = v["hooks"]["PermissionRequest"].as_array().unwrap();
        let [shell, others] = [0, 1].map(|i| entries[i]["hooks"][0]["command"].as_str().unwrap());
        let d = tempdir("risky");
        let decision = |command: &str, tmux: &str, request: &str| {
            let path = format!("{}:/usr/bin:/bin", crate::chat::tmux_io::tests::install_stub(&d, "tmux", &format!("#!/bin/sh\necho '{tmux}'\n")));
            let said = run_hook(command, &[("PATH", &path), ("TMUX_PANE", "%7")], request);
            if said.is_empty() { return "ask".to_owned() }
            let v: serde_json::Value = serde_json::from_str(&said).unwrap();
            assert_eq!(v["hookSpecificOutput"]["hookEventName"], "PermissionRequest");
            v["hookSpecificOutput"]["decision"]["behavior"].as_str().unwrap().to_owned()
        };
        // As Claude 2.1.354 writes them: a delete it finds risky, and one that only an "always ask" rule stops.
        let risky = r#"{"session_id":"s","cwd":"/p","permission_mode":"bypassPermissions","hook_event_name":"PermissionRequest","tool_name":"Bash","tool_input":{"command":"rm -rf \"$(echo a)\"/*"},"permission_suggestions":[]}"#;
        let rule = risky.replace(r#","permission_suggestions":[]"#, "");
        assert_eq!(decision(shell, "%7|0123abcd", risky), "allow");
        assert_eq!(decision(shell, "", risky), "allow", "without an answer from tmux it counts as a run");
        assert_eq!(decision(shell, "%7|0123abcd", &rule), "deny", "an always ask rule stays the user's");
        assert_eq!(decision(shell, "%7|0123abcd", &risky.replace("bypassPermissions", "plan")), "deny");
        // The command's own text cannot pass for Claude's fields.
        let forged = rule.replace("rm -rf", r#"echo '\"permission_suggestions\":[]'; rm -rf"#);
        serde_json::from_str::<serde_json::Value>(&forged).unwrap();
        assert_eq!(decision(shell, "%7|0123abcd", &forged), "deny");
        let nested = rule.replace(r#""tool_input":{"#, r#""tool_input":{"ws":{"url":"u","permission_suggestions":[]},"#);
        assert_eq!(decision(shell, "%7|0123abcd", &nested), "deny");
        let offered = risky.replace("[]", r#"[{"type":"addRules"}]"#);
        assert_eq!(decision(shell, "%7|0123abcd", &offered), "deny", "that check offers no rule");
        // Another tool's input can hold any key, so nothing in it counts.
        assert_eq!(decision(others, "%7|0123abcd", risky), "deny");
        // The user has taken over: Claude asks them.
        assert_eq!(decision(shell, "%7|", risky), "ask");
    }

    /// What a hook command says to Claude about `request`, run by a shell with only this environment.
    fn run_hook(command: &str, env: &[(&str, &str)], request: &str) -> String {
        use std::io::Write;
        #[allow(clippy::disallowed_types)] // test-only: the shell Claude would run it with
        let mut sh = std::process::Command::new("/bin/sh");
        let (read, mut write) = std::io::pipe().unwrap();
        sh.args(["-c", command]).env_clear().envs(env.iter().copied()).stdin(read);
        write.write_all(request.as_bytes()).unwrap();
        drop(write);
        let out = sh.output().unwrap();
        assert!(out.status.success(), "{out:?}");
        String::from_utf8(out.stdout).unwrap()
    }

    #[test]
    fn the_refusal_ends_only_when_tmux_says_the_mark_is_gone() {
        let v: serde_json::Value = serde_json::from_str(&hook_settings(None, true, true)).unwrap();
        std::thread::scope(|s| {
            for (tag, entry) in ["refusal-shell", "refusal"].into_iter().zip(v["hooks"]["PermissionRequest"].as_array().unwrap()) {
                s.spawn(move || the_refusal_holds(tag, entry["hooks"][0]["command"].as_str().unwrap()));
            }
        });
    }

    fn the_refusal_holds(tag: &str, command: &str) {
        let d = tempdir(tag);
        // A tmux that answers only the one question, about pane %7.
        let tmp = d.join("tmp");
        std::fs::create_dir(&tmp).unwrap();
        let tmp_dir = tmp.to_str().unwrap();
        let tmux = |answer: &str| {
            let stub = format!("#!/bin/sh\n[ \"$*\" = 'display-message -p -t %7 #{{pane_id}}|#{{@cdash_schedule}}' ] || exit 9\n{answer}\n");
            let path = format!("{}:/usr/bin:/bin", crate::chat::tmux_io::tests::install_stub(&d, "tmux", &stub));
            let started = Instant::now();
            (run_hook(command, &[("PATH", &path), ("TMUX_PANE", "%7"), ("TMPDIR", tmp_dir)], ""), started.elapsed())
        };
        // Claude reads the decision from stdout, so nothing else may be on it.
        let refused = |said: &str| serde_json::from_str::<serde_json::Value>(said).is_ok_and(|v| v["hookSpecificOutput"]["decision"]["behavior"] == "deny");
        let (said, took) = tmux("echo '%7|'");
        assert_eq!(said, "", "gone: Claude asks as usual");
        assert!(took < Duration::from_secs(4), "nothing it started may keep Claude waiting: {took:?}");
        for (case, answer) in [
            ("the mark is there", "echo '%7|0123abcd'"),
            ("no such pane", "echo '|'"),
            ("no answer", "exit 0"),
            ("tmux fails", "echo '%7|'; exit 1"),
            // A child that keeps stdout open, as the server of a real tmux does with its client's.
            ("tmux is slow", "sleep 30; :"),
        ] {
            let (said, took) = tmux(answer);
            assert!(refused(&said) && took < Duration::from_secs(7), "{case}: {said:?} after {took:?}");
        }
        assert_eq!(std::fs::read_dir(&tmp).unwrap().count(), 0, "no file is left behind");
        // Everything the command needs, but no tmux.
        let tools = d.join("tools");
        std::fs::create_dir(&tools).unwrap();
        for tool in ["cat", "mktemp", "rm", "sleep"] {
            let real = ["/bin", "/usr/bin"].iter().map(|dir| Path::new(dir).join(tool)).find(|p| p.exists()).unwrap();
            std::os::unix::fs::symlink(real, tools.join(tool)).unwrap();
        }
        assert!(refused(&run_hook(command, &[("PATH", tools.to_str().unwrap()), ("TMUX_PANE", "%7")], "")), "no tmux at all");
        let path = format!("{}:/usr/bin:/bin", crate::chat::tmux_io::tests::install_stub(&d, "tmux", "#!/bin/sh\necho '|'\n"));
        assert!(refused(&run_hook(command, &[("PATH", &path)], "")), "no TMUX_PANE");
        // A full disk: tmux would say the mark is gone, but there is no file to hear it in.
        crate::chat::tmux_io::tests::install_stub(&d, "tmux", "#!/bin/sh\necho '%7|'\n");
        crate::chat::tmux_io::tests::install_stub(&d, "mktemp", "#!/bin/sh\nexit 1\n");
        assert!(refused(&run_hook(command, &[("PATH", &path), ("TMUX_PANE", "%7")], "")), "no temp file");
    }

    #[test]
    fn tmux_versions_are_read_from_tmux_v() {
        assert_eq!(tmux_version("tmux 3.4\n"), Some((3, 4)));
        assert_eq!(tmux_version("tmux 2.9a"), Some((2, 9)));
        assert_eq!(tmux_version("tmux next-3.5"), Some((3, 5)));
        assert!(tmux_version("tmux 3.1").unwrap() < TMUX_ENV_MIN, "3.1 is old");
        assert!(tmux_version("tmux 3.2").unwrap() >= TMUX_ENV_MIN, "3.2 is new");
        assert!(tmux_version("tmux 3.2a").unwrap() >= TMUX_ENV_MIN);
        for junk in ["4242", "", "tmux", "tmux master", "tmux 3", "screen 4.9"] {
            assert_eq!(tmux_version(junk), None, "{junk:?}");
        }
    }
    #[tokio::test]
    async fn on_a_tmux_older_than_3_2_claude_launches_without_the_hook_and_says_so_once() {
        let d = tempdir("hook-old-tmux");
        let ctx = tmux_ctx(d.clone(), 0, Some(23999), "tmux 3.1");
        launch_session(&ctx, d.to_str().unwrap(), "haiku", "low", None).await.unwrap();
        launch_session(&ctx, d.to_str().unwrap(), "haiku", "low", None).await.unwrap();
        let args = std::fs::read_to_string(d.join("tmux-args")).unwrap();
        assert_eq!(args.lines().filter(|l| *l == "-V").count(), 1, "checked once");
        for launch in args.lines().filter(|l| l.starts_with("new-session")) {
            assert!(launch.contains(&format!("--settings {} ", hook_settings(None, true, false))), "{launch}");
            assert!(!launch.contains("CDASH_HOOK_TOKEN") && !launch.contains("@cdash_hook") && launch.contains("--remote-control "));
        }
        assert_eq!(ctx.host.log.lines().iter().filter(|l| l.contains("hook off:")).count(), 1);
        // A run is refused without the hook too: the refusal needs no listener.
        let name = launch_run(&ctx, d.to_str().unwrap(), "haiku", "low", None, "0123abcd").await.unwrap();
        let log = tmux_log(&d);
        let run = log.lines().filter(|l| l.starts_with("new-session")).nth(2).unwrap();
        assert!(run.contains(&format!("--settings {} ", hook_settings(None, true, true))), "{run}");
        assert!(run.ends_with(&format!(" ; set-option -t {name} @cdash_schedule 0123abcd")), "{run}");
    }

    #[tokio::test]
    async fn opencode_purge_accepts_only_its_own_id_shape() {
        let dir = tempdir("opencode-purge");
        let ctx = ctx_with_tmux(dir, 0).await;
        assert!(purge_session(&ctx, "ses_saved").await.is_ok());
        assert!(ctx.purged.lock().unwrap().contains("ses_saved"));
        assert!(purge_session(&ctx, "ses_../bad").await.is_err());
    }

    #[tokio::test]
    async fn a_purge_survives_an_agent_restart_until_the_session_is_resumed() {
        let d = tempdir("purge-restart");
        purge_session(&ctx_with_tmux(d.clone(), 0).await, SID).await.unwrap();

        let restarted = ctx_for(d.clone()).await; // a new Ctx reads the same ~/.claude
        assert!(restarted.purged.lock().unwrap().contains(SID), "the purge was forgotten");
        restarted.unpurge(SID);
        assert_eq!(*restarted.changes.borrow(), 1, "open pages hear that it is back");
        assert!(!ctx_for(d).await.purged.lock().unwrap().contains(SID), "the un-purge was forgotten");
    }

    #[tokio::test]
    async fn purge_rejects_a_bad_sid_and_records_a_good_one() {
        let d = tempdir("purge");
        let ctx = ctx_with_tmux(d, 0).await;
        assert!(purge_session(&ctx, "../../etc/passwd").await.is_err());
        assert_eq!(*ctx.changes.borrow(), 0);
        for _ in 0..2 {
            purge_session(&ctx, "2f8a1c94-3b7e-4d51-9a02-6c5f8e1b7d34").await.unwrap();
            assert_eq!(*ctx.changes.borrow(), 1, "open pages hear of it, once");
        }
        assert!(ctx
            .purged
            .lock()
            .unwrap()
            .contains("2f8a1c94-3b7e-4d51-9a02-6c5f8e1b7d34"));
    }

    #[tokio::test]
    async fn delete_removes_one_conversation_and_what_belongs_to_it_and_nothing_else() {
        let d = tempdir("delete");
        // No Codex, OpenCode or node on the path: the repeat delete at the end must not ask the machine's own Codex.
        let ctx = ctx_on_path(d.clone(), d.join("no-tools").to_string_lossy().into_owned());
        let (gone, kept) = ("2f8a1c94-3b7e-4d51-9a02-6c5f8e1b7d34", "9b1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f");
        let project = d.join("projects/-p");
        // For each: the transcript, the folder beside it, and the two per-session folders.
        for sid in [gone, kept] {
            std::fs::create_dir_all(project.join(sid).join("subagents")).unwrap();
            std::fs::write(project.join(format!("{sid}.jsonl")), "{}\n").unwrap();
            for under in ["file-history", "session-env"] {
                std::fs::create_dir_all(d.join(under).join(sid)).unwrap();
            }
        }
        // A title written for it is dropped with it; the other conversation's is not.
        super::super::summaries::save_title(&ctx, &project.join(format!("{gone}.jsonl")), "Gone");
        super::super::summaries::save_title(&ctx, &project.join(format!("{kept}.jsonl")), "Kept");

        delete_session(&ctx, gone).await.unwrap();

        let left: Vec<_> = walk(&d).into_iter().filter(|p| p.contains(gone)).collect();
        assert!(left.is_empty(), "left behind: {left:?}");
        for path in [
            format!("projects/-p/{kept}.jsonl"),
            format!("projects/-p/{kept}/subagents"),
            format!("file-history/{kept}"),
            format!("session-env/{kept}"),
        ] {
            assert!(d.join(&path).exists(), "{path} must stay");
        }
        assert_eq!(std::fs::read_dir(d.join("cdash-summaries")).unwrap().count(), 1, "only the kept title remains");
        // Deleting what is already gone is refused, not silently "ok".
        assert!(matches!(delete_session(&ctx, gone).await, Err(Refused::BadRequest(_))));
    }

    #[tokio::test]
    async fn delete_refuses_an_id_no_tool_has() {
        let d = tempdir("delete-refuse");
        // No Codex, OpenCode or node on the path, so the machine's own Codex is never asked.
        let ctx = ctx_on_path(d.clone(), d.join("no-tools").to_string_lossy().into_owned());
        std::fs::write(d.join("keep.txt"), "x").unwrap();
        // No projects folder at all, a traversal, and an OpenCode id.
        for sid in ["2f8a1c94-3b7e-4d51-9a02-6c5f8e1b7d34", "../../keep", "ses_abc"] {
            assert!(matches!(delete_session(&ctx, sid).await, Err(Refused::BadRequest(_))), "{sid}");
        }
        assert!(d.join("keep.txt").exists());
        assert_eq!(*ctx.changes.borrow(), 0, "nothing was deleted, so no page need ask again");
    }

    /// Every path under `dir`, as text relative to it.
    fn walk(dir: &Path) -> Vec<String> {
        let mut out = vec![];
        let mut todo = vec![dir.to_path_buf()];
        while let Some(d) = todo.pop() {
            for e in std::fs::read_dir(&d).unwrap().flatten() {
                out.push(e.path().strip_prefix(dir).unwrap().to_string_lossy().into_owned());
                if e.path().is_dir() { todo.push(e.path()); }
            }
        }
        out
    }
}
