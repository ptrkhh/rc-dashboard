//! Claude's permission hook. Questions, plan approvals and permission prompts
//! are held as chat cards until chat answers them. With "Auto-allow risky
//! deletes" on, the shell prompts bypass mode still shows are allowed at once,
//! unless the user's own settings stop commands too.
//! Served on its own loopback listener; see `serve::serve`.

use super::{asks::{INPUT_MAX, TOOLS}, tmux_io};
use crate::collect::ctx::Ctx;
use crate::collect::fsio::read_if;
use crate::collect::lookup::session_file_for;
use crate::collect::validate::assert_kill_name;
use axum::body::Bytes;
use axum::extract::{ConnectInfo, DefaultBodyLimit, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};
use subtle::ConstantTimeEq;

/// Largest hook request body; axum answers 413 above it.
pub const BODY_MAX: usize = 1 << 20;
/// How long after a request arrives the status file may take to show its dialog.
pub const DIALOG_WINDOW: Duration = Duration::from_millis(300);
const DIALOG_POLL: Duration = Duration::from_millis(50);

/// Only the hook route: nothing else is served on the hook port.
pub fn router(ctx: Arc<Ctx>) -> Router {
    Router::new()
        .route("/hook/claude", axum::routing::post(hook))
        .layer(DefaultBodyLimit::max(BODY_MAX))
        .with_state(ctx)
}

pub fn loopback(peer: &SocketAddr) -> bool {
    peer.ip().to_canonical().is_loopback()
}

#[derive(Deserialize)]
struct Target {
    #[serde(default)]
    pane: String,
}

async fn hook(
    State(ctx): State<Arc<Ctx>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Query(q): Query<Target>,
    headers: HeaderMap,
    stop: Option<Extension<tokio::sync::watch::Receiver<bool>>>,
    body: Bytes,
) -> Response {
    let log = &ctx.host.log;
    // An unchecked name is not echoed into the log.
    let name_ok = assert_kill_name(&q.pane).is_ok();
    let pane = if name_ok { q.pane.as_str() } else { "(bad name)" };
    let refused = |code: StatusCode, why: &str| {
        log.push(format!("hook refused {pane}: {why}"));
        code.into_response()
    };
    if !loopback(&peer) {
        return refused(StatusCode::FORBIDDEN, "not loopback");
    }
    if !name_ok {
        return refused(StatusCode::BAD_REQUEST, "bad name");
    }
    let Some(p) = tmux_io::pane(&ctx.runner, pane).await else {
        return refused(StatusCode::NOT_FOUND, "no such pane");
    };
    let token = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer "));
    let token_ok = match (token, p.hook.as_deref()) {
        (Some(t), Some(h)) => bool::from(t.as_bytes().ct_eq(h.as_bytes())),
        _ => false,
    };
    if !token_ok {
        return refused(StatusCode::UNAUTHORIZED, "bad token");
    }
    let Ok(req) = serde_json::from_slice::<Value>(&body) else {
        return refused(StatusCode::BAD_REQUEST, "not json");
    };
    let tool = req["tool_name"].as_str().unwrap_or("");
    // An empty 200 is no decision: Claude shows its own dialog.
    let empty = |why: &str| {
        log.push(format!("hook {pane} {tool}: empty ({why})"));
        StatusCode::OK.into_response()
    };
    let decision = |d: Value| Json(json!({"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":d}})).into_response();
    // A scheduled run's own command hooks answer (`run_asks`); a card here would hold it for good.
    if !TOOLS.contains(&tool) && tmux_io::scheduled(&ctx.runner, pane).await {
        return empty("scheduled run");
    }
    if leftover(&req) && crate::collect::settings::auto_allow_deletes(&ctx.claude_dir).await && !guarded(&ctx.claude_dir, p.pid).await {
        let command: Vec<&str> = req["tool_input"]["command"].as_str().unwrap_or("").split_whitespace().collect();
        log.push(format!("hook {pane} {tool}: allowed {}", command.join(" ").chars().take(INPUT_MAX).collect::<String>()));
        return decision(json!({"behavior":"allow"}));
    }
    let subagent = req.get("agent_id").is_some();
    // Questions and plans of a subagent have no dialog to answer.
    if subagent && TOOLS.contains(&tool) {
        return empty("subagent");
    }
    // Its permission prompt has one, which Claude shows only once this hook gives no decision.
    if !subagent && !dialog_open(&ctx, p.pid).await {
        return empty("no dialog");
    }
    let Ok(hub) = super::hub_for(&ctx, pane).await else {
        return empty("no chat");
    };
    let Some(live) = hub.claude.as_ref() else {
        return empty("not a Claude chat");
    };
    let Some(decided) = live.lock().unwrap_or_else(|e| e.into_inner()).hold(&req, Instant::now()) else {
        return empty("not a card");
    };
    log.push(format!("hook {pane} {tool}: card"));
    tokio::select! {
        d = decided => match d {
            Ok(d) => decision(d),
            Err(_) => empty("settled"),
        },
        () = crate::http::routes::stopped(stop) => empty("agent stopping"),
    }
}

/// A shell command that Claude asks about although the session bypasses permissions: a delete its own check
/// finds risky. Claude's switch for that prompt has no effect beside a `PermissionRequest` hook. An "always ask"
/// rule asks here too, but without `permission_suggestions` (seen on 2.1.354, not documented): that stays the user's.
/// See `guarded` for what an empty list does not tell apart.
fn leftover(req: &Value) -> bool {
    matches!(req["tool_name"].as_str(), Some("Bash" | "Monitor"))
        && req["permission_mode"] == "bypassPermissions"
        && req["permission_suggestions"] == json!([])
}

/// Whether the user's settings stop commands for reasons of their own: an "always ask" rule, or the block on reads
/// outside the project. A request that such a guard and a delete share, or that the block alone caused, looks like a
/// plain delete. Claude's own switch stands down beside these settings, so this one does too.
// shortcut: managed settings and those of plugins or `/permissions` for one session are not read, add them when they are used beside the switch.
async fn guarded(claude_dir: &Path, pid: i32) -> bool {
    // Where the session was started, also after a `cd`. Without it nobody knows whose settings count.
    let Some(cwd) = session_file_for(claude_dir, pid).await.and_then(|f| f.cwd) else { return true };
    let mut files = vec![claude_dir.join("settings.json")];
    files.extend(Path::new(&cwd).ancestors().flat_map(|d| ["settings.json", "settings.local.json"].map(|f| d.join(".claude").join(f))));
    for file in files {
        let settings: Value = read_if(&file).await.and_then(|j| serde_json::from_str(&j).ok()).unwrap_or_default();
        let p = &settings["permissions"];
        let asks = p["ask"].as_array().into_iter().flatten().filter_map(Value::as_str).any(|rule| !rule.starts_with("mcp__"));
        if asks || p["blockReadsOutsideWorkingDirectories"] == true {
            return true;
        }
    }
    false
}

/// Whether the status file shows a question, plan or permission dialog within `DIALOG_WINDOW`.
async fn dialog_open(ctx: &Ctx, pid: i32) -> bool {
    let until = Instant::now() + DIALOG_WINDOW;
    loop {
        let f = session_file_for(&ctx.claude_dir, pid).await;
        if f.is_some_and(|f| f.status.as_deref() == Some("waiting") && matches!(f.waiting_for.as_deref(), Some("input needed" | "permission prompt"))) {
            return true;
        }
        if Instant::now() >= until {
            return false;
        }
        tokio::time::sleep(DIALOG_POLL).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chat::asks::tests::ask_request;
    use crate::chat::claude::{self, tests::write_session};
    use crate::chat::hub::Hub;
    use crate::chat::wire::ClientFrame;
    use serde_json::{json, Value};
    use std::path::PathBuf;

    /// The hook router over a Claude fixture whose stub tmux answers `answer`.
    async fn hook_server(tag: &str, answer: &str) -> (SocketAddr, Arc<Ctx>, PathBuf) {
        let (ctx, dir) = claude::tests::fixture_with(&format!("hook-{tag}"), answer);
        let addr = crate::http::serve::tests::serve_router(router(Arc::clone(&ctx))).await;
        (addr, ctx, dir)
    }

    async fn post(addr: SocketAddr, query: &str, token: Option<&str>, body: String) -> (u16, String) {
        let mut req = reqwest::Client::new()
            .post(format!("http://{addr}/hook/claude?{query}"))
            .header("content-type", "application/json")
            .body(body);
        if let Some(t) = token {
            req = req.bearer_auth(t);
        }
        let res = req.send().await.expect("the hook listener answers");
        (res.status().as_u16(), res.text().await.unwrap_or_default())
    }

    /// The id of the first ask, once the hub's state shows one.
    async fn ask_id(hub: &Hub) -> String {
        for _ in 0..100 {
            let sub = hub.subscribe(None, None).await.expect("hub running");
            let state: Value = serde_json::from_str(sub.backlog.last().expect("a state frame")).unwrap();
            if let Some(id) = state["asks"][0]["id"].as_str() {
                return id.to_string();
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("no ask within 5 s");
    }

    #[tokio::test]
    async fn the_route_refuses_bad_names_wrong_tokens_big_bodies_and_dead_panes() {
        let (addr, _ctx, dir) = hook_server("refuse", "4242||tok-1").await;
        let ok = ask_request("p1").to_string();
        assert_eq!(post(addr, "pane=other", Some("tok-1"), ok.clone()).await.0, 400);
        assert_eq!(post(addr, "pane=cdash-a", None, ok.clone()).await.0, 401);
        assert_eq!(post(addr, "pane=cdash-a", Some("tok-2"), ok.clone()).await.0, 401);
        assert_eq!(post(addr, "pane=cdash-a", Some("tok-1"), "x".repeat(BODY_MAX + 1)).await.0, 413);
        claude::tests::make_tmux_fail(&dir);
        assert_eq!(post(addr, "pane=cdash-a", Some("tok-1"), ok).await.0, 404, "not a live pane");
        assert!(loopback(&"127.0.0.1:9".parse().unwrap()) && loopback(&"[::1]:9".parse().unwrap()));
        assert!(!loopback(&"192.168.1.20:9".parse().unwrap()));
    }
    #[tokio::test]
    async fn a_pane_without_a_hook_token_refuses_every_token() {
        let (addr, _ctx, _dir) = hook_server("no-token", "4242||").await;
        let ok = ask_request("p1").to_string();
        assert_eq!(post(addr, "pane=cdash-a", Some(""), ok.clone()).await.0, 401);
        assert_eq!(post(addr, "pane=cdash-a", Some("tok-1"), ok).await.0, 401);
    }
    fn rm_request() -> Value {
        json!({"prompt_id":"p","permission_mode":"bypassPermissions","tool_name":"Bash","tool_input":{"command":"cd a\nrm -r b/*"},"permission_suggestions":[]})
    }
    #[tokio::test]
    async fn a_scheduled_run_s_prompt_is_never_a_card() {
        let (addr, ctx, dir) = hook_server("run", "4242||tok-1").await;
        write_session(&dir, r#"{"sessionId":"sid-1","cwd":"/proj","status":"waiting","waitingFor":"permission prompt"}"#);
        let script = "#!/bin/sh\ncase \"$*\" in *cdash_schedule*) echo run:0123abcd;; *) echo '4242||tok-1';; esac\n";
        crate::chat::tmux_io::tests::install_stub(&dir, "tmux", script);
        assert_eq!(post(addr, "pane=cdash-a", Some("tok-1"), rm_request().to_string()).await, (200, String::new()));
        assert!(ctx.host.log.lines().last().unwrap().ends_with("hook cdash-a Bash: empty (scheduled run)"));
    }

    #[tokio::test]
    async fn a_delete_that_bypass_mode_still_asks_about_is_allowed_at_once_and_logged() {
        let (addr, ctx, dir) = hook_server("rm", "4242||tok-1").await;
        write_session(&dir, r#"{"sessionId":"sid-1","cwd":"/proj","status":"busy"}"#);
        crate::collect::settings::set_auto_allow_deletes(&ctx.claude_dir, true).await.unwrap();
        let mut sub = rm_request();
        sub["agent_id"] = json!("a6cc68d2a048556bd");
        for req in [rm_request(), sub] {
            let (status, body) = post(addr, "pane=cdash-a", Some("tok-1"), req.to_string()).await;
            assert_eq!((status, serde_json::from_str(&body).unwrap()), (200, json!({"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}})));
        }
        assert_eq!(ctx.host.log.lines().iter().filter(|l| l.ends_with("hook cdash-a Bash: allowed cd a rm -r b/*")).count(), 2);
        assert_eq!(post(addr, "pane=cdash-a", Some("tok-2"), rm_request().to_string()).await.0, 401, "never without the token");
        let long = format!("cat > a.txt <<'E'\n{}\nE\nrm -r b/*", "x".repeat(6000));
        let mut req = rm_request();
        req["tool_input"]["command"] = json!(long);
        post(addr, "pane=cdash-a", Some("tok-1"), req.to_string()).await;
        assert!(ctx.host.log.lines().last().unwrap().ends_with("E rm -r b/*"), "the log shows the delete, also at the end of a long command");
    }
    #[tokio::test]
    async fn the_switch_stands_down_where_the_user_s_own_settings_stop_commands_too() {
        let dir = crate::chat::tmux_io::tests::tempfile_path("hook-guards");
        let (claude, work) = (dir.join("claude"), dir.join("proj/sub"));
        for d in [claude.join("sessions"), dir.join("proj/.claude"), work.join(".claude")] {
            std::fs::create_dir_all(d).unwrap();
        }
        assert!(guarded(&claude, 7).await, "no session file: nobody knows whose rules count");
        std::fs::write(claude.join("sessions/7.json"), json!({"cwd": work}).to_string()).unwrap();
        assert!(!guarded(&claude, 7).await);
        for file in [claude.join("settings.json"), dir.join("proj/.claude/settings.json"), work.join(".claude/settings.local.json")] {
            for (permissions, stops) in [(json!({"ask":["Bash(git push:*)"]}), true), (json!({"blockReadsOutsideWorkingDirectories":true}), true),
                                         (json!({"ask":["mcp__mail__send"]}), false), (json!({"ask":[],"deny":["Bash(dd:*)"]}), false)] {
                std::fs::write(&file, json!({"permissions": permissions}).to_string()).unwrap();
                assert_eq!(guarded(&claude, 7).await, stops, "{file:?} {permissions}");
            }
            std::fs::remove_file(&file).unwrap();
        }
    }
    #[tokio::test]
    async fn a_risky_delete_is_a_card_until_the_switch_is_on() {
        let (addr, ctx, dir) = hook_server("rm-ask", "4242||tok-1").await;
        write_session(&dir, r#"{"sessionId":"sid-1","cwd":"/proj","status":"waiting","waitingFor":"permission prompt"}"#);
        let held = tokio::spawn(post(addr, "pane=cdash-a", Some("tok-1"), rm_request().to_string()));
        let hub = crate::chat::hub_for(&ctx, "cdash-a").await.unwrap();
        let id = ask_id(&hub).await;
        let answers = json!({"q0":{"choices":["Allow"]}});
        hub.command(ClientFrame::Answer { id, choice: None, text: None, answers: Some(answers) }).await.unwrap();
        assert_eq!(serde_json::from_str::<Value>(&held.await.unwrap().1).unwrap()["hookSpecificOutput"]["decision"]["behavior"], "allow");
        assert!(!ctx.host.log.lines().iter().any(|l| l.contains(": allowed ")));
    }
    #[test]
    fn only_bypass_mode_s_own_shell_prompts_are_allowed_unasked() {
        assert!(leftover(&rm_request()));
        for (key, value) in [("permission_mode", json!("default")), ("permission_mode", json!("plan")), ("tool_name", json!("Write")),
                             ("permission_suggestions", Value::Null), // Claude sends none for a rule that says "always ask"
                             ("permission_suggestions", json!([{"type":"addRules"}]))] { // never seen on a delete
            let mut req = rm_request();
            req[key] = value;
            assert!(!leftover(&req), "{req}");
        }
    }
    #[tokio::test]
    async fn a_subagent_s_prompt_is_held_for_chat_though_no_dialog_shows() {
        let (addr, ctx, dir) = hook_server("sub", "4242||tok-1").await;
        write_session(&dir, r#"{"sessionId":"sid-1","cwd":"/proj","status":"busy"}"#);
        let mut req = rm_request();
        req["permission_suggestions"].take();
        (req["agent_id"], req["agent_type"], req["permission_mode"]) = (json!("a1"), json!("general-purpose"), json!("plan"));
        let held = tokio::spawn(post(addr, "pane=cdash-a", Some("tok-1"), req.to_string()));
        let hub = crate::chat::hub_for(&ctx, "cdash-a").await.unwrap();
        let id = ask_id(&hub).await;
        assert_eq!(hub.claude.as_ref().unwrap().lock().unwrap().plan, None, "a subagent's mode is not the session's");
        let reply = hub.command(ClientFrame::Answer { id, choice: None, text: None, answers: Some(json!({"q0":{"choices":["Deny"]}})) }).await.unwrap();
        assert_eq!(serde_json::from_str::<Value>(&reply).unwrap()["ok"], true);
        assert_eq!(serde_json::from_str::<Value>(&held.await.unwrap().1).unwrap()["hookSpecificOutput"]["decision"]["behavior"], "deny");
    }
    #[tokio::test]
    async fn subagent_questions_and_requests_without_a_dialog_are_answered_empty() {
        // No dialog shows: a request that reached the dialog check would be answered "no dialog".
        let (addr, ctx, _dir) = hook_server("empty", "4242||tok-1").await;
        let bash = json!({"prompt_id":"p","tool_name":"Bash","tool_input":{"command":"ls"}}).to_string();
        assert_eq!(post(addr, "pane=cdash-a", Some("tok-1"), bash).await, (200, String::new()));
        let mut sub = ask_request("p1");
        sub["agent_id"] = json!("a6cc68d2a048556bd");
        assert_eq!(post(addr, "pane=cdash-a", Some("tok-1"), sub.to_string()).await, (200, String::new()));
        assert_eq!(post(addr, "pane=cdash-a", Some("tok-1"), ask_request("p1").to_string()).await, (200, String::new()), "no dialog within 300 ms");
        let empties: Vec<String> = ctx.host.log.lines().into_iter().filter(|l| l.contains(": empty (")).collect();
        assert_eq!(empties.iter().map(|l| l.split_once("hook ").unwrap().1).collect::<Vec<_>>(),
            ["cdash-a Bash: empty (no dialog)", "cdash-a AskUserQuestion: empty (subagent)", "cdash-a AskUserQuestion: empty (no dialog)"]);
    }
    #[tokio::test]
    async fn a_question_from_a_real_dialog_is_held_until_chat_answers() {
        let (addr, ctx, dir) = hook_server("card", "4242||tok-1").await;
        write_session(&dir, r#"{"sessionId":"sid-1","cwd":"/proj","status":"waiting","waitingFor":"input needed"}"#);
        let held = tokio::spawn(post(addr, "pane=cdash-a", Some("tok-1"), ask_request("p1").to_string()));
        let hub = crate::chat::hub_for(&ctx, "cdash-a").await.unwrap();
        let id = ask_id(&hub).await;
        let answers = json!({"q0":{"choices":["Blue"]},"q1":{"choices":["Pear"]}});
        let reply = hub.command(ClientFrame::Answer { id, choice: None, text: None, answers: Some(answers) }).await.unwrap();
        assert_eq!(serde_json::from_str::<Value>(&reply).unwrap()["ok"], true);
        let (status, body) = held.await.unwrap();
        assert_eq!(status, 200);
        assert_eq!(serde_json::from_str::<Value>(&body).unwrap(), json!({"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow","updatedInput":{"questions":ask_request("p1")["tool_input"]["questions"],"answers":{"Pick a color":"Blue","Pick fruits":["Pear"]}}}}}));
        let log = ctx.host.log.lines().join("\n");
        assert!(log.contains("hook cdash-a AskUserQuestion: card") && !log.contains("tok-1") && !log.contains("Pick a color"));
    }
    #[tokio::test]
    async fn a_held_hook_is_answered_empty_when_the_agent_stops() {
        let (ctx, dir) = claude::tests::fixture_with("hook-stop", "4242||tok-1");
        write_session(&dir, r#"{"sessionId":"sid-1","cwd":"/proj","status":"waiting","waitingFor":"input needed"}"#);
        let (stop, rx) = tokio::sync::watch::channel(false);
        let app = router(Arc::clone(&ctx)).layer(axum::Extension(rx));
        let addr = crate::http::serve::tests::serve_router(app).await;
        let held = tokio::spawn(post(addr, "pane=cdash-a", Some("tok-1"), ask_request("p1").to_string()));
        ask_id(&crate::chat::hub_for(&ctx, "cdash-a").await.unwrap()).await;
        stop.send(true).unwrap();
        let got = tokio::time::timeout(Duration::from_secs(5), held).await.expect("answered on stop").unwrap();
        assert_eq!(got, (200, String::new()));
    }
}
