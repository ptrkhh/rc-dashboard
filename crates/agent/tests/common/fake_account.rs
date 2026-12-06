//! A stand-in for the account service: the RPC paths of
//! `supabase/migrations/20261205000000_remote_access.sql`, answered from memory.
//! It mirrors that contract (argument names, answers, refusals), not its code.
//! An unknown function or argument name answers 404, as PostgREST does, so a
//! misspelt key in the agent fails a test instead of passing it.
//!
//! Included with `#[path]` by the suites that need it, so the others do not
//! compile it; several methods wait for the tasks that use them.
#![allow(dead_code)]

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use cdash_agent::account::config::{AccountConfig, Timing};
use cdash_agent::account::sha256_hex;
use serde::Deserialize;
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

const KEY: &str = "fake-public-key";
const CAP_COMPUTERS: usize = 20;

/// What `link_computer` received.
#[derive(Debug, Clone)]
pub struct LinkCall {
    pub code: String,
    pub secret_hash: String,
    pub tunnel_key: String,
    pub hostname: String,
}

struct Computer {
    id: String,
    /// What `computers.address` holds: the label, without the relay's domain.
    label: String,
    owner: String,
    name: String,
    secret_hash: String,
    tunnel_key: String,
}

struct SigninCode {
    code: String,
    computer: String,
    session: String,
    issued_at: i64,
}

#[derive(Default)]
struct Inner {
    /// (normalised code, owner email)
    codes: Vec<(String, String)>,
    computers: Vec<Computer>,
    signins: Vec<SigninCode>,
    ended: Vec<String>,
    valid_from: i64,
    down: bool,
    /// Said to every `check_in`, whatever the computer, in place of the real answer.
    check_in_answer: Option<Value>,
    last_link: Option<LinkCall>,
    seq: usize,
}

struct Shared {
    inner: Mutex<Inner>,
    calls: AtomicUsize,
}

pub struct FakeAccount {
    addr: SocketAddr,
    shared: Arc<Shared>,
}

pub async fn start() -> FakeAccount {
    let shared = Arc::new(Shared {
        inner: Mutex::new(Inner::default()),
        calls: AtomicUsize::new(0),
    });
    let app = Router::new()
        .route("/rest/v1/rpc/{function}", post(rpc))
        .with_state(Arc::clone(&shared));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    FakeAccount { addr, shared }
}

impl FakeAccount {
    pub fn config(&self, relay_domain: &str) -> AccountConfig {
        AccountConfig {
            relay_domain: relay_domain.to_string(),
            relay_url: format!("wss://{relay_domain}/tunnel/1"),
            service_url: format!("http://{}", self.addr),
            service_key: KEY.to_string(),
            timing: Timing::default(),
        }
    }

    /// A pairing code the owner of `email` could have asked for.
    pub fn pairing_code(&self, email: &str) -> String {
        let mut g = self.shared.inner.lock().unwrap();
        g.seq += 1;
        let code = format!("ABCD-EFGH-{:04}", g.seq);
        g.codes.push((normal(&code), email.to_string()));
        code
    }

    /// A sign-in code for `computer_id`, as if the account session `signin` had asked for it.
    pub fn issue_signin_code(&self, computer_id: &str, signin: &str) -> String {
        let mut g = self.shared.inner.lock().unwrap();
        g.seq += 1;
        let code = format!("signin-code-{}", g.seq);
        g.signins.push(SigninCode {
            code: code.clone(),
            computer: computer_id.to_string(),
            session: signin.to_string(),
            issued_at: now(),
        });
        code
    }

    /// The owner removed the computer on the page.
    pub fn remove(&self, computer_id: &str) {
        self.shared
            .inner
            .lock()
            .unwrap()
            .computers
            .retain(|c| c.id != computer_id);
    }

    pub fn end_signin(&self, id: &str) {
        self.shared.inner.lock().unwrap().ended.push(id.to_string());
    }

    pub fn set_valid_from(&self, unix: i64) {
        self.shared.inner.lock().unwrap().valid_from = unix;
    }

    /// Down: every call answers 503.
    pub fn set_down(&self, down: bool) {
        self.shared.inner.lock().unwrap().down = down;
    }

    /// Every `check_in` answers `answer` as it is, until `None`: for answers the SQL never gives.
    pub fn set_check_in_answer(&self, answer: Option<Value>) {
        self.shared.inner.lock().unwrap().check_in_answer = answer;
    }

    pub fn last_link(&self) -> Option<LinkCall> {
        self.shared.inner.lock().unwrap().last_link.clone()
    }

    /// Every request that reached the service, whatever it asked.
    pub fn calls(&self) -> usize {
        self.shared.calls.load(Ordering::SeqCst)
    }
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64
}

/// A pairing code as the SQL reads it: any case, no dashes or spaces.
fn normal(code: &str) -> String {
    code.to_uppercase().replace(['-', ' '], "")
}

async fn rpc(
    State(s): State<Arc<Shared>>,
    Path(function): Path<String>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    s.calls.fetch_add(1, Ordering::SeqCst);
    let mut g = s.inner.lock().unwrap();
    if g.down {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    if headers.get("apikey").and_then(|v| v.to_str().ok()) != Some(KEY) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    match answer(&mut g, &function, &body) {
        Some(v) => Json(v).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PairingCodeOwner {
    code: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LinkComputer {
    code: String,
    secret_hash: String,
    tunnel_key: String,
    hostname: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CheckIn {
    secret: String,
    signins: Vec<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RedeemSigninCode {
    secret: String,
    code: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AddressForKey {
    tunnel_key: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UnlinkComputer {
    secret: String,
}

fn answer(g: &mut Inner, function: &str, body: &[u8]) -> Option<Value> {
    Some(match function {
        "pairing_code_owner" => {
            let a: PairingCodeOwner = serde_json::from_slice(body).ok()?;
            match g.codes.iter().find(|(c, _)| *c == normal(&a.code)) {
                Some((_, email)) => json!({"email": email}),
                None => json!({"error": "bad_code"}),
            }
        }
        "link_computer" => link_computer(g, serde_json::from_slice(body).ok()?),
        "check_in" => {
            let a: CheckIn = serde_json::from_slice(body).ok()?;
            if let Some(v) = &g.check_in_answer {
                return Some(v.clone());
            }
            let Some(c) = g
                .computers
                .iter()
                .find(|c| c.secret_hash == sha256_hex(a.secret.as_bytes()))
            else {
                return Some(json!({"linked": false}));
            };
            let mut ended: Vec<&String> =
                g.ended.iter().filter(|e| a.signins.contains(e)).collect();
            ended.sort();
            json!({"linked": true, "name": c.name, "sessions_valid_from": g.valid_from, "ended": ended})
        }
        "redeem_signin_code" => {
            let a: RedeemSigninCode = serde_json::from_slice(body).ok()?;
            let bad = json!({"error": "bad_code"});
            let Some(cid) = g
                .computers
                .iter()
                .find(|c| c.secret_hash == sha256_hex(a.secret.as_bytes()))
                .map(|c| c.id.clone())
            else {
                return Some(bad);
            };
            // One try: the code is gone whatever comes next.
            let Some(i) = g
                .signins
                .iter()
                .position(|s| s.code == a.code && s.computer == cid)
            else {
                return Some(bad);
            };
            let s = g.signins.remove(i);
            if g.ended.contains(&s.session) || s.issued_at < g.valid_from {
                json!({"error": "signed_out"})
            } else {
                json!({"signin": s.session, "issued_at": s.issued_at})
            }
        }
        // The relay's question, answered from the same computers the agent linked.
        "address_for_key" => {
            let a: AddressForKey = serde_json::from_slice(body).ok()?;
            let label = g.computers.iter().find(|c| c.tunnel_key == a.tunnel_key);
            json!({"address": label.map(|c| c.label.clone())})
        }
        "unlink_computer" => {
            let a: UnlinkComputer = serde_json::from_slice(body).ok()?;
            let before = g.computers.len();
            g.computers
                .retain(|c| c.secret_hash != sha256_hex(a.secret.as_bytes()));
            if g.computers.len() < before {
                json!({"ok": true})
            } else {
                json!({"linked": false})
            }
        }
        _ => return None,
    })
}

fn link_computer(g: &mut Inner, a: LinkComputer) -> Value {
    g.last_link = Some(LinkCall {
        code: a.code.clone(),
        secret_hash: a.secret_hash.clone(),
        tunnel_key: a.tunnel_key.clone(),
        hostname: a.hostname.clone(),
    });
    let Some(i) = g.codes.iter().position(|(c, _)| *c == normal(&a.code)) else {
        return json!({"error": "bad_code"});
    };
    let owner = g.codes[i].1.clone();
    if g.computers.iter().filter(|c| c.owner == owner).count() >= CAP_COMPUTERS {
        return json!({"error": "cap_computers"});
    }
    let name = a.hostname.trim();
    if name.is_empty() || name.chars().any(char::is_control) {
        return json!({"error": "bad_name"});
    }
    if g.computers
        .iter()
        .any(|c| c.tunnel_key == a.tunnel_key || c.secret_hash == a.secret_hash)
    {
        return json!({"error": "key_taken"});
    }
    g.codes.remove(i);
    g.seq += 1;
    let id = format!("00000000-0000-4000-8000-{:012}", g.seq);
    let label = format!("fake{:06}", g.seq);
    g.computers.push(Computer {
        id: id.clone(),
        label: label.clone(),
        owner,
        name: name.chars().take(64).collect(),
        secret_hash: a.secret_hash,
        tunnel_key: a.tunnel_key,
    });
    json!({"id": id, "address": label})
}
