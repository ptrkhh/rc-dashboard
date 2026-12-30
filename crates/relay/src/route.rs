//! Per-request routing by `Host`, the proxy into a computer's tunnel and the two 503 pages.

use std::sync::Arc;

use axum::{
    body::Body,
    extract::{Request, State},
    http::{
        header::{HeaderName, CACHE_CONTROL, CONNECTION, CONTENT_LENGTH, CONTENT_TYPE, HOST, UPGRADE},
        uri::Authority,
        HeaderValue, StatusCode, Uri,
    },
    middleware::Next,
    response::{IntoResponse, Response},
};
use cdash_tunnel::http::{has_token, pipe, strip_hop_by_hop};
use hyper_util::rt::TokioIo;
use tokio::sync::OwnedSemaphorePermit;
use tokio_yamux::Control;

use crate::Relay;

pub(crate) const X_FRAME_OPTIONS: HeaderName = HeaderName::from_static("x-frame-options");

#[derive(Debug, PartialEq)]
pub enum Route {
    /// The relay's own routes.
    Own,
    /// A computer's address: this label.
    Computer(String),
    /// A name under the domain that cannot be a computer.
    NotConnected,
}

/// The `Host` header, else the URI authority (HTTP/2 has no `Host`), as a bare host:
/// no port, lower case, one final dot removed.
pub fn host_of(req: &Request) -> Option<String> {
    let authority = match req.headers().get(HOST) {
        Some(host) => host.to_str().ok()?.parse::<Authority>().ok()?,
        None => req.uri().authority()?.clone(),
    };
    let host = authority.host().to_ascii_lowercase();
    Some(host.strip_suffix('.').unwrap_or(&host).to_string())
}

pub fn route(domain: &str, host: Option<&str>) -> Route {
    let Some(under) = host
        .and_then(|h| h.strip_suffix(domain))
        .and_then(|rest| rest.strip_suffix('.'))
    else {
        return Route::Own;
    };
    if under.len() == 10 && under.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()) {
        Route::Computer(under.into())
    } else {
        Route::NotConnected
    }
}

/// The relay's own routes for its own names; a computer's name goes down its tunnel.
pub(crate) async fn by_host(State(relay): State<Relay>, req: Request, next: Next) -> Response {
    let domain = relay.cfg.domain.as_str();
    match route(domain, host_of(&req).as_deref()) {
        Route::Own => next.run(req).await,
        Route::Computer(label) => match relay.tunnels.get(&label) {
            Some((control, streams)) => match streams.try_acquire_owned() {
                Ok(permit) => proxy(&relay, &label, control, permit, req).await,
                Err(_) => {
                    (relay.cfg.log)(&format!("{label} {} 503 -", req.method()));
                    too_many()
                }
            },
            None => {
                (relay.cfg.log)(&format!("{label} {} 503 -", req.method()));
                not_connected(domain)
            }
        },
        Route::NotConnected => not_connected(domain),
    }
}

/// A page the relay makes itself. These answers skip the router's layers (`by_host`
/// runs first), so they carry their own headers; none has `Access-Control-Allow-Origin`.
fn own_page(status: StatusCode, page: String) -> Response {
    let headers = [
        (CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8")),
        (X_FRAME_OPTIONS, HeaderValue::from_static("DENY")),
        (CACHE_CONTROL, HeaderValue::from_static("no-store")),
    ];
    (status, headers, page).into_response()
}

/// The same bytes for every address, whether or not it exists. No
/// `Access-Control-Allow-Origin`: the page reads this answer as "offline".
fn not_connected(domain: &str) -> Response {
    own_page(
        // 503, not 502: Cloudflare puts its own page in place of an origin's 502 or 504.
        StatusCode::SERVICE_UNAVAILABLE,
        format!(
            "<!doctype html><meta charset=\"utf-8\"><title>Not connected</title>\
             <p>This computer isn't connected.</p><p><a href=\"https://{domain}/\">{domain}</a></p>"
        ),
    )
}

/// The computer already has as many streams open as one tunnel may carry.
fn too_many() -> Response {
    own_page(
        StatusCode::SERVICE_UNAVAILABLE,
        "<!doctype html><meta charset=\"utf-8\"><title>Too busy</title>\
         <p>Too many connections to this computer.</p>"
            .to_string(),
    )
}

/// Origin-form target and a `Host`: an HTTP/2 request names the host in its URI only.
fn prepare(req: &mut Request, keep_upgrade: bool) {
    if !req.headers().contains_key(HOST) {
        let host = req.uri().authority().and_then(|a| HeaderValue::from_str(a.as_str()).ok());
        if let Some(host) = host {
            req.headers_mut().insert(HOST, host);
        }
    }
    let target = req.uri().path_and_query().and_then(|pq| pq.as_str().parse::<Uri>().ok());
    if let Some(target) = target {
        *req.uri_mut() = target;
    }
    strip_hop_by_hop(req.headers_mut(), keep_upgrade);
}

/// Sends `req` down a new stream of the computer's tunnel and relays the answer.
/// Every failure is the "not connected" page. One log line per request: address, method, status
/// and the answer's `Content-Length` (shortcut: streamed bodies log "-"; count them
/// with a body wrapper if totals matter); an upgrade logs when its pipe ends.
/// `permit` is this request's place among the computer's streams: the connection task
/// holds it until the request is done, and an upgrade's pipe task until the pipe ends.
async fn proxy(relay: &Relay, label: &str, mut control: Control, permit: OwnedSemaphorePermit, mut req: Request) -> Response {
    let permit = Arc::new(permit);
    let method = req.method().clone();
    let log = |status: u16, bytes: &str| (relay.cfg.log)(&format!("{label} {method} {status} {bytes}"));
    let upgrade = req.headers().contains_key(UPGRADE) && has_token(req.headers(), CONNECTION, "upgrade");
    // Before sending: the visitor's side of an upgrade is taken off the request.
    let visitor = upgrade.then(|| hyper::upgrade::on(&mut req));
    prepare(&mut req, upgrade);

    let answer = async {
        let stream = cdash_tunnel::unstalled(control.open_stream().await.ok()?);
        let (mut sender, conn) = hyper::client::conn::http1::handshake::<_, Body>(TokioIo::new(stream)).await.ok()?;
        // An upgrade ends this task when the pipe takes over, so the pipe task holds the permit too.
        let held = permit.clone();
        tokio::spawn(async move {
            let _held = held;
            let _ = conn.with_upgrades().await;
        });
        sender.send_request(req).await.ok()
    }
    .await;
    let Some(mut resp) = answer else {
        log(503, "-");
        return not_connected(&relay.cfg.domain);
    };

    if resp.status() == StatusCode::SWITCHING_PROTOCOLS {
        // A 101 nobody asked for is not something to pass on.
        let Some(visitor) = visitor else {
            log(503, "-");
            return not_connected(&relay.cfg.domain);
        };
        let computer = hyper::upgrade::on(&mut resp);
        strip_hop_by_hop(resp.headers_mut(), true);
        let (log, label, method) = (relay.cfg.log.clone(), label.to_string(), method.clone());
        tokio::spawn(async move {
            let _held = permit;
            let totals = match tokio::join!(visitor, computer) {
                (Ok(visitor), Ok(computer)) => {
                    let (from_visitor, to_visitor) = tokio::io::split(TokioIo::new(visitor));
                    let (from_computer, to_computer) = tokio::io::split(TokioIo::new(computer));
                    let (mut up, mut down) = (0, 0);
                    // The pipe ends when either side does; a WebSocket has nothing left to say then.
                    tokio::select! {
                        _ = pipe(from_visitor, to_computer, &mut up) => {}
                        _ = pipe(from_computer, to_visitor, &mut down) => {}
                    }
                    format!("{up}/{down}")
                }
                _ => "-".to_string(),
            };
            log(&format!("{label} {method} 101 {totals}"));
        });
        return resp.map(|_| Body::empty());
    }

    strip_hop_by_hop(resp.headers_mut(), false);
    let bytes = resp
        .headers()
        .get(CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok()?.parse::<u64>().ok())
        .map_or("-".to_string(), |n| n.to_string());
    log(resp.status().as_u16(), &bytes);
    resp.map(Body::new)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, extract::Request};

    fn req(uri: &str, host: Option<&str>) -> Request {
        let mut b = Request::builder().uri(uri);
        if let Some(h) = host {
            b = b.header("host", h);
        }
        b.body(Body::empty()).unwrap()
    }

    #[test]
    fn routing_table() {
        let r = |h: Option<&str>| route("relay.test", h);
        for own in [None, Some("relay.test"), Some("relay"), Some("abcdefghij.relay.test.evil"), Some("evilrelay.test"), Some("[::1]")] {
            assert_eq!(r(own), Route::Own, "{own:?}");
        }
        assert_eq!(r(Some("abcdefghij.relay.test")), Route::Computer("abcdefghij".into()));
        assert_eq!(r(Some("0123456789.relay.test")), Route::Computer("0123456789".into()));
        for other in ["abc.relay.test", "abcdefghi_.relay.test", "a.abcdefghij.relay.test", "ABCDEFGHIJ.relay.test", "abcdefghijk.relay.test", ".relay.test"] {
            assert_eq!(r(Some(other)), Route::NotConnected, "{other}");
        }

        let h = |uri, host| host_of(&req(uri, host));
        assert_eq!(h("/", Some("ABCDEFGHIJ.Relay.Test.:443")).as_deref(), Some("abcdefghij.relay.test"));
        assert_eq!(h("/", Some("[::1]:8080")).as_deref(), Some("[::1]"));
        assert_eq!(h("http://X.Relay.Test./", None).as_deref(), Some("x.relay.test"));
        assert_eq!(h("/", None), None);
        assert_eq!(h("/", Some("not a host")), None);
    }
}
