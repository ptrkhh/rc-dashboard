//! The agent's end of the relay: one outbound WebSocket carrying yamux, each
//! stream the relay opens one HTTP connection to the relay app.

use crate::collect::term::PING_EVERY;
use axum::Router;
use cdash_relay_proto::{auth_header, WsIo};
use futures_util::StreamExt;
use std::net::SocketAddr;
use std::time::Duration;
use tokio::net::TcpStream;
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::{self, client::IntoClientRequest};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};
use tokio_yamux::{Session, StreamHandle};

const DIAL_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, PartialEq)]
pub enum DialError {
    /// 409: the relay has bound this name to another secret.
    Taken,
    /// 400: the relay refused the name.
    BadRequest,
    /// Anything else: network, TLS, the 10 s timeout, any other status.
    Unreachable(String),
}

/// An accepted tunnel, not yet serving.
pub struct Tunnel(WebSocketStream<MaybeTlsStream<TcpStream>>);

pub struct Running {
    /// Resolves once the tunnel is gone: dropped by the relay, or stopped.
    pub closed: JoinHandle<()>,
    /// `true`, or dropping it, cuts the tunnel and every connection on it.
    pub stop: watch::Sender<bool>,
}

pub async fn dial(url: &str, name: &str, secret: &str) -> Result<Tunnel, DialError> {
    let mut req = url.into_client_request().map_err(|e| DialError::Unreachable(e.to_string()))?;
    let auth = auth_header(name, secret).parse().map_err(|_| DialError::BadRequest)?;
    req.headers_mut().insert("authorization", auth);
    match tokio::time::timeout(DIAL_TIMEOUT, tokio_tungstenite::connect_async(req)).await {
        Ok(Ok((ws, _))) => Ok(Tunnel(ws)),
        Ok(Err(tungstenite::Error::Http(r))) if r.status() == 409 => Err(DialError::Taken),
        Ok(Err(tungstenite::Error::Http(r))) if r.status() == 400 => Err(DialError::BadRequest),
        Ok(Err(e)) => Err(DialError::Unreachable(e.to_string())),
        Err(_) => Err(DialError::Unreachable("timed out".into())),
    }
}

/// `true` on the channel, or its sender gone.
pub(super) async fn fired(mut rx: watch::Receiver<bool>) {
    let _ = rx.wait_for(|s| *s).await;
}

impl Tunnel {
    /// Serves `app` on every stream the relay opens until either end closes the
    /// tunnel, `stop` fires or `server_stop` does.
    pub fn serve(self, app: Router, server_stop: watch::Receiver<bool>) -> Running {
        let mut session = Session::new_server(WsIo::new(self.0, Some(PING_EVERY)), tokio_yamux::Config::default());
        let mut control = session.control();
        let (tx, rx) = mpsc::channel(64);
        // Not `with_graceful_shutdown`: a drain would wait on relay SSE and terminals.
        let http = tokio::spawn(async move {
            let _ = axum::serve(RelayListener(rx), app).await;
        });
        let mut drive = tokio::spawn(async move {
            while let Some(Ok(stream)) = session.next().await {
                if tx.send(stream).await.is_err() {
                    break;
                }
            }
        });
        let (stop, stop_rx) = watch::channel(false);
        let closed = tokio::spawn(async move {
            tokio::select! {
                _ = &mut drive => {}
                _ = fired(stop_rx) => {}
                _ = fired(server_stop) => {}
            }
            // close() only sends GoAway and lets open streams run on; dropping
            // the session closes the socket, which ends every relay connection now.
            control.close().await;
            drive.abort();
            // Its accept parks forever once the channel closes.
            http.abort();
        });
        Running { closed, stop }
    }
}

struct RelayListener(mpsc::Receiver<StreamHandle>);

impl axum::serve::Listener for RelayListener {
    type Io = StreamHandle;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (StreamHandle, SocketAddr) {
        match self.0.recv().await {
            Some(s) => (s, SocketAddr::from(([0, 0, 0, 0], 0))),
            None => std::future::pending().await,
        }
    }

    fn local_addr(&self) -> std::io::Result<SocketAddr> {
        Ok(SocketAddr::from(([0, 0, 0, 0], 0)))
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::auth::boot::PasswordPolicy;
    use crate::auth::login::PasswordState;
    use crate::auth::password::{hash_password, parse_hash};
    use crate::auth::session::RELAY_SESSION_TTL;
    use crate::http::serve::{relay_app, serve, tests::cfg_for, Bound};
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    use futures_util::StreamExt;
    use std::path::PathBuf;
    use std::time::Duration;

    const PW: &str = "a good long password";

    fn tempdir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cdash-tunnel-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("sessions")).unwrap();
        dir
    }

    pub(crate) async fn relay(tag: &str) -> cdash_relay::Bound {
        let state = tempdir(&format!("relay-{tag}")).join("relay-state.json");
        let cfg = cdash_relay::Config { bind: "127.0.0.1:0".parse().unwrap(), domain: "relay.test".into(), state };
        cdash_relay::serve(cfg).await.unwrap()
    }

    pub(crate) fn connect_url(r: &cdash_relay::Bound) -> String {
        format!("ws://{}{}", r.addr, cdash_relay_proto::CONNECT_PATH)
    }

    pub(crate) fn secret(byte: u8) -> String {
        URL_SAFE_NO_PAD.encode([byte; 32])
    }

    /// A browser at `pat.relay.test`, which resolves to the relay. Follows no
    /// redirect, so a 302 to `/login` is seen as one.
    fn browser(r: &cdash_relay::Bound) -> reqwest::Client {
        let c = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none());
        c.resolve("pat.relay.test", r.addr).build().unwrap()
    }

    fn at(r: &cdash_relay::Bound, path: &str) -> String {
        format!("http://pat.relay.test:{}{path}", r.addr.port())
    }

    struct Up {
        agent: Bound,
        tunnel: Running,
        /// Held: dropping the server's stop sender stops the tunnel.
        server_stop: watch::Sender<bool>,
    }

    /// An agent whose local auth is `none`, with `pat`'s tunnel serving the relay app.
    async fn up(r: &cdash_relay::Bound, tag: &str) -> Up {
        let agent = serve(cfg_for(tempdir(tag))).await.unwrap();
        let hash = parse_hash(&hash_password(PW).unwrap()).unwrap();
        let pw = PasswordState::new(PasswordPolicy { hash, secure_cookie: true, ttl: RELAY_SESSION_TTL }, 4);
        let (server_stop, stop_rx) = watch::channel(false);
        let app = relay_app(std::sync::Arc::clone(&agent.ctx), pw, stop_rx.clone());
        let tunnel = dial(&connect_url(r), "pat", &secret(1)).await.unwrap().serve(app, stop_rx);
        Up { agent, tunnel, server_stop }
    }

    /// Logs in through the relay; returns the `Cookie` value.
    async fn login(c: &reqwest::Client, r: &cdash_relay::Bound) -> String {
        let res = c.post(at(r, "/api/login")).json(&serde_json::json!({ "password": PW })).send().await.unwrap();
        assert_eq!(res.status(), 200);
        let set = res.headers()["set-cookie"].to_str().unwrap();
        assert!(set.contains("Max-Age=2592000"), "a 30-day relay session: {set}");
        set.split(';').next().unwrap().to_string()
    }

    #[tokio::test]
    async fn a_failing_wss_dial_is_unreachable_not_a_crypto_provider_panic() {
        // Accepts TCP, then closes: the dial gets as far as building the TLS client.
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((s, _)) = l.accept().await {
                drop(s);
            }
        });
        match dial(&format!("wss://{addr}/v1/connect"), "pat", &secret(1)).await.err() {
            Some(DialError::Unreachable(e)) => {
                // Without roots the dial stops before the provider is chosen and proves nothing.
                assert!(!e.contains("native root"), "this host has no CA roots to reach the TLS handshake: {e}");
            }
            other => panic!("{other:?}"),
        }
    }

    #[tokio::test]
    async fn dial_registers_and_serves_the_relay_app() {
        let r = relay("serves").await;
        let _up = up(&r, "serves").await;
        let c = browser(&r);
        let res = c.get(at(&r, "/api/sessions")).send().await.unwrap();
        assert_eq!(res.status(), 401);
        assert_eq!(res.json::<serde_json::Value>().await.unwrap(), serde_json::json!({ "error": "unauthorized" }));
        let res = c.get(at(&r, "/")).send().await.unwrap();
        assert_eq!((res.status().as_u16(), &res.headers()["location"]), (302, &"/login".parse::<reqwest::header::HeaderValue>().unwrap()));
        let cookie = login(&c, &r).await;
        let res = c.get(at(&r, "/api/sessions")).header("cookie", cookie).send().await.unwrap();
        assert_eq!(res.status(), 200);
    }

    #[tokio::test]
    async fn relay_traffic_never_reaches_the_local_router() {
        let r = relay("not-local").await;
        let up = up(&r, "not-local").await;
        let local = reqwest::get(format!("http://{}/api/sessions", up.agent.addr)).await.unwrap();
        assert_eq!(local.status(), 200, "local auth is none");
        let res = browser(&r).get(at(&r, "/api/sessions")).send().await.unwrap();
        assert_eq!(res.status(), 401, "the relay app has its own password guard");
    }

    #[tokio::test]
    async fn dial_errors_map_the_relay_answer() {
        let r = relay("errors").await;
        let _held = dial(&connect_url(&r), "pat", &secret(1)).await.unwrap();
        assert_eq!(dial(&connect_url(&r), "pat", &secret(2)).await.err(), Some(DialError::Taken));
        assert_eq!(dial(&connect_url(&r), "relay", &secret(2)).await.err(), Some(DialError::BadRequest));
        let closed = dial("ws://127.0.0.1:9/v1/connect", "pat", &secret(1)).await.err();
        assert!(matches!(closed, Some(DialError::Unreachable(_))), "{closed:?}");
    }

    /// A stand-in relay that reads raw WebSocket messages, so it answers Pings
    /// but never a yamux GoAway. Reports each Ping; its task ends with the socket.
    async fn stand_in() -> (Tunnel, tokio::sync::mpsc::UnboundedReceiver<()>, JoinHandle<()>) {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        let (seen, pings) = tokio::sync::mpsc::unbounded_channel();
        let open = tokio::spawn(async move {
            let mut ws = tokio_tungstenite::accept_async(l.accept().await.unwrap().0).await.unwrap();
            while let Some(Ok(m)) = ws.next().await {
                if m.is_ping() {
                    let _ = seen.send(());
                }
            }
        });
        (dial(&format!("ws://{addr}/v1/connect"), "pat", &secret(1)).await.unwrap(), pings, open)
    }

    #[tokio::test]
    async fn idle_tunnel_pings() {
        let (tunnel, mut pings, _open) = stand_in().await;
        let (_server_stop, stop_rx) = watch::channel(false);
        let _running = tunnel.serve(Router::new(), stop_rx);
        // No `timeout` around the tunnel: only its own timer may wake it.
        tokio::time::sleep(PING_EVERY + Duration::from_secs(1)).await;
        let mut n = 0;
        while pings.try_recv().is_ok() {
            n += 1;
        }
        assert!(n >= 2, "one Ping at once and one per PING_EVERY on an idle tunnel, got {n}");
    }

    #[tokio::test]
    async fn stop_closes_the_socket_without_waiting_for_the_relay() {
        // GoAway alone would hold the session open for yamux's 10 s write timeout.
        let (tunnel, _pings, open) = stand_in().await;
        let (_server_stop, stop_rx) = watch::channel(false);
        let running = tunnel.serve(Router::new(), stop_rx);
        running.stop.send(true).unwrap();
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert!(open.is_finished(), "the socket is closed at once");
    }

    #[tokio::test]
    async fn stop_cuts_relay_connections_at_once() {
        let r = relay("stop").await;
        let up = up(&r, "stop").await;
        let c = browser(&r);
        let cookie = login(&c, &r).await;
        let res = c.get(at(&r, "/api/notify")).header("cookie", cookie).send().await.unwrap();
        assert_eq!(res.status(), 200);
        let mut res = res;
        let notify = tokio::spawn(async move { while let Ok(Some(_)) = res.chunk().await {} });
        let Running { closed, stop } = up.tunnel;
        stop.send(true).unwrap();
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert!(closed.is_finished(), "closed resolves on stop");
        assert!(notify.is_finished(), "the relay-side /api/notify stream ends at once, not on a drain");
        drop(up.server_stop);
    }

    #[tokio::test]
    async fn closed_resolves_when_the_session_ends_and_drops_the_app() {
        let r = relay("closed").await;
        let marker = std::sync::Arc::new(());
        let app = Router::new().layer(axum::Extension(std::sync::Arc::clone(&marker)));
        let (_stop1, stop_rx) = watch::channel(false);
        let first = dial(&connect_url(&r), "pat", &secret(1)).await.unwrap().serve(app, stop_rx);
        let app_gone = std::sync::Arc::downgrade(&marker);
        drop(marker);
        // The relay drops a host's tunnel when the same name dials again.
        let (server_stop, stop_rx) = watch::channel(false);
        let second = dial(&connect_url(&r), "pat", &secret(1)).await.unwrap().serve(Router::new(), stop_rx);
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert!(first.closed.is_finished(), "the replaced tunnel's session ended");
        assert!(app_gone.upgrade().is_none(), "its serve task, and with it the app, is gone too");

        server_stop.send(true).unwrap();
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert!(second.closed.is_finished(), "the server's stop ends the tunnel");
    }
}
