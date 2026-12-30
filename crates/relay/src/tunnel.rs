//! `GET /tunnel/1`: a computer's agent opens its WebSocket, proves its key and
//! becomes the live tunnel of its address.

use axum::{
    extract::{Request, State},
    http::{
        header::{CONNECTION, SEC_WEBSOCKET_ACCEPT, SEC_WEBSOCKET_KEY, SEC_WEBSOCKET_VERSION, UPGRADE},
        Method, StatusCode,
    },
    response::{IntoResponse, Response},
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use cdash_tunnel::{
    close_with, http::has_token, pump, verify, ws_config, Assigned, Nonce, Proof, BAD_OPENING, MAX_TEXT, SERVICE_DOWN,
    UNKNOWN_KEY,
};
use futures_util::{SinkExt, StreamExt};
use hyper_util::rt::TokioIo;
use ring::rand::{SecureRandom, SystemRandom};
use tokio::{io::duplex, sync::oneshot, time::timeout};
use tokio_tungstenite::{
    tungstenite::{handshake::derive_accept_key, protocol::Role, Message},
    WebSocketStream,
};
use tokio_yamux::{Config, Session};

use crate::Relay;

type Ws = WebSocketStream<TokioIo<hyper::upgrade::Upgraded>>;

pub(crate) async fn handler(State(relay): State<Relay>, mut req: Request) -> Response {
    let h = req.headers();
    let accept = h.get(SEC_WEBSOCKET_KEY).map(|k| derive_accept_key(k.as_bytes()));
    let valid = req.method() == Method::GET
        && has_token(h, UPGRADE, "websocket")
        && has_token(h, CONNECTION, "upgrade")
        && h.get(SEC_WEBSOCKET_VERSION).is_some_and(|v| v == "13");
    let (true, Some(accept)) = (valid, accept) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let upgraded = hyper::upgrade::on(&mut req);
    tokio::spawn(async move {
        let Ok(io) = upgraded.await else { return };
        open(relay, WebSocketStream::from_raw_socket(TokioIo::new(io), Role::Server, Some(ws_config())).await).await;
    });
    (
        StatusCode::SWITCHING_PROTOCOLS,
        [(CONNECTION, "upgrade"), (UPGRADE, "websocket"), (SEC_WEBSOCKET_ACCEPT, accept.as_str())],
    )
        .into_response()
}

async fn read_proof(ws: &mut Ws, domain: &str, nonce: &str) -> Option<Proof> {
    loop {
        match ws.next().await?.ok()? {
            Message::Text(text) => {
                if text.len() > MAX_TEXT {
                    return None;
                }
                let proof: Proof = serde_json::from_str(text.as_str()).ok()?;
                return verify(&proof, domain, nonce).then_some(proof);
            }
            Message::Ping(_) | Message::Pong(_) => {}
            _ => return None,
        }
    }
}

/// The opening, then the tunnel for as long as the agent holds it.
async fn open(relay: Relay, mut ws: Ws) {
    let limits = &relay.cfg.limits;
    let mut bytes = [0u8; 32];
    if SystemRandom::new().fill(&mut bytes).is_err() {
        return;
    }
    let nonce = B64.encode(bytes);
    let hello = serde_json::to_string(&Nonce { nonce: nonce.clone() }).unwrap_or_default();
    if ws.send(Message::text(hello)).await.is_err() {
        return;
    }

    let proof = timeout(limits.opening_timeout, read_proof(&mut ws, &relay.cfg.domain, &nonce)).await;
    let Ok(Some(proof)) = proof else {
        close_with(ws, BAD_OPENING).await;
        return;
    };
    // Outside the opening's timeout: the account service has its own.
    let label = match relay.directory.address_for(&proof.key).await {
        Ok(Some(label)) => {
            relay.tunnels.remember(&proof.key, &label);
            label
        }
        Ok(None) => {
            // Also ends a live tunnel of this key, if there is one.
            relay.tunnels.forget(&proof.key);
            close_with(ws, UNKNOWN_KEY).await;
            return;
        }
        // An outage lets back only a key the relay has already seen.
        Err(_) => match relay.tunnels.remembered(&proof.key) {
            Some(label) => label,
            None => {
                close_with(ws, SERVICE_DOWN).await;
                return;
            }
        },
    };

    let (ours, theirs) = duplex(64 << 10);
    // yamux's own keep-alive waits a fixed 30 s for its ping; `pump` keeps the tunnel alive.
    let mut session = Session::new_client(ours, Config { enable_keepalive: false, ..Default::default() });
    let control = session.control();
    let (close, closed) = oneshot::channel();
    // The relay opens every stream; one the agent opens is dropped.
    let polling = tokio::spawn(async move { while let Some(Ok(_stream)) = session.next().await {} });
    // Registered before the agent hears its address, so a request sent the moment
    // it knows the address finds the tunnel.
    let (streams, sites) = (limits.streams_per_computer, limits.site_streams_per_computer);
    let gen = relay.tunnels.insert(&label, &proof.key, control, close, streams, sites);
    let assigned = Assigned { address: format!("{label}.{}", relay.cfg.domain) };
    let told = ws.send(Message::text(serde_json::to_string(&assigned).unwrap_or_default())).await;
    if told.is_ok() {
        pump(ws, theirs, limits.keepalive, closed).await;
    }
    polling.abort();
    relay.tunnels.remove(&label, gen);
}
