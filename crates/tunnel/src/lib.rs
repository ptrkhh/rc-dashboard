//! Both ends of the relay tunnel: the opening's messages, close codes, signing, the
//! pump that carries yamux bytes over a WebSocket, and the agent's side of the dial.

pub mod http;

use std::{
    fmt::Display,
    future::{pending, poll_fn, Future},
    pin::{pin, Pin},
    time::Duration,
};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use futures_util::{SinkExt, StreamExt};
use hyper_util::{rt::TokioIo, service::TowerToHyperService};
use ring::{
    rand::SystemRandom,
    signature::{
        EcdsaKeyPair, KeyPair, UnparsedPublicKey, ECDSA_P256_SHA256_FIXED,
        ECDSA_P256_SHA256_FIXED_SIGNING,
    },
};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use tokio::{
    io::{duplex, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, DuplexStream, ReadBuf},
    net::TcpStream,
    sync::oneshot,
    task::JoinSet,
    time::{interval_at, timeout, Instant},
};
use tokio_tungstenite::{
    tungstenite::{
        client::IntoClientRequest,
        handshake::client::Request,
        http::header::USER_AGENT,
        protocol::{frame::coding::CloseCode, CloseFrame, WebSocketConfig},
        Message,
    },
    MaybeTlsStream, WebSocketStream,
};

pub const PATH: &str = "/tunnel/1";
/// The longest text message of the opening.
pub const MAX_TEXT: usize = 16384;
pub const BAD_OPENING: u16 = 4000;
pub const REPLACED: u16 = 4001;
pub const UNKNOWN_KEY: u16 = 4002;
pub const SERVICE_DOWN: u16 = 4003;

/// The most bytes one binary message carries.
const CHUNK: usize = 16 << 10;
/// How long a closing side waits for the other's Close before it lets go.
const CLOSE_GRACE: Duration = Duration::from_secs(2);

#[derive(Serialize, Deserialize)]
pub struct Nonce {
    pub nonce: String,
}
#[derive(Serialize, Deserialize)]
pub struct Proof {
    pub key: String,
    pub sig: String,
}
#[derive(Serialize, Deserialize)]
pub struct Assigned {
    pub address: String,
}

/// What the agent signs: the relay's domain and the relay's nonce, so a signature
/// is good for one relay and one opening.
pub fn signed_bytes(domain: &str, nonce: &str) -> Vec<u8> {
    format!("cdash-tunnel/1\n{domain}\n{nonce}").into_bytes()
}

/// `pkcs8_b64` is base64url without padding, as the agent stores it.
pub fn sign(pkcs8_b64: &str, domain: &str, nonce: &str) -> Result<Proof, String> {
    let pkcs8 = B64
        .decode(pkcs8_b64)
        .map_err(|_| "the tunnel key is not base64".to_string())?;
    let rng = SystemRandom::new();
    let pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &pkcs8, &rng)
        .map_err(|_| "the tunnel key is not a P-256 key".to_string())?;
    let sig = pair
        .sign(&rng, &signed_bytes(domain, nonce))
        .map_err(|_| "signing failed".to_string())?;
    Ok(Proof {
        key: B64.encode(pair.public_key().as_ref()),
        sig: B64.encode(sig.as_ref()),
    })
}

/// False for anything that does not verify, a key that is no P-256 point included.
pub fn verify(p: &Proof, domain: &str, nonce: &str) -> bool {
    let (Ok(key), Ok(sig)) = (B64.decode(&p.key), B64.decode(&p.sig)) else {
        return false;
    };
    UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, key)
        .verify(&signed_bytes(domain, nonce), &sig)
        .is_ok()
}

pub fn ws_config() -> WebSocketConfig {
    WebSocketConfig::default()
        .max_message_size(Some(64 << 10))
        .max_frame_size(Some(64 << 10))
}

fn code_of(frame: Option<CloseFrame>) -> Option<u16> {
    frame.map(|f| f.code.into())
}

/// Sends Close(`code`) and waits briefly for the peer's Close, so closing the socket
/// does not reset the frame in flight. Returns the code the peer answered with.
pub async fn close_with<S: AsyncRead + AsyncWrite + Unpin>(
    mut ws: WebSocketStream<S>,
    code: u16,
) -> Option<u16> {
    let frame = CloseFrame {
        code: CloseCode::from(code),
        reason: "".into(),
    };
    timeout(CLOSE_GRACE, async {
        ws.close(Some(frame)).await.ok()?;
        while let Some(Ok(msg)) = ws.next().await {
            if let Message::Close(frame) = msg {
                return code_of(frame);
            }
        }
        None
    })
    .await
    .ok()
    .flatten()
}

/// Carries `io`'s bytes as binary messages of at most 16 KiB, both ways. Pings every
/// `keepalive` and gives up after 3 × `keepalive` with nothing received. On `close`,
/// sends Close(code) and returns. Returns the peer's close code, if it sent one.
pub async fn pump<S: AsyncRead + AsyncWrite + Unpin>(
    ws: WebSocketStream<S>,
    io: DuplexStream,
    keepalive: Duration,
    close: oneshot::Receiver<u16>,
) -> Option<u16> {
    enum End {
        Peer(Option<u16>),
        Ours(u16),
        Gone,
    }
    let (mut sink, mut stream) = ws.split();
    let (mut from_io, mut to_io) = tokio::io::split(io);

    // The two directions are separate futures: one stuck on a full buffer must not
    // stop the other, or two busy ends could wait on each other for ever.
    let outbound = async {
        let mut buf = vec![0u8; CHUNK];
        let mut ping = interval_at(Instant::now() + keepalive, keepalive);
        loop {
            tokio::select! {
                n = from_io.read(&mut buf) => match n {
                    Ok(n) if n > 0 => {
                        if sink.send(Message::binary(buf[..n].to_vec())).await.is_err() {
                            return End::Gone;
                        }
                    }
                    _ => return End::Ours(CloseCode::Normal.into()),
                },
                _ = ping.tick() => {
                    if sink.send(Message::Ping(Default::default())).await.is_err() {
                        return End::Gone;
                    }
                }
            }
        }
    };
    let inbound = async {
        loop {
            match timeout(keepalive * 3, stream.next()).await {
                Ok(Some(Ok(Message::Binary(bytes)))) => {
                    if to_io.write_all(&bytes).await.is_err() {
                        return End::Ours(CloseCode::Normal.into());
                    }
                }
                Ok(Some(Ok(Message::Close(frame)))) => return End::Peer(code_of(frame)),
                // A ping, a pong or a stray text message: it restarts the wait, which is the point.
                Ok(Some(Ok(_))) => {}
                // Silence for 3 intervals, an error, or the end of the stream.
                _ => return End::Gone,
            }
        }
    };
    let asked = async {
        match close.await {
            Ok(code) => code,
            // The sender went away without a code: nobody asked for a close.
            Err(_) => std::future::pending().await,
        }
    };
    let end = tokio::select! {
        end = outbound => end,
        end = inbound => end,
        code = asked => End::Ours(code),
    };
    match end {
        End::Peer(code) => {
            // tungstenite has queued the reply to the peer's Close; send it.
            let _ = timeout(CLOSE_GRACE, sink.flush()).await;
            code
        }
        End::Ours(code) => close_with(sink.reunite(stream).ok()?, code).await,
        End::Gone => None,
    }
}

#[derive(Debug)]
pub enum DialError {
    Closed(Option<u16>),
    Other(String),
}

fn other(e: impl Display) -> DialError {
    DialError::Other(e.to_string())
}

/// The next text message of the opening, parsed. A close is `Closed(code)`.
async fn read_json<T: DeserializeOwned, S: AsyncRead + AsyncWrite + Unpin>(
    ws: &mut WebSocketStream<S>,
) -> Result<T, DialError> {
    loop {
        match ws.next().await {
            Some(Ok(Message::Text(text))) => {
                return serde_json::from_str(text.as_str()).map_err(other)
            }
            Some(Ok(Message::Close(frame))) => return Err(DialError::Closed(code_of(frame))),
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
            Some(Ok(_)) => {
                return Err(DialError::Other(
                    "the relay sent an unexpected message".into(),
                ))
            }
            Some(Err(e)) => return Err(other(e)),
            None => return Err(DialError::Closed(None)),
        }
    }
}

/// The agent's side of the opening: dial `url` with `User-Agent`, sign the nonce,
/// read the address. A close during the opening is `Closed(code)`.
pub async fn connect(
    url: &str,
    domain: &str,
    pkcs8_b64: &str,
    user_agent: &str,
) -> Result<(WebSocketStream<MaybeTlsStream<TcpStream>>, String), DialError> {
    let (ws, _) = tokio_tungstenite::connect_async_with_config(
        request(url, user_agent)?,
        Some(ws_config()),
        false,
    )
    .await
    .map_err(other)?;
    open(ws, domain, pkcs8_b64).await
}

/// The request `connect` opens the WebSocket with.
pub fn request(url: &str, user_agent: &str) -> Result<Request, DialError> {
    let mut request = url.into_client_request().map_err(other)?;
    request
        .headers_mut()
        .insert(USER_AGENT, user_agent.parse().map_err(other)?);
    Ok(request)
}

/// The rest of `connect`, over a WebSocket its caller opened with `request` and
/// `ws_config`.
pub async fn open(
    mut ws: WebSocketStream<MaybeTlsStream<TcpStream>>,
    domain: &str,
    pkcs8_b64: &str,
) -> Result<(WebSocketStream<MaybeTlsStream<TcpStream>>, String), DialError> {
    let nonce: Nonce = read_json(&mut ws).await?;
    let proof = sign(pkcs8_b64, domain, &nonce.nonce).map_err(DialError::Other)?;
    ws.send(Message::text(serde_json::to_string(&proof).map_err(other)?))
        .await
        .map_err(other)?;
    let assigned: Assigned = read_json(&mut ws).await?;
    Ok((ws, assigned.address))
}

/// `stream` as a pipe that takes what the tunnel has for it even while nobody reads
/// the pipe. tokio-yamux hands a stream its frames through a queue of 8 and reads
/// nothing more from the tunnel while one stream's queue is full, so one visitor who
/// stops reading (a phone asleep with a chat open) would hold up every other stream.
/// What waits here is still bounded by the stream's window (256 KiB): the window only
/// reopens as the pipe is read.
pub fn unstalled(stream: tokio_yamux::StreamHandle) -> DuplexStream {
    let (ours, theirs) = duplex(CHUNK);
    tokio::spawn(async move {
        let (mut from_stream, mut to_stream) = tokio::io::split(stream);
        let (mut from_pipe, mut to_pipe) = tokio::io::split(ours);
        let down = async {
            let mut buf = vec![0u8; CHUNK];
            while let Ok(n @ 1..) = from_stream.read(&mut buf).await {
                let mut write = pin!(to_pipe.write_all(&buf[..n]));
                let wrote = poll_fn(|cx| {
                    let wrote = write.as_mut().poll(cx);
                    if wrote.is_pending() {
                        // An empty read moves this stream's frames off the session's queue.
                        let _ = Pin::new(&mut from_stream).poll_read(cx, &mut ReadBuf::new(&mut []));
                    }
                    wrote
                })
                .await;
                if wrote.is_err() {
                    return;
                }
            }
            // The stream is over; the pipe's own end is what ends the task.
            let _ = to_pipe.shutdown().await;
            pending().await
        };
        let up = async {
            let _ = tokio::io::copy(&mut from_pipe, &mut to_stream).await;
            let _ = to_stream.shutdown().await;
        };
        tokio::select! {
            () = down => {}
            () = up => {}
        }
    });
    theirs
}

/// Drives a yamux server session and serves each stream the relay opens as one
/// HTTP/1.1 connection, upgrades included, with `router`. Returns when the session ends.
pub async fn serve_streams(mut session: tokio_yamux::Session<DuplexStream>, router: axum::Router) {
    // Dropping the set aborts every connection still open when the session ends.
    let mut connections = JoinSet::new();
    loop {
        tokio::select! {
            stream = session.next() => {
                let Some(Ok(stream)) = stream else { break };
                let service = TowerToHyperService::new(router.clone());
                connections.spawn(async move {
                    let _ = hyper::server::conn::http1::Builder::new()
                        .serve_connection(TokioIo::new(unstalled(stream)), service)
                        .with_upgrades()
                        .await;
                });
            }
            // Reap finished connections so the set does not grow with every request.
            Some(_) = connections.join_next(), if !connections.is_empty() => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
    use ring::{
        rand::SystemRandom,
        signature::{EcdsaKeyPair, ECDSA_P256_SHA256_FIXED_SIGNING},
    };

    fn new_key() -> String {
        let doc =
            EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &SystemRandom::new())
                .unwrap();
        B64.encode(doc.as_ref())
    }

    #[test]
    fn a_signature_holds_only_for_its_key_domain_and_nonce() {
        let (k, other) = (new_key(), new_key());
        let proof = sign(&k, "relay.test", "n1").unwrap();
        assert!(
            verify(&proof, "relay.test", "n1"),
            "the signature holds for what it signed"
        );
        assert!(
            !verify(&proof, "other.test", "n1"),
            "not for another domain"
        );
        assert!(!verify(&proof, "relay.test", "n2"), "not for another nonce");
        let theirs = sign(&other, "relay.test", "n1").unwrap();
        let swapped = Proof {
            key: proof.key.clone(),
            sig: theirs.sig,
        };
        assert!(
            !verify(&swapped, "relay.test", "n1"),
            "not for another key's signature"
        );
        assert!(sign("not base64 !", "relay.test", "n1").is_err());
        assert!(sign(&B64.encode(b"not pkcs8"), "relay.test", "n1").is_err());
        for key in [
            "",
            "AAAA",
            &B64.encode([4u8; 65]),
            &B64.encode([0u8; 65]),
            "***",
        ] {
            let bad = Proof {
                key: key.to_string(),
                sig: proof.sig.clone(),
            };
            assert!(
                !verify(&bad, "relay.test", "n1"),
                "a key that is not a P-256 point is refused: {key:?}"
            );
        }
        let short = Proof {
            key: proof.key.clone(),
            sig: B64.encode([1u8; 10]),
        };
        assert!(
            !verify(&short, "relay.test", "n1"),
            "a signature of the wrong length is refused"
        );
        assert_eq!(
            signed_bytes("relay.test", "n1"),
            b"cdash-tunnel/1\nrelay.test\nn1"
        );
    }
}
