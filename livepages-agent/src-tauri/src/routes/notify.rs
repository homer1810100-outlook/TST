// routes/notify.rs — the agent's own notification window (ADR-09 §9 T2/T6).
//
// Replaces the native OS toast: one frameless window reused for every
// notification (new mail for mailboxes without a dispatcher, email send result),
// so it looks the same on every platform and carries no "Windows PowerShell"
// attribution. The page is served from `/notify`, the current payload is read
// from `/notify/data`, and the page reports clicks back via `/notify/action`.
// The page is embedded into the binary (include_str!) — no runtime dependency.

use axum::extract::State;
use axum::response::Json;
use serde_json::{json, Value};

use crate::AppState;

/// GET /notify → the notification window page.
pub async fn page() -> axum::response::Html<&'static str> {
    axum::response::Html(include_str!("../../ui/notify.html"))
}

/// GET /notify/data → the current notification payload (page polls this).
pub async fn data(State(state): State<AppState>) -> Json<Value> {
    let payload = state
        .notify_state
        .read()
        .map(|current| current.clone())
        .unwrap_or(Value::Null);
    Json(payload)
}

/// POST /notify/action → a click in the notification window.
/// Body: `{"action": "mailbox" | "hide"}` or `{"action": "size", "height": <px>}`.
/// Forwarded to the Tauri shell, which owns the windows (the HTTP server cannot
/// open, hide or resize them itself).
pub async fn action(State(state): State<AppState>, Json(body): Json<Value>) -> Json<Value> {
    let action = body.get("action").and_then(Value::as_str).unwrap_or("");
    match action {
        "mailbox" | "hide" => {
            let _ = state.notify_action_tx.send(action.to_string());
        }
        // The page measured its content and asks the window to fit it (ADR-09 §9 T2).
        "size" => {
            if let Some(height) = body.get("height").and_then(Value::as_f64) {
                let _ = state.notify_action_tx.send(format!("size:{height}"));
            }
        }
        _ => {}
    }
    Json(json!({ "ok": true }))
}

/// POST /notify/sound/test → plays the incoming-mail sound as a preview
/// (Settings → General "Test"). Body: `{"file": "<path>"}` — the file currently
/// selected in the form, or empty to preview the configured/default sound, so a
/// not-yet-saved choice can be heard. The Tauri shell owns audio playback.
pub async fn sound_test(State(state): State<AppState>, Json(body): Json<Value>) -> Json<Value> {
    let file = body
        .get("file")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let action = if file.is_empty() {
        "test-sound".to_string()
    } else {
        format!("test-sound-file:{file}")
    };
    let _ = state.notify_action_tx.send(action);
    Json(json!({ "ok": true }))
}
