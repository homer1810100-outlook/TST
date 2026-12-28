// routes/dispatcher.rs — native Dispatcher window: page + bundled assets
// (ADR-09 §6 C).
//
// The Dispatcher is its own window (route `/dispatcher`), not a mode of the Mail
// window. It reuses only the bundled transport (AgentMail); the letter bodies are
// never rendered, so MailFrame/DOMPurify are not needed. The UI is standalone
// (DispatcherWindow.js). Assets are embedded into the binary (include_bytes!) —
// no runtime dependency on the portfolio path; a copy lives in `ui/dispatcher/`.

use axum::extract::Path;
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};

/// GET /dispatcher → the native Dispatcher window page.
pub async fn page() -> axum::response::Html<&'static str> {
    axum::response::Html(include_str!("../../ui/dispatcher.html"))
}

/// GET /dispatcher/asset/:name → one of the whitelisted bundled assets.
/// Only names from `asset_content` are served (no path traversal — `include_bytes!`
/// is compile-time, so `name` is matched against a fixed set).
pub async fn asset(Path(name): Path<String>) -> Response {
    let Some((bytes, mime)) = asset_content(&name) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let mut response = bytes.into_response();
    response
        .headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
    response
}

/// Whitelist of bundled asset names → (embedded bytes, content-type).
/// Keep in sync with the `<script>`/`<link>` tags in `ui/dispatcher.html`.
fn asset_content(name: &str) -> Option<(&'static [u8], &'static str)> {
    const JS: &str = "text/javascript; charset=utf-8";
    const CSS: &str = "text/css; charset=utf-8";
    Some(match name {
        "NexusMail.css"      => (include_bytes!("../../ui/mail/NexusMail.css"), CSS),
        "AgentMail.js"       => (include_bytes!("../../ui/mail/AgentMail.js"), JS),
        "DispatcherWindow.js" => (include_bytes!("../../ui/dispatcher/DispatcherWindow.js"), JS),
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn asset_whitelist_covers_every_referenced_file() {
        for name in ["NexusMail.css", "AgentMail.js", "DispatcherWindow.js"] {
            assert!(asset_content(name).is_some(), "missing asset: {name}");
        }
    }

    #[test]
    fn asset_whitelist_rejects_unknown_names() {
        assert!(asset_content("../config.json").is_none());
        assert!(asset_content("evil.js").is_none());
        assert!(asset_content("").is_none());
    }
}
