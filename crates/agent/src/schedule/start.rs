//! The first message of a session nobody watches.

use crate::chat::hub::{ClientFrame, HeldOp, Hub};
use crate::chat::{hub_for, picker, tmux_io};
use crate::collect::ctx::Ctx;
use crate::collect::sessions::now_ms;
use serde_json::Value;
use std::sync::Arc;
use std::time::Duration;
use tokio::time::{sleep, timeout};

pub(super) const READY_WITHIN: Duration = Duration::from_secs(90);
pub(super) const TURN_WITHIN: Duration = Duration::from_secs(60);
const POLL: Duration = Duration::from_millis(250);

/// Sends `text` to a session that was just launched, as a browser would. The chat, and when it was sent, in
/// epoch ms: the caller saves that before `turn_began` says whether it took.
pub async fn send_first(ctx: &Arc<Ctx>, name: &str, text: &str) -> Result<(Hub, i64), String> {
    let hub = timeout(READY_WITHIN, ready(ctx, name))
        .await
        .map_err(|_| format!("The session did not get ready within {} seconds.", READY_WITHIN.as_secs()))?;
    let sent = send(&hub, text).await?;
    Ok((hub, sent))
}

/// Waits until a turn begins, for a message sent at `sent`.
pub async fn turn_began(hub: &Hub, sent: i64) -> Result<(), String> {
    let began = async {
        while !has_begun(hub, sent) {
            sleep(POLL).await;
        }
    };
    timeout(TURN_WITHIN, began).await.map_err(|_| "No turn began after the message was sent.".into())
}

/// Whether one did, or runs, by now.
pub fn has_begun(hub: &Hub, sent: i64) -> bool {
    hub.now().is_some_and(|n| n.busy || n.turn.started.is_some_and(|t| t >= sent as f64))
}

/// When the message was sent, in epoch ms.
async fn send(hub: &Hub, text: &str) -> Result<i64, String> {
    let sent = now_ms() as i64;
    let ack = hub.command(ClientFrame::Send { cid: "first".into(), text: text.into(), files: Vec::new() }).await;
    let ack: Value = ack.and_then(|a| serde_json::from_str(&a).ok()).unwrap_or_default();
    match ack["status"].as_str() {
        Some("sent" | "done") => Ok(sent),
        Some("held") => {
            // The hub would send it once that turn is over, after this was reported as failed.
            let id = ack["id"].as_str().unwrap_or_default().into();
            match hub.command(ClientFrame::Held { op: HeldOp::Remove, id }).await {
                Some(_) => Err("The session was busy, so the message was not sent.".into()),
                None => Ok(sent), // that turn is over already, and the hub sent it
            }
        }
        // Counted as sent, or the job could run twice; `turn_began` decides.
        _ if ack["unknown"] == true => Ok(sent),
        _ => Err(format!("The session refused the message: {}", ack["error"].as_str().unwrap_or("session ended"))),
    }
}

/// The session's chat, once it takes a message.
async fn ready(ctx: &Arc<Ctx>, name: &str) -> Hub {
    let hub = loop {
        match hub_for(ctx, name).await {
            Ok(hub) => break hub,
            Err(_) => sleep(POLL).await,
        }
    };
    // Answers once the history was read. Not kept: a chat somebody watches also loads Claude's command list.
    hub.subscribe(None, None).await;
    // The hub's own look at the status may be older than the file, and it holds a message while Claude is busy.
    while !takes_input(ctx, name, &hub).await || hub.now().is_none_or(|n| n.busy) {
        sleep(POLL).await;
    }
    hub
}

/// Claude is ready for a prompt some time after its chat is; the others are when their chat is.
async fn takes_input(ctx: &Ctx, name: &str, hub: &Hub) -> bool {
    hub.claude.is_none()
        || match tmux_io::pane(&ctx.runner, name).await {
            Some(pane) => picker::is_idle(ctx, pane.pid).await,
            None => false,
        }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chat::claude::tests::{fixture_lines, fixture_with, write_session, write_transcript};
    use crate::chat::native;
    use crate::chat::tmux_io::tests::eventually;
    use std::future::Future;
    use std::path::Path;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
    use tokio::net::unix::{OwnedReadHalf, OwnedWriteHalf};
    use tokio::net::UnixListener;

    const IDLE: &str = r#"{"sessionId":"sid-1","cwd":"/proj","status":"idle"}"#;
    const BUSY: &str = r#"{"sessionId":"sid-1","cwd":"/proj","status":"busy"}"#;
    /// What the stub tmux says of the pane: Claude's pid, no kind, no hook.
    const PANE: &str = "4242||";

    /// Both halves, as the loop calls them.
    fn sending(ctx: &Arc<Ctx>, text: &str) -> tokio::task::JoinHandle<Result<i64, String>> {
        let (ctx, text) = (Arc::clone(ctx), text.to_string());
        tokio::spawn(async move {
            let (hub, sent) = send_first(&ctx, "cdash-a", &text).await?;
            turn_began(&hub, sent).await?;
            Ok(sent)
        })
    }

    fn pastes(dir: &Path) -> usize {
        std::fs::read_to_string(dir.join("tmux-args")).unwrap_or_default().matches("paste-buffer").count()
    }

    #[tokio::test]
    async fn a_message_waits_until_claude_is_idle() {
        // Without a status the hub sees no turn: only Claude's own word tells that it is not ready.
        for (tag, not_yet) in [("first-busy", BUSY), ("first-no-status", r#"{"sessionId":"sid-1","cwd":"/proj"}"#)] {
            let (ctx, dir) = fixture_with(tag, PANE);
            write_transcript(&dir, "sid-1", "");
            write_session(&dir, not_yet);
            let sent = sending(&ctx, "go");
            tokio::time::sleep(Duration::from_secs(1)).await;
            assert_eq!(pastes(&dir), 0, "{tag}: typed before Claude was idle");
            let idle_at = now_ms() as i64;
            write_session(&dir, IDLE);
            eventually("the message is typed", || pastes(&dir) > 0).await;
            write_session(&dir, BUSY); // the turn it starts
            assert!(sent.await.unwrap().unwrap() >= idle_at);
            assert_eq!(pastes(&dir), 1);
        }
    }

    /// A session with a turn still open.
    async fn busy(tag: &str) -> (Hub, std::path::PathBuf) {
        let (ctx, dir) = fixture_with(tag, PANE);
        write_transcript(&dir, "sid-1", &fixture_lines(1..8));
        write_session(&dir, BUSY);
        let hub = hub_for(&ctx, "cdash-a").await.unwrap();
        hub.subscribe(None, None).await;
        while !hub.now().is_some_and(|n| n.busy) {
            sleep(Duration::from_millis(20)).await;
        }
        (hub, dir)
    }

    /// Ends that turn, which is when the hub sends what it holds.
    fn end_turn(dir: &Path) {
        write_transcript(dir, "sid-1", &fixture_lines(1..10));
        write_session(dir, IDLE);
    }

    #[tokio::test]
    async fn a_held_message_is_taken_back() {
        let (hub, dir) = busy("first-held").await;
        assert_eq!(send(&hub, "go").await, Err("The session was busy, so the message was not sent.".into()));
        end_turn(&dir);
        while hub.now().is_none_or(|n| n.busy) {
            sleep(Duration::from_millis(20)).await;
        }
        sleep(Duration::from_secs(1)).await;
        assert_eq!(pastes(&dir), 0);
    }

    #[tokio::test]
    async fn a_held_message_that_left_before_it_was_taken_back_was_sent() {
        let (hub, dir) = busy("first-released").await;
        let mut sending = std::pin::pin!(send(&hub, "go"));
        // Polled once: the hub has the message, and nobody read yet that it is held.
        let polled = std::future::poll_fn(|cx| std::task::Poll::Ready(Future::poll(sending.as_mut(), cx))).await;
        assert!(polled.is_pending());
        hub.folder().await; // answered after the message was held
        assert_eq!(pastes(&dir), 0);
        end_turn(&dir);
        eventually("the hub sends it", || pastes(&dir) > 0).await;
        assert!(sending.await.is_ok());
    }

    #[tokio::test]
    async fn a_session_that_never_gets_ready_is_an_error() {
        let (ctx, dir) = fixture_with("first-never", PANE);
        write_session(&dir, BUSY);
        let sent = sending(&ctx, "go");
        while ctx.chats.lock().await.is_empty() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        tokio::time::pause();
        assert_eq!(sent.await.unwrap(), Err("The session did not get ready within 90 seconds.".into()));
        assert_eq!(pastes(&dir), 0);
    }

    #[tokio::test]
    async fn a_message_without_a_turn_is_an_error() {
        let (ctx, dir) = fixture_with("first-no-turn", PANE);
        write_session(&dir, IDLE);
        let sent = sending(&ctx, "go");
        eventually("the message is sent", || ctx.host.log.lines().iter().any(|l| l.contains("chat send cdash-a"))).await;
        tokio::time::pause();
        let at = tokio::time::Instant::now();
        assert_eq!(sent.await.unwrap(), Err("No turn began after the message was sent.".into()));
        assert!(at.elapsed() > Duration::from_secs(55), "gave up after {:?}", at.elapsed());
    }

    #[tokio::test]
    async fn a_refused_message_says_why() {
        let (ctx, dir) = fixture_with("first-refused", PANE);
        write_session(&dir, IDLE);
        let error = sending(&ctx, &"a".repeat(crate::chat::MAX_TEXT + 1)).await.unwrap().unwrap_err();
        assert!(error.contains("message too long"), "{error}");
        assert_eq!(pastes(&dir), 0);
    }

    /// A Codex chat as the open one of `cdash-a`, on a supervisor this test plays.
    async fn codex_chat(tag: &str) -> (Arc<Ctx>, Lines<BufReader<OwnedReadHalf>>, OwnedWriteHalf) {
        let (ctx, dir) = fixture_with(tag, PANE);
        let sock = dir.join("chat.sock");
        let listener = UnixListener::bind(&sock).unwrap();
        let log = Arc::clone(&ctx.host.log);
        let (engine, rx) = native::start(sock, Arc::clone(&log), "cdash-a".into(), None);
        let hub = Hub::spawn_with("codex", engine, rx, log, "cdash-a".into(), None);
        ctx.chats.lock().await.insert("cdash-a".into(), hub);
        let (r, mut w) = listener.accept().await.unwrap().0.into_split();
        let mut lines = BufReader::new(r).lines();
        lines.next_line().await.unwrap(); // the engine's hello
        let hello = "{\"t\":\"hello\",\"epoch\":\"e1\",\"head\":0}\n{\"t\":\"ready\"}\n";
        w.write_all(hello.as_bytes()).await.unwrap();
        (ctx, lines, w)
    }

    fn sending_first(ctx: &Arc<Ctx>) -> tokio::task::JoinHandle<Result<(Hub, i64), String>> {
        let ctx = Arc::clone(ctx);
        tokio::spawn(async move { send_first(&ctx, "cdash-a", "go").await })
    }

    #[tokio::test]
    async fn a_message_without_an_answer_counts_as_sent() {
        // No ack in time, or the connection drops after the text left.
        let (ctx, mut lines, mut w) = codex_chat("first-silent").await;
        let sent = sending_first(&ctx);
        assert!(lines.next_line().await.unwrap().unwrap().contains(r#""text":"go""#));
        tokio::time::pause();
        let (hub, at) = sent.await.unwrap().unwrap();
        tokio::time::resume();
        w.write_all(b"{\"t\":\"state\",\"working\":true}\n").await.unwrap();
        assert_eq!(turn_began(&hub, at).await, Ok(()));

        let (ctx, mut lines, w) = codex_chat("first-dropped").await;
        let sent = sending_first(&ctx);
        lines.next_line().await.unwrap().unwrap();
        drop((lines, w));
        assert_eq!(sent.await.unwrap().err(), None);
    }

    #[tokio::test]
    async fn a_failure_after_the_tool_may_have_got_the_text_counts_as_sent() {
        let (ctx, mut lines, mut w) = codex_chat("first-unknown").await;
        let sent = sending_first(&ctx);
        lines.next_line().await.unwrap().unwrap();
        let ack = b"{\"t\":\"ack\",\"cid\":\"first\",\"ok\":false,\"error\":\"OpenCode API returned HTTP 500\",\"unknown\":true}\n";
        w.write_all(ack).await.unwrap();
        let (hub, _) = sent.await.unwrap().unwrap();

        // In a browser the user reads the reason of the tool.
        let typed = tokio::spawn(async move { hub.command(ClientFrame::Send { cid: "c1".into(), text: "go on".into(), files: Vec::new() }).await });
        lines.next_line().await.unwrap().unwrap();
        w.write_all(&String::from_utf8_lossy(ack).replace("first", "c1").into_bytes()).await.unwrap();
        let ack: Value = serde_json::from_str(&typed.await.unwrap().unwrap()).unwrap();
        assert_eq!((ack["status"].as_str(), ack["error"].as_str()), (Some("refused"), Some("OpenCode API returned HTTP 500")));
    }

    #[tokio::test]
    async fn a_refusal_of_the_tool_stays_one() {
        let (ctx, mut lines, mut w) = codex_chat("first-nope").await;
        let sent = sending_first(&ctx);
        lines.next_line().await.unwrap().unwrap();
        w.write_all(b"{\"t\":\"ack\",\"cid\":\"first\",\"ok\":false,\"error\":\"nope\"}\n").await.unwrap();
        assert_eq!(sent.await.unwrap().err(), Some("The session refused the message: nope".into()));

        // Never connected: nothing left this agent.
        let log = Arc::clone(&ctx.host.log);
        let (engine, rx) = native::start("/no/such/chat.sock".into(), Arc::clone(&log), "cdash-b".into(), None);
        let hub = Hub::spawn_with("codex", engine, rx, log, "cdash-b".into(), None);
        assert_eq!(send(&hub, "go").await, Err("The session refused the message: not connected".into()));
    }
}
