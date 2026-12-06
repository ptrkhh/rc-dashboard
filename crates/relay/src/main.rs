//! The relay binary: settings from the environment, logs to stdout.
//! `RELAY_DOMAIN`, `ACCOUNT_URL` and `ACCOUNT_KEY` have no default; `LISTEN` does.

use std::{io::Write, net::SocketAddr, process::ExitCode, sync::Arc};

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

fn config() -> Result<(RelayConfig, SocketAddr), String> {
    let domain = required("RELAY_DOMAIN")?;
    let account_url = required("ACCOUNT_URL")?;
    let account_key = required("ACCOUNT_KEY")?;
    let listen = std::env::var("LISTEN").unwrap_or_else(|_| "0.0.0.0:8080".into());
    let listen = listen.parse().map_err(|_| "LISTEN is not an address like 0.0.0.0:8080".to_string())?;
    let cfg = RelayConfig { domain, account_url, account_key, limits: Limits::default(), log: Arc::new(out) };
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
