//! A message sent the moment a brand-new session is ready begins a turn, in the real tools. By hand, with
//! the logins of this computer, on a tmux server of its own:
//! `env -u TMUX TMUX_TMPDIR=$(mktemp -d) cargo test -p cdash-agent --test first_message_live -- --ignored --nocapture`

use cdash_agent::chat::hub_for;
use cdash_agent::collect::{ctx::Ctx, opencode, spawn::launch_session};
use cdash_agent::host::{cmd::Runner, init, init::Host};
use cdash_agent::http::serve::claude_dir_from_env;
use cdash_agent::schedule::start::first_message;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Once};
use std::time::{Duration, Instant};

/// Refuses any tmux server but a new one: the folder for its socket must be given and empty.
fn private_tmux() {
    static CHECKED: Once = Once::new();
    CHECKED.call_once(|| {
        assert!(std::env::var_os("TMUX").is_none(), "run with `env -u TMUX`");
        let dir = std::env::var("TMUX_TMPDIR").expect("run with a private TMUX_TMPDIR");
        assert!(std::fs::read_dir(&dir).unwrap().next().is_none(), "{dir} is not a new folder");
    });
}

/// Ends the one session the test started, also when it fails.
struct Session(String);
impl Drop for Session {
    fn drop(&mut self) {
        #[allow(clippy::disallowed_types)] // test-only: the private tmux server, outside any Runner
        let _ = std::process::Command::new("tmux").args(["kill-session", "-t", &format!("={}", self.0)]).status();
    }
}

/// A new empty folder, gone when the test ends.
struct Folder(PathBuf);
impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn new_folder(tag: &str) -> Folder {
    let dir = std::env::temp_dir().join(format!("cdash-first-{tag}-{}", std::process::id()));
    std::fs::create_dir(&dir).unwrap();
    Folder(dir)
}

async fn real_ctx() -> Arc<Ctx> {
    private_tmux();
    Arc::new(Ctx::new(init::init().await, claude_dir_from_env(), None))
}

async fn pong(ctx: &Arc<Ctx>, dir: &Path, model: &str) {
    let started = Instant::now();
    let session = Session(launch_session(ctx, dir.to_str().unwrap(), model, "low", None).await.unwrap());
    let launched = started.elapsed();
    let sent = first_message(ctx, &session.0, "Reply with the single word pong.").await.unwrap();
    let began = started.elapsed();
    let hub = hub_for(ctx, &session.0).await.unwrap();
    let ended = async {
        loop {
            match hub.now() {
                Some(now) if !now.busy && now.turn.ended.is_some_and(|t| t >= sent as f64) => return now.turn,
                _ => tokio::time::sleep(Duration::from_millis(100)).await,
            }
        }
    };
    let turn = tokio::time::timeout(Duration::from_secs(120), ended).await.expect("the turn ends");
    println!("{model}: launched {launched:.1?}, turn began {began:.1?}, ended {:.1?}, {}", started.elapsed(), session.0);
    assert_eq!(turn.error, None);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "starts a real session"]
async fn claude_takes_its_first_message() {
    let ctx = real_ctx().await;
    pong(&ctx, &new_folder("claude").0, "haiku").await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "starts a real session"]
async fn codex_takes_its_first_message() {
    private_tmux();
    let dir = new_folder("codex");
    // The bridge runs the agent's own executable as its proxy, which here would be this test: `node` corrects that.
    let bin = new_folder("codex-bin");
    let node = format!("#!/bin/sh\nPATH=${{PATH#*:}} CDASH_CODEX_AGENT='{}' exec node \"$@\"\n", env!("CARGO_BIN_EXE_cdash-agent"));
    std::fs::write(bin.0.join("node"), node).unwrap();
    std::fs::set_permissions(bin.0.join("node"), std::fs::Permissions::from_mode(0o755)).unwrap();
    let host = init::init().await;
    let path = format!("{}:{}", bin.0.display(), host.path);
    let host = Host { runner: Runner::new(path.clone(), Arc::clone(&host.log)), path, ..host };
    pong(&Arc::new(Ctx::new(host, claude_dir_from_env(), None)), &dir.0, "codex").await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "starts a real session"]
async fn opencode_takes_its_first_message() {
    let ctx = real_ctx().await;
    let dir = new_folder("opencode");
    let model = opencode::models(&ctx, dir.0.to_str().unwrap()).await.unwrap().swap_remove(0).value;
    pong(&ctx, &dir.0, &model).await;
}
