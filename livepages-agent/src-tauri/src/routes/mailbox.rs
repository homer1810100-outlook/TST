// routes/mailbox.rs — native Mail window: page + bundled NexusMail assets
// (ADR-09 §6 B / §8 DQ1 option «a»).
//
// The same NexusMail UI used on the site is served here from 127.0.0.1 so the
// Mail window is fully local (UI + data) and works with the server switched off.
// Assets are embedded into the binary (include_bytes!) — no dependency on the
// portfolio path at runtime; a copy lives in `ui/mail/`.

use axum::extract::Path;
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};

/// GET /mailbox → the native Mail window page (NexusMail running standalone).
pub async fn page() -> axum::response::Html<&'static str> {
    axum::response::Html(include_str!("../../ui/mail.html"))
}

/// GET /mailbox/asset/:name → one of the whitelisted bundled assets.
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
/// Keep in sync with the `<script>`/`<link>` tags in `ui/mail.html`.
fn asset_content(name: &str) -> Option<(&'static [u8], &'static str)> {
    const JS: &str = "text/javascript; charset=utf-8";
    const CSS: &str = "text/css; charset=utf-8";
    Some(match name {
        "NexusMail.js"      => (include_bytes!("../../ui/mail/NexusMail.js"), JS),
        "NexusMail.css"     => (include_bytes!("../../ui/mail/NexusMail.css"), CSS),
        "MailFrame.js"      => (include_bytes!("../../ui/mail/MailFrame.js"), JS),
        "AgentMail.js"      => (include_bytes!("../../ui/mail/AgentMail.js"), JS),
        "MailDispatcher.js" => (include_bytes!("../../ui/mail/MailDispatcher.js"), JS),
        "MailAccounts.js"   => (include_bytes!("../../ui/mail/MailAccounts.js"), JS),
        "purify.min.js"     => (include_bytes!("../../ui/mail/purify.min.js"), JS),
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn asset_whitelist_covers_every_referenced_file() {
        for name in [
            "NexusMail.js",
            "NexusMail.css",
            "MailFrame.js",
            "AgentMail.js",
            "MailDispatcher.js",
            "MailAccounts.js",
            "purify.min.js",
        ] {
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
