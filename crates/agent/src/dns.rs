//! Name lookups where libc can't make them.
//!
//! The Termux agent is a static Linux (musl) program, and Android has no
//! /etc/resolv.conf, so libc sends every lookup to a DNS server on 127.0.0.1
//! that isn't there. Where that file is missing, the connections the agent makes
//! to the internet look names up with hickory at Google's public DNS (over
//! TCP), which is also what reqwest's own hickory support falls back to. A
//! connection whose libc lookup fails (a DNS filter that blocks the relay's
//! domain) asks Google the same way.
// shortcut: this bypasses the phone's own DNS settings (Private DNS, a VPN's DNS);
// an agent built for Android itself would honour them, once its TLS no longer uses
// the platform verifier (which needs Android's Java runtime).

use std::io;
use std::net::SocketAddr;
use std::sync::Arc;

use hickory_resolver::config::{LookupIpStrategy, ResolverConfig, GOOGLE};
use hickory_resolver::net::runtime::TokioRuntimeProvider;
use hickory_resolver::TokioResolver;
use tokio::net::TcpStream;

/// A resolver to use instead of libc's, where libc has no DNS server to ask.
/// Made per use rather than kept, so it never outlives the runtime it serves.
fn own() -> Option<TokioResolver> {
    let no_server = cfg!(target_os = "linux") && !std::path::Path::new("/etc/resolv.conf").exists();
    no_server.then(google).flatten()
}

fn google() -> Option<TokioResolver> {
    let mut b =
        TokioResolver::builder_with_config(google_config(), TokioRuntimeProvider::default());
    b.options_mut().ip_strategy = LookupIpStrategy::Ipv4AndIpv6;
    b.build().ok()
}

/// TCP only: some Wi-Fi drops UDP to outside DNS servers, and hickory moves
/// to TCP only after a truncated UDP answer, never after a UDP timeout.
fn google_config() -> ResolverConfig {
    ResolverConfig::from_name_servers(GOOGLE.tcp().collect())
}

/// `builder`, looking names up the way this machine can.
pub fn client(builder: reqwest::ClientBuilder) -> reqwest::ClientBuilder {
    match own() {
        Some(r) => builder.dns_resolver(Arc::new(Hickory(r))),
        None => builder,
    }
}

/// A TCP connection to `host:port`, looked up the way this machine can.
pub async fn connect(host: &str, port: u16) -> io::Result<TcpStream> {
    if let Some(r) = own() {
        return connect_with(&r, host, port).await;
    }
    let looked_up = tokio::net::lookup_host((host, port))
        .await
        .map(Iterator::collect);
    connect_or_fall_back(looked_up, host, port).await
}

/// Connects to what libc found, or, when libc's lookup failed, asks Google instead:
/// some networks' DNS filters answer NXDOMAIN for the relay's domain, and the tunnel
/// would otherwise redial forever while the relay tells every app "not connected".
// shortcut: this gets past a filter an admin put there on purpose; the agent only
// ever dials its own relay this way, so that is the one name it can bypass.
async fn connect_or_fall_back(
    looked_up: io::Result<Vec<SocketAddr>>,
    host: &str,
    port: u16,
) -> io::Result<TcpStream> {
    match looked_up {
        Ok(addrs) => TcpStream::connect(&addrs[..]).await,
        Err(e) => match google() {
            Some(r) => connect_with(&r, host, port).await,
            None => Err(e),
        },
    }
}

async fn connect_with(r: &TokioResolver, host: &str, port: u16) -> io::Result<TcpStream> {
    let ips = r.lookup_ip(host).await.map_err(io::Error::other)?;
    let mut last = io::Error::new(io::ErrorKind::NotFound, format!("{host} has no address"));
    for ip in ips.iter() {
        match TcpStream::connect((ip, port)).await {
            Ok(tcp) => return Ok(tcp),
            Err(e) => last = e,
        }
    }
    Err(last)
}

struct Hickory(TokioResolver);

impl reqwest::dns::Resolve for Hickory {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let r = self.0.clone();
        Box::pin(async move {
            let ips = r.lookup_ip(name.as_str()).await?;
            let addrs: Vec<SocketAddr> = ips.iter().map(|ip| SocketAddr::new(ip, 0)).collect();
            Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn google_is_asked_over_tcp_only() {
        use hickory_resolver::config::ProtocolConfig;
        let servers = google_config().name_servers().to_vec();
        assert!(!servers.is_empty());
        for s in servers {
            assert!(
                s.connections
                    .iter()
                    .all(|c| matches!(c.protocol, ProtocolConfig::Tcp)),
                "{s:?}"
            );
        }
    }

    // "localhost" never leaves the machine: hickory answers it itself.

    #[tokio::test]
    async fn own_lookups_open_a_connection_by_name() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let tcp = connect_with(&google().unwrap(), "localhost", port)
            .await
            .unwrap();
        assert_eq!(tcp.peer_addr().unwrap().port(), port);
    }

    #[tokio::test]
    async fn a_failed_system_lookup_falls_back_to_google() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let nxdomain = Err(io::Error::other("failed to lookup address information"));
        let tcp = connect_or_fall_back(nxdomain, "localhost", port)
            .await
            .unwrap();
        assert_eq!(tcp.peer_addr().unwrap().port(), port);
    }

    #[tokio::test]
    async fn own_lookups_serve_reqwest() {
        let app = axum::Router::new().route("/", axum::routing::get(|| async { "ok" }));
        let addr = crate::http::serve::tests::serve_router(app).await;
        let c = reqwest::Client::builder()
            .no_proxy()
            .dns_resolver(Arc::new(Hickory(google().unwrap())))
            .build()
            .unwrap();
        let body = c
            .get(format!("http://localhost:{}/", addr.port()))
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert_eq!(body, "ok");
    }
}
