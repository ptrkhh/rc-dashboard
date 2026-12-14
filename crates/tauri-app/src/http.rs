//! The one way the app makes an HTTP client.

/// Public roots bundled in the binary, not the OS store, and no redirects: a
/// redirect must never carry a cookie or token to a host the caller did not choose.
pub fn builder() -> reqwest::ClientBuilder {
    let roots = webpki_root_certs::TLS_SERVER_ROOT_CERTS
        .iter()
        .filter_map(|c| reqwest::Certificate::from_der(c).ok());
    reqwest::Client::builder()
        .tls_certs_only(roots)
        .redirect(reqwest::redirect::Policy::none())
}

#[cfg(test)]
mod tests {
    #[test]
    fn every_bundled_root_loads_and_a_client_builds() {
        let roots = webpki_root_certs::TLS_SERVER_ROOT_CERTS;
        let ok = roots.iter().filter(|c| reqwest::Certificate::from_der(c).is_ok()).count();
        assert_eq!(ok, roots.len());
        super::builder().build().unwrap();
    }
}
