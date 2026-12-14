//! The relay binary: settings from the environment, logs to stdout.
//! `RELAY_DOMAIN`, `ACCOUNT_URL` and `ACCOUNT_KEY` have no default; `LISTEN` does;
//! `CONTACT` may be left out.

use std::{io::Write, net::SocketAddr, process::ExitCode, sync::Arc};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use cdash_relay::{run, Limits, RelayConfig};
use tokio::net::TcpListener;

/// stdout, line by line; a closed stdout loses the line instead of panicking.
fn out(line: &str) {
    let _ = writeln!(std::io::stdout(), "{line}");
}

/// A setting that must be there, and not empty.
fn required(name: &str) -> Result<String, String> {
    std::env::var(name).ok().filter(|v| !v.is_empty()).ok_or_else(|| format!("{name} is not set"))
}

/// `/config.json` hands `ACCOUNT_KEY` to every visitor, so it must be the public key:
/// refuses a `sb_secret_` key and a JWT whose role is `service_role`. Any other text passes.
fn refuse_secret_key(key: &str) -> Result<(), String> {
    let service_role = match key.split('.').collect::<Vec<_>>()[..] {
        [_, claims, _] => URL_SAFE_NO_PAD
            .decode(claims.trim_end_matches('='))
            .ok()
            .and_then(|raw| serde_json::from_slice::<serde_json::Value>(&raw).ok())
            .is_some_and(|claims| claims["role"] == "service_role"),
        _ => false,
    };
    if key.starts_with("sb_secret_") || service_role {
        return Err("ACCOUNT_KEY is a secret key; the relay publishes it to every visitor. \
                    Use the project's publishable (or anon) key."
            .into());
    }
    Ok(())
}

/// `CONTACT` goes into the privacy page as a mailto link, so it must be one plain
/// email address: nothing HTML or a mailto URL would read as more than that.
fn check_contact(raw: Option<String>) -> Result<Option<String>, String> {
    let Some(contact) = raw.map(|c| c.trim().to_string()).filter(|c| !c.is_empty()) else {
        return Ok(None);
    };
    let plain = !contact.chars().any(|c| c.is_whitespace() || c.is_control() || "<>\"'&?,;:/\\".contains(c));
    match contact.split_once('@') {
        Some((user, host)) if plain && !user.is_empty() && host.contains('.') && !host.contains('@') => {
            Ok(Some(contact))
        }
        _ => Err(format!("CONTACT is not one plain email address: {contact:?}")),
    }
}

fn config() -> Result<(RelayConfig, SocketAddr), String> {
    let domain = required("RELAY_DOMAIN")?;
    let account_url = required("ACCOUNT_URL")?;
    // A quoted `.env` line can leave spaces; HTTP drops them, so the check and `/config.json` must too.
    let account_key = required("ACCOUNT_KEY")?.trim().to_string();
    refuse_secret_key(&account_key)?;
    let contact = check_contact(std::env::var("CONTACT").ok())?;
    let listen = std::env::var("LISTEN").unwrap_or_else(|_| "0.0.0.0:8080".into());
    let listen = listen.parse().map_err(|_| "LISTEN is not an address like 0.0.0.0:8080".to_string())?;
    let cfg = RelayConfig { domain, account_url, account_key, contact, limits: Limits::default(), log: Arc::new(out) };
    Ok((cfg, listen))
}

#[tokio::main]
async fn main() -> ExitCode {
    let (cfg, listen) = match config() {
        Ok(settings) => settings,
        Err(message) => {
            eprintln!("{message}");
            return ExitCode::from(2);
        }
    };
    let listener = match TcpListener::bind(listen).await {
        Ok(listener) => listener,
        Err(e) => {
            eprintln!("cannot listen on {listen}: {e}");
            return ExitCode::FAILURE;
        }
    };
    let Ok(addr) = listener.local_addr() else { return ExitCode::FAILURE };
    out(&format!("cdash-relay {} on http://{addr}", env!("CARGO_PKG_VERSION")));
    match run(cfg, listener).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("the relay stopped: {e}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};

    use super::{check_contact, config, refuse_secret_key};

    fn jwt(claims: &str) -> String {
        let part = |text: &str| URL_SAFE_NO_PAD.encode(text);
        format!("{}.{}.{}", part(r#"{"alg":"HS256","typ":"JWT"}"#), part(claims), "c2ln")
    }

    #[test]
    fn only_a_public_key_is_accepted() {
        assert!(refuse_secret_key("sb_secret_x").unwrap_err().contains("is a secret key"));
        assert!(refuse_secret_key(&jwt(r#"{"iss":"supabase","role":"service_role"}"#)).is_err());
        assert!(refuse_secret_key("sb_publishable_x").is_ok());
        assert!(refuse_secret_key(&jwt(r#"{"iss":"supabase","role":"anon"}"#)).is_ok());
        assert!(refuse_secret_key("smoke-key").is_ok());
        // Not a JWT after all: two parts, or a middle that is not base64url JSON.
        assert!(refuse_secret_key("a.b").is_ok());
        assert!(refuse_secret_key("a.!!.c").is_ok());
        assert!(refuse_secret_key(&format!("a.{}.c", URL_SAFE_NO_PAD.encode("not json"))).is_ok());
    }

    #[test]
    fn contact_is_one_plain_email_address_or_nothing() {
        let check = |raw: Option<&str>| check_contact(raw.map(String::from));
        assert_eq!(check(None), Ok(None));
        assert_eq!(check(Some(" \n")), Ok(None));
        assert_eq!(check(Some(" ops@relay.example\n")), Ok(Some("ops@relay.example".into())));
        for bad in ["ops", "@relay.example", "ops@relay", "a@b@relay.example", "ops@relay.example?cc=x",
                    "o ps@relay.example", "\"><script>@relay.example", "a@relay.example,b@relay.example"] {
            assert!(check(Some(bad)).unwrap_err().contains("CONTACT"), "{bad}");
        }
    }

    /// The only test that touches the environment.
    #[test]
    fn the_account_key_is_trimmed_before_it_is_checked_and_published() {
        std::env::set_var("RELAY_DOMAIN", "relay.test");
        std::env::set_var("ACCOUNT_URL", "https://project.supabase.co");
        std::env::set_var("LISTEN", "127.0.0.1:0");
        let key = |value: &str| {
            std::env::set_var("ACCOUNT_KEY", value);
            config().map(|(cfg, _)| cfg.account_key)
        };
        assert!(key(" sb_secret_x").unwrap_err().contains("is a secret key"));
        assert!(key(&format!(" {}\n", jwt(r#"{"iss":"supabase","role":"service_role"}"#))).is_err());
        assert_eq!(key("\tsb_publishable_x \n"), Ok("sb_publishable_x".to_string()));
    }
}
