//! A site's address, `<label>-<port>.<relay-domain>` through the relay and `<port>.localhost` here, or a port of its own
//! for the macOS and Linux apps.

#[derive(Clone, Debug, PartialEq)]
pub struct Site {
    pub port: u16,
    /// The site's own origin, no final slash.
    pub origin: String,
    /// The origins of the dashboard that may frame it.
    pub framers: Vec<String>,
}

/// A port written one way: digits only (`parse` also takes "+88"), no leading zero.
fn number(s: &str) -> Option<u16> {
    (!s.starts_with('0') && s.bytes().all(|b| b.is_ascii_digit())).then(|| s.parse().ok()).flatten()
}

/// What may follow a local name, nothing or `:<port>`: it goes into origins, so nothing else passes.
fn port_suffix(s: &str) -> bool {
    s.is_empty() || s.strip_prefix(':').and_then(number).is_some()
}

/// `address` is this computer's own, `<label>.<relay-domain>`.
pub fn through_relay(address: &str, host: Option<&str>) -> Option<Site> {
    let address = address.to_ascii_lowercase();
    let host = host?.to_ascii_lowercase();
    let name = host.split_once(':').map_or(&*host, |(name, _)| name);
    let (label, domain) = address.split_once('.')?;
    let under = name.strip_suffix(domain)?.strip_suffix('.')?;
    let port = number(under.strip_prefix(label)?.strip_prefix('-')?)?;
    Some(Site { port, origin: relay_origin(&address, port), framers: vec![format!("https://{address}")] })
}

pub fn on_this_machine(host: Option<&str>) -> Option<Site> {
    let host = host?.to_ascii_lowercase();
    let (port, rest) = host.split_once(".localhost")?;
    let port = number(port).filter(|_| port_suffix(rest))?;
    Some(Site {
        port,
        origin: format!("http://{host}"),
        // The last is the own page of the Windows and Android apps.
        framers: vec![format!("http://localhost{rest}"), format!("http://127.0.0.1{rest}"), "http://tauri.localhost".into()],
    })
}

/// For the macOS and Linux apps, whose own page is `tauri://localhost`. In a frame of it, WebKit hides a site's cookies from
/// the site's scripts at `<port>.localhost`, but not at a port of `localhost`.
pub fn on_own_port(port: u16, own: u16) -> Site {
    Site { port, origin: format!("http://localhost:{own}"), framers: vec!["tauri://localhost".into()] }
}

pub fn relay_origin(address: &str, port: u16) -> String {
    format!("https://{}", address.replacen('.', &format!("-{port}."), 1)).to_ascii_lowercase()
}

/// From the dashboard's own `Host`; `None` when that is not `localhost` or `127.0.0.1`.
pub fn local_origin(dashboard_host: Option<&str>, port: u16) -> Option<String> {
    let host = dashboard_host?.to_ascii_lowercase();
    let rest = host.strip_prefix("localhost").or_else(|| host.strip_prefix("127.0.0.1"))?;
    port_suffix(rest).then(|| format!("http://{port}.localhost{rest}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_site_through_the_relay_is_read_from_its_host() {
        let s = through_relay("abcdefghij.relay.test", Some("ABCDEFGHIJ-8888.relay.test:443")).unwrap();
        assert_eq!((s.port, s.origin.as_str()), (8888, "https://abcdefghij-8888.relay.test"));
        assert_eq!(s.framers, ["https://abcdefghij.relay.test"]);
        for no in [
            "abcdefghij.relay.test",
            "klmnopqrst-8888.relay.test",
            "abcdefghij-08.relay.test",
            "abcdefghij-8888.relay.test.evil",
            "abcdefghij-0.relay.test",
            "abcdefghij-+88.relay.test",
            "abcdefghij-65536.relay.test",
            "abcdefghij-.relay.test",
            "abcdefghij-8888relay.test",
        ] {
            assert_eq!(through_relay("abcdefghij.relay.test", Some(no)), None, "{no}");
        }
        assert_eq!(through_relay("abcdefghij.relay.test", None), None);
    }

    #[test]
    fn a_site_on_this_machine_is_read_from_its_host() {
        let s = on_this_machine(Some("8888.localhost:23274")).unwrap();
        assert_eq!((s.port, s.origin.as_str()), (8888, "http://8888.localhost:23274"));
        assert_eq!(s.framers, ["http://localhost:23274", "http://127.0.0.1:23274", "http://tauri.localhost"]);
        let s = on_this_machine(Some("8888.LocalHost")).unwrap();
        assert_eq!(s.origin, "http://8888.localhost");
        assert_eq!(s.framers, ["http://localhost", "http://127.0.0.1", "http://tauri.localhost"]);
        let s = on_own_port(8888, 40000);
        assert_eq!((s.port, s.origin.as_str()), (8888, "http://localhost:40000"));
        assert_eq!(s.framers, ["tauri://localhost"]);
        for no in [
            "localhost:23274",
            "a.localhost",
            "0.localhost",
            "x.8888.localhost",
            "8888.localhost.evil",
            "8888.localhost:",
            "8888.localhost:1;x",
        ] {
            assert_eq!(on_this_machine(Some(no)), None, "{no}");
        }
        assert_eq!(on_this_machine(None), None);
    }

    #[test]
    fn a_local_origin_follows_the_dashboards_own_host() {
        assert_eq!(local_origin(Some("127.0.0.1:8080"), 5173).as_deref(), Some("http://5173.localhost:8080"));
        assert_eq!(local_origin(Some("LocalHost"), 5173).as_deref(), Some("http://5173.localhost"));
        for no in ["192.168.1.4:8080", "localhost.evil:8080", "127.0.0.10", "localhost:8080@evil"] {
            assert_eq!(local_origin(Some(no), 5173), None, "{no}");
        }
        assert_eq!(local_origin(None, 5173), None);
    }
}
