//! The page the relay serves on its own name: the files, embedded, and `/config.json`.

use axum::{
    http::header::{CACHE_CONTROL, CONTENT_TYPE},
    routing::{get, MethodRouter},
    Router,
};
use serde_json::json;

const HTML: &str = "text/html; charset=utf-8";
const JS: &str = "text/javascript; charset=utf-8";
const CSS: &str = "text/css; charset=utf-8";
const JSON: &str = "application/json";
const WEBP: &str = "image/webp";
const SVG: &str = "image/svg+xml";
const WOFF2: &str = "font/woff2";

/// A route that answers GET with these bytes. No `Cache-Control` here: the relay's
/// layers add `no-store` to an answer that names none.
fn file(kind: &'static str, bytes: &'static [u8]) -> MethodRouter {
    get(move || async move { ([(CONTENT_TYPE, kind)], bytes) })
}

/// As `file`, for pictures and the font, which may be kept for a day.
fn asset(kind: &'static str, bytes: &'static [u8]) -> MethodRouter {
    get(move || async move { ([(CONTENT_TYPE, kind), (CACHE_CONTROL, "public, max-age=86400")], bytes) })
}

/// The privacy page, naming the operator's address if there is one. `contact` is
/// checked at startup to hold nothing HTML would read as markup.
fn privacy(contact: Option<&str>) -> String {
    let how = match contact {
        Some(c) => format!(r#"write to <a href="mailto:{c}">{c}</a>"#),
        None => "ask the person who runs this relay".into(),
    };
    include_str!("../page/privacy.html").replace("<!--contact-->", &how)
}

/// `GET /` and `/open` are the page, `/privacy` what it keeps, `/config.json` tells it
/// which account service to ask (the URL and the public key, nothing secret).
pub fn page_router(account_url: &str, account_key: &str, contact: Option<&str>) -> Router {
    let config = json!({ "url": account_url, "key": account_key }).to_string();
    let privacy = privacy(contact);
    let index = || file(HTML, include_bytes!("../page/index.html"));
    Router::new()
        .route("/", index())
        .route("/open", index())
        .route(
            "/privacy",
            get(move || {
                let privacy = privacy.clone();
                async move { ([(CONTENT_TYPE, HTML)], privacy) }
            }),
        )
        .route("/app.js", file(JS, include_bytes!("../page/app.js")))
        .route("/state.js", file(JS, include_bytes!("../page/state.js")))
        .route("/style.css", file(CSS, include_bytes!("../page/style.css")))
        .route("/vendor/supabase.js", file(JS, include_bytes!("../page/vendor/supabase.js")))
        .route("/boot.js", file(JS, include_bytes!("../page/boot.js")))
        .route("/landing.js", file(JS, include_bytes!("../page/landing.js")))
        .route("/landing.css", file(CSS, include_bytes!("../page/landing.css")))
        .route("/demo-state.js", file(JS, include_bytes!("../page/demo-state.js")))
        .route("/demo.js", file(JS, include_bytes!("../page/demo.js")))
        .route("/demo.css", file(CSS, include_bytes!("../page/demo.css")))
        // The demo is drawn with the dashboard's own files.
        .route("/dash.css", file(CSS, include_bytes!("../../../public/style.css")))
        .route("/home.css", file(CSS, include_bytes!("../../../public/home/home.css")))
        .route("/home-sessions.js", file(JS, include_bytes!("../../../public/home/sessions.js")))
        .route("/home-html.js", file(JS, include_bytes!("../../../public/home/html.js")))
        .route("/img/desktop.webp", asset(WEBP, include_bytes!("../page/img/desktop.webp")))
        .route("/img/history.webp", asset(WEBP, include_bytes!("../page/img/history.webp")))
        .route("/img/terminal.webp", asset(WEBP, include_bytes!("../page/img/terminal.webp")))
        .route("/img/browser.webp", asset(WEBP, include_bytes!("../page/img/browser.webp")))
        .route("/icon.svg", asset(SVG, include_bytes!("../../../public/icon.svg")))
        .route("/icon-light.svg", asset(SVG, include_bytes!("../../../public/icon-light.svg")))
        .route("/vendor/InterVariable.woff2", asset(WOFF2, include_bytes!("../../../public/vendor/InterVariable.woff2")))
        .route(
            "/config.json",
            get(move || {
                let config = config.clone();
                async move { ([(CONTENT_TYPE, JSON)], config) }
            }),
        )
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_privacy_page_says_how_to_reach_the_operator() {
        let with = super::privacy(Some("ops@relay.test"));
        assert!(with.contains(r#"write to <a href="mailto:ops@relay.test">ops@relay.test</a>."#));
        let without = super::privacy(None);
        assert!(without.contains("ask the person who runs this relay."));
        assert!(!with.contains("<!--contact-->") && !without.contains("<!--contact-->"));
    }
}
