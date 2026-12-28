// Disable the extra console window on Windows in release builds
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod audio;
mod config;
mod database;
mod fs_ops;
mod mail_boot;
mod mail_send;
mod mail_server;
mod mail_store;
mod reply_uploader;
mod server;
mod thumbnails;
mod tray;
mod ws_client;
mod worker_manager;
mod routes;

use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use anyhow::Result;
use serde_json::Value;
use tokio::sync::{broadcast, mpsc, Mutex, Notify};
use tracing::info;
use tracing_subscriber::EnvFilter;

use config::{Config, GeneralConfig};
use database::Database;
use mail_store::MailStore;
use worker_manager::WorkerManager;

/// Visual accent of an agent notification — drives the color in the notification
/// window (ADR-09 §9 T2/T6).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NotifyKind {
    /// New mail / neutral information.
    Info,
    /// A successful action (email sent).
    Success,
    /// A failed action (email send failed).
    Error,
}

/// Notification to render in the agent's own notification window.
#[derive(Debug, Clone)]
pub struct AgentNotify {
    pub title: String,
    pub body:  String,
    pub kind:  NotifyKind,
}

/// Global application state — shared between Tauri, the HTTP server and the WS client.
#[derive(Clone)]
pub struct AppState {
    pub config:   Arc<Mutex<Config>>,
    pub db:       Arc<Database>,
    pub workers:  Arc<WorkerManager>,
    /// WS connection status with the server (for the tray and /status)
    pub ws_online: Arc<AtomicBool>,
    /// Immediate WS reconnect signal (the "Restart WS" button / tray).
    pub ws_reconnect: Arc<Notify>,
    /// Manual WS restart flag — consumed by the ws_client loop.
    pub ws_restart: Arc<AtomicBool>,
    /// Local HTTP server port (for opening the status window).
    pub http_port: u16,
    /// Local access token for the agent HTTP server (see §11).
    /// Checked by middleware in all endpoints except /ping.
    pub local_api_token: Arc<String>,
    /// Agent data directory (attachments, SQLite).
    pub data_dir: std::path::PathBuf,
    /// Mailbox password store (OS keychain with file fallback).
    pub mail_store: Arc<MailStore>,
    /// Log directory next to the application.
    pub log_dir: std::path::PathBuf,
    /// Agent notification channel — rendered in the notification window by tray.rs.
    pub notify_tx: mpsc::UnboundedSender<AgentNotify>,
    /// Unsolicited worker events (`{"event":"mail_changed",...}`) forwarded by the
    /// worker manager. The SSE endpoint `/mail/events` subscribes to it (ADR-08 §5.1).
    pub worker_events: broadcast::Sender<Value>,
    /// Outbound WS messages produced by the local API and worker events
    /// (`mail_account_upsert` / `mail_account_remove` / `mail_account_status` /
    /// `email_cancel_result`). The WS loop drains it (ADR-08 §8.1).
    pub ws_outbound: mpsc::UnboundedSender<Value>,
    /// Pending `mail_account_upsert` round-trips, keyed by local_ref (ADR-08 §8).
    pub pending_upserts: Arc<mail_server::PendingUpserts>,
    /// Single-flight guard for connect-time mail syncs (ADR-08 §8). Both
    /// `agent_auth_success` and the `mail_reconcile` that follows it trigger a
    /// sync; only one may run at a time so they do not race on `pending_upserts`.
    pub mail_sync_guard: Arc<tokio::sync::Semaphore>,
    /// Wake signal for the reply uploader (new replies / agent auth / reconcile).
    pub replies_wake: Arc<Notify>,
    /// Cached General settings (ADR-09 §6 A). Mirrors `config.general` so the tray
    /// and window events can read them synchronously (no async lock).
    pub general: Arc<std::sync::RwLock<GeneralConfig>>,
    /// Dispatcher hotkey updates (ADR-09 §6 C). The tray shell owns the
    /// global-shortcut plugin; this channel carries a new accelerator spec
    /// (empty = disabled) whenever the setting changes.
    pub hotkey_tx: mpsc::UnboundedSender<String>,
    /// Full application restart request (§9 T5). A plain `Restart` only reconnects
    /// the WS and reloads the workers; a new `data_dir` is picked up only by the
    /// process restart owned by the Tauri shell, which consumes this channel.
    pub restart_tx: mpsc::UnboundedSender<()>,
    /// Latest payload rendered by the notification window (`/notify/data`,
    /// ADR-09 §9 T2/T6). Written whenever a notification is raised, read by the page.
    pub notify_state: Arc<std::sync::RwLock<Value>>,
    /// Notification-window actions coming from the page (`mailbox` / `hide`).
    /// Consumed by the Tauri shell (tray.rs), which owns the windows.
    pub notify_action_tx: mpsc::UnboundedSender<String>,
    /// In-memory VideoFlow ref → local path map (TTL/LRU; never persisted).
    pub vf_media: Arc<tokio::sync::Mutex<routes::videoflow::MediaRefs>>,
}

impl AppState {
    /// Sends an informational notification (does not block the caller).
    pub fn notify(&self, title: impl Into<String>, body: impl Into<String>) {
        self.notify_kind(title, body, NotifyKind::Info);
    }

    /// Sends a notification with an explicit accent — used for the email send
    /// result so the notification window shows a success/failure color (§9 T2).
    pub fn notify_result(&self, title: impl Into<String>, body: impl Into<String>, ok: bool) {
        self.notify_kind(title, body, if ok { NotifyKind::Success } else { NotifyKind::Error });
    }

    /// Queues an agent notification for the Tauri shell (does not block the caller).
    fn notify_kind(&self, title: impl Into<String>, body: impl Into<String>, kind: NotifyKind) {
        let _ = self.notify_tx.send(AgentNotify {
            title: title.into(),
            body:  body.into(),
            kind,
        });
    }

    /// Queues an outbound WS message to the server (drained by the WS loop).
    /// A closed channel (no active connection buffer) is not an error here.
    pub fn send_ws(&self, message: Value) {
        let _ = self.ws_outbound.send(message);
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    // ── Load the config first: the data directory is needed for logs ───────────
    let config = Arc::new(Mutex::new(Config::load()?));
    let (data_dir, app_log_dir) = {
        let cfg = config.lock().await;
        (cfg.data_dir(), config::Config::log_dir())
    };
    let log_dir = if prepare_log_dir(&app_log_dir).is_ok() {
        app_log_dir
    } else {
        let fallback = data_dir.join("logs");
        prepare_log_dir(&fallback)?;
        eprintln!("Cannot write logs beside the application; using {:?}", fallback);
        fallback
    };
    init_logging(&log_dir)?;

    info!("LivePages Agent starting…");
    info!("Config loaded. Server: {}", config.lock().await.server_url);

    // ── One-time data-folder migration (§9 T5) ────────────────────────────────
    // When the folder was changed with "copy existing data", the previous contents
    // are copied into the new folder here — before the database and workers start.
    migrate_data_dir_if_pending(&config, &data_dir).await;

    // ── SQLite ────────────────────────────────────────────────────────────────
    let db = Arc::new(Database::open(&data_dir).await?);
    info!("Database ready at {:?}", data_dir.join("agent.db"));

    // ── Mailbox password store (OS keychain, file fallback) ───────────────────
    let mail_store = Arc::new(MailStore::new(&data_dir));

    // ── Worker Manager ────────────────────────────────────────────────────────
    // Worker events (unsolicited lines without `id`) are broadcast to the SSE
    // endpoint; the WS outbound channel carries messages produced by the local API.
    let (worker_events_tx, _worker_events_rx) = broadcast::channel(256);
    let workers = Arc::new(WorkerManager::new(data_dir.clone(), worker_events_tx.clone()));

    // ── Shared state ───────────────────────────────────────────────────────────
    let ws_online = Arc::new(AtomicBool::new(false));
    let ws_restart = Arc::new(AtomicBool::new(false));
    let ws_reconnect = Arc::new(Notify::new());
    let (http_port, local_api_token) = {
        let cfg = config.lock().await;
        (cfg.http_port, cfg.local_api_token.clone())
    };
    // General settings mirror for synchronous reads (tray, window events).
    let general_cache = {
        let cfg = config.lock().await;
        Arc::new(std::sync::RwLock::new(cfg.general.clone()))
    };

    // Tray notification channel: the consumer lives in the Tauri shell.
    let (notify_tx, notify_rx) = mpsc::unbounded_channel();
    // Dispatcher hotkey channel: the consumer lives in the Tauri shell (tray.rs).
    let (hotkey_tx, hotkey_rx) = mpsc::unbounded_channel();
    // Full-restart channel: the HTTP route forwards here, the Tauri shell restarts.
    let (restart_tx, restart_rx) = mpsc::unbounded_channel();
    // Notification-window action channel: the /notify/action route forwards here,
    // the Tauri shell (which owns the windows) acts on it.
    let (notify_action_tx, notify_action_rx) = mpsc::unbounded_channel();
    // Outbound WS messages produced by the local API (consumed by the WS loop).
    let (ws_outbound_tx, ws_outbound_rx) = mpsc::unbounded_channel();
    let ws_outbound_rx = Arc::new(Mutex::new(ws_outbound_rx));

    let state = AppState {
        config:    config.clone(),
        db:        db.clone(),
        workers:   workers.clone(),
        ws_online: ws_online.clone(),
        ws_reconnect,
        ws_restart,
        http_port,
        local_api_token: Arc::new(local_api_token),
        data_dir: data_dir.clone(),
        mail_store,
        log_dir,
        notify_tx,
        worker_events: worker_events_tx,
        ws_outbound: ws_outbound_tx,
        pending_upserts: Arc::new(mail_server::PendingUpserts::default()),
        mail_sync_guard: Arc::new(tokio::sync::Semaphore::new(1)),
        replies_wake: Arc::new(Notify::new()),
        general: general_cache,
        hotkey_tx,
        restart_tx,
        notify_state: Arc::new(std::sync::RwLock::new(serde_json::json!({
            "id": 0, "title": "", "accent": "info", "lines": []
        }))),
        notify_action_tx,
        vf_media: Arc::new(tokio::sync::Mutex::new(routes::videoflow::MediaRefs::default())),
    };

    // ── Mail worker boot sequence ──────────────────────────────────────────────
    // After every (re)start of the "mail" worker run init → get_accounts →
    // account_open and reopen stored mailboxes (ADR-08 §5.1, task P2d).
    {
        let boot_state = state.clone();
        workers.set_on_started(Arc::new(move |name: &str| {
            if name == "mail" {
                tokio::spawn(mail_boot::run(boot_state.clone()));
            }
        }));
    }

    // ── Starting Python workers ────────────────────────────────────────────────
    {
        let cfg = config.lock().await.clone();
        workers.start_all(&cfg).await?;
    }

    // ── HTTP server on 127.0.0.1:8090 (axum) ─────────────────────────────────
    let http_state = state.clone();
    tokio::spawn(async move {
        if let Err(e) = server::run(http_state, http_port).await {
            tracing::error!("HTTP server error: {e}");
        }
    });

    // ── WS client → livepages server ───────────────────────────────────────────
    let ws_state = state.clone();
    let ws_outbound = ws_outbound_rx.clone();
    tokio::spawn(async move {
        ws_client::run(ws_state, ws_outbound).await;
    });

    // ── Mailbox status → server (worker events → mail_account_status) ──────────
    // Started here so it survives WS reconnects (ADR-08 §8, task P2e).
    let mail_status_state = state.clone();
    tokio::spawn(async move {
        mail_server::status_loop(mail_status_state).await;
    });

    // ── Reply uploader → server (worker replies queue → /Mail/agent_reply) ─────
    // Wakes on start, on `replies_ready`, after agent auth/reconcile and once a
    // minute (ADR-08, task P2g).
    let reply_state = state.clone();
    tokio::spawn(async move {
        reply_uploader::run(reply_state).await;
    });

    // ── Tauri shell (tray, notification window, global hotkey) ─────────────────
    tray::run(state, notify_rx, hotkey_rx, restart_rx, notify_action_rx)?;

    Ok(())
}

/// One-time data-folder migration (§9 T5). When the folder was changed with
/// "copy existing data", the contents of the previous folder are copied into the
/// current one — before the database and the workers start — and the marker is
/// cleared, so the copy happens exactly once.
async fn migrate_data_dir_if_pending(config: &Arc<Mutex<Config>>, data_dir: &std::path::Path) {
    let from = { config.lock().await.pending_migrate_from.clone() };
    if from.is_empty() {
        return;
    }
    let from_path = std::path::PathBuf::from(&from);
    if from_path.is_dir() && from_path != data_dir {
        match fs_ops::copy_dir_contents(&from_path, data_dir) {
            Ok(n) => info!(
                "Data folder migrated from {from_path:?} to {data_dir:?}: {n} file(s) copied"
            ),
            Err(e) => tracing::warn!("Data folder migration from {from_path:?} failed: {e}"),
        }
    } else {
        info!("Data folder migration skipped: {from_path:?} is not a folder");
    }
    // Clear the marker regardless, so a broken source never blocks startup.
    let mut cfg = config.lock().await;
    cfg.pending_migrate_from = String::new();
    if let Err(e) = cfg.save() {
        tracing::warn!("Failed to save config.json after data folder migration: {e}");
    }
}

fn prepare_log_dir(log_dir: &std::path::Path) -> std::io::Result<()> {
    std::fs::create_dir_all(log_dir)?;
    let probe = log_dir.join(format!(".write-test-{}", uuid::Uuid::new_v4()));
    let file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)?;
    drop(file);
    let _ = std::fs::remove_file(probe);
    Ok(())
}

/// Initializes logging: daily rotation into `{log_dir}/agent.log`.
/// In debug builds it additionally duplicates output to stdout.
fn init_logging(log_dir: &std::path::Path) -> Result<()> {
    use tracing_subscriber::layer::SubscriberExt;
    use tracing_subscriber::util::SubscriberInitExt;

    std::fs::create_dir_all(log_dir)?;

    let file_appender = tracing_appender::rolling::daily(log_dir, "agent.log");
    let (file_writer, guard) = tracing_appender::non_blocking(file_appender);
    // The guard must live for the whole application runtime — otherwise the buffer won't flush.
    Box::leak(Box::new(guard));

    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("livepages_agent=trace,tower_http=warn"));

    let stdout_layer = cfg!(debug_assertions)
        .then(|| tracing_subscriber::fmt::layer().with_ansi(true));

    tracing_subscriber::registry()
        .with(filter)
        .with(tracing_subscriber::fmt::layer().with_ansi(false).with_writer(file_writer))
        .with(stdout_layer)
        .init();
    Ok(())
}
