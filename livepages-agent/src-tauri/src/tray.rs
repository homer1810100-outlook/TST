// tray.rs — Tauri shell: system tray, agent notification window, autostart.
//
// Tauri is used ONLY as a shell (ARCHITECTURE §4.1):
// tray with a status icon and menu, the notification window, autostart, installer.
// WebView loads https://livepages.workassistent.com, IPC — via HTTP 8090.
//
// The single tray icon is created here (in tauri.conf.json the app.trayIcon block
// is removed). Its appearance is synced with the WS connection status: online / offline —
// the entire icon is recolored to the status color.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use tauri::{
    image::Image,
    menu::{Menu, MenuItem},
    tray::{TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, Runtime, WebviewUrl, WebviewWindowBuilder, Wry,
};
use tokio::sync::{broadcast, mpsc};
use tracing::{debug, info, warn};

use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

use crate::{audio, AgentNotify, AppState, NotifyKind};

/// Identifier of the single application tray icon.
const TRAY_ID: &str = "main";
/// Label of the Settings window (ADR-09 §6 A: replaces the old Status window).
const SETTINGS_WINDOW: &str = "settings";
/// Log Center window label.
const LOGS_WINDOW: &str = "logs";
/// Native Mail window label (ADR-09 §6 B) — NexusMail served from /mailbox.
const MAIL_WINDOW: &str = "mail";
/// Native Dispatcher window label (ADR-09 §6 C) — compact dispatch view served from /dispatcher.
const DISPATCHER_WINDOW: &str = "dispatcher";
/// Native VideoFlow editor window label (ADR-10 D2) — the editor UI served by the
/// agent itself from /videoflow/ (same loopback origin as the media API).
const VIDEOFLOW_WINDOW: &str = "videoflow";
/// Agent notification window label (ADR-09 §9 T2/T6) — a frameless popup served
/// from /notify. It replaces the native OS toast so every platform looks the same.
const NOTIFY_WINDOW: &str = "notify";
/// Notification-window width in logical pixels (ADR-09 §9 T2). Two columns: a 28 px
/// logo on the left, the title and up to five letter lines on the right.
const NOTIFY_WIDTH: f64 = 360.0;
/// Height of the window chrome above the letter lines (padding + title row) and the
/// height of one line — an estimate used to size the popup before the page reports
/// its measured height.
const NOTIFY_BASE_HEIGHT: f64 = 50.0;
const NOTIFY_LINE_HEIGHT: f64 = 20.0;
/// Bounds for the measured height: the popup always fits its content, never a fixed size.
const NOTIFY_MIN_HEIGHT: f64 = 64.0;
const NOTIFY_MAX_HEIGHT: f64 = 480.0;
/// Gap between the notification window and the screen work-area edge, in pixels.
const NOTIFY_MARGIN: i32 = 16;

/// Full-size status icons (the whole logo recolored to the status color).
const ICON_ONLINE: &[u8] = include_bytes!("../icons/tray_online.png");
const ICON_OFFLINE: &[u8] = include_bytes!("../icons/tray_offline.png");

/// How often the WS connection status change is checked.
const STATUS_POLL: Duration = Duration::from_secs(2);

/// Starts the Tauri application (blocks the thread until exit).
pub fn run(
    state: AppState,
    notify_rx: mpsc::UnboundedReceiver<AgentNotify>,
    hotkey_rx: mpsc::UnboundedReceiver<String>,
    restart_rx: mpsc::UnboundedReceiver<()>,
    notify_action_rx: mpsc::UnboundedReceiver<String>,
) -> anyhow::Result<()> {
    let ws_online = state.ws_online.clone();

    tauri::Builder::default()
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None::<Vec<&'static str>>,
        ))
        .plugin(tauri_plugin_opener::init())
        // The notification window is positioned and shown explicitly on every
        // notification, so its geometry is never saved or restored (ADR-09 §9 T2).
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_denylist(&[NOTIFY_WINDOW])
                .build(),
        )
        // Global hotkey that opens/focuses the Dispatcher window (ADR-09 §6 C).
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .manage(state)
        .on_window_event(|window, event| {
            // Closing the main window minimizes the app to the tray instead of
            // exiting it: otherwise the workers will stop and email will stop
            // being sent. Full exit is only via the tray menu "Quit".
            // The behavior is configurable in Settings (General → "Close to tray").
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    let minimize = window
                        .app_handle()
                        .state::<AppState>()
                        .general
                        .read()
                        .map(|g| g.minimize_to_tray)
                        .unwrap_or(true);
                    if minimize {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
            }
        })
        .setup(move |app| {
            setup_tray(app)?;
            spawn_status_watcher(app.handle().clone(), ws_online);
            spawn_notifier(app.handle().clone(), notify_rx);
            // New-mail notifications for mailboxes without a dispatcher (§9 T2).
            spawn_mail_notifier(app.handle().clone());
            // Incoming-mail sound (Settings → General), for every mailbox.
            spawn_mail_sound_consumer(app.handle().clone());
            // Notification-window click actions ("mailbox" / "hide").
            spawn_notify_action_consumer(app.handle().clone(), notify_action_rx);
            // Dispatcher (ADR-09 §6 C): global hotkey + auto-open on pending mail.
            spawn_hotkey_consumer(app.handle().clone(), hotkey_rx);
            // Full application restart (Settings → Storage / tray "Restart app").
            spawn_restart_consumer(app.handle().clone(), restart_rx);
            spawn_dispatcher_autostart(app.handle().clone());
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
    Ok(())
}

/// Creates the single tray icon with a settings-driven menu and double-click action.
fn setup_tray(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let menu = build_tray_menu(app)?;

    TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip("LivePages Agent — offline")
        .icon(tray_icon(false))
        .on_menu_event(|app, event| handle_menu_event(app, event.id.as_ref()))
        .on_tray_icon_event(|tray, event| {
            // Left double-click opens the destination configured in Settings.
            if let TrayIconEvent::DoubleClick { .. } = event {
                handle_double_click(tray.app_handle());
            }
        })
        .build(app)?;

    // The native popup menu follows the application theme (§9 T3), not the OS setting.
    apply_menu_theme(window_theme(app.handle()));

    info!("Tray icon created");
    Ok(())
}

/// Builds the tray menu (ADR-09 §6 A: the menu is assembled from the agent settings).
/// The destinations match the actions available in the Settings window.
fn build_tray_menu(app: &tauri::App) -> tauri::Result<Menu<Wry>> {
    let open_i = MenuItem::with_id(app, "open", "Open LivePages", true, None::<&str>)?;
    let mail_i = MenuItem::with_id(app, "mailbox", "Open Mailbox", true, None::<&str>)?;
    let dispatcher_i = MenuItem::with_id(app, "dispatcher", "Open Dispatcher", true, None::<&str>)?;
    let videoflow_i = MenuItem::with_id(app, "videoflow", "Open VideoFlow", true, None::<&str>)?;
    let settings_i = MenuItem::with_id(app, "settings", "Settings", true, None::<&str>)?;
    let logs_i = MenuItem::with_id(app, "logs", "Open Logs", true, None::<&str>)?;
    let reconnect_i = MenuItem::with_id(app, "reconnect", "Reconnect", true, None::<&str>)?;
    let restart_app_i = MenuItem::with_id(app, "restart_app", "Restart app", true, None::<&str>)?;
    let quit_i = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;

    Menu::with_items(
        app,
        &[
            &open_i,
            &mail_i,
            &dispatcher_i,
            &videoflow_i,
            &settings_i,
            &logs_i,
            &reconnect_i,
            &restart_app_i,
            &quit_i,
        ],
    )
}

/// Handles a tray menu item.
fn handle_menu_event(app: &AppHandle, id: &str) {
    match id {
        "open" => show_main(app),
        "mailbox" => open_mail_window(app),
        "dispatcher" => open_dispatcher_window(app),
        "videoflow" => open_videoflow_window(app),
        "settings" => open_settings_window(app),
        "logs" => open_logs(app),
        "reconnect" => reconnect_all(app),
        "restart_app" => restart_application(app),
        "quit" => quit_app(app),
        _ => {}
    }
}

/// Handles a tray icon double-click using the action from the General settings.
fn handle_double_click(app: &AppHandle) {
    let action = app
        .state::<AppState>()
        .general
        .read()
        .map(|g| g.tray_double_click.clone())
        .unwrap_or_else(|_| "open".to_string());

    match action.as_str() {
        "mailbox" => open_mail_window(app),
        "videoflow" => open_videoflow_window(app),
        "settings" => open_settings_window(app),
        "logs" => open_logs(app),
        "none" => {}
        // "open" and any unknown value fall back to the main window.
        _ => show_main(app),
    }
}

/// Shuts the workers down and exits the application (tray menu "Quit").
fn quit_app(app: &AppHandle) {
    info!("Quit requested from tray");
    let app = app.clone();
    let workers = app.state::<AppState>().workers.clone();
    tauri::async_runtime::spawn(async move {
        workers.shutdown_all().await;
        info!("Workers stopped; exiting application");
        app.exit(0);
    });
}

/// Shows the main window (LivePages site).
fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// Opens (or focuses) the native Settings window (tray menu / double-click).
fn open_settings_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(SETTINGS_WINDOW) {
        let _ = w.show();
        let _ = w.set_focus();
        return;
    }

    let theme = window_theme(app);
    let Some(url) = window_url(app, "/settings", &format!("&theme={theme}")) else {
        return;
    };

    match WebviewWindowBuilder::new(app, SETTINGS_WINDOW, WebviewUrl::External(url))
        .title("LivePages Agent — Settings")
        .inner_size(760.0, 560.0)
        .min_inner_size(560.0, 420.0)
        .resizable(true)
        // Created hidden: the window-state plugin restores geometry (and shows the
        // window) in `on_window_ready`, i.e. after creation. Showing it eagerly would
        // flash the builder default size/position before the saved state is applied.
        .visible(false)
        .build()
    {
        Ok(_) => info!("Settings window opened"),
        Err(e) => warn!("Failed to open settings window: {e}"),
    }
}

/// Opens (or focuses) the native Log Center window.
fn open_logs(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(LOGS_WINDOW) {
        let _ = w.show();
        let _ = w.set_focus();
        return;
    }

    let Some(url) = window_url(app, "/logs", "") else {
        return;
    };

    match WebviewWindowBuilder::new(app, LOGS_WINDOW, WebviewUrl::External(url))
        .title("LivePages Agent — Logs")
        .inner_size(1040.0, 700.0)
        .min_inner_size(720.0, 480.0)
        .resizable(true)
        // Created hidden; the window-state plugin restores geometry and shows it (see
        // the note in `open_settings_window`).
        .visible(false)
        .build()
    {
        Ok(_) => info!("Logs window opened"),
        Err(e) => warn!("Failed to open logs window: {e}"),
    }
}

/// Opens (or focuses) the native Mail window (ADR-09 §6 B).
/// The page is NexusMail served locally from `/mailbox`, so the window works
/// with the server switched off. The theme comes from Settings (§9 T3); when it
/// is unset the main window's theme is used as a fallback (DQ4).
/// Opens (or focuses) the native VideoFlow editor window (tray menu / double-click).
/// The editor UI and its `__VF_TOKEN` bootstrap come from the agent itself
/// (`GET /videoflow/`, ADR-10 D2/D6a): no API token in the URL — the index
/// page is served with the injected token instead.
fn open_videoflow_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(VIDEOFLOW_WINDOW) {
        let _ = w.show();
        let _ = w.set_focus();
        return;
    }

    let theme = window_theme(app);
    let state = app.state::<AppState>();
    // localhost (not 127.0.0.1): Chromium treats a bare IP as mixed content
    // inside an https page and refuses to auto-upgrade it; `localhost` is
    // exempt, so <video> streaming works in the editor window too (DEC-113).
    let url = match format!(
        "http://localhost:{}/videoflow/?theme={theme}",
        state.http_port
    )
    .parse::<tauri::Url>()
    {
        Ok(url) => url,
        Err(e) => {
            warn!("Bad VideoFlow window url: {e}");
            return;
        }
    };

    match WebviewWindowBuilder::new(app, VIDEOFLOW_WINDOW, WebviewUrl::External(url))
        .title("LivePages Agent — VideoFlow")
        .inner_size(1280.0, 820.0)
        .min_inner_size(900.0, 600.0)
        .resizable(true)
        // Created hidden; the window-state plugin restores geometry and shows it
        // (see the note in `open_settings_window`).
        .visible(false)
        .build()
    {
        Ok(_) => info!("VideoFlow window opened"),
        Err(e) => warn!("VideoFlow window build failed: {e}"),
    }
}

fn open_mail_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(MAIL_WINDOW) {
        let _ = w.show();
        let _ = w.set_focus();
        return;
    }

    let theme = window_theme(app);
    let Some(url) = window_url(app, "/mailbox", &format!("&theme={theme}")) else {
        return;
    };

    match WebviewWindowBuilder::new(app, MAIL_WINDOW, WebviewUrl::External(url))
        .title("LivePages Agent — Mailbox")
        .inner_size(1200.0, 800.0)
        .min_inner_size(820.0, 560.0)
        .resizable(true)
        // Created hidden; the window-state plugin restores geometry and shows it (see
        // the note in `open_settings_window`).
        .visible(false)
        .build()
    {
        Ok(_) => info!("Mail window opened"),
        Err(e) => warn!("Failed to open mail window: {e}"),
    }
}

/// Opens (or focuses) the native Dispatcher window (ADR-09 §6 C).
/// The page is served locally from `/dispatcher` (compact dispatch view).
/// The initial theme is passed via the URL, same as the Mail window.
fn open_dispatcher_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(DISPATCHER_WINDOW) {
        let _ = w.show();
        let _ = w.set_focus();
        return;
    }
    create_dispatcher_window(app);
}

/// Set while the Dispatcher window is being created off the hotkey callback, so a
/// second press cannot start a second window on top of a half-built one.
static DISPATCHER_OPENING: AtomicBool = AtomicBool::new(false);

/// Opens the Dispatcher window from a background task (see the note in
/// `apply_dispatcher_hotkey`). The guard spans the whole creation, which blocks
/// until the window exists, and is released afterwards.
fn open_dispatcher_window_guarded(app: AppHandle) {
    if DISPATCHER_OPENING.swap(true, Ordering::SeqCst) {
        return;
    }
    open_dispatcher_window(&app);
    DISPATCHER_OPENING.store(false, Ordering::SeqCst);
}

/// Auto-opens the Dispatcher window when new pending mail arrives (ADR-09 §6 C).
/// Never steals focus: an already-visible window is left untouched.
fn auto_open_dispatcher_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(DISPATCHER_WINDOW) {
        if w.is_visible().unwrap_or(false) {
            return;
        }
        let _ = w.show();
        return;
    }
    create_dispatcher_window(app);
}

/// Creates the Dispatcher window. Created hidden so the window-state plugin can
/// restore geometry before it is shown (see the note in `open_settings_window`);
/// the caller decides whether to focus it afterwards.
fn create_dispatcher_window(app: &AppHandle) {
    let theme = window_theme(app);
    let Some(url) = window_url(app, "/dispatcher", &format!("&theme={theme}")) else {
        return;
    };

    match WebviewWindowBuilder::new(app, DISPATCHER_WINDOW, WebviewUrl::External(url))
        .title("LivePages Agent — Dispatcher")
        .inner_size(1000.0, 680.0)
        .min_inner_size(720.0, 480.0)
        .resizable(true)
        .visible(false)
        .build()
    {
        Ok(_) => info!("Dispatcher window opened"),
        Err(e) => warn!("Failed to open dispatcher window: {e}"),
    }
}

/// Agent window URL with a local token in the query, plus optional extra query
/// parameters (`extra_query` starts with `&` or is empty). The token grants access
/// to the page endpoints (/status, /logs/read, …) — the middleware sets a cookie,
/// and subsequent same-origin page requests pass automatically.
fn window_url(app: &AppHandle, path: &str, extra_query: &str) -> Option<tauri::Url> {
    let state = app.state::<AppState>();
    let port = state.http_port;
    let token = state.local_api_token.as_str();
    match format!("http://127.0.0.1:{port}{path}?token={token}{extra_query}").parse() {
        Ok(url) => Some(url),
        Err(e) => {
            warn!("Bad window url for {path}: {e}");
            None
        }
    }
}

/// Theme for the Mailbox and Dispatcher windows (ADR-09 §9 T3): the value from
/// Settings ("light"/"dark"), or the main window's theme when the setting is unset.
fn window_theme(app: &AppHandle) -> &'static str {
    let theme = app
        .state::<AppState>()
        .general
        .read()
        .map(|g| g.theme.clone())
        .unwrap_or_default();
    if theme == "light" {
        return "light";
    }
    if theme == "dark" {
        return "dark";
    }
    app.get_webview_window("main")
        .and_then(|w| w.theme().ok())
        .map(|t| if t == tauri::Theme::Light { "light" } else { "dark" })
        .unwrap_or("dark")
}

/// Makes the native tray popup menu follow the application theme (§9 T3) instead
/// of the OS "apps use light theme" setting. uxtheme's `SetPreferredAppMode` is
/// process-wide and the tray menu is a plain Win32 popup owned by this process,
/// so forcing the mode repaints it. No-op on non-Windows platforms.
pub(crate) fn apply_menu_theme(theme: &str) {
    #[cfg(windows)]
    win_menu_theme::apply(theme == "light");
    #[cfg(not(windows))]
    let _ = theme;
}

/// Windows-only access to the undocumented uxtheme exports that drive native
/// menu theming. Declared locally (two kernel32 calls) so no extra crate is pulled in.
#[cfg(windows)]
mod win_menu_theme {
    use std::ffi::c_void;
    use std::sync::OnceLock;

    #[link(name = "kernel32")]
    extern "system" {
        fn LoadLibraryA(name: *const u8) -> *mut c_void;
        fn GetProcAddress(module: *mut c_void, name: *const u8) -> *mut c_void;
    }

    /// uxtheme!SetPreferredAppMode(PreferredAppMode) -> PreferredAppMode (ordinal 135).
    /// 0 = Default, 1 = AllowDark, 2 = ForceDark, 3 = ForceLight.
    type SetPreferredAppMode = unsafe extern "system" fn(i32) -> i32;
    /// uxtheme!FlushMenuThemes() — repaints menus that are already on screen (ordinal 136).
    type FlushMenuThemes = unsafe extern "system" fn();

    /// Loads uxtheme.dll once and returns the address of an export by ordinal.
    fn export(ordinal: usize) -> *mut c_void {
        static MODULE: OnceLock<usize> = OnceLock::new();
        let module = *MODULE.get_or_init(|| unsafe { LoadLibraryA(b"uxtheme.dll\0".as_ptr()) as usize });
        if module == 0 {
            return std::ptr::null_mut();
        }
        unsafe { GetProcAddress(module as *mut c_void, ordinal as *const u8) }
    }

    pub fn apply(light: bool) {
        let set_mode = export(135);
        if !set_mode.is_null() {
            let set_mode: SetPreferredAppMode = unsafe { std::mem::transmute(set_mode) };
            // ForceDark / ForceLight: ignore the OS preference.
            unsafe { set_mode(if light { 3 } else { 2 }) };
        }
        let flush = export(136);
        if !flush.is_null() {
            let flush: FlushMenuThemes = unsafe { std::mem::transmute(flush) };
            unsafe { flush() };
        }
    }
}

/// Reconnects the WS and reloads the Python workers (tray menu "Reconnect").
/// It does NOT re-read `data_dir`: use "Restart app" after changing the folder.
fn reconnect_all(app: &AppHandle) {
    let state = app.state::<AppState>();
    state.ws_restart.store(true, Ordering::SeqCst);
    state.ws_reconnect.notify_one();

    let workers = state.workers.clone();
    tauri::async_runtime::spawn(async move {
        match workers.restart_all().await {
            Ok(()) => info!("Workers restarted"),
            Err(e) => warn!("Worker restart failed: {e}"),
        }
    });
    info!("Reconnect requested from tray (WS + workers)");
}

/// Fully restarts the application process (tray menu "Restart app" / Settings →
/// Storage). The workers are shut down first, then Tauri relaunches the process,
/// so the new `data_dir` is picked up and the pending folder copy runs (§9 T5).
fn restart_application(app: &AppHandle) {
    let app = app.clone();
    let workers = app.state::<AppState>().workers.clone();
    tauri::async_runtime::spawn(async move {
        workers.shutdown_all().await;
        info!("Restart app requested; relaunching process");
        app.request_restart();
    });
}

/// Background consumer of full-restart requests coming from the local HTTP API
/// (Settings → Storage "Restart app"). The Tauri shell owns the app lifecycle.
fn spawn_restart_consumer(app: AppHandle, mut rx: mpsc::UnboundedReceiver<()>) {
    tauri::async_runtime::spawn(async move {
        while rx.recv().await.is_some() {
            restart_application(&app);
        }
    });
}

/// Background WS status watcher: changes the icon and tooltip on online/offline.
fn spawn_status_watcher<R: Runtime>(app: AppHandle<R>, ws_online: Arc<AtomicBool>) {
    tauri::async_runtime::spawn(async move {
        let mut last: Option<bool> = None;
        loop {
            let online = ws_online.load(Ordering::SeqCst);
            if last != Some(online) {
                apply_status(&app, online);
                last = Some(online);
            }
            tokio::time::sleep(STATUS_POLL).await;
        }
    });
}

/// Background notification channel consumer: renders agent notifications in the
/// agent's own frameless window (ADR-09 §9 T2/T6). Notifications are configurable
/// in Settings (General → "Notifications").
fn spawn_notifier(app: AppHandle, mut rx: mpsc::UnboundedReceiver<AgentNotify>) {
    tauri::async_runtime::spawn(async move {
        while let Some(note) = rx.recv().await {
            if !notifications_enabled(&app) {
                info!("Agent notification suppressed by settings: {}", note.title);
                continue;
            }
            let accent = match note.kind {
                NotifyKind::Info => "info",
                NotifyKind::Success => "ok",
                NotifyKind::Error => "error",
            };
            show_notification(&app, &note.title, accent, vec![note.body]);
        }
    });
}

/// Background consumer of worker events: notifies about new mail in mailboxes
/// **without** a dispatcher (ADR-09 §9 T2). Mailboxes with a dispatcher are
/// skipped — their Dispatcher window pops up instead (`spawn_dispatcher_autostart`).
fn spawn_mail_notifier(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut events = app.state::<AppState>().worker_events.subscribe();
        loop {
            match events.recv().await {
                Ok(value) => maybe_notify_new_mail(&app, &value),
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    });
}

/// Reacts to a `mail_changed` worker event with `kind="new"`: renders the
/// notification window unless the mailbox is served by a dispatcher, the user is
/// already reading mail (Mailbox focused) or notifications are disabled.
fn maybe_notify_new_mail(app: &AppHandle, value: &Value) {
    if value.get("event").and_then(Value::as_str) != Some("mail_changed") {
        return;
    }
    let Some(data) = value.get("data") else {
        return;
    };
    if data.get("kind").and_then(Value::as_str) != Some("new") {
        return;
    }
    // Mailboxes served by a dispatcher get the Dispatcher window instead.
    if data.get("dispatcher").and_then(Value::as_bool).unwrap_or(false) {
        return;
    }
    if !notifications_enabled(app) || mailbox_focused(app) {
        return;
    }
    let lines: Vec<String> = data
        .get("messages")
        .and_then(Value::as_array)
        .map(|list| list.iter().filter_map(message_line).collect())
        .unwrap_or_default();
    if lines.is_empty() {
        return;
    }
    show_notification(app, "New mail", "info", lines);
}

/// Formats one letter of the notification as `FROM — SUBJECT` (either part may be
/// missing; a fully empty letter is dropped).
fn message_line(message: &Value) -> Option<String> {
    let from = message.get("from").and_then(Value::as_str).unwrap_or("").trim();
    let subject = message.get("subject").and_then(Value::as_str).unwrap_or("").trim();
    match (from.is_empty(), subject.is_empty()) {
        (true, true) => None,
        (true, false) => Some(subject.to_string()),
        (false, true) => Some(from.to_string()),
        (false, false) => Some(format!("{from} — {subject}")),
    }
}

/// Background consumer of worker events: plays the incoming-mail sound
/// (Settings → General) for new mail in an inbox, for every mailbox — including
/// those served by a dispatcher, whose notification window is not shown (§9 T2).
fn spawn_mail_sound_consumer(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut events = app.state::<AppState>().worker_events.subscribe();
        loop {
            match events.recv().await {
                Ok(value) => maybe_play_mail_sound(&app, &value),
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    });
}

/// Plays the incoming-mail sound for a `mail_changed` event with `kind="new"`.
/// The `dispatcher` key is present only for a freshly imported inbox letter
/// (workers/mail_worker — `new_mail_summary`), so folder churn never rings.
fn maybe_play_mail_sound(app: &AppHandle, value: &Value) {
    if value.get("event").and_then(Value::as_str) != Some("mail_changed") {
        return;
    }
    let Some(data) = value.get("data") else {
        return;
    };
    if data.get("kind").and_then(Value::as_str) != Some("new") {
        return;
    }
    if data.get("dispatcher").is_none() {
        return; // not an inbox import (e.g. a folder resync) — stay silent
    }
    play_configured_sound(app, false);
}

/// Plays the configured sound. `force` is true for the Settings "Test" button,
/// which must play even when the sound toggle is off.
fn play_configured_sound(app: &AppHandle, force: bool) {
    if let Some(bytes) = sound_bytes(app, force) {
        audio::play(bytes);
    }
}

/// Resolves the sound to play: the user's custom file when it is readable,
/// otherwise the built-in default. Returns `None` when the sound is disabled.
fn sound_bytes(app: &AppHandle, force: bool) -> Option<Vec<u8>> {
    let state = app.state::<AppState>();
    let (enabled, file) = {
        let general = state.general.read().ok()?;
        (general.notification_sound, general.notification_sound_file.clone())
    };
    if !force && !enabled {
        return None;
    }
    let file = file.trim();
    if !file.is_empty() {
        if let Ok(bytes) = std::fs::read(file) {
            return Some(bytes);
        }
        warn!("Notification sound file is unreadable, using the built-in sound: {file}");
    }
    Some(audio::DEFAULT_SOUND.to_vec())
}

/// Background consumer of notification-window actions coming from `/notify/action`
/// (ADR-09 §9 T2): `"mailbox"` opens the Mailbox window and hides the popup,
/// `"hide"` only hides it, `"size:<px>"` resizes the popup to the measured height.
/// `"test-sound"` (Settings → General) plays the sound as a preview.
fn spawn_notify_action_consumer(app: AppHandle, mut rx: mpsc::UnboundedReceiver<String>) {
    tauri::async_runtime::spawn(async move {
        while let Some(action) = rx.recv().await {
            if let Some(height) = action.strip_prefix("size:") {
                if let Ok(height) = height.parse::<f64>() {
                    resize_notify(&app, height);
                }
                continue;
            }
            // Preview of a not-yet-saved sound file chosen in Settings → General.
            if let Some(file) = action.strip_prefix("test-sound-file:") {
                match std::fs::read(file) {
                    Ok(bytes) => audio::play(bytes),
                    Err(e) => warn!("Test sound file is unreadable ({file}): {e}"),
                }
                continue;
            }
            match action.as_str() {
                "mailbox" => {
                    open_mail_window(&app);
                    hide_notify_window(&app);
                }
                "hide" => hide_notify_window(&app),
                "test-sound" => play_configured_sound(&app, true),
                _ => {}
            }
        }
    });
}

/// Whether agent notifications are enabled (Settings → General → "Notifications").
fn notifications_enabled(app: &AppHandle) -> bool {
    app.state::<AppState>()
        .general
        .read()
        .map(|g| g.notifications)
        .unwrap_or(true)
}

/// Whether the Mailbox window is currently focused — the user is already reading
/// mail, so a popup would only be noise (ADR-09 §9 T2).
fn mailbox_focused(app: &AppHandle) -> bool {
    app.get_webview_window(MAIL_WINDOW)
        .map(|w| w.is_focused().unwrap_or(false))
        .unwrap_or(false)
}

/// Writes the payload for `/notify/data` and shows (or re-shows) the notification
/// window. The page polls the endpoint and re-renders whenever `id` changes, then
/// reports its measured height so the popup fits the content exactly (ADR-09 §9 T2).
fn show_notification(app: &AppHandle, title: &str, accent: &str, lines: Vec<String>) {
    // Estimate the size so the very first paint is already close; the page corrects it.
    let height = (NOTIFY_BASE_HEIGHT + lines.len() as f64 * NOTIFY_LINE_HEIGHT)
        .clamp(NOTIFY_MIN_HEIGHT, NOTIFY_MAX_HEIGHT);
    {
        let state = app.state::<AppState>();
        let Ok(mut payload) = state.notify_state.write() else {
            return;
        };
        let id = payload.get("id").and_then(Value::as_u64).unwrap_or(0) + 1;
        *payload = serde_json::json!({
            "id": id, "title": title, "accent": accent, "lines": lines
        });
    }
    show_notify_window(app, height);
}

/// Shows the notification window, creating it on first use. It is frameless and
/// never takes focus (ADR-09 §9 T2/T6), pinned to the bottom-right work-area
/// corner, and reused afterwards — hiding is done with `hide()`, not closing.
fn show_notify_window(app: &AppHandle, height: f64) {
    if let Some(w) = app.get_webview_window(NOTIFY_WINDOW) {
        let _ = w.set_size(tauri::LogicalSize::new(NOTIFY_WIDTH, height));
        position_notify(&w);
        let _ = w.show();
        // A hidden webview throttles its timers, so nudge the page to re-read the
        // payload now instead of waiting for the next poll tick (ADR-09 §9 T2).
        let _ = w.eval("window.__nfRefresh&&window.__nfRefresh()");
        return;
    }

    let theme = window_theme(app);
    let Some(url) = window_url(app, "/notify", &format!("&theme={theme}")) else {
        return;
    };

    match WebviewWindowBuilder::new(app, NOTIFY_WINDOW, WebviewUrl::External(url))
        .title("LivePages Agent")
        .inner_size(NOTIFY_WIDTH, height)
        .resizable(false)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .focused(false)
        .visible(false)
        .build()
    {
        Ok(w) => {
            // Belt and braces: `focused(false)` already asks the OS not to focus,
            // and an unfocusable window cannot steal the caret from the editor.
            let _ = w.set_focusable(false);
            position_notify(&w);
            let _ = w.show();
            info!("Notification window opened");
        }
        Err(e) => warn!("Failed to open notification window: {e}"),
    }
}

/// Hides the notification window (cross button / click-through action).
fn hide_notify_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(NOTIFY_WINDOW) {
        let _ = w.hide();
    }
}

/// Resizes the notification window to the height the page measured, then re-pins it
/// to the corner (ADR-09 §9 T2) — the popup always fits its content.
fn resize_notify(app: &AppHandle, height: f64) {
    let Some(w) = app.get_webview_window(NOTIFY_WINDOW) else {
        return;
    };
    let height = height.clamp(NOTIFY_MIN_HEIGHT, NOTIFY_MAX_HEIGHT);
    let _ = w.set_size(tauri::LogicalSize::new(NOTIFY_WIDTH, height));
    position_notify(&w);
}

/// Pins the notification window to the bottom-right corner of the primary
/// monitor's work area (taskbar excluded), with a small margin (ADR-09 §9 T2).
/// All coordinates are physical pixels — no DPI conversion is required.
fn position_notify(window: &tauri::WebviewWindow) {
    let Ok(size) = window.outer_size() else {
        return;
    };
    let Some(monitor) = window.primary_monitor().ok().flatten() else {
        return;
    };
    let area = monitor.work_area();
    let x = area.position.x + area.size.width as i32 - size.width as i32 - NOTIFY_MARGIN;
    let y = area.position.y + area.size.height as i32 - size.height as i32 - NOTIFY_MARGIN;
    if let Err(e) = window.set_position(tauri::PhysicalPosition::new(x, y)) {
        warn!("Failed to position notification window: {e}");
    }
}

/// Background consumer of Dispatcher hotkey updates (ADR-09 §6 C). Registers the
/// shortcut configured in settings, then re-registers on every change. The tray
/// shell owns the global-shortcut plugin, so this is the single registration point.
fn spawn_hotkey_consumer(app: AppHandle, mut rx: mpsc::UnboundedReceiver<String>) {
    tauri::async_runtime::spawn(async move {
        let initial = app
            .state::<AppState>()
            .general
            .read()
            .map(|g| g.dispatcher_hotkey.clone())
            .unwrap_or_default();
        apply_dispatcher_hotkey(&app, &initial);

        while let Some(spec) = rx.recv().await {
            apply_dispatcher_hotkey(&app, &spec);
        }
    });
}

/// Registers the Dispatcher global hotkey, replacing any previously set one.
/// An empty spec disables the hotkey; an invalid spec is logged and ignored.
fn apply_dispatcher_hotkey(app: &AppHandle, spec: &str) {
    let manager = app.global_shortcut();
    if let Err(error) = manager.unregister_all() {
        warn!("Failed to clear dispatcher hotkey: {error}");
    }

    let spec = spec.trim();
    if spec.is_empty() {
        return;
    }

    let result = manager.on_shortcut(spec, |app, _shortcut, event| {
        if event.state == ShortcutState::Pressed {
            debug!("Dispatcher hotkey pressed");
            // This handler runs on the event-loop thread, re-entrantly inside the
            // Win32 window procedure that dispatches WM_HOTKEY. Creating a webview
            // here pumps a nested message loop (webview2_com::wait_with_pump) that
            // re-enters the window procedure and freezes the whole app: the window
            // never appears and the tray stops answering. Hand the work to a
            // background task so the window is created on a normal event-loop turn.
            let app = app.clone();
            tauri::async_runtime::spawn(async move { open_dispatcher_window_guarded(app) });
        }
    });
    match result {
        Ok(()) => info!("Dispatcher hotkey registered: {spec}"),
        Err(error) => warn!("Failed to register dispatcher hotkey '{spec}': {error}"),
    }
}

/// Background consumer of worker events: auto-opens the Dispatcher window when new
/// mail is waiting (ADR-09 §6 C). Global: it fires for every mailbox that has the
/// dispatcher enabled, since only those produce `dispatcher_pending`.
fn spawn_dispatcher_autostart(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut events = app.state::<AppState>().worker_events.subscribe();
        loop {
            match events.recv().await {
                Ok(value) => maybe_auto_open_dispatcher(&app, &value),
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    });
}

/// Reacts to a `dispatcher_pending` worker event: shows the Dispatcher window
/// without focus and fires a notification, when global auto-open is enabled.
fn maybe_auto_open_dispatcher(app: &AppHandle, value: &Value) {
    if value.get("event").and_then(Value::as_str) != Some("dispatcher_pending") {
        return;
    }

    let state = app.state::<AppState>();
    let auto_open = state
        .general
        .read()
        .map(|g| g.dispatcher_auto_open)
        .unwrap_or(true);
    if !auto_open {
        return;
    }

    let count = value
        .get("data")
        .and_then(|data| data.get("count"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    if count == 0 {
        return;
    }

    state.notify(
        "LivePages Dispatcher",
        format!("{count} new message(s) awaiting dispatch"),
    );
    auto_open_dispatcher_window(app);
}

/// Applies the status to the tray icon.
fn apply_status<R: Runtime>(app: &AppHandle<R>, online: bool) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return;
    };
    let label = if online { "online" } else { "offline" };
    if let Err(e) = tray.set_icon(Some(tray_icon(online))) {
        warn!("Failed to set tray icon: {e}");
    }
    if let Err(e) = tray.set_tooltip(Some(format!("LivePages Agent — {label}"))) {
        warn!("Failed to set tray tooltip: {e}");
    }
    info!("Tray status: {label}");
}

/// Full-size tray status icon (the whole icon in the status color).
fn tray_icon(online: bool) -> Image<'static> {
    let bytes = if online { ICON_ONLINE } else { ICON_OFFLINE };
    Image::from_bytes(bytes).expect("embedded tray icon must be a valid PNG")
}

#[cfg(test)]
mod tests {
    use super::message_line;
    use serde_json::json;

    #[test]
    fn message_line_joins_from_and_subject() {
        assert_eq!(
            message_line(&json!({"from": "Alice", "subject": "Re: spec"})).as_deref(),
            Some("Alice — Re: spec")
        );
    }

    #[test]
    fn message_line_falls_back_to_the_present_part() {
        assert_eq!(message_line(&json!({"from": "Bob"})).as_deref(), Some("Bob"));
        assert_eq!(message_line(&json!({"subject": "Invoice"})).as_deref(), Some("Invoice"));
    }

    #[test]
    fn message_line_drops_an_empty_letter() {
        assert_eq!(message_line(&json!({})), None);
        assert_eq!(message_line(&json!({"from": "  ", "subject": "  "})), None);
    }
}
