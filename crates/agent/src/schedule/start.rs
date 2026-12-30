//! The first message of a session nobody watches.

use crate::chat::hub::{ClientFrame, HeldOp, Hub};
use crate::chat::{hub_for, picker, tmux_io};
use crate::collect::ctx::Ctx;
use crate::collect::sessions::now_ms;
use serde_json::Value;
use std::sync::Arc;
use std::time::Duration;
use tokio::time::{sleep, timeout};

const READY_WITHIN: Duration = Duration::from_secs(90);
const TURN_WITHIN: Duration = Duration::from_secs(60);
const POLL: Duration = Duration::from_millis(250);

/// Sends `text` to a session that was just launched, as a browser would, and waits until a turn begins.
/// When it was sent, in epoch ms.
pub async fn first_message(ctx: &Arc<Ctx>, name: &str, text: &str) -> Result<i64, String> {
    let hub = timeout(READY_WITHIN, ready(ctx, name))
        .await
        .map_err(|_| format!("The session did not get ready within {} seconds.", READY_WITHIN.as_secs()))?;
    let sent = send(&hub, text).await?;
    let began = async {
        while !hub.now().is_some_and(|n| n.busy || n.turn.started.is_some_and(|t| t >= sent as f64)) {
            sleep(POLL).await;
        }
    };
    timeout(TURN_WITHIN, began).await.map_err(|_| "No turn began after the message was sent.")?;
    Ok(sent)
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
    use crate::chat::tmux_io::tests::eventually;
    use std::future::Future;
    use std::path::Path;

    const IDLE: &str = r#"{"sessionId":"sid-1","cwd":"/proj","status":"idle"}"#;
    const BUSY: &str = r#"{"sessionId":"sid-1","cwd":"/proj","status":"busy"}"#;
    /// What the stub tmux says of the pane: Claude's pid, no kind, no hook.
    const PANE: &str = "4242||";

    fn sending(ctx: &Arc<Ctx>, text: &str) -> tokio::task::JoinHandle<Result<i64, String>> {
        let (ctx, text) = (Arc::clone(ctx), text.to_string());
        tokio::spawn(async move { first_message(&ctx, "cdash-a", &text).await })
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
}
