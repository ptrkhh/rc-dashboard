//! The agent's end of the relay tunnel: dial, check the address, carry yamux over
//! the WebSocket and serve the relay-facing router on every stream, and dial again
//! when it ends. `mod.rs` starts and stops this; it never ends on its own except
//! for "replaced by a newer tunnel".

use super::state::LinkState;
use super::web::relay_router;
use super::{Account, RemoteStatus};
use crate::collect::ctx::Ctx;
use cdash_tunnel::{pump, serve_streams, DialError, REPLACED, SERVICE_DOWN, UNKNOWN_KEY};
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpStream;
use tokio::sync::{oneshot, watch};
use tokio::task::JoinHandle;
use tokio::time::{sleep, timeout};
use tokio_tungstenite::{client_async_tls_with_config, MaybeTlsStream, WebSocketStream};
use tokio_yamux::{Config, Session};

/// `cdash_tunnel::connect`, with the TCP connection opened by `crate::dns`, which
/// can look the relay up where libc can't (Termux).
async fn connect(
    url: &str,
    domain: &str,
    pkcs8_b64: &str,
    user_agent: &str,
) -> Result<(WebSocketStream<MaybeTlsStream<TcpStream>>, String), DialError> {
    let other = |e: &dyn std::fmt::Display| DialError::Other(e.to_string());
    let request = cdash_tunnel::request(url, user_agent)?;
    let uri = request.uri();
    let host = uri
        .host()
        .unwrap_or_default()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_string();
    let port = uri
        .port_u16()
        .unwrap_or(if uri.scheme_str() == Some("wss") {
            443
        } else {
            80
        });
    let tcp = crate::dns::connect(&host, port)
        .await
        .map_err(|e| other(&e))?;
    let (ws, _) = client_async_tls_with_config(request, tcp, Some(cdash_tunnel::ws_config()), None)
        .await
        .map_err(|e| other(&e))?;
    cdash_tunnel::open(ws, domain, pkcs8_b64).await
}

pub enum TunnelEnd {
    /// A newer tunnel for this address took this one's place (close code 4001).
    Replaced,
    /// Asked to stop.
    Stopped,
}

/// The relay-facing router, with the server's stop signal that the event streams
/// (`/api/notify`) end on. `serve()` adds it the same way to the local router.
pub fn router(
    ctx: Arc<Ctx>,
    account: Arc<Account>,
    st: &LinkState,
    stop: watch::Receiver<bool>,
) -> axum::Router {
    relay_router(ctx, account, st).layer(axum::Extension(stop))
}

/// Resolves when `stop` is set, or its sender is gone. The `wait_for` guard is not
/// `Send`, so it is dropped here and never held by a caller across an `.await`.
async fn stopped(stop: &mut watch::Receiver<bool>) {
    let _ = stop.wait_for(|s| *s).await;
}

/// Aborts its task when dropped, so stopping `run` (or aborting it) takes the streams down too.
struct AbortOnDrop(JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Why one round ended.
enum Down {
    /// The dial failed.
    Dial(DialError),
    WrongAddress,
    /// The tunnel was up and the relay closed it, or went silent (`None`).
    Session(Option<u16>),
}

/// Dials the relay, serves `router` over the tunnel, and dials again when it ends
/// (1 s, doubling to `timing.redial_max`, back to 1 s once a dial succeeds). Returns
/// on `stop` (the WebSocket is closed with 1000 first) or when replaced.
pub async fn run(
    a: Arc<Account>,
    st: LinkState,
    router: axum::Router,
    mut stop: watch::Receiver<bool>,
) -> TunnelEnd {
    let timing = a.cfg.timing.clone();
    let first = Duration::from_secs(1).min(timing.redial_max);
    let mut backoff = first;
    loop {
        // A dial that hangs must not hold up a stop; and one that takes longer than
        // the relay's own limits is no dial at all.
        let dialled = tokio::select! {
            () = stopped(&mut stop) => return TunnelEnd::Stopped,
            d = timeout(timing.dial, connect(
                &a.cfg.relay_url,
                &a.cfg.relay_domain,
                &st.tunnel_key_pkcs8,
                concat!("cdash-agent/", env!("CARGO_PKG_VERSION")),
            )) => d.unwrap_or_else(|_| Err(DialError::Other("it took too long".into()))),
        };
        let down = match dialled {
            Ok((ws, address)) if address == st.address => {
                a.set_status(RemoteStatus::Online);
                backoff = first;
                match carry(ws, &router, timing.keepalive, &mut stop).await {
                    Some(code) => Down::Session(code),
                    None => return TunnelEnd::Stopped,
                }
            }
            Ok(_) => Down::WrongAddress,
            Err(e) => Down::Dial(e),
        };

        let (code, status) = match down {
            Down::Session(code) => (code, RemoteStatus::Connecting),
            Down::WrongAddress => (
                None,
                RemoteStatus::Error {
                    reason: "The relay gave this computer a different address.".into(),
                },
            ),
            Down::Dial(e) => {
                let code = match e {
                    DialError::Closed(code) => code,
                    DialError::Other(_) => None,
                };
                let reason = match code {
                    Some(SERVICE_DOWN) => "The account service can't be reached.".to_string(),
                    Some(UNKNOWN_KEY) => {
                        "The account service doesn't know this computer.".to_string()
                    }
                    _ => format!("The relay can't be reached: {}", why(&e)),
                };
                (code, RemoteStatus::Error { reason })
            }
        };
        match code {
            Some(REPLACED) => {
                a.set_status(RemoteStatus::ReplacedElsewhere);
                return TunnelEnd::Replaced;
            }
            // The relay or the service says the key is not known: ask whether the
            // computer was removed now, not at the next check-in.
            Some(UNKNOWN_KEY) => a.check_now.notify_one(),
            _ => {}
        }
        a.set_status(status);
        tokio::select! {
            () = stopped(&mut stop) => return TunnelEnd::Stopped,
            () = sleep(backoff) => {}
        }
        backoff = (backoff * 2).min(timing.redial_max);
    }
}

/// The error of a failed dial, as a sentence fragment.
fn why(e: &DialError) -> String {
    match e {
        DialError::Closed(Some(code)) => format!("it closed the connection ({code})"),
        DialError::Closed(None) => "it closed the connection".into(),
        DialError::Other(message) => message.clone(),
    }
}

/// Serves `router` on every stream the relay opens, until the tunnel ends. `Some(code)`:
/// it ended, with the relay's close code if it sent one; `None`: `stop` ended it.
async fn carry(
    ws: tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    router: &axum::Router,
    keepalive: Duration,
    stop: &mut watch::Receiver<bool>,
) -> Option<Option<u16>> {
    let (agent_end, relay_end) = tokio::io::duplex(64 << 10);
    // The WebSocket pump keeps the tunnel alive (ping, and three silent intervals);
    // yamux's own keep-alive has a fixed 30 s timeout of its own.
    let session = Session::new_server(
        agent_end,
        Config {
            enable_keepalive: false,
            max_stream_count: 256,
            ..Default::default()
        },
    );
    let _serving = AbortOnDrop(tokio::spawn(serve_streams(session, router.clone())));
    let (close, close_rx) = oneshot::channel();
    let mut pumped = std::pin::pin!(pump(ws, relay_end, keepalive, close_rx));
    tokio::select! {
        code = &mut pumped => Some(code),
        () = stopped(stop) => {
            // The pump sends the Close and waits a moment for the relay's.
            let _ = close.send(1000);
            pumped.await;
            None
        }
    }
}
