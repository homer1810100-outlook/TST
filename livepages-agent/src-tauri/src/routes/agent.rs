// routes/agent.rs — the agent's service endpoints: /ping, /status, /workers, /settings.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;

use axum::extract::State;
use axum::Json;
use serde_json::{json, Value};
use tracing::warn;

use crate::config::{Config, GeneralConfig};
use crate::AppState;

/// GET /ping → {"status":"ok"}
/// Used by the front-end to determine "browser and agent on the same machine" (§9, level 1).
pub async fn ping() -> Json<Value> {
    Json(json!({"status": "ok"}))
}

/// GET /status → information about the agent and connection status.
pub async fn status(State(state): State<AppState>) -> Json<Value> {
    let online = state.ws_online.load(Ordering::SeqCst);
    let (agent_id, machine_uuid, version) = {
        let cfg = state.config.lock().await;
        (
            cfg.agent_id.clone(),
            cfg.machine_uuid.clone(),
            env!("CARGO_PKG_VERSION").to_string(),
        )
    };
    Json(json!({
        "status": "ok",
        "version": version,
        "agent_id": agent_id,
        "machine_uuid": machine_uuid,
        "ws_online": online,
    }))
}

/// GET /workers → status of the Python workers.
/// At Stage 1 the workers are not implemented — return an empty list.
pub async fn workers(State(state): State<AppState>) -> Json<Value> {
    let workers = state.workers.status();
    Json(json!({"workers": workers}))
}

/// GET /settings → built-in Settings HTML page (the native "Settings" tray window).
/// Served by the agent itself, so the page and API share an origin — no CORS.
pub async fn settings_page() -> axum::response::Html<&'static str> {
    axum::response::Html(include_str!("../../ui/settings.html"))
}

/// GET /settings/get → the Settings window data: service information plus the
/// editable General section. Never exposes secrets (tokens / registration key).
pub async fn settings_get(State(state): State<AppState>) -> Json<Value> {
    let online = state.ws_online.load(Ordering::SeqCst);
    let (agent_id, machine_uuid, http_port, server_url, general, data_dir_override, data_dir) = {
        let cfg = state.config.lock().await;
        (
            cfg.agent_id.clone(),
            cfg.machine_uuid.clone(),
            cfg.http_port,
            cfg.server_url.clone(),
            cfg.general.clone(),
            cfg.data_dir_override.clone(),
            cfg.data_dir().to_string_lossy().to_string(),
        )
    };
    Json(json!({
        "ok": true,
        "service": {
            "version": env!("CARGO_PKG_VERSION"),
            "agent_id": agent_id,
            "machine_uuid": machine_uuid,
            "http_port": http_port,
            "server_url": server_url,
            "ws_online": online,
            "data_dir": data_dir,
            "data_dir_override": data_dir_override,
        },
        "general": general,
    }))
}

/// POST /settings/set → partial update of the General section and/or the data folder.
/// Body: `{"general":{...}}` and/or `{"data_dir_override":"D:\\MailDb","migrate":true}`.
/// Applied to config.json and to the in-memory cache used by the tray (ADR-09 §6 A/C, §9 T3/T5).
pub async fn settings_set(State(state): State<AppState>, Json(body): Json<Value>) -> Json<Value> {
    let general = body.get("general");
    let data_dir_override = body
        .get("data_dir_override")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string());
    // "copy existing data into the new folder" switch of the Storage section (§9 T5).
    let migrate = body.get("migrate").and_then(|v| v.as_bool()).unwrap_or(false);

    if general.is_none() && data_dir_override.is_none() {
        return Json(json!({"ok": false, "error": "missing 'general' or 'data_dir_override'"}));
    }

    // Validate the General section before applying anything (ADR-09 §6 A / §9 T3).
    let mut dispatcher_keys: Option<HashMap<String, String>> = None;
    if let Some(general) = general {
        if let Some(action) = general.get("tray_double_click").and_then(|v| v.as_str()) {
            if !GeneralConfig::is_valid_double_click(action) {
                return Json(json!({"ok": false, "error": "invalid tray_double_click"}));
            }
        }
        if let Some(theme) = general.get("theme").and_then(|v| v.as_str()) {
            if !GeneralConfig::is_valid_theme(theme) {
                return Json(json!({"ok": false, "error": "invalid theme"}));
            }
        }
        // The sound file, when set, must be an .mp3/.wav (empty = built-in sound).
        if let Some(file) = general.get("notification_sound_file").and_then(|v| v.as_str()) {
            if !GeneralConfig::is_valid_sound_file(file) {
                return Json(json!({"ok": false, "error": "sound file must be .mp3 or .wav"}));
            }
        }
        match parse_dispatcher_keys(general) {
            Ok(keys) => dispatcher_keys = keys,
            Err(e) => return Json(json!({"ok": false, "error": e})),
        }
    }

    // The data folder is empty (= default) or an absolute path. An explicit folder
    // is created now, so a typo surfaces here instead of on the next start (§9 T5).
    if let Some(dir) = &data_dir_override {
        if !dir.is_empty() {
            if !std::path::Path::new(dir).is_absolute() {
                return Json(json!({"ok": false, "error": "data folder must be an absolute path"}));
            }
            if let Err(e) = std::fs::create_dir_all(dir) {
                return Json(json!({"ok": false, "error": format!("cannot use data folder: {e}")}));
            }
        }
    }

    // Re-register the global hotkey only when it was part of this update (tray.rs owns the plugin).
    let hotkey_changed = general
        .and_then(|g| g.get("dispatcher_hotkey"))
        .is_some();

    // Re-theme the native tray menu only when the theme was part of this update (§9 T3).
    let theme_changed = general.and_then(|g| g.get("theme")).is_some();

    let snapshot = {
        let mut cfg = state.config.lock().await;
        if let Some(general) = general {
            apply_general(&mut cfg.general, general, dispatcher_keys);
        }
        if let Some(dir) = data_dir_override {
            // Folder change (§9 T5): when the user asked to copy the data, remember
            // the previous folder — a one-time copy runs on the next agent start,
            // before the database and the workers are initialized.
            let old_dir = cfg.data_dir();
            cfg.pending_migrate_from = migration_source(&old_dir, &dir, migrate);
            cfg.data_dir_override = dir;
        }

        let snapshot = cfg.general.clone();
        if let Err(e) = cfg.save() {
            warn!("Failed to save config.json: {e}");
            return Json(json!({"ok": false, "error": e.to_string()}));
        }
        snapshot
    };

    // Publish to the synchronous cache read by the tray and window events.
    match state.general.write() {
        Ok(mut cache) => *cache = snapshot.clone(),
        Err(e) => warn!("General settings cache poisoned: {e}"),
    }

    if hotkey_changed {
        let _ = state.hotkey_tx.send(snapshot.dispatcher_hotkey.clone());
    }

    if theme_changed {
        crate::tray::apply_menu_theme(&snapshot.theme);
    }

    Json(json!({"ok": true, "general": snapshot}))
}

/// Decides the source folder for a one-time data-folder migration (§9 T5).
/// Returns the old folder to copy from on the next start, or an empty string when
/// no copy is needed: the user opted out, the folder is unchanged, or the source
/// does not exist.
fn migration_source(old_dir: &Path, new_override: &str, migrate: bool) -> String {
    if !migrate {
        return String::new();
    }
    let new_dir = if new_override.is_empty() {
        Config::default_data_dir()
    } else {
        PathBuf::from(new_override)
    };
    if same_dir(old_dir, &new_dir) || !old_dir.is_dir() {
        return String::new();
    }
    old_dir.to_string_lossy().to_string()
}

/// Whether two paths point at the same folder (canonicalized when possible, so
/// case / `\\?\` differences on Windows don't count as a change).
fn same_dir(a: &Path, b: &Path) -> bool {
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(a), Ok(b)) => a == b,
        _ => a == b,
    }
}

/// Parses and validates the `dispatcher_keys` map: unknown actions and non-string
/// values are rejected (ADR-09 §6 C). Returns `None` when the key is absent.
fn parse_dispatcher_keys(general: &Value) -> Result<Option<HashMap<String, String>>, String> {
    let Some(value) = general.get("dispatcher_keys") else {
        return Ok(None);
    };
    let Some(obj) = value.as_object() else {
        return Err("dispatcher_keys must be an object".to_string());
    };
    let mut keys = HashMap::new();
    for (action, combo) in obj {
        if !GeneralConfig::is_valid_dispatcher_action(action) {
            return Err(format!("invalid dispatcher_keys action: {action}"));
        }
        let Some(combo) = combo.as_str() else {
            return Err(format!("dispatcher_keys.{action} must be a string"));
        };
        keys.insert(action.clone(), combo.trim().to_string());
    }
    Ok(Some(keys))
}

/// Applies the already-validated General fields onto `dst` (ADR-09 §6 A / §9 T3).
fn apply_general(
    dst: &mut GeneralConfig,
    general: &Value,
    dispatcher_keys: Option<HashMap<String, String>>,
) {
    if let Some(action) = general.get("tray_double_click").and_then(|v| v.as_str()) {
        dst.tray_double_click = action.to_string();
    }
    if let Some(on) = general.get("notifications").and_then(|v| v.as_bool()) {
        dst.notifications = on;
    }
    // Incoming-mail sound (default off): the toggle and the optional custom file.
    if let Some(on) = general.get("notification_sound").and_then(|v| v.as_bool()) {
        dst.notification_sound = on;
    }
    if let Some(file) = general.get("notification_sound_file").and_then(|v| v.as_str()) {
        dst.notification_sound_file = file.trim().to_string();
    }
    if let Some(on) = general.get("minimize_to_tray").and_then(|v| v.as_bool()) {
        dst.minimize_to_tray = on;
    }
    if let Some(theme) = general.get("theme").and_then(|v| v.as_str()) {
        dst.theme = theme.to_string();
    }
    // Dispatcher (ADR-09 §6 C): auto-open is global; the hotkey is a global shortcut.
    if let Some(on) = general.get("dispatcher_auto_open").and_then(|v| v.as_bool()) {
        dst.dispatcher_auto_open = on;
    }
    if let Some(hk) = general.get("dispatcher_hotkey").and_then(|v| v.as_str()) {
        dst.dispatcher_hotkey = hk.trim().to_string();
    }
    // Selection persistence (§9 T1).
    if let Some(on) = general.get("dispatcher_all_read").and_then(|v| v.as_bool()) {
        dst.dispatcher_all_read = on;
    }
    if let Some(on) = general.get("dispatcher_all_receive").and_then(|v| v.as_bool()) {
        dst.dispatcher_all_receive = on;
    }
    if let Some(on) = general.get("dispatcher_all_delete").and_then(|v| v.as_bool()) {
        dst.dispatcher_all_delete = on;
    }
    // Flag hotkeys are read by the Dispatcher page from GET /settings/get.
    if let Some(keys) = dispatcher_keys {
        dst.dispatcher_keys = keys;
    }
}

/// POST /restart/ws → immediate restart of the WS connection.
pub async fn restart_ws(State(state): State<AppState>) -> Json<Value> {
    state.ws_restart.store(true, Ordering::SeqCst);
    state.ws_reconnect.notify_one();
    Json(json!({"ok": true}))
}

/// POST /restart/workers → restart of the Python workers.
pub async fn restart_workers(State(state): State<AppState>) -> Json<Value> {
    match state.workers.restart_all().await {
        Ok(()) => Json(json!({"ok": true})),
        Err(e) => Json(json!({"ok": false, "error": e.to_string()})),
    }
}

/// POST /restart/app → full restart of the application process (§9 T5).
/// Forwards the request to the Tauri shell, which shuts the workers down and
/// relaunches the process so the current `data_dir` (and any pending folder copy)
/// is applied.
pub async fn restart_app(State(state): State<AppState>) -> Json<Value> {
    let _ = state.restart_tx.send(());
    Json(json!({"ok": true}))
}
