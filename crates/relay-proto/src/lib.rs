//! What the relay and the agent share: the tunnel path, the auth header, the
//! name rules and the WebSocket-as-bytes adapter the tunnel runs yamux over.

mod wsio;

pub use wsio::WsIo;

/// The tunnel endpoint on `relay.<domain>`.
pub const CONNECT_PATH: &str = "/v1/connect";

/// Names no host may take.
pub const RESERVED: &[&str] = &["relay", "www", "api", "admin", "status", "mail"];

/// One lowercase ASCII DNS label, 3-32 chars of `a-z0-9-`, no leading,
/// trailing or double hyphen, not reserved. Callers lowercase first.
pub fn valid_name(name: &str) -> bool {
    (3..=32).contains(&name.len())
        && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && !name.starts_with('-')
        && !name.ends_with('-')
        && !name.contains("--")
        && !RESERVED.contains(&name)
}

/// The tunnel's `Authorization` value. Never put it in a URL: proxies log those.
pub fn auth_header(name: &str, secret: &str) -> String {
    format!("Bearer {name}.{secret}")
}

/// `(name, secret)` from an `Authorization` value, both non-empty.
pub fn parse_auth(header: &str) -> Option<(&str, &str)> {
    let (name, secret) = header.strip_prefix("Bearer ")?.split_once('.')?;
    (!name.is_empty() && !secret.is_empty()).then_some((name, secret))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn name_rules() {
        let long = "x".repeat(32);
        for ok in ["pat", "pat-desktop", "a1b", &long] {
            assert!(valid_name(ok), "{ok}");
        }
        let too_long = "x".repeat(33);
        for bad in ["pa", &too_long, "-pat", "pat-", "pa--t", "Pat", "pät", "pat.x", "relay", "www", ""] {
            assert!(!valid_name(bad), "{bad}");
        }
    }

    #[test]
    fn auth_header_round_trips_and_refuses_malformed() {
        assert_eq!(parse_auth(&auth_header("pat", "s3cr3t")), Some(("pat", "s3cr3t")));
        for bad in ["pat.s", "Bearer pat", "Bearer .s", "Bearer pat.", "Basic pat.s"] {
            assert_eq!(parse_auth(bad), None, "{bad}");
        }
    }
}
