//! Joining and leaving an account. Nothing on this computer changes unless the
//! account service gave a definite answer.

use super::config::{AccountConfig, UNAVAILABLE};
use super::service::ServiceError;
use super::state::{self, LinkState};
use super::{sha256_hex, Account};
use crate::chat::ece::b64;
use ring::rand::SystemRandom;
use ring::signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING};
use std::io::{BufRead, Write};
use std::path::PathBuf;

#[derive(Debug)]
pub enum LinkError {
    AlreadyLinked,
    /// Wrong, used up or out of date.
    BadCode,
    /// The account is full: `cap_computers`.
    Cap(String),
    Unreachable(String),
    Io(std::io::Error),
}

impl From<std::io::Error> for LinkError {
    fn from(e: std::io::Error) -> LinkError {
        LinkError::Io(e)
    }
}

fn from_service(e: ServiceError) -> LinkError {
    match e {
        ServiceError::Unreachable(m) => LinkError::Unreachable(m),
        ServiceError::Refused(r) if r == "bad_code" => LinkError::BadCode,
        ServiceError::Refused(r) if r.starts_with("cap_") => LinkError::Cap(r),
        // A name or a key the service did not take: normal use never gets here.
        ServiceError::Refused(r) => {
            LinkError::Unreachable(format!("the account service refused: {r}"))
        }
    }
}

/// What this computer calls itself.
pub fn hostname() -> String {
    rustix::system::uname()
        .nodename()
        .to_string_lossy()
        .into_owned()
}

/// A name the page may show: no control characters, never empty.
fn safe_name(raw: &str) -> String {
    let name: String = raw.chars().filter(|c| !c.is_control()).collect();
    match name.trim() {
        "" => "computer".to_string(),
        t => t.to_string(),
    }
}

/// The email of the account that made `code`; nothing is used up.
pub async fn whose(a: &Account, code: &str) -> Result<String, LinkError> {
    a.service.whose_code(code).await.map_err(from_service)
}

pub async fn link(a: &Account, code: &str, hostname: &str) -> Result<LinkState, LinkError> {
    if state::load(&a.claude_dir)?.is_some() {
        return Err(LinkError::AlreadyLinked);
    }
    // The link answer has no email, and the state keeps it for the page to show.
    let owner_email = whose(a, code).await?;

    let mut secret = [0u8; 32];
    getrandom::fill(&mut secret).expect("the OS CSPRNG must be available");
    let host_secret = b64(&secret);
    let rng = SystemRandom::new();
    let doc =
        EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).map_err(key_err)?;
    let pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, doc.as_ref(), &rng)
        .map_err(key_err)?;

    let linked = a
        .service
        .link(
            code,
            &sha256_hex(host_secret.as_bytes()),
            &b64(pair.public_key().as_ref()),
            &safe_name(hostname),
        )
        .await
        .map_err(from_service)?;
    let st = LinkState {
        computer_id: linked.computer_id,
        address: format!("{}.{}", linked.label, a.cfg.relay_domain),
        owner_email,
        host_secret,
        tunnel_key_pkcs8: b64(doc.as_ref()),
    };
    state::save(&a.claude_dir, &st).await?;
    Ok(st)
}

/// Tell the service, then forget. Not linked is already done.
pub async fn unlink(a: &Account) -> Result<(), LinkError> {
    let Some(st) = state::load(&a.claude_dir)? else {
        return Ok(());
    };
    a.service
        .unlink(&st.host_secret)
        .await
        .map_err(from_service)?;
    Ok(state::delete(&a.claude_dir).await?)
}

fn key_err<E>(_: E) -> LinkError {
    LinkError::Io(std::io::Error::other("tunnel key generation failed"))
}

/// What to tell the person, for the terminal and the dashboard alike.
pub fn explain(e: &LinkError, domain: &str) -> String {
    match e {
        LinkError::AlreadyLinked => "This computer is already linked. Unlink it from the dashboard first.".to_string(),
        LinkError::BadCode => format!(
            "That code is wrong, was already used or has expired. Sign in at https://{domain}/ and get a new code."
        ),
        LinkError::Cap(c) if c == "cap_computers" => {
            format!("This account already has 20 computers. Remove one at https://{domain}/ and try again.")
        }
        LinkError::Cap(c) => format!("The account is at a limit ({c})."),
        LinkError::Unreachable(m) => format!("{m}. Nothing was changed; try again in a moment."),
        LinkError::Io(e) => format!("Cannot save the link on this computer: {e}"),
    }
}

fn fail(out: &mut dyn Write, domain: &str, e: LinkError) -> i32 {
    let _ = writeln!(out, "{}", explain(&e, domain));
    1
}

/// `cdash-agent link <code>`: show whose account the code belongs to, link on
/// "y". Exit status: 0 linked, 1 not linked, 2 not available in this build.
/// The code is never printed.
pub async fn cli_link(
    cfg: Option<AccountConfig>,
    claude_dir: PathBuf,
    code: &str,
    answer: &mut dyn BufRead,
    out: &mut dyn Write,
) -> i32 {
    let Some(cfg) = cfg else {
        let _ = writeln!(out, "{UNAVAILABLE}");
        return 2;
    };
    let domain = cfg.relay_domain.clone();
    let a = Account::new(cfg, claude_dir);

    // Said before anything is asked or sent; `link` refuses it too.
    match state::load(&a.claude_dir) {
        Ok(None) => {}
        Ok(Some(_)) => return fail(out, &domain, LinkError::AlreadyLinked),
        Err(e) => return fail(out, &domain, e.into()),
    }
    let email = match whose(&a, code).await {
        Ok(email) => email,
        Err(e) => return fail(out, &domain, e),
    };
    let _ = write!(
        out,
        "This code belongs to {email}.\nLink this computer to that account? [y/N] "
    );
    let _ = out.flush();
    let mut line = String::new();
    let _ = answer.read_line(&mut line);
    if !matches!(line.trim().to_lowercase().as_str(), "y" | "yes") {
        let _ = writeln!(out, "Not linked.");
        return 1;
    }
    match link(&a, code, &hostname()).await {
        Ok(st) => {
            let _ = writeln!(
                out,
                "Linked to {}. This computer's address: https://{}/",
                st.owner_email, st.address
            );
            0
        }
        Err(e) => fail(out, &domain, e),
    }
}
