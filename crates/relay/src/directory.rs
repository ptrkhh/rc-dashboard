use std::time::Duration;

use serde_json::{json, Value};

/// The account service, asked which address a verified tunnel key owns.
pub struct Directory {
    http: reqwest::Client,
    url: String,
    key: String,
}

/// No definite answer: the service did not answer, or not with 200 and what was expected.
#[derive(Debug)]
pub struct Unreachable;

/// One line on stderr for the operator: without it a wrong key or a down service shows up
/// only as close code 4003 at the agents. Fixed words and the status only, never the key,
/// a tunnel key or a body (nor reqwest's own text, which can carry the URL).
fn unreachable(why: &str) -> Unreachable {
    eprintln!("account service: {why}");
    Unreachable
}

impl Directory {
    pub fn new(account_url: &str, account_key: &str) -> Directory {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            // A redirect is no answer, and would replay the key and the body elsewhere.
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("an HTTP client with these options builds");
        Directory { http, url: account_url.trim_end_matches('/').into(), key: account_key.into() }
    }

    /// The label of the computer that owns `tunnel_key`, or `None` if none does.
    pub async fn address_for(&self, tunnel_key: &str) -> Result<Option<String>, Unreachable> {
        let res = self
            .http
            .post(format!("{}/rest/v1/rpc/address_for_key", self.url))
            // Same headers as the agent's calls; Task 0 confirms the header set.
            .header("apikey", &self.key)
            .json(&json!({ "tunnel_key": tunnel_key }))
            .send()
            .await
            .map_err(|e| unreachable(if e.is_timeout() { "no answer within 10 s" } else { "cannot be reached" }))?;
        if res.status() != reqwest::StatusCode::OK {
            return Err(unreachable(&format!("answered HTTP {}", res.status().as_u16())));
        }
        let body: Value = res.json().await.map_err(|_| unreachable("answered HTTP 200 with a body that is not JSON"))?;
        // A missing `address` is not "no such key": only an explicit null is.
        match body.get("address") {
            Some(Value::String(label)) => Ok(Some(label.clone())),
            Some(Value::Null) => Ok(None),
            _ => Err(unreachable("answered HTTP 200 without an address field")),
        }
    }
}
