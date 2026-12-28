use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;

/// Root agent config.
/// Stored in config.json next to the exe.
/// On first launch: only server_url + registration_key (from the distribution).
/// After registration master_token and agent_id are added.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Config {
    /// wss://livepages.workassistent.com/pf-ws
    pub server_url: String,

    /// One-time registration key (reg_...), issued by the server upon download.
    /// Cleared after successful registration.
    #[serde(default)]
    pub registration_key: String,

    /// Long-term token (64 hex). Empty until the first registration.
    #[serde(default)]
    pub master_token: String,

    /// agent_XXXXXXXXXXXXXXXX — comes from the server during registration.
    #[serde(default)]
    pub agent_id: String,

    /// Unique machine identifier (UUID v4). Generated on first launch.
    /// Passed in agent_register / agent_auth (see ARCHITECTURE §8).
    #[serde(default)]
    pub machine_uuid: String,

    /// Local access token for the agent HTTP server (64 hex). Generated
    /// by the agent on first launch. Protects all endpoints except /ping
    /// (see ARCHITECTURE §11).
    #[serde(default)]
    pub local_api_token: String,

    /// Local HTTP server port (default 8090).
    #[serde(default = "default_http_port")]
    pub http_port: u16,

    /// Path to the data folder. Empty string = auto (AppData/Application Support/…).
    #[serde(default)]
    pub data_dir_override: String,

    /// One-time migration (§9 T5): when the data folder was changed with "copy
    /// existing data", this holds the previous folder. On the next start the agent
    /// copies its contents into the current folder and clears this field.
    #[serde(default)]
    pub pending_migrate_from: String,

    /// workers section: name → WorkerConfig.
    #[serde(default = "default_workers")]
    pub workers: HashMap<String, WorkerConfig>,

    /// Route table: command-type glob pattern → worker name.
    /// Example: "email_*" → "email"
    #[serde(default = "default_routes")]
    pub routes: HashMap<String, String>,

    /// General settings edited in the Settings window (ADR-09 §6 A).
    #[serde(default)]
    pub general: GeneralConfig,
}

/// General agent settings (ADR-09 §6 A). Persisted in config.json and cached in
/// `AppState` so the tray and window events can read them synchronously.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GeneralConfig {
    /// Action on tray icon double-click: "open" | "mailbox" | "settings" | "logs" | "none".
    #[serde(default = "default_tray_double_click")]
    pub tray_double_click: String,

    /// Show agent notifications in the notification window.
    #[serde(default = "bool_true")]
    pub notifications: bool,

    /// Play a sound when new mail arrives (Settings → General). Off by default,
    /// so the agent stays silent until the user turns it on.
    #[serde(default)]
    pub notification_sound: bool,

    /// Custom sound for incoming mail: an absolute path to an .mp3/.wav file.
    /// Empty = the built-in default sound shipped with the agent (iphone-sms.mp3).
    #[serde(default)]
    pub notification_sound_file: String,

    /// Closing the main window minimizes the app to the tray instead of exiting.
    #[serde(default = "bool_true")]
    pub minimize_to_tray: bool,

    /// Theme of the native Mailbox and Dispatcher windows (ADR-09 §9 T3):
    /// "dark" | "light". Read when those windows are created.
    #[serde(default = "default_theme")]
    pub theme: String,

    /// Open the native Dispatcher window automatically when new mail arrives.
    /// Global (ADR-09 §6 C): applies to every mailbox with the dispatcher enabled;
    /// nothing happens for mailboxes without it.
    #[serde(default = "bool_true")]
    pub dispatcher_auto_open: bool,

    /// Global hotkey that opens/focuses the Dispatcher window (e.g. "Ctrl+Shift+D").
    /// Empty string = the hotkey is disabled.
    #[serde(default)]
    pub dispatcher_hotkey: String,

    /// Dispatcher flag hotkeys (ADR-09 §6 C): action name -> key combo (e.g. "receive" -> "R").
    /// Actions: "read" (mark read), "receive" (accept/download), "delete", "apply" (run the marked actions).
    /// New actions (§9 T1): "read_all", "receive_all", "delete_all" (toggle for the entire mailbox).
    /// These act on the focused row inside the Dispatcher window, so they are window-local, not OS-global.
    /// A missing or empty value disables that hotkey; the page falls back to its built-in defaults.
    #[serde(default)]
    pub dispatcher_keys: HashMap<String, String>,

    /// Selection persistence (§9 T1): which columns are checked globally for all incoming mail.
    #[serde(default)]
    pub dispatcher_all_read: bool,
    #[serde(default)]
    pub dispatcher_all_receive: bool,
    #[serde(default)]
    pub dispatcher_all_delete: bool,
}

impl Default for GeneralConfig {
    fn default() -> Self {
        GeneralConfig {
            tray_double_click: default_tray_double_click(),
            notifications: true,
            notification_sound: false,
            notification_sound_file: String::new(),
            minimize_to_tray: true,
            theme: default_theme(),
            dispatcher_auto_open: true,
            dispatcher_hotkey: String::new(),
            dispatcher_keys: default_dispatcher_keys(),
            dispatcher_all_read: false,
            dispatcher_all_receive: false,
            dispatcher_all_delete: false,
        }
    }
}

impl GeneralConfig {
    /// Known double-click actions — kept in sync with the tray handler (tray.rs).
    pub const DOUBLE_CLICK_ACTIONS: [&'static str; 6] = ["open", "mailbox", "videoflow", "settings", "logs", "none"];

    /// Dispatcher flag hotkeys supported in Settings (ADR-09 §6 C), in display order.
    pub const DISPATCHER_KEY_ACTIONS: [&'static str; 7] = [
        "read", "receive", "delete", "apply",
        "read_all", "receive_all", "delete_all"
    ];

    /// Themes of the native Mailbox and Dispatcher windows (ADR-09 §9 T3), in display order.
    pub const THEMES: [&'static str; 2] = ["dark", "light"];

    /// Whether `action` is a known double-click action.
    pub fn is_valid_double_click(action: &str) -> bool {
        Self::DOUBLE_CLICK_ACTIONS.contains(&action)
    }

    /// Whether `action` is a known dispatcher flag hotkey action.
    pub fn is_valid_dispatcher_action(action: &str) -> bool {
        Self::DISPATCHER_KEY_ACTIONS.contains(&action)
    }

    /// Whether `theme` is a known application theme.
    pub fn is_valid_theme(theme: &str) -> bool {
        Self::THEMES.contains(&theme)
    }

    /// Whether `path` is a sound file the player understands (.mp3 / .wav).
    /// An empty value is allowed — it means "use the built-in sound".
    pub fn is_valid_sound_file(path: &str) -> bool {
        let lower = path.trim().to_ascii_lowercase();
        lower.is_empty() || lower.ends_with(".mp3") || lower.ends_with(".wav")
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkerConfig {
    pub enabled:          bool,
    /// Executable file name (without extension; .exe is added on Windows).
    pub executable:       String,
    #[serde(default = "bool_true")]
    pub restart_on_crash: bool,
    #[serde(default = "default_max_restarts")]
    pub max_restarts:     u32,
}

// ── Defaults ─────────────────────────────────────────────────────────────────

fn default_http_port() -> u16 { 8090 }
fn bool_true() -> bool { true }
fn default_max_restarts() -> u32 { 5 }
fn default_tray_double_click() -> String { "open".to_string() }
fn default_theme() -> String { "dark".to_string() }

/// Built-in Dispatcher flag hotkeys (ADR-09 §6 C). Applied when the section was
/// never configured (empty map); all-empty values (`{read:"",…}`) mean the user
/// cleared them on purpose and are NOT replaced.
fn default_dispatcher_keys() -> HashMap<String, String> {
    let mut m = HashMap::new();
    m.insert("read".to_string(),    "R".to_string());
    m.insert("receive".to_string(), "G".to_string());
    m.insert("delete".to_string(),  "D".to_string());
    m.insert("apply".to_string(),   "F2".to_string());
    // Global toggles (§9 T1)
    m.insert("read_all".to_string(),    "Shift+R".to_string());
    m.insert("receive_all".to_string(), "Shift+G".to_string());
    m.insert("delete_all".to_string(),  "Shift+D".to_string());
    m
}

fn default_workers() -> HashMap<String, WorkerConfig> {
    let mut m = HashMap::new();
    m.insert("email".to_string(), WorkerConfig {
        enabled:          true,
        executable:       "email_worker".to_string(),
        restart_on_crash: true,
        max_restarts:     5,
    });
    // preview_worker renders PDF/DXF/PSD thumbnails (Stage 3, §4.4).
    m.insert("preview".to_string(), WorkerConfig {
        enabled:          true,
        executable:       "preview_worker".to_string(),
        restart_on_crash: true,
        max_restarts:     5,
    });
    // mail_worker owns mail.db and talks IMAP/POP3 (ADR-08 §5.1).
    m.insert("mail".to_string(), WorkerConfig {
        enabled:          true,
        executable:       "mail_worker".to_string(),
        restart_on_crash: true,
        max_restarts:     5,
    });
    m
}

fn default_routes() -> HashMap<String, String> {
    let mut m = HashMap::new();
    m.insert("email_*".to_string(),   "email".to_string());
    m.insert("preview_*".to_string(), "preview".to_string());
    m.insert("file_*".to_string(),    "fs".to_string());
    m.insert("mail_*".to_string(),    "mail".to_string());
    m
}

// ── Path to config.json ───────────────────────────────────────────────────────

fn config_path() -> PathBuf {
    // In a frozen (PyInstaller-style) exe — next to the binary.
    // In dev — next to Cargo.toml (workspace root).
    if let Ok(exe) = std::env::current_exe() {
        exe.parent().unwrap_or(&exe).join("config.json")
    } else {
        PathBuf::from("config.json")
    }
}

// ── Impl ──────────────────────────────────────────────────────────────────────

impl Config {
    pub fn load() -> Result<Self> {
        let path = config_path();
        let mut cfg: Config = if path.exists() {
            let raw = std::fs::read_to_string(&path)
                .with_context(|| format!("Cannot read config: {:?}", path))?;
            serde_json::from_str(&raw).with_context(|| "Cannot parse config.json")?
        } else {
            // No file — first launch, defaults
            Config::default()
        };

        // machine_uuid is required for registration/auth (see §8).
        // Generate it once and save it so it doesn't change between launches.
        let mut changed = false;
        if cfg.machine_uuid.is_empty() {
            cfg.machine_uuid = uuid::Uuid::new_v4().to_string();
            changed = true;
        }

        // Local HTTP server token (see §11): generated once so that
        // access to /status, /logs, /fs is closed off from local processes.
        if cfg.local_api_token.is_empty() {
            cfg.local_api_token = new_local_api_token();
            changed = true;
        }

        // Dispatcher flag hotkeys (ADR-09 §6 C): seed the built-in defaults the
        // first time so the Dispatcher window has working keys out of the box.
        // Also seed the new global hotkeys (§9 T1) if they are missing.
        let mut keys_changed = false;
        if cfg.general.dispatcher_keys.is_empty() {
            cfg.general.dispatcher_keys = default_dispatcher_keys();
            keys_changed = true;
        } else {
            for (action, default_key) in default_dispatcher_keys() {
                if !cfg.general.dispatcher_keys.contains_key(&action) {
                    cfg.general.dispatcher_keys.insert(action, default_key);
                    keys_changed = true;
                }
            }
        }
        if keys_changed {
            changed = true;
        }

        if changed {
            cfg.save()?;
        }

        Ok(cfg)
    }

    pub fn save(&self) -> Result<()> {
        let path = config_path();
        let raw = serde_json::to_string_pretty(self)?;
        std::fs::write(&path, raw)
            .with_context(|| format!("Cannot write config: {:?}", path))?;
        Ok(())
    }

    /// Folder for agent data (attachments, SQLite).
    /// If data_dir_override is set — use it.
    /// Otherwise: %APPDATA%\LivePagesAgent (Win) / ~/Library/… (macOS) / ~/.local/share/… (Linux)
    pub fn data_dir(&self) -> PathBuf {
        if !self.data_dir_override.is_empty() {
            return PathBuf::from(&self.data_dir_override);
        }
        Self::default_data_dir()
    }

    /// The default data folder used when no override is set:
    /// %APPDATA%\LivePagesAgent (Win) / ~/Library/… (macOS) / ~/.local/share/… (Linux).
    pub fn default_data_dir() -> PathBuf {
        let base = dirs::data_dir()
            .unwrap_or_else(|| dirs::home_dir().unwrap_or_else(|| PathBuf::from(".")));
        base.join("LivePagesAgent")
    }

    /// Log directory next to config.json and the application executable.
    pub fn log_dir() -> PathBuf {
        config_path()
            .parent()
            .unwrap_or_else(|| std::path::Path::new("."))
            .join("logs")
    }

    /// Whether the agent is registered (has a master_token).
    pub fn is_registered(&self) -> bool {
        !self.master_token.is_empty()
    }

    /// Route a command to a worker name.
    /// "email_send" → "email", "file_operation" → "fs", etc.
    pub fn route_command(&self, cmd_type: &str) -> Option<&str> {
        for (pattern, worker) in &self.routes {
            if glob_match(pattern, cmd_type) {
                return Some(worker.as_str());
            }
        }
        None
    }
}

impl Default for Config {
    fn default() -> Self {
        Config {
            server_url:        "wss://livepages.workassistent.com/pf-ws".to_string(),
            registration_key:  String::new(),
            master_token:      String::new(),
            agent_id:          String::new(),
            machine_uuid:      String::new(),
            local_api_token:   String::new(),
            http_port:         8090,
            data_dir_override: String::new(),
            pending_migrate_from: String::new(),
            workers:           default_workers(),
            routes:            default_routes(),
            general:           GeneralConfig::default(),
        }
    }
}

/// New local access token for the HTTP server: 64 hex chars.
/// Two UUID v4 (122 bits of randomness each) — without external crates.
fn new_local_api_token() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

/// Simple glob-matching: only `*` as a wildcard suffix.
/// "email_*" matches "email_send", "email_attachment_get", etc.
fn glob_match(pattern: &str, s: &str) -> bool {
    if let Some(prefix) = pattern.strip_suffix('*') {
        s.starts_with(prefix)
    } else {
        pattern == s
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_glob_match() {
        assert!(glob_match("email_*", "email_send"));
        assert!(glob_match("email_*", "email_attachment_get"));
        assert!(!glob_match("email_*", "file_operation"));
        assert!(glob_match("agent_ping", "agent_ping"));
        assert!(!glob_match("agent_ping", "agent_pong"));
    }

    #[test]
    fn test_route_command() {
        let cfg = Config::default();
        assert_eq!(cfg.route_command("email_send"), Some("email"));
        assert_eq!(cfg.route_command("email_attachment_download"), Some("email"));
        assert_eq!(cfg.route_command("file_operation"), Some("fs"));
        assert_eq!(cfg.route_command("preview_pdf"), Some("preview"));
        assert_eq!(cfg.route_command("mail_changed"), Some("mail"));
        assert_eq!(cfg.route_command("unknown_command"), None);
    }

    #[test]
    fn default_workers_include_mail() {
        let cfg = Config::default();
        let mail = cfg.workers.get("mail").expect("mail worker is configured");
        assert!(mail.enabled);
        assert_eq!(mail.executable, "mail_worker");
    }

    #[test]
    fn local_api_token_is_64_hex_and_unique() {
        let a = new_local_api_token();
        let b = new_local_api_token();
        assert_eq!(a.len(), 64);
        assert!(a.bytes().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }

    #[test]
    fn general_defaults_are_valid() {
        let g = GeneralConfig::default();
        assert!(GeneralConfig::is_valid_double_click(&g.tray_double_click));
        assert!(g.notifications);
        assert!(g.minimize_to_tray);
        assert!(GeneralConfig::is_valid_theme(&g.theme));
        assert!(g.dispatcher_auto_open);
        assert!(g.dispatcher_hotkey.is_empty());
        assert!(!GeneralConfig::is_valid_double_click("bogus"));
        // Dispatcher flag hotkeys have built-in defaults, and every action is known.
        assert_eq!(g.dispatcher_keys.get("apply").map(String::as_str), Some("F2"));
        for action in GeneralConfig::DISPATCHER_KEY_ACTIONS {
            assert!(g.dispatcher_keys.contains_key(action));
            assert!(GeneralConfig::is_valid_dispatcher_action(action));
        }
        assert!(!GeneralConfig::is_valid_dispatcher_action("bogus"));
        assert!(GeneralConfig::is_valid_theme("light"));
        assert!(!GeneralConfig::is_valid_theme("bogus"));
    }
}
