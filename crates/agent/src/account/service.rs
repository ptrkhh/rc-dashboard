//! The account service's functions, called as `POST <url>/rest/v1/rpc/<function>`
//! with the arguments by name. Only HTTP 200 with a body that reads as expected
//! is an answer; a refusal is `{"error": "<reason>"}` in such a body. Anything
//! else, including a failure to connect, is `Unreachable`, and callers change
//! nothing on it. No error text carries a code or a secret: they only go in
//! the request body.

use super::config::AccountConfig;
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Duration;

pub struct Service {
    http: reqwest::Client,
    url: String,
    key: String,
}

#[derive(Debug)]
pub enum ServiceError {
    Unreachable(String),
    /// The service understood and said no; the reason is its own word (`bad_code`, `cap_computers`, ...).
    Refused(String),
}

pub struct Linked {
    pub computer_id: String,
    /// The part of the address before the relay's domain.
    pub label: String,
}

pub struct CheckIn {
    pub linked: bool,
    pub name: Option<String>,
    pub sessions_valid_from: i64,
    pub ended: Vec<String>,
}

pub struct Redeemed {
    pub signin: String,
    pub issued_at: i64,
}

fn unreachable(why: impl Into<String>) -> ServiceError {
    ServiceError::Unreachable(why.into())
}

/// `e` and its causes: reqwest's own text is only "error sending request", which
/// cannot tell a failed address lookup from a refused certificate.
fn with_causes(e: reqwest::Error) -> String {
    let e = e.without_url();
    let mut text = e.to_string();
    let mut cause = std::error::Error::source(&e);
    while let Some(c) = cause {
        text = format!("{text}: {c}");
        cause = c.source();
    }
    text
}

impl Service {
    pub fn new(cfg: &AccountConfig) -> Service {
        let http = crate::dns::client(reqwest::Client::builder())
            .timeout(Duration::from_secs(15))
            // A redirect is no answer, and would replay the key and the body elsewhere.
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("an HTTP client with these options builds");
        Service {
            http,
            url: cfg.service_url.trim_end_matches('/').to_string(),
            key: cfg.service_key.clone(),
        }
    }

    async fn call<T: for<'de> Deserialize<'de>>(
        &self,
        function: &str,
        args: Value,
    ) -> Result<T, ServiceError> {
        let res = self
            .http
            .post(format!("{}/rest/v1/rpc/{function}", self.url))
            .header("apikey", &self.key)
            .json(&args)
            .send()
            .await
            .map_err(|e| {
                unreachable(format!(
                    "The account service can't be reached: {}",
                    with_causes(e)
                ))
            })?;
        if res.status() != reqwest::StatusCode::OK {
            return Err(unreachable(format!(
                "the account service answered {}",
                res.status()
            )));
        }
        let body: Value = res
            .json()
            .await
            .map_err(|_| unreachable("the account service's answer cannot be read"))?;
        if let Some(reason) = body.get("error").and_then(Value::as_str) {
            return Err(ServiceError::Refused(reason.to_string()));
        }
        serde_json::from_value(body)
            .map_err(|_| unreachable("the account service's answer is not what was expected"))
    }

    /// The email of the account that made a pairing code.
    pub async fn whose_code(&self, code: &str) -> Result<String, ServiceError> {
        #[derive(Deserialize)]
        struct R {
            email: String,
        }
        Ok(self
            .call::<R>("pairing_code_owner", json!({"code": code}))
            .await?
            .email)
    }

    pub async fn link(
        &self,
        code: &str,
        secret_hash: &str,
        tunnel_key: &str,
        hostname: &str,
    ) -> Result<Linked, ServiceError> {
        #[derive(Deserialize)]
        struct R {
            id: String,
            address: String,
        }
        let args = json!({"code": code, "secret_hash": secret_hash, "tunnel_key": tunnel_key, "hostname": hostname});
        let r: R = self.call("link_computer", args).await?;
        Ok(Linked {
            computer_id: r.id,
            label: r.address,
        })
    }

    pub async fn check_in(
        &self,
        secret: &str,
        signins: &[String],
    ) -> Result<CheckIn, ServiceError> {
        #[derive(Deserialize)]
        struct R {
            linked: bool,
            name: Option<String>,
            sessions_valid_from: Option<i64>,
            ended: Option<Vec<String>>,
        }
        let r: R = self
            .call("check_in", json!({"secret": secret, "signins": signins}))
            .await?;
        if !r.linked {
            return Ok(CheckIn {
                linked: false,
                name: None,
                sessions_valid_from: 0,
                ended: Vec::new(),
            });
        }
        // The SQL always gives both. Read as 0 or empty, a missing one would keep
        // every session open: a malformed answer is no answer, and changes nothing.
        let (Some(sessions_valid_from), Some(ended)) = (r.sessions_valid_from, r.ended) else {
            return Err(unreachable(
                "the account service's answer is not what was expected",
            ));
        };
        Ok(CheckIn {
            linked: true,
            name: r.name,
            sessions_valid_from,
            ended,
        })
    }

    /// Trade a sign-in code for the sign-in behind it.
    pub async fn redeem(&self, secret: &str, code: &str) -> Result<Redeemed, ServiceError> {
        #[derive(Deserialize)]
        struct R {
            signin: String,
            issued_at: i64,
        }
        let r: R = self
            .call(
                "redeem_signin_code",
                json!({"secret": secret, "code": code}),
            )
            .await?;
        Ok(Redeemed {
            signin: r.signin,
            issued_at: r.issued_at,
        })
    }

    /// Already gone from the account is as good as removed.
    pub async fn unlink(&self, secret: &str) -> Result<(), ServiceError> {
        self.call::<Value>("unlink_computer", json!({"secret": secret}))
            .await
            .map(|_| ())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_failed_connection_says_why() {
        let cfg = AccountConfig {
            relay_domain: String::new(),
            relay_url: String::new(),
            service_url: "http://127.0.0.1:1".into(), // nothing listens on port 1
            service_key: String::new(),
            timing: Default::default(),
        };
        let Err(ServiceError::Unreachable(why)) = Service::new(&cfg).whose_code("X").await else {
            panic!("a closed port is unreachable")
        };
        assert!(
            why.starts_with("The account service can't be reached: error sending request: "),
            "{why}"
        );
        assert!(why.contains("refused"), "the root cause is named: {why}");
    }
}
