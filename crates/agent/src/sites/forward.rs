//! Passes one request on to a website on localhost, and rewrites what would break at the
//! site's address or reach past it.

use crate::sites::{address::Site, sessions::Live};
use axum::{
    body::{Body, Bytes},
    http::{
        header::{
            ACCEPT_ENCODING, CACHE_CONTROL, CONNECTION, CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_SECURITY_POLICY, COOKIE, HOST,
            LOCATION, ORIGIN, REFERER, SET_COOKIE, UPGRADE,
        },
        HeaderMap, HeaderName, HeaderValue, Request, Response, StatusCode, Version,
    },
};
use cdash_tunnel::http::{has_token, pipe, strip_hop_by_hop};
use futures_util::{stream, StreamExt};
use hyper_util::rt::TokioIo;
use std::future::Future;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::time::Duration;
use tokio::net::TcpStream;

/// Goes in front of a site's service worker, so that it runs first. An offline-ready site's worker
/// answers every page load from its own store, `/.cdash/enter` too, and the code would never arrive.
/// With navigation preload the browser has sent the code already, and it works once: that answer is taken.
/// Else it is handed in as no page load, because Firefox does not send one on as such, and `enter` tells them apart.
/// Where the worker's own CSP forbids that, the browser is sent there once more, with a `&` to know it by, and left alone.
const WORKER_GUARD: &str = "addEventListener('fetch',e=>{const u=e.request.url;if(new URL(u).pathname==='/.cdash/enter'){\
    e.stopImmediatePropagation();if(!u.endsWith('&'))e.respondWith(e.preloadResponse.then(r=>r||\
    fetch(u).then(r=>r.ok?Response.redirect('/'):r,()=>Response.redirect(u+'&'))))}});";

/// Nothing accepts on the port, it broke off before an answer, or the sign-in ended while one was awaited.
#[derive(Debug)]
pub struct Unanswered;

/// Tries 127.0.0.1, then [::1]. The request's target must be origin-form.
pub async fn send(port: u16, req: Request<Body>) -> Result<Response<Body>, Unanswered> {
    send_until(port, req, std::future::pending()).await
}

/// `send`, but the connection is dropped when `end` resolves, whatever it is doing then.
async fn send_until(port: u16, req: Request<Body>, end: impl Future<Output = ()> + Send + 'static) -> Result<Response<Body>, Unanswered> {
    let stream = match TcpStream::connect((Ipv4Addr::LOCALHOST, port)).await {
        Ok(stream) => stream,
        Err(_) => TcpStream::connect((Ipv6Addr::LOCALHOST, port)).await.map_err(|_| Unanswered)?,
    };
    let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream)).await.map_err(|_| Unanswered)?;
    tokio::spawn(async move {
        tokio::select! {
            _ = conn.with_upgrades() => {}
            _ = end => {}
        }
    });
    let resp = sender.send_request(req).await.map_err(|_| Unanswered)?;
    Ok(resp.map(Body::new))
}

/// For pieces of headers and of the site's own address, so it cannot fail.
fn value(bytes: impl AsRef<[u8]>) -> HeaderValue {
    HeaderValue::from_bytes(bytes.as_ref()).expect("made of header values")
}

/// The pieces of a header between `sep`s, without empty ones. Bytes, so what is not ASCII stays as it came.
fn pieces(header: &[u8], sep: u8) -> impl Iterator<Item = &[u8]> {
    header.split(move |&b| b == sep).map(<[u8]>::trim_ascii).filter(|p| !p.is_empty())
}

pub fn to_site(headers: &mut HeaderMap, site: &Site) {
    let local = format!("localhost:{}", site.port);
    headers.insert(HOST, value(&local));
    for name in [ORIGIN, REFERER] {
        let url = headers
            .get(&name)
            .and_then(|v| v.to_str().ok()?.strip_prefix(&site.origin))
            .filter(|path| path.is_empty() || path.starts_with('/'))
            .map(|path| value(format!("http://{local}{path}")));
        if let Some(url) = url {
            headers.insert(name, url);
        }
    }
    // Our own cookies open this site to whoever holds them: the site gets none.
    let cookies = headers
        .get_all(COOKIE)
        .iter()
        .flat_map(|v| pieces(v.as_bytes(), b';'))
        .filter(|c| !c.starts_with(b"__Host-cdash"))
        .collect::<Vec<_>>()
        .join(&b"; "[..]);
    if cookies.is_empty() {
        headers.remove(COOKIE);
    } else {
        headers.insert(COOKIE, value(cookies));
    }
    let edge: Vec<HeaderName> = headers
        .keys()
        .filter(|n| n.as_str().starts_with("cf-") || n.as_str().starts_with("x-forwarded-"))
        .cloned()
        .collect();
    for name in edge {
        headers.remove(name);
    }
}

pub fn from_site(headers: &mut HeaderMap, site: &Site) {
    for name in [
        "x-frame-options",
        "clear-site-data",
        "cdn-cache-control",
        "cloudflare-cdn-cache-control",
        "surrogate-control",
    ] {
        headers.remove(name);
    }

    // Cloudflare keeps a copy of a plain `no-cache` answer, and `no_store` leaves it as it is.
    let cache: Vec<&str> = headers.get_all(CACHE_CONTROL).iter().filter_map(|v| v.to_str().ok()).collect();
    let says = |name: &str| {
        cache
            .iter()
            .flat_map(|v| v.split(','))
            .any(|d| d.split('=').next().unwrap_or_default().trim().eq_ignore_ascii_case(name))
    };
    if says("no-cache") && !says("private") && !says("no-store") {
        let private = value(format!("{}, private", cache.join(", ")));
        headers.insert(CACHE_CONTROL, private);
    }

    let mut policies: Vec<HeaderValue> = headers
        .get_all(CONTENT_SECURITY_POLICY)
        .iter()
        .filter_map(|v| {
            // One header may carry several policies.
            let kept = pieces(v.as_bytes(), b',')
                .map(|policy| {
                    pieces(policy, b';')
                        .filter(|d| {
                            let name = d.split(u8::is_ascii_whitespace).next().unwrap_or_default();
                            !name.eq_ignore_ascii_case(b"frame-ancestors")
                        })
                        .collect::<Vec<_>>()
                        .join(&b"; "[..])
                })
                .filter(|policy| !policy.is_empty())
                .collect::<Vec<_>>()
                .join(&b", "[..]);
            (!kept.is_empty()).then(|| value(kept))
        })
        .collect();
    policies.push(value(format!("frame-ancestors 'self' {}", site.framers.join(" "))));
    headers.remove(CONTENT_SECURITY_POLICY);
    for policy in policies {
        headers.append(CONTENT_SECURITY_POLICY, policy);
    }

    if let Some(path) = headers.get(LOCATION).and_then(|v| own_path(v.to_str().ok()?, site.port)) {
        headers.insert(LOCATION, value(path));
    }

    // At `<port>.localhost` the dashboard and the site are two sites to the browser, so
    // the frame only gets back a cookie that says it may. At a port of its own they are one,
    // and WebKit keeps no `Secure` cookie over http.
    let local = site.origin.starts_with("http://");
    let cross_site = local && !site.origin.starts_with("http://localhost:");
    let dropped: &[&str] = if local { &["domain", "samesite", "secure", "partitioned"] } else { &["domain"] };
    let cookies: Vec<HeaderValue> = headers
        .get_all(SET_COOKIE)
        .iter()
        .map(|v| {
            let mut parts = v.as_bytes().split(|&b| b == b';').map(<[u8]>::trim_ascii);
            // The first is `name=value`, whatever the name.
            let mut kept = vec![parts.next().unwrap_or_default()];
            kept.extend(parts.filter(|a| {
                let name = a.split(|&b| b == b'=').next().unwrap_or_default().trim_ascii();
                !a.is_empty() && !dropped.iter().any(|d| name.eq_ignore_ascii_case(d.as_bytes()))
            }));
            if cross_site {
                kept.extend([&b"SameSite=None"[..], b"Secure", b"Partitioned"]);
            }
            value(kept.join(&b"; "[..]))
        })
        .collect();
    headers.remove(SET_COOKIE);
    for cookie in cookies {
        headers.append(SET_COOKIE, cookie);
    }
}

/// The path of a redirect to the site's own port on this computer, which the visitor cannot reach by that name.
fn own_path(location: &str, port: u16) -> Option<String> {
    let rest = location.strip_prefix("http:").unwrap_or(location).strip_prefix("//")?;
    let rest = ["localhost", "127.0.0.1", "[::1]"].iter().find_map(|host| rest.strip_prefix(host))?;
    let path = rest.strip_prefix(&format!(":{port}"))?;
    match path.as_bytes() {
        // Alone, a path that starts with two slashes (a backslash counts) names a host.
        [b'/', b'/' | b'\\', ..] => Some(format!("/.{path}")),
        [b'/', ..] => Some(path.into()),
        [] | [b'?' | b'#', ..] => Some(format!("/{path}")),
        _ => None,
    }
}

async fn ended(live: Live, recheck: Duration) {
    while live() {
        tokio::time::sleep(recheck).await;
    }
}

/// `recheck`: how often an open connection asks `live`.
pub async fn forward(site: &Site, live: Live, recheck: Duration, mut req: Request<Body>) -> Result<Response<Body>, Unanswered> {
    let upgrade = req.headers().contains_key(UPGRADE) && has_token(req.headers(), CONNECTION, "upgrade");
    // Before sending: the visitor's side of an upgrade is taken off the request.
    let visitor = upgrade.then(|| hyper::upgrade::on(&mut req));
    strip_hop_by_hop(req.headers_mut(), upgrade);
    to_site(req.headers_mut(), site);
    let worker = req.headers().get("service-worker").is_some_and(|v| v == "script");
    if worker {
        req.headers_mut().insert(ACCEPT_ENCODING, HeaderValue::from_static("identity"));
    }

    // The connection ends with the sign-in too, or an upload would go on reaching the site.
    let mut resp = tokio::select! {
        resp = send_until(site.port, req, ended(Live::clone(&live), recheck)) => resp?,
        // Connecting is not in that task, and hangs when a stuck site's backlog is full.
        _ = ended(Live::clone(&live), recheck) => return Err(Unanswered),
    };
    // hyper answers the visitor in this version, and in HTTP/1.0 a body of unknown length ends
    // by closing: a cut one would look whole.
    *resp.version_mut() = Version::HTTP_11;
    let switching = resp.status() == StatusCode::SWITCHING_PROTOCOLS;
    strip_hop_by_hop(resp.headers_mut(), switching);
    from_site(resp.headers_mut(), site);

    if switching {
        // A 101 nobody asked for is not something to pass on.
        let visitor = visitor.ok_or(Unanswered)?;
        let server = hyper::upgrade::on(&mut resp);
        tokio::spawn(async move {
            let piped = async {
                let (Ok(visitor), Ok(server)) = tokio::join!(visitor, server) else { return };
                let (from_visitor, to_visitor) = tokio::io::split(TokioIo::new(visitor));
                let (from_server, to_server) = tokio::io::split(TokioIo::new(server));
                let (mut up, mut down) = (0, 0);
                // The pipe ends when either side does; a WebSocket has nothing left to say then.
                tokio::select! {
                    _ = pipe(from_visitor, to_server, &mut up) => {}
                    _ = pipe(from_server, to_visitor, &mut down) => {}
                }
            };
            tokio::select! {
                _ = piped => {}
                _ = ended(live, recheck) => {}
            }
        });
        return Ok(resp.map(|_| Body::empty()));
    }

    let guard = worker && resp.status().is_success() && !resp.headers().contains_key(CONTENT_ENCODING);
    if guard {
        resp.headers_mut().remove(CONTENT_LENGTH);
    }
    let first = stream::iter(guard.then(|| Ok(Bytes::from_static(WORKER_GUARD.as_bytes()))));
    let still = Live::clone(&live);
    // `take_until` ends a body as if it were whole: an error says it was cut.
    let cut = stream::once(async move { (!still()).then(|| Err(axum::Error::new("the sign-in ended"))) })
        .filter_map(std::future::ready);
    Ok(resp.map(|body| Body::from_stream(first.chain(body.into_data_stream().take_until(ended(live, recheck))).chain(cut))))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sites::address::{on_own_port, on_this_machine, through_relay};
    use axum::{
        extract::ws::{WebSocket, WebSocketUpgrade},
        http::{HeaderName, HeaderValue, StatusCode},
        response::IntoResponse,
        Router,
    };
    use futures_util::{stream, SinkExt, StreamExt};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};
    use tokio::sync::{oneshot, Notify};
    use tokio::time::timeout;
    use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message};

    const PROTOCOL: &str = "v1.kernel.websocket.jupyter.org";

    fn relayed() -> Site {
        through_relay("abcdefghij.relay.test", Some("abcdefghij-8888.relay.test")).unwrap()
    }

    fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.append(HeaderName::from_bytes(k.as_bytes()).unwrap(), HeaderValue::from_bytes(v.as_bytes()).unwrap());
        }
        h
    }

    fn all<'a>(h: &'a HeaderMap, name: &str) -> Vec<&'a str> {
        h.get_all(name).iter().map(|v| std::str::from_utf8(v.as_bytes()).unwrap()).collect()
    }

    /// The answer's `name` headers after `from_site`.
    fn answered(site: &Site, name: &str, values: &[&str]) -> Vec<String> {
        let mut h = headers(&values.iter().map(|v| (name, *v)).collect::<Vec<_>>());
        from_site(&mut h, site);
        all(&h, name).into_iter().map(String::from).collect()
    }

    #[test]
    fn a_request_looks_local_to_the_site() {
        let site = relayed();
        let mut h = headers(&[
            ("host", "abcdefghij-8888.relay.test"),
            ("origin", "https://abcdefghij-8888.relay.test"),
            ("referer", "https://abcdefghij-8888.relay.test/lab?x=1"),
            ("cookie", "a=1; __Host-cdash_site=s; b=2"),
            ("cookie", "__Host-cdash_other=t; c=é"),
            ("cf-connecting-ip", "192.0.2.1"),
            ("cf-ray", "1"),
            ("x-forwarded-for", "192.0.2.1"),
            ("x-forwarded-proto", "https"),
            ("accept-encoding", "gzip"),
        ]);
        to_site(&mut h, &site);
        assert_eq!(all(&h, "host"), ["localhost:8888"]);
        assert_eq!(all(&h, "origin"), ["http://localhost:8888"]);
        assert_eq!(all(&h, "referer"), ["http://localhost:8888/lab?x=1"]);
        assert_eq!(all(&h, "cookie"), ["a=1; b=2; c=é"]);
        assert_eq!(all(&h, "accept-encoding"), ["gzip"]);
        assert_eq!(h.len(), 5, "{h:?}");

        let other = "https://abcdefghij-8888.relay.test.evil/";
        let mut h = headers(&[("origin", "null"), ("referer", other), ("cookie", "__Host-cdash_site=s")]);
        to_site(&mut h, &site);
        assert_eq!(all(&h, "origin"), ["null"]);
        assert_eq!(all(&h, "referer"), [other]);
        assert!(!h.contains_key("cookie"), "a header with only our cookie goes");
    }

    #[test]
    fn what_reaches_past_the_sites_own_address_is_taken_out() {
        let site = relayed();
        let mut h = headers(&[
            ("x-frame-options", "DENY"),
            ("clear-site-data", "\"*\""),
            ("cdn-cache-control", "max-age=60"),
            ("cloudflare-cdn-cache-control", "max-age=60"),
            ("surrogate-control", "max-age=60"),
            ("content-security-policy-report-only", "frame-ancestors 'none'"),
            ("content-encoding", "gzip"),
            ("etag", "\"1\""),
        ]);
        from_site(&mut h, &site);
        let mut names: Vec<_> = h.keys().map(|k| k.as_str()).collect();
        names.sort();
        assert_eq!(names, ["content-encoding", "content-security-policy", "content-security-policy-report-only", "etag"]);
        assert_eq!(all(&h, "content-security-policy-report-only"), ["frame-ancestors 'none'"]);

        assert_eq!(answered(&site, "cache-control", &["no-cache"]), ["no-cache, private"]);
        assert_eq!(answered(&site, "cache-control", &["max-age=0", "No-Cache"]), ["max-age=0, No-Cache, private"]);
        for kept in ["private, no-cache", "no-cache, no-store", "no-store", "max-age=600"] {
            assert_eq!(answered(&site, "cache-control", &[kept]), [kept]);
        }
    }

    #[test]
    fn only_the_dashboard_and_the_site_may_frame_it() {
        let site = relayed();
        let ours = "frame-ancestors 'self' https://abcdefghij.relay.test";
        let csp = |values: &[&str]| answered(&site, "content-security-policy", values);
        assert_eq!(csp(&[]), [ours]);
        assert_eq!(csp(&["frame-ancestors 'self'; default-src 'none'"]), ["default-src 'none'", ours]);
        assert_eq!(csp(&["frame-ancestors 'none'", "img-src *; frame-ancestors 'none';"]), ["img-src *", ours]);
        assert_eq!(
            csp(&["frame-ancestors 'none', default-src 'none'; Frame-Ancestors 'none', img-src *"]),
            ["default-src 'none', img-src *", ours]
        );
        let local = on_this_machine(Some("8888.localhost:23274")).unwrap();
        assert_eq!(
            answered(&local, "content-security-policy", &[]),
            ["frame-ancestors 'self' http://localhost:23274 http://127.0.0.1:23274 http://tauri.localhost"]
        );
    }

    #[test]
    fn a_redirect_to_the_sites_own_port_loses_its_host() {
        let site = relayed();
        for (from, to) in [
            ("http://localhost:8888/lab", "/lab"),
            ("http://127.0.0.1:8888/lab", "/lab"),
            ("http://[::1]:8888/lab", "/lab"),
            ("//localhost:8888/lab", "/lab"),
            ("http://localhost:8888", "/"),
            ("http://localhost:8888?next=1", "/?next=1"),
            // Without the dot these would name another host.
            ("http://localhost:8888//example.com/", "/.//example.com/"),
            ("http://localhost:8888/\\example.com/", "/./\\example.com/"),
        ] {
            assert_eq!(answered(&site, "location", &[from]), [to], "{from}");
        }
        for kept in ["http://localhost:9999/", "http://localhost:88880/", "https://example.com/", "/lab", "lab"] {
            assert_eq!(answered(&site, "location", &[kept]), [kept]);
        }
    }

    #[test]
    fn a_cookie_stays_on_the_sites_own_address() {
        let site = relayed();
        let xsrf = "_xsrf=1; Path=/; SameSite=Lax";
        assert_eq!(answered(&site, "set-cookie", &["a=1; Domain=localhost; Path=/", xsrf]), ["a=1; Path=/", xsrf]);

        // On this machine the frame is another site to the browser.
        let local = on_this_machine(Some("8888.localhost:23274")).unwrap();
        assert_eq!(
            answered(&local, "set-cookie", &[xsrf, "domain=2; secure; samesite=strict; Partitioned; DOMAIN=localhost"]),
            ["_xsrf=1; Path=/; SameSite=None; Secure; Partitioned", "domain=2; SameSite=None; Secure; Partitioned"]
        );

        // At a port of its own it is the same site, and WebKit drops `SameSite=None` and `Secure` over http.
        assert_eq!(
            answered(&on_own_port(8888, 40000), "set-cookie", &[xsrf, "b=2; Secure; HttpOnly; SameSite=None; Domain=localhost"]),
            ["_xsrf=1; Path=/", "b=2; HttpOnly"]
        );
    }

    async fn serve(app: Router) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(listener, app).await });
        port
    }

    /// A site that reads one request, writes `answer` and hangs up.
    async fn raw(listener: TcpListener, answer: &'static [u8]) -> u16 {
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.unwrap();
            request_head(&mut s).await;
            s.write_all(answer).await.unwrap();
        });
        port
    }

    async fn request_head(s: &mut TcpStream) {
        let (mut got, mut buf) = (Vec::new(), [0; 1024]);
        while !got.windows(4).any(|w| w == b"\r\n\r\n") {
            let n = s.read(&mut buf).await.unwrap();
            assert!(n > 0);
            got.extend_from_slice(&buf[..n]);
        }
    }

    /// A site that says `answer` to its one visitor and reads on. It tells when it has
    /// the request, and when the connection closes.
    async fn holding(answer: &'static [u8]) -> (u16, oneshot::Receiver<()>, oneshot::Receiver<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let ((asked, is_asked), (closed, is_closed)) = (oneshot::channel(), oneshot::channel());
        tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.unwrap();
            request_head(&mut s).await;
            s.write_all(answer).await.unwrap();
            let _ = asked.send(());
            let mut buf = [0; 4096];
            while s.read(&mut buf).await.is_ok_and(|n| n > 0) {}
            let _ = closed.send(());
        });
        (port, is_asked, is_closed)
    }

    /// A sign-in the test can end.
    fn switch() -> (Arc<AtomicBool>, Live) {
        let on = Arc::new(AtomicBool::new(true));
        let seen = Arc::clone(&on);
        (on, Arc::new(move || seen.load(Ordering::SeqCst)))
    }

    fn at(port: u16) -> Site {
        Site { port, ..relayed() }
    }

    fn signed_in() -> Live {
        Arc::new(|| true)
    }

    async fn get(port: u16) -> Result<Response<Body>, Unanswered> {
        let req = Request::builder().uri("/").header("accept-encoding", "gzip").body(Body::empty()).unwrap();
        forward(&at(port), signed_in(), Duration::from_secs(1), req).await
    }

    async fn read(resp: Response<Body>) -> Bytes {
        axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap()
    }

    #[tokio::test]
    async fn a_server_on_ipv6_only_is_reached() {
        let listener = TcpListener::bind("[::1]:0").await.unwrap();
        let port = raw(listener, b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nv6").await;
        assert_eq!(read(get(port).await.unwrap()).await, "v6");
    }

    #[tokio::test]
    async fn an_http_1_0_server_that_closes_is_read_to_the_end() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = raw(listener, b"HTTP/1.0 200 OK\r\n\r\nhello").await;
        assert_eq!(read(get(port).await.unwrap()).await, "hello");
    }

    #[tokio::test]
    async fn gzip_bytes_arrive_as_sent() {
        const GZIP: &[u8] = &[0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3, 0xff, 0];
        let app = Router::new().fallback(|h: HeaderMap| async move {
            assert_eq!(h["accept-encoding"], "gzip");
            assert!(h["host"].to_str().unwrap().starts_with("localhost:"), "{h:?}");
            ([("content-encoding", "gzip"), ("keep-alive", "timeout=5"), ("x-frame-options", "DENY")], GZIP)
        });
        let resp = get(serve(app).await).await.unwrap();
        // Both ways of the header rules apply, and nothing of this hop goes on.
        assert!(!resp.headers().contains_key("keep-alive") && !resp.headers().contains_key("x-frame-options"));
        assert_eq!(resp.headers()["content-encoding"], "gzip");
        assert_eq!(resp.headers()["content-length"], "12");
        assert_eq!(read(resp).await, GZIP);
    }

    #[tokio::test]
    async fn a_sites_service_worker_leaves_our_own_paths_alone() {
        const SCRIPT: &str = "self.onfetch = () => {};";
        let app = Router::new().fallback(|h: HeaderMap, uri: axum::http::Uri| async move {
            let packed = uri.path() == "/zipped" || h["accept-encoding"] != "identity";
            (if packed { headers(&[("content-encoding", "gzip")]) } else { HeaderMap::new() }, SCRIPT)
        });
        let port = serve(app).await;
        let script = |path: &'static str, worker: bool| async move {
            let req = Request::builder().uri(path).header("accept-encoding", "gzip");
            let req = if worker { req.header("service-worker", "script") } else { req };
            let resp = forward(&at(port), signed_in(), Duration::from_secs(1), req.body(Body::empty()).unwrap()).await.unwrap();
            let length = resp.headers().get("content-length").map(|v| v.to_str().unwrap().to_string());
            (length, String::from_utf8(read(resp).await.to_vec()).unwrap())
        };
        assert_eq!(script("/sw.js", true).await, (None, format!("{WORKER_GUARD}{SCRIPT}")));
        let as_sent = (Some(SCRIPT.len().to_string()), SCRIPT.to_string());
        assert_eq!(script("/sw.js", false).await, as_sent, "only what the browser asks for as a worker");
        assert_eq!(script("/zipped", true).await, as_sent, "nothing goes in front of packed bytes");
    }

    #[tokio::test]
    async fn a_large_body_streams_both_ways() {
        const PARTS: usize = 20;
        let part = || Ok::<_, std::io::Error>(Bytes::from(vec![7u8; 1 << 20]));
        // Each side holds its last part back until the other has seen the first.
        let (up, down) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
        let last = move |seen: Arc<Notify>| {
            stream::once(async move {
                seen.notified().await;
                part()
            })
        };
        let app = {
            let (up, down) = (up.clone(), down.clone());
            Router::new().fallback(move |req: Request<Body>| async move {
                let mut body = req.into_body().into_data_stream();
                let mut got = 0;
                while let Some(chunk) = body.next().await {
                    got += chunk.unwrap().len();
                    up.notify_one();
                }
                assert_eq!(got, PARTS << 20);
                Body::from_stream(stream::iter((1..PARTS).map(move |_| part())).chain(last(down)))
            })
        };
        let port = serve(app).await;
        let body = Body::from_stream(stream::iter((1..PARTS).map(move |_| part())).chain(last(up)));
        let req = Request::builder().method("POST").uri("/").body(body).unwrap();
        timeout(Duration::from_secs(20), async {
            let resp = forward(&at(port), signed_in(), Duration::from_secs(1), req).await.unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
            let mut body = resp.into_body().into_data_stream();
            let mut got = body.next().await.unwrap().unwrap().len();
            down.notify_one();
            while let Some(chunk) = body.next().await {
                got += chunk.unwrap().len();
            }
            assert_eq!(got, PARTS << 20);
        })
        .await
        .expect("a body was collected instead of streamed");
    }

    /// An echo that speaks Jupyter's subprotocol, and an answer that never ends.
    fn lab() -> Router {
        async fn echo(mut socket: WebSocket) {
            while let Some(Ok(msg)) = socket.recv().await {
                if socket.send(msg).await.is_err() {
                    break;
                }
            }
        }
        Router::new()
            .route("/ws", axum::routing::any(|ws: WebSocketUpgrade| async { ws.protocols([PROTOCOL]).on_upgrade(echo).into_response() }))
            .route(
                "/endless",
                axum::routing::get(|| async {
                    let first = stream::once(async { Ok::<_, std::io::Error>("first") });
                    Body::from_stream(first.chain(stream::pending()))
                }),
            )
    }

    /// The agent's side of a visit: every request goes on to the site on `port`.
    async fn front(port: u16, live: Live) -> u16 {
        serve(Router::new().fallback(move |req: Request<Body>| async move {
            forward(&at(port), live, Duration::from_millis(50), req).await.map_err(|_| StatusCode::SERVICE_UNAVAILABLE)
        }))
        .await
    }

    type Socket = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

    async fn open_socket(port: u16) -> Socket {
        let mut req = format!("ws://127.0.0.1:{port}/ws").into_client_request().unwrap();
        req.headers_mut().insert("sec-websocket-protocol", HeaderValue::from_static(PROTOCOL));
        let (mut ws, resp) = tokio_tungstenite::connect_async(req).await.unwrap();
        assert_eq!(resp.headers()["sec-websocket-protocol"], PROTOCOL);
        ws.send(Message::text("2+2")).await.unwrap();
        assert_eq!(ws.next().await.unwrap().unwrap(), Message::text("2+2"));
        ws
    }

    #[tokio::test]
    async fn a_websocket_keeps_its_subprotocol() {
        let port = front(serve(lab()).await, signed_in()).await;
        timeout(Duration::from_secs(5), open_socket(port)).await.unwrap();
    }

    #[tokio::test]
    async fn an_open_websocket_and_an_endless_answer_end_with_the_session() {
        let (on, live) = switch();
        let port = front(serve(lab()).await, Live::clone(&live)).await;
        // With no length and no chunks, only an HTTP/1.1 answer to the visitor can show a cut.
        let (old, ..) = holding(b"HTTP/1.0 200 OK\r\n\r\nfirst").await;
        let old = front(old, live).await;
        let (mut ws, mut bodies) = timeout(Duration::from_secs(5), async {
            let ws = open_socket(port).await;
            let mut bodies = Vec::new();
            for port in [port, old] {
                let req = Request::builder().uri("/endless").body(Body::empty()).unwrap();
                let mut body = send(port, req).await.unwrap().into_body().into_data_stream();
                assert_eq!(body.next().await.unwrap().unwrap(), "first");
                bodies.push(body);
            }
            (ws, bodies)
        })
        .await
        .unwrap();

        on.store(false, Ordering::SeqCst);
        timeout(Duration::from_secs(1), async {
            assert!(!matches!(ws.next().await, Some(Ok(_))), "the socket is still open");
            for body in &mut bodies {
                assert!(matches!(body.next().await, Some(Err(_))), "a cut answer must not look complete");
            }
        })
        .await
        .expect("still open a second after the session ended");
    }

    #[tokio::test]
    async fn a_request_still_under_way_ends_with_the_session() {
        let upload = || Body::from_stream(stream::repeat_with(|| Ok::<_, std::io::Error>(Bytes::from_static(&[7; 4096]))));
        for (case, answer, body) in [
            ("no answer yet", &b""[..], Body::empty()),
            ("an upload with no answer yet", b"", upload()),
            // Nothing reads this answer: the connection has to end by itself.
            ("an upload after the answer began", b"HTTP/1.1 200 OK\r\n\r\n", upload()),
        ] {
            let (port, asked, closed) = holding(answer).await;
            let (on, live) = switch();
            let req = Request::builder().method("POST").uri("/").body(body).unwrap();
            let waiting = tokio::spawn(async move { forward(&at(port), live, Duration::from_millis(50), req).await });
            timeout(Duration::from_secs(5), asked).await.unwrap().unwrap();
            on.store(false, Ordering::SeqCst);
            timeout(Duration::from_secs(1), async {
                let resp = waiting.await.unwrap();
                assert_eq!(resp.is_ok(), !answer.is_empty(), "{case}");
                closed.await.unwrap();
                resp
            })
            .await
            .unwrap_or_else(|_| panic!("{case}: still open a second after the session ended"))
            .ok();
        }
    }

    #[tokio::test]
    async fn nothing_listening_is_unanswered() {
        let port = TcpListener::bind("127.0.0.1:0").await.unwrap().local_addr().unwrap().port();
        assert!(get(port).await.is_err());
    }

    #[tokio::test]
    async fn a_101_nobody_asked_for_is_unanswered() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = raw(listener, b"HTTP/1.1 101 Switching Protocols\r\nconnection: upgrade\r\nupgrade: x\r\n\r\n").await;
        assert!(get(port).await.is_err());
    }
}
