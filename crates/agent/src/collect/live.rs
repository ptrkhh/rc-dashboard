//! The WebSocket that tells an open page the moment the session list changed.

use super::ctx::Ctx;
use super::term::{ping_interval, send_or_drop};
use axum::extract::ws::{Message, WebSocket};
use std::sync::Arc;

/// Its subscription to `changes` also keeps the hubs open; see `notify::spawn`.
pub async fn serve(ctx: Arc<Ctx>, mut ws: WebSocket) {
    let mut changes = ctx.changes.subscribe();
    changes.mark_changed(); // the first frame: a page that reconnects catches up
    // Not left to the notifier, whose next tick may be 5 s away.
    let hubs = Arc::clone(&ctx);
    tokio::spawn(async move { crate::chat::notify::ensure_hubs(&hubs).await });
    let mut ping = ping_interval();
    let mut heard = true;
    loop {
        tokio::select! {
            _ = ping.tick() => {
                if !std::mem::take(&mut heard) || !send_or_drop(&mut ws, Message::Ping(axum::body::Bytes::new())).await {
                    return;
                }
            }
            Ok(()) = changes.changed() => {
                if !send_or_drop(&mut ws, Message::Text(r#"{"t":"changed"}"#.into())).await {
                    return;
                }
            }
            msg = ws.recv() => match msg {
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => return,
                Some(Ok(_)) => heard = true,
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chat::claude::tests::write_session;
    use crate::chat::notify::tests::notifier_fixture;
    use crate::chat::tmux_io::tests::eventually;
    use crate::http::serve::tests::{cfg_for, serve_router};
    use futures_util::StreamExt;
    use serde_json::{json, Value};
    use std::time::Duration;
    use tokio_tungstenite::tungstenite::{self, client::IntoClientRequest, Message as WsMsg};

    type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

    async fn live(addr: std::net::SocketAddr, origin: Option<&str>) -> Result<Ws, tungstenite::Error> {
        let mut req = format!("ws://{addr}/api/live").into_client_request().unwrap();
        if let Some(o) = origin {
            req.headers_mut().insert("origin", o.parse().unwrap());
        }
        tokio_tungstenite::connect_async(req).await.map(|(ws, _)| ws)
    }

    /// The next text frame, or `None` after `wait`.
    async fn frame(ws: &mut Ws, wait: Duration) -> Option<Value> {
        tokio::time::timeout(wait, async {
            loop {
                match ws.next().await {
                    Some(Ok(WsMsg::Text(t))) => return serde_json::from_str(t.as_str()).unwrap(),
                    Some(Ok(_)) => {}
                    other => panic!("socket ended: {other:?}"),
                }
            }
        })
        .await
        .ok()
    }

    #[tokio::test]
    async fn a_live_page_opens_the_hubs_and_hears_of_a_change_within_two_seconds() {
        let (ctx, dir) = notifier_fixture("live"); // one Claude pane, `busy`
        let app = crate::http::serve::router(Arc::clone(&ctx), Arc::clone(&cfg_for(dir.clone()).auth), None, None);
        let addr = serve_router(app).await;
        let mut ws = live(addr, None).await.unwrap();
        let changed = Some(json!({"t": "changed"}));
        assert_eq!(frame(&mut ws, Duration::from_secs(30)).await, changed, "a page that reconnects catches up");
        eventually("its hub is open", || ctx.chats.try_lock().is_ok_and(|c| c.get("cdash-a").is_some_and(|h| h.now().is_some()))).await;
        while frame(&mut ws, Duration::from_millis(500)).await.is_some() {}
        write_session(&dir, r#"{"sessionId":"sid-1","cwd":"/proj","status":"idle"}"#);
        assert_eq!(frame(&mut ws, Duration::from_secs(2)).await, changed);
        let body = reqwest::get(format!("http://{addr}/api/sessions")).await.unwrap().text().await.unwrap();
        assert_eq!(serde_json::from_str::<Value>(&body).unwrap()["running"][0]["state"], "seen");
        drop(ws);
        eventually("the page is gone", || ctx.changes.receiver_count() == 0).await;
    }

    #[tokio::test]
    async fn a_burst_of_changes_is_one_message_and_a_foreign_page_is_refused() {
        let (ctx, dir) = notifier_fixture("live-burst");
        let app = crate::http::serve::router(Arc::clone(&ctx), Arc::clone(&cfg_for(dir).auth), None, None);
        let addr = serve_router(app).await;
        assert!(matches!(live(addr, Some("https://evil.example")).await, Err(tungstenite::Error::Http(r)) if r.status() == 403));
        let mut ws = live(addr, None).await.unwrap();
        while frame(&mut ws, Duration::from_secs(1)).await.is_some() {}
        (0..100).for_each(|_| ctx.changed());
        assert!(frame(&mut ws, Duration::from_secs(30)).await.is_some());
        let mut n = 1;
        while frame(&mut ws, Duration::from_millis(500)).await.is_some() {
            n += 1;
        }
        assert!((1..=2).contains(&n), "{n} messages");
    }

    #[tokio::test]
    async fn a_page_that_went_silent_is_dropped_and_a_stopping_server_ends_the_others() {
        let (ctx, dir) = notifier_fixture("live-end");
        let (stop, stopping) = tokio::sync::watch::channel(false);
        let app = crate::http::serve::router(Arc::clone(&ctx), Arc::clone(&cfg_for(dir).auth), None, None).layer(axum::Extension(stopping));
        let addr = serve_router(app).await;
        let _silent = live(addr, None).await.unwrap(); // never read, so it answers no ping
        let mut ws = live(addr, None).await.unwrap();
        eventually("both are connected", || ctx.changes.receiver_count() == 2).await;
        tokio::time::timeout(Duration::from_secs(30), async {
            while ctx.changes.receiver_count() == 2 {
                frame(&mut ws, Duration::from_millis(100)).await;
            }
        })
        .await
        .expect("the silent page is dropped");
        assert_eq!(ctx.changes.receiver_count(), 1, "a page that answers stays");
        stop.send(true).unwrap();
        let ended = async { while let Some(Ok(_)) = ws.next().await {} }; // reads on, so it still answers pings
        tokio::time::timeout(Duration::from_secs(30), ended).await.expect("the server let go of the page");
    }
}
