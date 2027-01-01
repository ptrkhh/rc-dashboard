//! HTTP helpers for whoever proxies into a tunnel or out of one.

use axum::http::{
    header::{
        HeaderName, CONNECTION, HOST, PROXY_AUTHENTICATE, PROXY_AUTHORIZATION, TE, TRAILER, TRANSFER_ENCODING, UPGRADE,
    },
    HeaderMap, HeaderValue,
};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

/// Whether any value of `name` lists `token` (comma-separated, case-insensitive).
pub fn has_token(headers: &HeaderMap, name: HeaderName, token: &str) -> bool {
    headers
        .get_all(name)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .any(|t| t.trim().eq_ignore_ascii_case(token))
}

/// Drops the hop-by-hop headers and any header `Connection` names; `Host` stays.
/// With `keep_upgrade` (an upgrade request, or its 101) it keeps `Upgrade` and
/// `Connection: upgrade`.
pub fn strip_hop_by_hop(headers: &mut HeaderMap, keep_upgrade: bool) {
    let upgrade = headers.get(UPGRADE).cloned().filter(|_| keep_upgrade);
    let named: Vec<HeaderName> = headers
        .get_all(CONNECTION)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .filter_map(|t| HeaderName::from_bytes(t.trim().as_bytes()).ok())
        .collect();
    let fixed = [
        CONNECTION,
        HeaderName::from_static("keep-alive"),
        HeaderName::from_static("proxy-connection"),
        PROXY_AUTHENTICATE,
        PROXY_AUTHORIZATION,
        TE,
        TRAILER,
        TRANSFER_ENCODING,
        UPGRADE,
    ];
    for name in named.iter().chain(&fixed).filter(|n| **n != HOST) {
        headers.remove(name);
    }
    if let Some(upgrade) = upgrade {
        headers.insert(CONNECTION, HeaderValue::from_static("upgrade"));
        headers.insert(UPGRADE, upgrade);
    }
}

/// Copies `from` to `to` until either ends, counting into `total`, then half-closes
/// `to`. Not `copy_bidirectional`: a yamux stream the agent drops resets, which makes
/// that return an error and lose the totals the log line wants.
pub async fn pipe(mut from: impl AsyncRead + Unpin, mut to: impl AsyncWrite + Unpin, total: &mut u64) {
    let mut buf = vec![0u8; 16 << 10];
    while let Ok(n @ 1..) = from.read(&mut buf).await {
        if to.write_all(&buf[..n]).await.is_err() {
            break;
        }
        *total += n as u64;
    }
    let _ = to.shutdown().await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hop_by_hop_headers_are_dropped_except_an_upgrade() {
        let headers = |pairs: &[(&str, &str)]| {
            let mut h = HeaderMap::new();
            for (k, v) in pairs {
                h.append(HeaderName::from_bytes(k.as_bytes()).unwrap(), HeaderValue::from_str(v).unwrap());
            }
            h
        };
        let names = |h: &HeaderMap| {
            let mut n: Vec<_> = h.keys().map(|k| k.as_str().to_string()).collect();
            n.sort();
            n
        };
        let all = [
            ("connection", "keep-alive, X-Private"),
            ("keep-alive", "timeout=5"),
            ("proxy-connection", "keep-alive"),
            ("proxy-authenticate", "Basic"),
            ("proxy-authorization", "Basic x"),
            ("te", "trailers"),
            ("trailer", "Expires"),
            ("transfer-encoding", "chunked"),
            ("upgrade", "websocket"),
            ("x-private", "named by Connection"),
            ("host", "abcdefghij.relay.test"),
            ("cookie", "sid=1"),
            ("content-length", "3"),
        ];
        let mut h = headers(&all);
        strip_hop_by_hop(&mut h, false);
        assert_eq!(names(&h), ["content-length", "cookie", "host"]);

        let mut h = headers(&all);
        strip_hop_by_hop(&mut h, true);
        assert_eq!(names(&h), ["connection", "content-length", "cookie", "host", "upgrade"]);
        assert_eq!(h["connection"], "upgrade");
        assert_eq!(h["upgrade"], "websocket");

        // Host stays even when Connection names it.
        let mut h = headers(&[("connection", "host, close"), ("host", "x.relay.test")]);
        strip_hop_by_hop(&mut h, false);
        assert_eq!(names(&h), ["host"]);
    }
}
