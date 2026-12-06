use std::time::Duration;

pub const UNAVAILABLE: &str = "Remote access is not available in this build.";

#[derive(Clone)]
pub struct AccountConfig {
    pub relay_domain: String,
    /// The tunnel endpoint to dial: `CDASH_RELAY_URL`, else `wss://<relay_domain>/tunnel/1`.
    pub relay_url: String,
    pub service_url: String,
    /// The account service's public key; safe to ship in a build.
    pub service_key: String,
    pub timing: Timing,
}

#[derive(Clone)]
pub struct Timing {
    /// How often the state file is looked at.
    pub poll: Duration,
    pub check_in: Duration,
    /// Redial backoff cap.
    pub redial_max: Duration,
    pub keepalive: Duration,
    /// The longest one dial of the relay may take: the relay's own opening allows
    /// 10 s, then it asks the account service for up to 10 s more.
    pub dial: Duration,
}

impl Default for Timing {
    fn default() -> Timing {
        Timing {
            poll: Duration::from_secs(2),
            check_in: Duration::from_secs(300),
            redial_max: Duration::from_secs(60),
            keepalive: Duration::from_secs(20),
            dial: Duration::from_secs(30),
        }
    }
}

impl AccountConfig {
    /// Off until all three of domain, service URL and key are set, at build time
    /// (`option_env!`) or, overriding that, in the environment. There are no defaults.
    pub fn from_env() -> Option<AccountConfig> {
        Self::resolve(
            |name| std::env::var(name).ok(),
            [
                option_env!("CDASH_RELAY_DOMAIN"),
                option_env!("CDASH_ACCOUNT_URL"),
                option_env!("CDASH_ACCOUNT_KEY"),
            ],
        )
    }

    fn resolve(
        env: impl Fn(&str) -> Option<String>,
        built: [Option<&str>; 3],
    ) -> Option<AccountConfig> {
        let get = |name: &str, built: Option<&str>| {
            env(name)
                .or_else(|| built.map(str::to_string))
                .filter(|v| !v.is_empty())
        };
        let relay_domain = get("CDASH_RELAY_DOMAIN", built[0])?;
        let service_url = get("CDASH_ACCOUNT_URL", built[1])?;
        let service_key = get("CDASH_ACCOUNT_KEY", built[2])?;
        // Run-time only: a build cannot point the agent at another relay.
        let relay_url = env("CDASH_RELAY_URL")
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| format!("wss://{relay_domain}/tunnel/1"));
        Some(AccountConfig {
            relay_domain,
            relay_url,
            service_url,
            service_key,
            timing: Timing::default(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<String> + 'a {
        move |name| {
            pairs
                .iter()
                .find(|(k, _)| *k == name)
                .map(|(_, v)| v.to_string())
        }
    }

    const BUILT: [Option<&str>; 3] = [Some("relay.test"), Some("https://acct.test"), Some("pk")];

    #[test]
    fn a_build_with_all_three_is_configured_and_dials_the_default() {
        let c = AccountConfig::resolve(env(&[]), BUILT).unwrap();
        assert_eq!(
            (
                c.relay_domain.as_str(),
                c.service_url.as_str(),
                c.service_key.as_str()
            ),
            ("relay.test", "https://acct.test", "pk")
        );
        assert_eq!(c.relay_url, "wss://relay.test/tunnel/1");
    }

    #[test]
    fn any_one_missing_or_empty_is_off() {
        for i in 0..3 {
            let mut built = BUILT;
            built[i] = None;
            assert!(AccountConfig::resolve(env(&[]), built).is_none());
        }
        assert!(AccountConfig::resolve(env(&[("CDASH_ACCOUNT_KEY", "")]), BUILT).is_none());
        assert!(AccountConfig::resolve(env(&[]), [None; 3]).is_none());
    }

    #[test]
    fn the_environment_overrides_the_build_and_can_complete_it() {
        let c = AccountConfig::resolve(
            env(&[
                ("CDASH_RELAY_DOMAIN", "other.test"),
                ("CDASH_RELAY_URL", "ws://relay:8080/tunnel/1"),
            ]),
            BUILT,
        )
        .unwrap();
        assert_eq!(c.relay_domain, "other.test");
        assert_eq!(c.relay_url, "ws://relay:8080/tunnel/1");
        let all = [
            ("CDASH_RELAY_DOMAIN", "r.test"),
            ("CDASH_ACCOUNT_URL", "http://a"),
            ("CDASH_ACCOUNT_KEY", "k"),
        ];
        assert!(AccountConfig::resolve(env(&all), [None; 3]).is_some());
    }

    #[test]
    fn an_empty_relay_url_means_the_default() {
        let c = AccountConfig::resolve(env(&[("CDASH_RELAY_URL", "")]), BUILT).unwrap();
        assert_eq!(c.relay_url, "wss://relay.test/tunnel/1");
    }
}
