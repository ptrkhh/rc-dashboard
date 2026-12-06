//! Linking a computer to an account: `link`, `unlink`, `cdash-agent link`,
//! against a fake of the account service.
#[path = "common/fake_account.rs"]
mod fake_account;

use cdash_agent::account::config::UNAVAILABLE;
use cdash_agent::account::link::{self, cli_link, LinkError};
use cdash_agent::account::service::ServiceError;
use cdash_agent::account::{sha256_hex, state, Account};
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;

fn tempdir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("cdash-link-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

const OWNER: &str = "owner@example.test";

#[tokio::test]
async fn link_saves_private_state_and_sends_only_the_secret_hash() {
    let fake = fake_account::start().await;
    let code = fake.pairing_code(OWNER);
    let dir = tempdir("link-ok");
    let a = Account::new(fake.config("relay.test"), dir.clone());
    assert_eq!(link::whose(&a, &code).await.unwrap(), OWNER);
    let st = link::link(&a, &code, "cdash-asus").await.unwrap();
    assert_eq!(st.address.len(), "0123456789.relay.test".len());
    assert!(st.address.ends_with(".relay.test"));
    assert_eq!(st.owner_email, OWNER);
    let mode = std::fs::metadata(state::state_path(&dir))
        .unwrap()
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(mode, 0o600);
    // What a later start reads back is what was linked.
    let saved = state::load(&dir).unwrap().unwrap();
    assert_eq!(saved.computer_id, st.computer_id);
    assert_eq!(saved.host_secret, st.host_secret);
    assert_eq!(saved.tunnel_key_pkcs8, st.tunnel_key_pkcs8);
    let sent = fake.last_link().unwrap();
    assert_eq!(sent.secret_hash, sha256_hex(st.host_secret.as_bytes()));
    assert!(!format!("{sent:?}").contains(&st.host_secret));
    assert_eq!(sent.hostname, "cdash-asus");
    // The tunnel key sent is the public half of the key kept.
    let pair = ring::signature::EcdsaKeyPair::from_pkcs8(
        &ring::signature::ECDSA_P256_SHA256_FIXED_SIGNING,
        &unb64(&st.tunnel_key_pkcs8),
        &ring::rand::SystemRandom::new(),
    )
    .unwrap();
    assert_eq!(
        unb64(&sent.tunnel_key),
        ring::signature::KeyPair::public_key(&pair).as_ref()
    );
}

fn unb64(s: &str) -> Vec<u8> {
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(s)
        .unwrap()
}

#[tokio::test]
async fn a_wrong_or_used_code_is_refused_and_writes_nothing() {
    let fake = fake_account::start().await;
    let code = fake.pairing_code(OWNER);
    let dir = tempdir("bad-code");
    let a = Account::new(fake.config("relay.test"), dir.clone());
    assert!(matches!(
        link::whose(&a, "WXYZ-WXYZ-WXYZ").await,
        Err(LinkError::BadCode)
    ));
    assert!(matches!(
        link::link(&a, "WXYZ-WXYZ-WXYZ", "pc").await,
        Err(LinkError::BadCode)
    ));
    assert!(state::load(&dir).unwrap().is_none());
    assert!(!state::state_path(&dir).exists());

    link::link(&a, &code, "pc").await.unwrap();
    // The same code from another computer: used up.
    let other = tempdir("bad-code-other");
    let b = Account::new(fake.config("relay.test"), other.clone());
    assert!(matches!(
        link::whose(&b, &code).await,
        Err(LinkError::BadCode)
    ));
    assert!(matches!(
        link::link(&b, &code, "pc").await,
        Err(LinkError::BadCode)
    ));
    assert!(!state::state_path(&other).exists());
}

#[tokio::test]
async fn a_cap_refusal_names_the_cap() {
    let fake = fake_account::start().await;
    for i in 0..20 {
        let a = Account::new(fake.config("relay.test"), tempdir(&format!("cap-{i}")));
        link::link(&a, &fake.pairing_code(OWNER), "pc")
            .await
            .unwrap();
    }
    let dir = tempdir("cap-21");
    let a = Account::new(fake.config("relay.test"), dir.clone());
    let code = fake.pairing_code(OWNER);
    match link::link(&a, &code, "pc").await {
        Err(LinkError::Cap(reason)) => assert_eq!(reason, "cap_computers"),
        other => panic!("expected a cap refusal, got {other:?}"),
    }
    assert!(!state::state_path(&dir).exists());
}

#[tokio::test]
async fn a_linked_computer_must_unlink_before_linking_again() {
    let fake = fake_account::start().await;
    let dir = tempdir("twice");
    let a = Account::new(fake.config("relay.test"), dir.clone());
    let first = link::link(&a, &fake.pairing_code(OWNER), "pc")
        .await
        .unwrap();
    let code = fake.pairing_code(OWNER);
    let calls = fake.calls();
    assert!(matches!(
        link::link(&a, &code, "pc").await,
        Err(LinkError::AlreadyLinked)
    ));
    assert_eq!(fake.calls(), calls, "refused before any network call");
    assert_eq!(
        state::load(&dir).unwrap().unwrap().computer_id,
        first.computer_id
    );
}

#[tokio::test]
async fn unlink_tells_the_service_and_deletes_state() {
    let fake = fake_account::start().await;
    let dir = tempdir("unlink");
    let a = Account::new(fake.config("relay.test"), dir.clone());
    let st = link::link(&a, &fake.pairing_code(OWNER), "pc")
        .await
        .unwrap();
    assert!(
        a.service
            .check_in(&st.host_secret, &[])
            .await
            .unwrap()
            .linked
    );
    link::unlink(&a).await.unwrap();
    assert!(!state::state_path(&dir).exists());
    assert!(
        !a.service
            .check_in(&st.host_secret, &[])
            .await
            .unwrap()
            .linked
    );
    // Nothing left to unlink is not an error.
    link::unlink(&a).await.unwrap();
}

#[tokio::test]
async fn an_unreachable_service_changes_nothing() {
    let fake = fake_account::start().await;
    let dir = tempdir("down");
    let a = Account::new(fake.config("relay.test"), dir.clone());
    let code = fake.pairing_code(OWNER);
    fake.set_down(true);
    assert!(matches!(
        link::whose(&a, &code).await,
        Err(LinkError::Unreachable(_))
    ));
    assert!(matches!(
        link::link(&a, &code, "pc").await,
        Err(LinkError::Unreachable(_))
    ));
    assert!(!state::state_path(&dir).exists());

    fake.set_down(false);
    let st = link::link(&a, &code, "pc").await.unwrap(); // the code was not used up
    fake.set_down(true);
    assert!(matches!(
        link::unlink(&a).await,
        Err(LinkError::Unreachable(_))
    ));
    assert_eq!(
        state::load(&dir).unwrap().unwrap().computer_id,
        st.computer_id
    );
    fake.set_down(false);
    link::unlink(&a).await.unwrap();
    assert!(!state::state_path(&dir).exists());
}

#[tokio::test]
async fn the_hostname_sent_is_safe_to_show() {
    let fake = fake_account::start().await;
    let a = Account::new(fake.config("relay.test"), tempdir("name-1"));
    link::link(&a, &fake.pairing_code(OWNER), "  cdash\u{7}-asus\n ")
        .await
        .unwrap();
    assert_eq!(fake.last_link().unwrap().hostname, "cdash-asus");
    let b = Account::new(fake.config("relay.test"), tempdir("name-2"));
    link::link(&b, &fake.pairing_code(OWNER), "\u{7}\u{85} \n")
        .await
        .unwrap();
    assert_eq!(fake.last_link().unwrap().hostname, "computer");
}

#[tokio::test]
async fn service_calls_follow_the_sql_contract() {
    let fake = fake_account::start().await;
    let a = Account::new(fake.config("relay.test"), tempdir("contract"));
    let st = link::link(&a, &fake.pairing_code(OWNER), "cdash-asus")
        .await
        .unwrap();
    let s = &a.service;
    let signins = ["s1".to_string(), "s2".to_string()];

    let c = s.check_in(&st.host_secret, &signins).await.unwrap();
    assert!(c.linked && c.ended.is_empty() && c.sessions_valid_from == 0);
    assert_eq!(c.name.as_deref(), Some("cdash-asus"));
    fake.end_signin("s2");
    fake.set_valid_from(1234);
    let c = s.check_in(&st.host_secret, &signins).await.unwrap();
    assert_eq!(
        (c.ended, c.sessions_valid_from),
        (vec!["s2".to_string()], 1234)
    );

    fake.set_valid_from(0);
    let code = fake.issue_signin_code(&st.computer_id, "s1");
    let r = s.redeem("not the secret", &code).await;
    assert!(matches!(r, Err(ServiceError::Refused(ref why)) if why == "bad_code"));
    let r = s.redeem(&st.host_secret, &code).await.unwrap();
    assert_eq!(r.signin, "s1");
    assert!(r.issued_at > 0);
    let r = s.redeem(&st.host_secret, &code).await; // one use
    assert!(matches!(r, Err(ServiceError::Refused(ref why)) if why == "bad_code"));
    let code = fake.issue_signin_code(&st.computer_id, "s2");
    let r = s.redeem(&st.host_secret, &code).await;
    assert!(matches!(r, Err(ServiceError::Refused(ref why)) if why == "signed_out"));

    fake.remove(&st.computer_id);
    let c = s.check_in(&st.host_secret, &signins).await.unwrap();
    assert!(!c.linked && c.name.is_none());
}

#[tokio::test]
async fn cli_link_shows_the_email_and_links_only_on_yes() {
    let fake = fake_account::start().await;
    let code = fake.pairing_code(OWNER);
    let dir = tempdir("cli");

    let mut out = Vec::new();
    let status = cli_link(
        Some(fake.config("relay.test")),
        dir.clone(),
        &code,
        &mut &b"n\n"[..],
        &mut out,
    )
    .await;
    assert_eq!(status, 1);
    assert!(String::from_utf8(out).unwrap().contains(OWNER));
    assert!(!state::state_path(&dir).exists());
    assert!(fake.last_link().is_none(), "no is no call");

    // No answer at all is a no.
    let status = cli_link(
        Some(fake.config("relay.test")),
        dir.clone(),
        &code,
        &mut &b""[..],
        &mut Vec::new(),
    )
    .await;
    assert_eq!(status, 1);
    assert!(!state::state_path(&dir).exists());

    let mut out = Vec::new();
    let status = cli_link(
        Some(fake.config("relay.test")),
        dir.clone(),
        &code,
        &mut &b"y\n"[..],
        &mut out,
    )
    .await;
    assert_eq!(status, 0);
    let st = state::load(&dir).unwrap().unwrap();
    let text = String::from_utf8(out).unwrap();
    assert!(text.contains(OWNER), "{text}");
    assert!(text.contains(&st.address), "{text}");
    assert!(
        !text.contains(&code) && !text.contains(&st.host_secret),
        "{text}"
    );

    // Linked already: said before anything is asked or sent.
    let calls = fake.calls();
    let mut out = Vec::new();
    let status = cli_link(
        Some(fake.config("relay.test")),
        dir.clone(),
        &code,
        &mut &b"y\n"[..],
        &mut out,
    )
    .await;
    assert_eq!(status, 1);
    assert!(String::from_utf8(out).unwrap().contains("already linked"));
    assert_eq!(fake.calls(), calls);

    // A code that is not good.
    let other = tempdir("cli-bad");
    let mut out = Vec::new();
    let status = cli_link(
        Some(fake.config("relay.test")),
        other.clone(),
        "WXYZ-WXYZ-WXYZ",
        &mut &b"y\n"[..],
        &mut out,
    )
    .await;
    assert_eq!(status, 1);
    let text = String::from_utf8(out).unwrap();
    assert!(text.contains("get a new code"), "{text}");
    assert!(!text.contains("WXYZ"), "{text}");
    assert!(!state::state_path(&other).exists());
}

#[tokio::test]
async fn without_configuration_cli_link_says_unavailable() {
    let dir = tempdir("cli-off");
    let mut out = Vec::new();
    let status = cli_link(
        None,
        dir.clone(),
        "ABCD-EFGH-JKMN",
        &mut &b"y\n"[..],
        &mut out,
    )
    .await;
    assert_eq!(status, 2);
    assert_eq!(String::from_utf8(out).unwrap(), format!("{UNAVAILABLE}\n"));
    assert!(!state::state_path(&dir).exists());
}
