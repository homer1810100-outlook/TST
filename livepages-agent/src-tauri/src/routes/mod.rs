// routes/mod.rs — assembly of the axum router for the agent's local HTTP server.
//
// Endpoints (ARCHITECTURE.md §12):
//   agent.rs   → /ping, /status, /workers, /settings, /settings/get, /settings/set
//   files.rs   → /files/attachment/{token}, /files/thumbnail
//   fs.rs      → /fs/roots, /fs/list, /fs/download, /fs/open
//   logs.rs    → /logs, /logs/meta, /logs/read
//   mail.rs    → /mail (POST, universal worker proxy), /mail/upload,
//                /mail/attachment/{id}, /mail/events
//   mailbox.rs → /mailbox, /mailbox/asset/{name} (native Mail window, ADR-09 §6 B)
//   dispatcher.rs → /dispatcher, /dispatcher/asset/{name} (native Dispatcher window, §6 C)
//   notify.rs  → /notify, /notify/data, /notify/action (notification window, §9 T2/T6)
//
// Authorization (§11): all endpoints except /ping require the agent's local
// token (see routes/auth.rs).

pub mod agent;
pub mod auth;
pub mod dispatcher;
pub mod files;
pub mod fs;
pub mod logs;
pub mod mail;
pub mod mailbox;
pub mod notify;
pub mod videoflow;

use axum::{
    extract::DefaultBodyLimit,
    middleware,
    routing::{get, post},
    Router,
};

use crate::AppState;

/// Builds the router with all of the agent's endpoints.
pub fn build_router(state: AppState) -> Router {
    // Public endpoints: health-check and non-sensitive VideoFlow capability handshake.
    let public = Router::new()
        .route("/ping", get(agent::ping))
        .route("/videoflow/v1/capabilities", get(videoflow::capabilities));

    // VideoFlow JSON calls require Bearer auth; stream URLs use only short-lived vft.
    let videoflow_json = Router::new()
        .route("/videoflow/v1/media/resolve", post(videoflow::resolve))
        .layer(middleware::from_fn_with_state(state.clone(), auth::require_bearer_token))
        .layer(middleware::from_fn_with_state(state.clone(), videoflow::host_guard));
    let videoflow_stream = Router::new()
        .route("/videoflow/v1/media/:ref", get(videoflow::media))
        .layer(middleware::from_fn_with_state(state.clone(), videoflow::host_guard));
    // The editor page contains the local API token, so both it and every bundled
    // JS/CSS request use the same Host guard as the media endpoints.
    let videoflow_ui = Router::new()
        .route("/videoflow/", get(videoflow::editor_index))
        .route("/videoflow/js/*path", get(videoflow::editor_js_asset))
        .route("/videoflow/styles/*path", get(videoflow::editor_styles_asset))
        .layer(middleware::from_fn_with_state(state.clone(), videoflow::host_guard));

    // Mail endpoints: Host guard (DNS-rebinding) + a 2 MiB body limit.
    let mail = Router::new()
        .route("/mail", post(mail::post_mail))
        .route("/mail/attachment/:id", get(mail::attachment))
        .route("/mail/events", get(mail::events))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            mail::host_guard,
        ))
        .layer(DefaultBodyLimit::max(mail::MAX_MAIL_BODY_BYTES));

    // Attachment uploads carry up to 25 MiB plus multipart framing.
    let mail_upload = Router::new()
        .route("/mail/upload", post(mail::upload))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            mail::host_guard,
        ))
        .layer(DefaultBodyLimit::max(mail::MAX_UPLOAD_BODY_BYTES));

    // Everything else — only with the agent's local token.
    let protected = Router::new()
        .route("/status", get(agent::status))
        .route("/workers", get(agent::workers))
        // Settings window (native "Settings" tray window): page + config read/write.
        .route("/settings", get(agent::settings_page))
        .route("/settings/get", get(agent::settings_get))
        .route("/settings/set", post(agent::settings_set))
        .route("/restart/ws", post(agent::restart_ws))
        .route("/restart/workers", post(agent::restart_workers))
        .route("/restart/app", post(agent::restart_app))
        // Log Center (native "Open Logs" tray window).
        .route("/logs", get(logs::page))
        .route("/logs/meta", get(logs::logs_meta))
        .route("/logs/read", get(logs::logs_read))
        .route("/files/attachment/:token", get(files::attachment_by_token))
        .route("/files/thumbnail", get(files::thumbnail))
        .route("/fs/list", get(fs::list))
        .route("/fs/roots", get(fs::roots))
        .route("/fs/size", get(fs::size))
        .route("/fs/download", get(fs::download))
        .route("/fs/open", get(fs::open))
        // Native Mail window (ADR-09 §6 B): page + bundled NexusMail assets.
        .route("/mailbox", get(mailbox::page))
        .route("/mailbox/asset/:name", get(mailbox::asset))
        // Native Dispatcher window (ADR-09 §6 C): page + bundled assets.
        .route("/dispatcher", get(dispatcher::page))
        .route("/dispatcher/asset/:name", get(dispatcher::asset))
        // Notification window (ADR-09 §9 T2/T6): page, payload and click actions.
        .route("/notify", get(notify::page))
        .route("/notify/data", get(notify::data))
        .route("/notify/action", post(notify::action))
        // Settings → General "Test" button: preview the incoming-mail sound.
        .route("/notify/sound/test", post(notify::sound_test))
        .merge(mail)
        .merge(mail_upload)
        .layer(middleware::from_fn_with_state(
            state.clone(),
            auth::require_token,
        ));

    public.merge(protected).merge(videoflow_json).merge(videoflow_stream).merge(videoflow_ui).with_state(state)
}
