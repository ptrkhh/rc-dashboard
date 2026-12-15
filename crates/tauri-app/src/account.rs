//! The account the app signs in to: the same service and relay the agent uses.
//! Signing in goes through the system browser with PKCE and comes back to a
//! listener on `127.0.0.1`; the session is kept in `servers.json`.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager, Runtime};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

/// Off until all three are set, at build time (`option_env!`) or, overriding
/// that, in the environment; empty is unset. The same rule as the agent's
/// `AccountConfig` (crates/agent/src/account/config.rs), which thin clients do not link.
#[derive(Clone, Debug, PartialEq)]
pub struct Config {
    pub relay_domain: String,
    pub service_url: String,
    /// The account service's public key; safe to ship in a build.
    pub service_key: String,
}

impl Config {
    pub fn from_env() -> Option<Config> {
        Self::resolve(
            |name| std::env::var(name).ok(),
            [
                option_env!("CDASH_RELAY_DOMAIN"),
                option_env!("CDASH_ACCOUNT_URL"),
                option_env!("CDASH_ACCOUNT_KEY"),
            ],
        )
    }

    fn resolve(env: impl Fn(&str) -> Option<String>, built: [Option<&str>; 3]) -> Option<Config> {
        let get = |name: &str, built: Option<&str>| {
            env(name).or_else(|| built.map(str::to_string)).filter(|v| !v.is_empty())
        };
        Some(Config {
            relay_domain: get("CDASH_RELAY_DOMAIN", built[0])?,
            service_url: get("CDASH_ACCOUNT_URL", built[1])?.trim_end_matches('/').to_string(),
            service_key: get("CDASH_ACCOUNT_KEY", built[2])?,
        })
    }
}


/// Where the session is kept in `servers.json`.
const SESSION: &str = "account";
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(300);

/// A signed-in account, as stored.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Session {
    pub access_token: String,
    pub refresh_token: String,
    /// Unix seconds.
    pub expires_at: u64,
    pub email: String,
}

#[derive(Debug, PartialEq)]
pub enum Error {
    /// No session, or the service refused to refresh it.
    SignedOut,
    Unreachable,
    /// Said as a sentence for the person.
    Refused(String),
}

impl From<Error> for String {
    fn from(e: Error) -> String {
        match e {
            Error::SignedOut => "Signed out. Sign in again to open your computers.".into(),
            Error::Unreachable => "Can't reach the account service. Check your connection and try again.".into(),
            Error::Refused(why) => why,
        }
    }
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

/// RFC 7636 S256: base64url(sha256(verifier)).
fn challenge(verifier: &str) -> String {
    B64.encode(Sha256::digest(verifier.as_bytes()))
}

fn verifier() -> String {
    let mut raw = [0u8; 32];
    getrandom::fill(&mut raw).expect("the OS CSPRNG must be available");
    B64.encode(raw)
}

/// The account service: Supabase Auth and its database API.
pub struct Service {
    pub cfg: Config,
    http: reqwest::Client,
}

impl Service {
    pub fn new(cfg: Config) -> Service {
        let http = crate::http::builder()
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(15))
            .build()
            .expect("a client from the bundled roots always builds");
        Service { cfg, http }
    }

    fn post(&self, path: &str, token: Option<&str>, body: &Value) -> reqwest::RequestBuilder {
        let req = self.http.post(format!("{}{path}", self.cfg.service_url)).header("apikey", &self.cfg.service_key).json(body);
        match token {
            Some(t) => req.bearer_auth(t),
            None => req,
        }
    }

    /// Supabase Auth's token endpoint. A 4xx is `Refused` with its reason.
    async fn token(&self, grant: &str, body: Value) -> Result<Session, Error> {
        #[derive(Deserialize)]
        struct User {
            email: Option<String>,
        }
        #[derive(Deserialize)]
        struct Token {
            access_token: String,
            refresh_token: String,
            expires_in: u64,
            user: Option<User>,
        }
        let res = self.post(&format!("/auth/v1/token?grant_type={grant}"), None, &body).send().await.map_err(|_| Error::Unreachable)?;
        let status = res.status();
        // 429 is a busy service, not a dead session.
        if status.is_client_error() && status != reqwest::StatusCode::TOO_MANY_REQUESTS {
            return Err(Error::Refused("Sign-in did not finish. Try again.".into()));
        }
        if !status.is_success() {
            return Err(Error::Unreachable);
        }
        let t: Token = res.json().await.map_err(|_| Error::Unreachable)?;
        Ok(Session {
            access_token: t.access_token,
            refresh_token: t.refresh_token,
            expires_at: now() + t.expires_in,
            email: t.user.and_then(|u| u.email).unwrap_or_default(),
        })
    }

    /// The account's database API (`/rest/v1/<path>`). Its functions answer
    /// `{"error": …}` when they refuse; a bad name is refused with code 23514.
    async fn db(&self, method: reqwest::Method, path: &str, token: &str, body: Option<Value>) -> Result<Value, Error> {
        let mut req = self.http.request(method, format!("{}/rest/v1/{path}", self.cfg.service_url)).header("apikey", &self.cfg.service_key).bearer_auth(token);
        if let Some(b) = body {
            req = req.json(&b);
        }
        let res = req.send().await.map_err(|_| Error::Unreachable)?;
        let status = res.status().as_u16();
        let v: Value = serde_json::from_str(&res.text().await.map_err(|_| Error::Unreachable)?).unwrap_or_default();
        match status {
            200..=299 => {}
            401 | 403 => return Err(Error::SignedOut),
            400..=499 if v["code"] == "23514" => return Err(Error::Refused(refusal("bad_name"))),
            400..=428 | 430..=499 => return Err(Error::Refused(refusal(""))),
            _ => return Err(Error::Unreachable),
        }
        match v["error"].as_str() {
            None => Ok(v),
            Some("signed_out") => Err(Error::SignedOut),
            Some(code) => Err(Error::Refused(refusal(code))),
        }
    }

    pub async fn rpc(&self, token: &str, name: &str, args: Value) -> Result<Value, Error> {
        self.db(reqwest::Method::POST, &format!("rpc/{name}"), token, Some(args)).await
    }

    /// Signs in through the browser `open` is given, and waits up to five
    /// minutes for it to come back to a listener on `127.0.0.1`.
    async fn sign_in(&self, provider: &str, open: impl FnOnce(String) -> Result<(), String>) -> Result<Session, Error> {
        let listener = TcpListener::bind("127.0.0.1:0").await.map_err(|e| Error::Refused(format!("Can't start sign-in: {e}.")))?;
        let port = listener.local_addr().map_err(|e| Error::Refused(e.to_string()))?.port();
        let verifier = verifier();
        let url = reqwest::Url::parse_with_params(
            &format!("{}/auth/v1/authorize", self.cfg.service_url),
            [
                ("provider", provider),
                ("redirect_to", &format!("http://127.0.0.1:{port}/callback")),
                ("code_challenge", &challenge(&verifier)),
                ("code_challenge_method", "s256"),
            ],
        )
        .map_err(|e| Error::Refused(e.to_string()))?;
        open(url.into()).map_err(Error::Refused)?;
        let code = tokio::time::timeout(SIGN_IN_TIMEOUT, wait_for_code(&listener))
            .await
            .map_err(|_| Error::Refused("Sign-in took too long. Try again.".into()))??;
        self.token("pkce", json!({ "auth_code": code, "code_verifier": verifier })).await
    }
}

/// The account service's error codes in the words the relay's page uses
/// (crates/relay/page/state.js `WORDS`); the raw code is never shown.
pub(crate) fn refusal(code: &str) -> String {
    match code {
        "not_yours" => "This computer isn't in your account.",
        "cap_computers" => "This account already has 20 computers. Remove one to add another.",
        "cap_codes" => "This account already has 5 unused codes. Use one, or wait up to 10 minutes for one to run out.",
        "bad_name" => "That name can't be used. Give it at least one character, and no control characters.",
        _ => "Something went wrong. Try again in a moment.",
    }
    .into()
}

#[derive(Debug, PartialEq)]
enum Callback {
    Code(String),
    /// The provider or the person said no. Its reason is not shown: anything
    /// on this device can reach the listener.
    Failed,
    Other,
}

/// Reads the request line the browser sends back: `GET /callback?code=… HTTP/1.1`.
fn callback(request_line: &str) -> Callback {
    let mut parts = request_line.split_whitespace();
    let (Some("GET"), Some(target)) = (parts.next(), parts.next()) else { return Callback::Other };
    let Ok(url) = reqwest::Url::parse(&format!("http://127.0.0.1{target}")) else { return Callback::Other };
    if url.path() != "/callback" {
        return Callback::Other;
    }
    let get = |k: &str| url.query_pairs().find(|(n, _)| n == k).map(|(_, v)| v.into_owned());
    match (get("code"), get("error")) {
        (Some(code), _) if !code.is_empty() => Callback::Code(code),
        (_, Some(_)) => Callback::Failed,
        _ => Callback::Other,
    }
}

const DONE: &str = "Signed in. You can close this tab and return to RC Dashboard.";
const FAILED: &str = "Sign-in did not finish. You can close this tab and try again in RC Dashboard.";

/// Answers connections until one brings the browser back from the account service.
async fn wait_for_code(listener: &TcpListener) -> Result<String, Error> {
    loop {
        let (mut sock, _) = listener.accept().await.map_err(|e| Error::Refused(format!("Sign-in stopped: {e}.")))?;
        let mut buf = Vec::with_capacity(1024);
        let read = async {
            let mut chunk = [0u8; 1024];
            while !buf.windows(2).any(|w| w == b"\r\n") && buf.len() < 8192 {
                match sock.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => buf.extend_from_slice(&chunk[..n]),
                }
            }
        };
        if tokio::time::timeout(Duration::from_secs(5), read).await.is_err() {
            continue;
        }
        let text = String::from_utf8_lossy(&buf);
        let found = callback(text.lines().next().unwrap_or(""));
        let (status, page) = match &found {
            Callback::Code(_) => ("200 OK", DONE),
            Callback::Failed => ("200 OK", FAILED),
            Callback::Other => ("404 Not Found", ""),
        };
        let head = format!("HTTP/1.1 {status}\r\nContent-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: {}\r\n\r\n", page.len());
        let _ = sock.write_all(format!("{head}{page}").as_bytes()).await;
        let _ = sock.shutdown().await;
        match found {
            Callback::Code(code) => return Ok(code),
            Callback::Failed => return Err(Error::Refused("Sign-in did not finish. Try again.".into())),
            Callback::Other => {}
        }
    }
}

/// The app's account: the service when this build has one, and the session.
pub struct Account {
    pub service: Option<Service>,
    session: tokio::sync::Mutex<Option<Session>>,
    pending: std::sync::Mutex<Option<tokio::task::AbortHandle>>,
}

impl Account {
    pub fn new(service: Option<Service>, session: Option<Session>) -> Account {
        Account { service, session: tokio::sync::Mutex::new(session), pending: Default::default() }
    }

    pub fn load<R: Runtime>(app: &AppHandle<R>) -> Account {
        Account::new(Config::from_env().map(Service::new), crate::servers::get(app, SESSION))
    }

    pub async fn email(&self) -> Option<String> {
        self.session.lock().await.as_ref().map(|s| s.email.clone())
    }

    /// A valid access token, refreshed first when under a minute is left.
    /// Refresh tokens are single-use, so the lock is held across the refresh.
    pub async fn fresh(&self, persist: impl Fn(Option<&Session>)) -> Result<String, Error> {
        let svc = self.service.as_ref().ok_or(Error::SignedOut)?;
        let mut held = self.session.lock().await;
        let cur = held.as_ref().ok_or(Error::SignedOut)?;
        if cur.expires_at > now() + 60 {
            return Ok(cur.access_token.clone());
        }
        match svc.token("refresh_token", json!({ "refresh_token": cur.refresh_token })).await {
            Ok(mut new) => {
                if new.email.is_empty() {
                    new.email.clone_from(&cur.email);
                }
                persist(Some(&new));
                let token = new.access_token.clone();
                *held = Some(new);
                Ok(token)
            }
            Err(Error::Refused(_)) => {
                persist(None);
                *held = None;
                Err(Error::SignedOut)
            }
            Err(e) => Err(e),
        }
    }

    async fn forget(&self, persist: impl Fn(Option<&Session>)) {
        persist(None);
        *self.session.lock().await = None;
    }
}

pub fn persist<R: Runtime>(app: &AppHandle<R>) -> impl Fn(Option<&Session>) + '_ {
    move |s| {
        let _ = crate::servers::set(app, SESSION, s);
    }
}

/// Signs in with `provider` (`google` or `github`) through the system browser.
/// A second call cancels the first. Answers the account's email.
#[tauri::command]
pub async fn account_sign_in<R: Runtime>(app: AppHandle<R>, provider: String) -> Result<String, String> {
    if provider != "google" && provider != "github" {
        return Err(format!("unknown sign-in provider {provider:?}"));
    }
    let flow = {
        let app = app.clone();
        tokio::spawn(async move {
            let acct = app.state::<Account>();
            let svc = acct.service.as_ref().ok_or_else(|| Error::Refused("Sign-in is not available in this build.".into()))?;
            svc.sign_in(&provider, |url| {
                use tauri_plugin_opener::OpenerExt;
                app.opener().open_url(url, None::<&str>).map_err(|e| format!("Can't open the browser: {e}."))
            })
            .await
        })
    };
    let acct = app.state::<Account>();
    if let Some(old) = acct.pending.lock().unwrap().replace(flow.abort_handle()) {
        old.abort();
    }
    let session = match flow.await {
        Ok(got) => got?,
        Err(_) => return Err("Sign-in was cancelled.".into()),
    };
    let email = session.email.clone();
    persist(&app)(Some(&session));
    *acct.session.lock().await = Some(session);
    Ok(email)
}

/// Ends this sign-in on the account service when it can, and here always.
#[tauri::command]
pub async fn account_sign_out<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    let acct = app.state::<Account>();
    if let (Some(svc), Ok(token)) = (acct.service.as_ref(), acct.fresh(persist(&app)).await) {
        let _ = svc.rpc(&token, "sign_out", json!({})).await;
        let _ = svc.post("/auth/v1/logout?scope=local", Some(&token), &json!({})).send().await;
    }
    acct.forget(persist(&app)).await;
    crate::servers::set::<_, Vec<Computer>>(&app, crate::servers::COMPUTERS, None)
}

/// A computer in the account, as listed and cached.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Computer {
    pub id: String,
    pub name: String,
    /// Its label under the relay domain.
    pub address: String,
}

pub fn computers<R: Runtime>(app: &AppHandle<R>) -> Vec<Computer> {
    crate::servers::get(app, crate::servers::COMPUTERS).unwrap_or_default()
}

/// The cached computer `id`; the account's calls only ever name one of these.
pub fn known<R: Runtime>(app: &AppHandle<R>, id: &str) -> Result<Computer, String> {
    computers(app).into_iter().find(|c| c.id == id).ok_or_else(|| refusal("not_yours"))
}

/// A database call as the signed-in account. A session the service has
/// ended is forgotten here too, with its computers.
pub(crate) async fn call<R: Runtime>(app: &AppHandle<R>, method: reqwest::Method, path: &str, body: Option<Value>) -> Result<Value, String> {
    let acct = app.state::<Account>().inner();
    let svc = acct.service.as_ref().ok_or(Error::SignedOut)?;
    let answer = match acct.fresh(persist(app)).await {
        Ok(token) => svc.db(method, path, &token, body).await,
        Err(e) => Err(e),
    };
    if answer == Err(Error::SignedOut) {
        acct.forget(persist(app)).await;
        crate::servers::set::<_, Vec<Computer>>(app, crate::servers::COMPUTERS, None)?;
    }
    Ok(answer?)
}

/// Lists the account's computers, keeps the list, and lets each one's page
/// call the app.
#[tauri::command]
pub async fn account_refresh<R: Runtime>(app: AppHandle<R>) -> Result<Vec<Computer>, String> {
    let list = call(&app, reqwest::Method::GET, "computers?select=id,name,address&order=created_at", None).await?;
    let list: Vec<Computer> = serde_json::from_value(list).map_err(|_| Error::Unreachable)?;
    crate::servers::set(&app, crate::servers::COMPUTERS, Some(&list))?;
    crate::servers::grant_all(&app);
    Ok(list)
}

/// A code to link another computer to the account.
#[tauri::command]
pub async fn account_pairing_code<R: Runtime>(app: AppHandle<R>) -> Result<String, String> {
    let v = call(&app, reqwest::Method::POST, "rpc/new_pairing_code", Some(json!({}))).await?;
    Ok(v["code"].as_str().ok_or_else(|| refusal(""))?.to_string())
}

#[tauri::command]
pub async fn account_rename<R: Runtime>(app: AppHandle<R>, id: String, name: String) -> Result<Vec<Computer>, String> {
    let c = known(&app, &id)?;
    call(&app, reqwest::Method::PATCH, &format!("computers?id=eq.{}", c.id), Some(json!({ "name": name }))).await?;
    account_refresh(app).await
}

#[tauri::command]
pub async fn account_remove<R: Runtime>(app: AppHandle<R>, id: String) -> Result<Vec<Computer>, String> {
    let c = known(&app, &id)?;
    call(&app, reqwest::Method::DELETE, &format!("computers?id=eq.{}", c.id), None).await?;
    account_refresh(app).await
}

#[cfg(test)]
mod tests {

    fn env<'a>(vars: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<String> + 'a {
        move |name| vars.iter().find(|(k, _)| *k == name).map(|(_, v)| v.to_string())
    }

    use super::*;
    use axum::extract::{Query, State};
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    #[test]
    fn pkce_challenge_is_rfc_7636s_example() {
        assert_eq!(challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
        let v = verifier();
        assert_eq!(v.len(), 43);
        assert_ne!(v, verifier());
    }

    #[test]
    fn only_the_callback_brings_a_code_or_a_reason() {
        assert_eq!(callback("GET /callback?code=abc&x=1 HTTP/1.1"), Callback::Code("abc".into()));
        assert_eq!(callback("GET /callback?error=access_denied&error_description=No+thanks HTTP/1.1"), Callback::Failed);
        assert_eq!(callback("GET /callback HTTP/1.1"), Callback::Other);
        assert_eq!(callback("GET /callback?code= HTTP/1.1"), Callback::Other);
        assert_eq!(callback("GET /favicon.ico HTTP/1.1"), Callback::Other);
        assert_eq!(callback("GET /callbackx?code=abc HTTP/1.1"), Callback::Other);
        assert_eq!(callback("POST /callback?code=abc HTTP/1.1"), Callback::Other);
        assert_eq!(callback(""), Callback::Other);
    }

    /// A fake Supabase Auth: counts refreshes, refuses when told, checks PKCE.
    #[derive(Default)]
    struct Fake {
        refreshes: AtomicUsize,
        refuse: std::sync::atomic::AtomicBool,
        challenge: Mutex<String>,
    }

    async fn fake() -> (Arc<Fake>, Service) {
        async fn token(State(f): State<Arc<Fake>>, Query(q): Query<HashMap<String, String>>, axum::Json(b): axum::Json<Value>) -> (axum::http::StatusCode, axum::Json<Value>) {
            use axum::http::StatusCode;
            let ok = |n: usize| (StatusCode::OK, axum::Json(json!({ "access_token": format!("a{n}"), "refresh_token": format!("r{n}"), "expires_in": 3600, "user": { "email": "me@example.test" } })));
            match q.get("grant_type").map(String::as_str) {
                Some("refresh_token") => {
                    let n = f.refreshes.fetch_add(1, Ordering::SeqCst) + 1;
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    if f.refuse.load(Ordering::SeqCst) {
                        return (StatusCode::BAD_REQUEST, axum::Json(json!({ "error_description": "Invalid Refresh Token" })));
                    }
                    ok(n)
                }
                Some("pkce") if b["auth_code"] == "the-code" && challenge(b["code_verifier"].as_str().unwrap_or("")) == *f.challenge.lock().unwrap() => ok(0),
                _ => (StatusCode::BAD_REQUEST, axum::Json(json!({ "error_description": "invalid flow" }))),
            }
        }
        let f = Arc::new(Fake::default());
        let app = axum::Router::new().route("/auth/v1/token", axum::routing::post(token)).with_state(Arc::clone(&f));
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(l, app).await });
        (f, Service::new(Config { relay_domain: "relay.test".into(), service_url: url, service_key: "pk".into() }))
    }

    #[tokio::test]
    async fn database_answers_read_as_the_pages_sentences() {
        use axum::http::StatusCode;
        use axum::routing::{get, post};
        let list = || async { axum::Json(json!([{ "id": "c1", "name": "Desk", "address": "abcdefghij" }])) };
        let bad_name = || async { (StatusCode::BAD_REQUEST, axum::Json(json!({ "code": "23514", "message": "bad_name" }))) };
        let app = axum::Router::new()
            .route("/rest/v1/computers", get(list).patch(bad_name).delete(|| async { StatusCode::NO_CONTENT }))
            .route("/rest/v1/rpc/sign_out", post(|| async { axum::Json(json!({ "error": "signed_out" })) }))
            .route("/rest/v1/rpc/new_pairing_code", post(|| async { axum::Json(json!({ "error": "cap_codes" })) }))
            .route("/rest/v1/rpc/expired", post(|| async { StatusCode::UNAUTHORIZED }))
            .route("/rest/v1/rpc/busy", post(|| async { StatusCode::TOO_MANY_REQUESTS }))
            .route("/rest/v1/rpc/down", post(|| async { StatusCode::BAD_GATEWAY }));
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let svc = Service::new(Config { relay_domain: "relay.test".into(), service_url: format!("http://{}", l.local_addr().unwrap()), service_key: "pk".into() });
        tokio::spawn(async move { axum::serve(l, app).await });
        use reqwest::Method;

        let got: Vec<Computer> = serde_json::from_value(svc.db(Method::GET, "computers?select=id,name,address", "t", None).await.unwrap()).unwrap();
        assert_eq!(got, vec![Computer { id: "c1".into(), name: "Desk".into(), address: "abcdefghij".into() }]);
        assert_eq!(svc.db(Method::DELETE, "computers?id=eq.c1", "t", None).await, Ok(Value::Null));
        let named = svc.db(Method::PATCH, "computers?id=eq.c1", "t", Some(json!({ "name": "" }))).await;
        assert_eq!(named, Err(Error::Refused(refusal("bad_name"))));
        assert!(refusal("bad_name").starts_with("That name can't be used"));
        assert_eq!(svc.rpc("t", "sign_out", json!({})).await, Err(Error::SignedOut));
        assert_eq!(svc.rpc("t", "new_pairing_code", json!({})).await, Err(Error::Refused(refusal("cap_codes"))));
        assert_eq!(svc.rpc("t", "expired", json!({})).await, Err(Error::SignedOut));
        assert_eq!(svc.rpc("t", "busy", json!({})).await, Err(Error::Unreachable));
        assert_eq!(svc.rpc("t", "down", json!({})).await, Err(Error::Unreachable));
        assert_eq!(svc.rpc("t", "missing", json!({})).await, Err(Error::Refused(refusal(""))));
    }

    fn expiring() -> Session {
        Session { access_token: "a-old".into(), refresh_token: "r-old".into(), expires_at: now() + 10, email: "me@example.test".into() }
    }

    #[tokio::test]
    async fn two_callers_with_an_expiring_token_make_one_refresh() {
        let (f, svc) = fake().await;
        let acct = Account::new(Some(svc), Some(expiring()));
        let saved = Mutex::new(Vec::new());
        let keep = |s: Option<&Session>| saved.lock().unwrap().push(s.map(|s| s.refresh_token.clone()));
        let (a, b) = tokio::join!(acct.fresh(keep), acct.fresh(keep));
        assert_eq!((a.unwrap(), b.unwrap()), ("a1".to_string(), "a1".to_string()));
        assert_eq!(f.refreshes.load(Ordering::SeqCst), 1);
        assert_eq!(*saved.lock().unwrap(), vec![Some("r1".to_string())]);
        assert_eq!(acct.fresh(keep).await.unwrap(), "a1", "a fresh token is not refreshed");
    }

    #[tokio::test]
    async fn a_refused_refresh_signs_out() {
        let (f, svc) = fake().await;
        f.refuse.store(true, Ordering::SeqCst);
        let acct = Account::new(Some(svc), Some(expiring()));
        let saved = Mutex::new(Vec::new());
        let keep = |s: Option<&Session>| saved.lock().unwrap().push(s.is_some());
        assert_eq!(acct.fresh(keep).await, Err(Error::SignedOut));
        assert_eq!(*saved.lock().unwrap(), vec![false]);
        assert_eq!(acct.email().await, None);
        assert_eq!(acct.fresh(keep).await, Err(Error::SignedOut));
        assert_eq!(f.refreshes.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn signing_in_comes_back_to_the_loopback_listener_and_proves_the_verifier() {
        let (f, svc) = fake().await;
        let opened = Mutex::new(String::new());
        let browser = |url: String| {
            let u = reqwest::Url::parse(&url).unwrap();
            let q: HashMap<_, _> = u.query_pairs().into_owned().collect();
            assert_eq!(u.path(), "/auth/v1/authorize");
            assert_eq!((q["provider"].as_str(), q["code_challenge_method"].as_str()), ("github", "s256"));
            *f.challenge.lock().unwrap() = q["code_challenge"].clone();
            let back = q["redirect_to"].clone();
            assert!(back.starts_with("http://127.0.0.1:") && back.ends_with("/callback"), "{back}");
            *opened.lock().unwrap() = back.clone();
            tokio::spawn(async move {
                let c = reqwest::Client::new();
                let stray = c.get(back.replace("/callback", "/favicon.ico")).send().await.unwrap();
                assert_eq!(stray.status(), 404);
                let page = c.get(format!("{back}?code=the-code")).send().await.unwrap().text().await.unwrap();
                assert_eq!(page, DONE);
            });
            Ok(())
        };
        let s = svc.sign_in("github", browser).await.unwrap();
        assert_eq!((s.access_token.as_str(), s.email.as_str()), ("a0", "me@example.test"));
        assert!(s.expires_at > now() + 3000);
        assert!(!opened.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_provider_refusal_ends_the_sign_in() {
        let (_, svc) = fake().await;
        let browser = |url: String| {
            let u = reqwest::Url::parse(&url).unwrap();
            let back = u.query_pairs().find(|(k, _)| k == "redirect_to").unwrap().1.into_owned();
            tokio::spawn(async move { reqwest::get(format!("{back}?error=access_denied&error_description=User+said+no")).await });
            Ok(())
        };
        assert_eq!(svc.sign_in("google", browser).await, Err(Error::Refused("Sign-in did not finish. Try again.".into())));
    }

    const BUILT: [Option<&str>; 3] = [Some("relay.test"), Some("https://acct.test/"), Some("pk")];

    #[test]
    fn all_three_from_the_build_or_the_environment_or_nothing() {
        let c = Config::resolve(env(&[]), BUILT).unwrap();
        assert_eq!((c.relay_domain.as_str(), c.service_url.as_str(), c.service_key.as_str()), ("relay.test", "https://acct.test", "pk"));
        for i in 0..3 {
            let mut built = BUILT;
            built[i] = None;
            assert!(Config::resolve(env(&[]), built).is_none());
        }
        assert!(Config::resolve(env(&[("CDASH_ACCOUNT_KEY", "")]), BUILT).is_none());
        assert_eq!(Config::resolve(env(&[("CDASH_RELAY_DOMAIN", "other.test")]), BUILT).unwrap().relay_domain, "other.test");
        let all = [("CDASH_RELAY_DOMAIN", "r.test"), ("CDASH_ACCOUNT_URL", "http://a"), ("CDASH_ACCOUNT_KEY", "k")];
        assert!(Config::resolve(env(&all), [None; 3]).is_some());
    }
}
