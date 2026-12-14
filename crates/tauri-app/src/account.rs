//! The account the app signs in to: the same service and relay the agent uses.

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

#[cfg(test)]
mod tests {
    use super::Config;

    fn env<'a>(vars: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<String> + 'a {
        move |name| vars.iter().find(|(k, _)| *k == name).map(|(_, v)| v.to_string())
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
