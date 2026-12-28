// mail_server.rs — links local mailboxes with the livepages server over WS
// (ADR-08 §8, task P2e).
//
// Server contract (already implemented on the PHP side):
//   agent → server  mail_account_upsert   {local_ref, email, display_name, protocol, color, move}
//   server → agent  mail_account_upsert_result {local_ref, ok, account_id|error, agent_hostname?}
//   server → agent  mail_account_remove_result {…}
//   server → agent  mail_account_released {account_id}
//   server → agent  mail_reconcile        {cancelled_request_ids, pending_accounts}
//   agent → server  mail_account_status   {account_id, state, last_sync_at?, error?}
//   agent → server  mail_account_remove   {account_id, keep_replies}
//
// The core functions take narrow dependencies (&WorkerManager, &MailStore and a
// `sender` closure) instead of the whole AppState, so they are testable without
// a network or a real WS connection.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio::sync::{oneshot, Mutex};
use tracing::{debug, info, warn};

use crate::mail_store::MailStore;
use crate::worker_manager::WorkerManager;
use crate::AppState;

const WORKER_NAME: &str = "mail";

/// Default timeout for waiting for a `mail_account_upsert_result`.
pub const UPSERT_TIMEOUT: Duration = Duration::from_secs(15);
/// Minimum interval between two identical `(account, state)` status messages.
const STATUS_DEBOUNCE: Duration = Duration::from_secs(30);

/// Pending `mail_account_upsert` waits, keyed by `local_ref` (the local account id).
pub type PendingUpserts = Mutex<HashMap<String, oneshot::Sender<Value>>>;

/// Result of one `mail_account_upsert` round-trip.
#[derive(Debug, Clone, PartialEq)]
pub enum Outcome {
    /// The server bound the mailbox; the local worker was told the server id.
    Registered { server_id: Value },
    /// The mailbox already belongs to another agent.
    AlreadyBound {
        hostname:  Option<String>,
        server_id: Option<Value>,
    },
    /// The server rejected the request with a reason.
    Rejected(String),
    /// No answer in time (offline, or the WS is not connected).
    Offline,
}

impl Outcome {
    /// UI-facing JSON: `{"registered":bool,"error"?: "...","agent_hostname"?: "..."}`.
    pub fn to_json(&self) -> Value {
        match self {
            Outcome::Registered { .. } => json!({ "registered": true }),
            Outcome::AlreadyBound { hostname, .. } => {
                let mut value = json!({ "registered": false, "error": "already_bound" });
                if let Some(hostname) = hostname {
                    value["agent_hostname"] = Value::String(hostname.clone());
                }
                value
            }
            Outcome::Rejected(_) => json!({ "registered": false, "error": "rejected" }),
            Outcome::Offline => json!({ "registered": false, "error": "offline" }),
        }
    }
}

/// The subset of one `get_accounts` entry this module needs.
#[derive(Debug, Clone)]
pub struct AccountInfo {
    pub id:                i64,
    pub server_account_id: Option<Value>,
    pub email:             String,
    pub display_name:      String,
    pub protocol:          String,
    pub color:             String,
    pub state:             String,
}

fn parse_account(value: &Value) -> Option<AccountInfo> {
    let id = value.get("id").and_then(Value::as_i64)?;
    Some(AccountInfo {
        id,
        server_account_id: value
            .get("server_account_id")
            .filter(|value| !value.is_null())
            .cloned(),
        email: string_field(value, "email"),
        display_name: string_field(value, "display_name"),
        protocol: string_field(value, "protocol"),
        color: string_field(value, "color"),
        state: string_field(value, "state"),
    })
}

fn string_field(value: &Value, key: &str) -> String {
    value.get(key).and_then(Value::as_str).unwrap_or("").to_string()
}

/// Sends one request to the mail worker and returns its reply.
async fn dispatch(workers: &WorkerManager, method: &str, params: Value) -> Result<Value, String> {
    let payload = json!({ "type": method, "params": params });
    let receiver = workers
        .dispatch(WORKER_NAME, payload)
        .await
        .map_err(|error| error.to_string())?;
    match receiver.await {
        Ok(Ok(response)) => Ok(response),
        Ok(Err(error)) => Err(error),
        Err(_) => Err("Mail worker closed the response channel".to_string()),
    }
}

/// Reads the local mailbox list (`get_accounts`); `Err` means the worker is down.
pub async fn fetch_accounts(workers: &WorkerManager) -> Result<Vec<AccountInfo>, String> {
    let response = dispatch(workers, "get_accounts", json!({})).await?;
    Ok(response
        .get("accounts")
        .and_then(Value::as_array)
        .map(|list| list.iter().filter_map(parse_account).collect())
        .unwrap_or_default())
}

/// Looks up one local mailbox by its numeric id.
pub async fn find_account(workers: &WorkerManager, local_id: i64) -> Result<Option<AccountInfo>, String> {
    Ok(fetch_accounts(workers)
        .await?
        .into_iter()
        .find(|account| account.id == local_id))
}

/// Server account id bound to a local mailbox, if any (`get_accounts` lookup).
pub async fn server_id_for(workers: &WorkerManager, local_id: i64) -> Option<Value> {
    match find_account(workers, local_id).await {
        Ok(Some(account)) => account.server_account_id,
        _ => None,
    }
}

/// Registers a local mailbox with the server and waits for the result.
///
/// Sends `mail_account_upsert`, waits up to `timeout` for the matching
/// `mail_account_upsert_result`, and on success tells the worker to store the
/// server id (`server_account_set`).
pub async fn register_account(
    workers: &WorkerManager,
    pending: &PendingUpserts,
    sender: &(dyn Fn(Value) + Send + Sync),
    local_id: i64,
    move_account: bool,
    timeout: Duration,
) -> Outcome {
    let account = match find_account(workers, local_id).await {
        Ok(Some(account)) => account,
        Ok(None) => return Outcome::Rejected("unknown_account".to_string()),
        Err(error) => {
            debug!("Mail registration skipped: {error}");
            return Outcome::Offline;
        }
    };

    let local_ref = local_id.to_string();
    let (reply_tx, reply_rx) = oneshot::channel();
    pending.lock().await.insert(local_ref.clone(), reply_tx);

    sender(json!({
        "type": "mail_account_upsert",
        "local_ref": local_ref,
        "email": account.email,
        "display_name": account.display_name,
        "protocol": account.protocol,
        "color": account.color,
        "move": move_account,
    }));

    match tokio::time::timeout(timeout, reply_rx).await {
        Ok(Ok(result)) => finish_registration(workers, local_id, &result).await,
        Ok(Err(_)) => {
            pending.lock().await.remove(&local_ref);
            Outcome::Offline
        }
        Err(_) => {
            pending.lock().await.remove(&local_ref);
            Outcome::Offline
        }
    }
}

/// Turns a worker `mail_account_upsert_result` into an [`Outcome`] and, on
/// success, persists the server id in the local worker.
async fn finish_registration(workers: &WorkerManager, local_id: i64, result: &Value) -> Outcome {
    if result.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        let server_id = result.get("account_id").cloned().unwrap_or(Value::Null);
        if let Err(error) = dispatch(
            workers,
            "server_account_set",
            json!({ "account_id": local_id, "server_account_id": server_id }),
        )
        .await
        {
            warn!("Mail server_account_set failed: {error}");
        }
        return Outcome::Registered { server_id };
    }

    let error = result.get("error").and_then(Value::as_str).unwrap_or("rejected");
    if error == "already_bound" {
        Outcome::AlreadyBound {
            hostname: result
                .get("agent_hostname")
                .and_then(Value::as_str)
                .map(str::to_string),
            server_id: result.get("account_id").cloned(),
        }
    } else {
        Outcome::Rejected(error.to_string())
    }
}

/// Resolves a pending registration from a server result. Returns true when a
/// waiter was found.
pub async fn resolve_pending(pending: &PendingUpserts, result: &Value) -> bool {
    let Some(local_ref) = result.get("local_ref").and_then(Value::as_str) else {
        debug!("Mail upsert result without local_ref");
        return false;
    };
    match pending.lock().await.remove(local_ref) {
        Some(reply_tx) => {
            let _ = reply_tx.send(result.clone());
            true
        }
        None => {
            debug!("No pending mail registration for local_ref {local_ref}");
            false
        }
    }
}

/// WS handler for `mail_account_upsert_result`.
pub async fn on_upsert_result(state: &AppState, value: &Value) {
    resolve_pending(&state.pending_upserts, value).await;
}

// ── Releasing a mailbox to another agent ─────────────────────────────────────

/// WS handler for `mail_account_released`.
pub async fn on_released(state: &AppState, value: &Value) {
    let Some(server_id) = value.get("account_id").cloned() else {
        debug!("mail_account_released without account_id");
        return;
    };
    let notify = |title: String, body: String| state.notify(title, body);
    if release_account(&state.workers, &state.mail_store, &notify, &server_id)
        .await
        .is_none()
    {
        debug!("mail_account_released for an unknown server account");
    }
}

/// Closes the local mailbox bound to `server_id`, drops its password and notifies
/// the user. Local mail is kept (the user removes the mailbox from the UI).
pub async fn release_account(
    workers: &WorkerManager,
    store: &MailStore,
    notify: &(dyn Fn(String, String) + Send + Sync),
    server_id: &Value,
) -> Option<i64> {
    let account = fetch_accounts(workers)
        .await
        .ok()?
        .into_iter()
        .find(|account| account.server_account_id.as_ref() == Some(server_id))?;

    if let Err(error) = dispatch(workers, "account_close", json!({ "account_id": account.id })).await {
        warn!("Mail account_close failed: {error}");
    }
    if let Err(error) = store.delete_password(account.id) {
        warn!("Could not delete mailbox password: {error}");
    }
    notify(
        "Mailbox released".to_string(),
        format!(
            "{} now belongs to another computer. Local mail was kept; delete the mailbox in Mailbox settings to remove it.",
            account.email
        ),
    );
    Some(account.id)
}

// ── Reconciling after a reconnect ────────────────────────────────────────────

/// WS handler for `mail_reconcile` (sent after `agent_auth_success`).
pub async fn on_reconcile(state: AppState, value: Value) {
    let cancelled = value
        .get("cancelled_request_ids")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    let pending = value
        .get("pending_accounts")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    info!("Mail reconcile: {cancelled} cancelled request(s), {pending} pending account(s)");

    hook_after_reconcile(&state, &value).await;
    on_connected(state).await;
}

/// Applies cancellations reported by `mail_reconcile` (ADR-08, task P2f) and
/// wakes the reply uploader (task P2g). The server already knows the
/// cancellations, so no per-request replies are sent back.
async fn hook_after_reconcile(state: &AppState, value: &Value) {
    // Recheck the reply queue after every reconcile.
    state.replies_wake.notify_one();

    let Some(ids) = value.get("cancelled_request_ids").and_then(Value::as_array) else {
        return;
    };
    if ids.is_empty() {
        return;
    }
    for raw in ids {
        let Some(request_id) = raw
            .as_str()
            .map(str::to_owned)
            .or_else(|| raw.as_i64().map(|id| id.to_string()))
        else {
            continue;
        };
        if let Err(error) = state.db.cancel_request(&request_id).await {
            warn!("Could not cancel email request {request_id} during reconcile: {error}");
        }
    }
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    tokio::spawn(crate::ws_client::drain_email_outbox(state.clone(), tx));
}

// ── Syncing on connect ───────────────────────────────────────────────────────

/// Outcome of one connect-time sync, used for logging and assertions.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct SyncReport {
    /// Mailboxes registered with the server.
    pub registered: usize,
    /// Mailboxes whose current state was reported.
    pub statuses:   usize,
}

/// WS handler run right after `agent_auth_success` (and once more from
/// `mail_reconcile`).
///
/// Both triggers fire on every connection, so the sync is kept single-flight:
/// two concurrent runs would race on `pending_upserts` — each `insert`
/// overwrites the other's oneshot sender, so both waiters fail immediately and
/// the server replies are dropped. A redundant trigger is skipped.
pub async fn on_connected(state: AppState) {
    let Ok(_permit) = state.mail_sync_guard.clone().try_acquire_owned() else {
        debug!("Mail WS sync already in progress — skipping the duplicate trigger");
        return;
    };
    let sender = ws_sender(&state);
    let report = sync_with_server(&state.workers, &state.pending_upserts, &sender, UPSERT_TIMEOUT).await;
    info!(
        "Mail WS sync: registered={}, statuses={}",
        report.registered, report.statuses
    );
}

/// Registers every local mailbox that has no server id yet, then reports the
/// current state of every bound mailbox.
pub async fn sync_with_server(
    workers: &WorkerManager,
    pending: &PendingUpserts,
    sender: &(dyn Fn(Value) + Send + Sync),
    timeout: Duration,
) -> SyncReport {
    let mut report = SyncReport::default();

    let accounts = fetch_accounts(workers).await.unwrap_or_default();
    for account in &accounts {
        if account.server_account_id.is_none() {
            if let Outcome::Registered { .. } =
                register_account(workers, pending, sender, account.id, false, timeout).await
            {
                report.registered += 1;
            }
        }
    }

    // Re-read so freshly bound mailboxes are reported too.
    let accounts = fetch_accounts(workers).await.unwrap_or_default();
    for account in &accounts {
        if let Some(server_id) = &account.server_account_id {
            sender(status_message(server_id, &account.state, None, None));
            report.statuses += 1;
        }
    }
    report
}

/// Builds a `mail_account_status` message.
fn status_message(
    server_id: &Value,
    state: &str,
    last_sync_at: Option<String>,
    error: Option<String>,
) -> Value {
    let mut message = json!({ "type": "mail_account_status", "account_id": server_id, "state": state });
    if let Some(last_sync_at) = last_sync_at {
        message["last_sync_at"] = Value::String(last_sync_at);
    }
    if let Some(error) = error {
        message["error"] = Value::String(error);
    }
    message
}

/// Wraps the outbound WS channel as a plain `sender` closure.
fn ws_sender(state: &AppState) -> impl Fn(Value) + Send + Sync + '_ {
    let tx = state.ws_outbound.clone();
    move |message| {
        let _ = tx.send(message);
    }
}

// ── Status debounce + background status loop ─────────────────────────────────

/// Suppresses repeated `(account, state)` status messages within a time window.
pub struct StatusDebounce {
    window: Duration,
    seen:   HashMap<(i64, String), Instant>,
}

impl StatusDebounce {
    pub fn new(window: Duration) -> Self {
        Self {
            window,
            seen: HashMap::new(),
        }
    }

    /// True when the `(account_id, state)` pair may be sent at `now`.
    pub fn allow(&mut self, account_id: i64, state: &str, now: Instant) -> bool {
        let key = (account_id, state.to_string());
        if let Some(&last) = self.seen.get(&key) {
            if now.saturating_duration_since(last) < self.window {
                return false;
            }
        }
        self.seen.insert(key, now);
        true
    }
}

/// Local→server account id map, refreshed from `get_accounts` on a miss.
#[derive(Default)]
struct ServerIdCache {
    map: HashMap<i64, Value>,
}

impl ServerIdCache {
    fn get(&self, local_id: i64) -> Option<Value> {
        self.map.get(&local_id).cloned()
    }

    fn replace(&mut self, accounts: &[AccountInfo]) {
        self.map = accounts
            .iter()
            .filter_map(|account| {
                account
                    .server_account_id
                    .clone()
                    .map(|server_id| (account.id, server_id))
            })
            .collect();
    }
}

/// Background task (started from main.rs): forwards `account_state` worker events
/// to the server as `mail_account_status`.
pub async fn status_loop(state: AppState) {
    let mut events = state.worker_events.subscribe();
    let mut debounce = StatusDebounce::new(STATUS_DEBOUNCE);
    let mut cache = ServerIdCache::default();

    loop {
        match events.recv().await {
            Ok(value) => handle_worker_event(&state, &value, &mut debounce, &mut cache).await,
            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
            Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
        }
    }
}

async fn handle_worker_event(
    state: &AppState,
    value: &Value,
    debounce: &mut StatusDebounce,
    cache: &mut ServerIdCache,
) {
    if value.get("event").and_then(Value::as_str) != Some("account_state") {
        return;
    }
    let data = value.get("data").cloned().unwrap_or(Value::Null);
    let Some(account_id) = data.get("account_id").and_then(Value::as_i64) else {
        return;
    };
    let state_name = data.get("state").and_then(Value::as_str).unwrap_or("");
    if !debounce.allow(account_id, state_name, Instant::now()) {
        return;
    }

    let server_id = if let Some(server_id) = cache.get(account_id) {
        Some(server_id)
    } else {
        let accounts = fetch_accounts(&state.workers).await.unwrap_or_default();
        cache.replace(&accounts);
        cache.get(account_id)
    };
    // Mailboxes with no server id are skipped (not registered yet).
    let Some(server_id) = server_id else {
        return;
    };

    let last_sync_at = (state_name == "ok").then(now_iso);
    let error = data.get("error").and_then(Value::as_str).map(str::to_string);
    state.send_ws(status_message(&server_id, state_name, last_sync_at, error));
}

/// Current UTC time as ISO-8601 (`2026-01-01T00:00:00Z`).
fn now_iso() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex as StdMutex};

    use tokio::sync::broadcast;

    use crate::config::{Config, WorkerConfig};

    /// Fake python worker: logs every request and serves a configurable account
    /// list from `__ACCOUNTS_PATH__` for `get_accounts`.
    const FAKE_WORKER: &str = r#"import json, sys
LOG = __LOG_PATH__
ACCOUNTS = __ACCOUNTS_PATH__
def _log(obj):
    with open(LOG, "a", encoding="utf-8") as f:
        f.write(json.dumps(obj, ensure_ascii=False) + "\n")
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    rtype = req.get("type")
    params = req.get("params", {})
    _log({"type": rtype, "params": params})
    if rtype == "get_accounts":
        try:
            with open(ACCOUNTS, encoding="utf-8") as f:
                accounts = json.load(f)
        except Exception:
            accounts = []
        resp = {"accounts": accounts}
    else:
        resp = {}
    print(json.dumps({"id": req.get("id"), "success": True, **resp}), flush=True)
"#;

    type Sender = Arc<dyn Fn(Value) + Send + Sync>;

    struct Harness {
        dir:     PathBuf,
        log:     PathBuf,
        accounts: PathBuf,
        store:   Arc<MailStore>,
        workers: Arc<WorkerManager>,
        pending: Arc<PendingUpserts>,
    }

    impl Harness {
        fn requests(&self) -> Vec<Value> {
            let text = std::fs::read_to_string(&self.log).unwrap_or_default();
            text.lines()
                .filter(|line| !line.trim().is_empty())
                .map(|line| serde_json::from_str(line).expect("worker log line is JSON"))
                .collect()
        }

        fn set_accounts(&self, accounts: Value) {
            std::fs::write(&self.accounts, accounts.to_string()).unwrap();
        }
    }

    /// Starts a worker manager with a fake "mail" worker.
    async fn harness(accounts: Value) -> Harness {
        let dir = std::env::temp_dir().join(format!("livepages-mail-server-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let script = dir.join("mail_worker.py");
        let log = dir.join("requests.log");
        let accounts_path = dir.join("accounts.json");
        let source = FAKE_WORKER
            .replace("__LOG_PATH__", &format!("{:?}", log.to_string_lossy()))
            .replace("__ACCOUNTS_PATH__", &format!("{:?}", accounts_path.to_string_lossy()));
        std::fs::write(&script, source).unwrap();
        std::fs::write(&accounts_path, accounts.to_string()).unwrap();

        let mut config = Config::default();
        config.workers.clear();
        config.workers.insert(
            "mail".to_string(),
            WorkerConfig {
                enabled:          true,
                executable:       script.to_string_lossy().into_owned(),
                restart_on_crash: true,
                max_restarts:     1,
            },
        );

        let workers = Arc::new(WorkerManager::new(dir.join("data"), broadcast::channel(16).0));
        workers.start_all(&config).await.unwrap();

        Harness {
            store: Arc::new(MailStore::file_only(dir.join("secrets"))),
            pending: Arc::new(PendingUpserts::default()),
            dir,
            log,
            accounts: accounts_path,
            workers,
        }
    }

    async fn cleanup(harness: Harness) {
        harness.workers.shutdown_all().await;
        let _ = std::fs::remove_dir_all(harness.dir);
    }

    /// A sender closure that records every message it is given.
    fn recording_sender() -> (Sender, Arc<StdMutex<Vec<Value>>>) {
        let log = Arc::new(StdMutex::new(Vec::new()));
        let sink = log.clone();
        let sender: Sender = Arc::new(move |message: Value| sink.lock().unwrap().push(message));
        (sender, log)
    }

    async fn wait_for_message(messages: &Arc<StdMutex<Vec<Value>>>, kind: &str) -> Value {
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            if let Some(message) = messages
                .lock()
                .unwrap()
                .iter()
                .find(|message| message["type"] == kind)
                .cloned()
            {
                return message;
            }
            if Instant::now() >= deadline {
                panic!("no '{kind}' message was sent in time");
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    async fn wait_for_request(harness: &Harness, kind: &str) -> Vec<Value> {
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            let requests = harness.requests();
            if requests.iter().any(|request| request["type"] == kind) {
                return requests;
            }
            if Instant::now() >= deadline {
                panic!("no '{kind}' worker request arrived in time");
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    fn account(id: i64, server_id: Option<&str>, state: &str) -> Value {
        let mut value = json!({
            "id": id,
            "email": "user@example.test",
            "display_name": "User",
            "protocol": "imap",
            "color": "#123456",
            "state": state,
        });
        if let Some(server_id) = server_id {
            value["server_account_id"] = Value::String(server_id.to_string());
        }
        value
    }

    #[tokio::test]
    async fn registration_sends_upsert_and_binds_server_id() {
        let harness = harness(json!([account(5, None, "ok")])).await;
        let (sender, log) = recording_sender();

        let workers = harness.workers.clone();
        let pending = harness.pending.clone();
        let task_sender = sender.clone();
        let task = tokio::spawn(async move {
            register_account(&workers, &pending, task_sender.as_ref(), 5, false, UPSERT_TIMEOUT).await
        });

        let upsert = wait_for_message(&log, "mail_account_upsert").await;
        assert_eq!(upsert["local_ref"], "5");
        assert_eq!(upsert["email"], "user@example.test");
        assert_eq!(upsert["protocol"], "imap");
        assert_eq!(upsert["move"], false);

        let result = json!({ "local_ref": "5", "ok": true, "account_id": 42 });
        assert!(resolve_pending(&harness.pending, &result).await);

        let outcome = task.await.unwrap();
        assert_eq!(outcome, Outcome::Registered { server_id: json!(42) });

        let requests = wait_for_request(&harness, "server_account_set").await;
        let set = requests
            .iter()
            .find(|request| request["type"] == "server_account_set")
            .unwrap();
        assert_eq!(set["params"], json!({ "account_id": 5, "server_account_id": 42 }));

        cleanup(harness).await;
    }

    #[tokio::test]
    async fn already_bound_reports_hostname() {
        let harness = harness(json!([account(5, None, "ok")])).await;
        let (sender, log) = recording_sender();

        let workers = harness.workers.clone();
        let pending = harness.pending.clone();
        let task_sender = sender.clone();
        let task = tokio::spawn(async move {
            register_account(&workers, &pending, task_sender.as_ref(), 5, false, UPSERT_TIMEOUT).await
        });

        wait_for_message(&log, "mail_account_upsert").await;
        let result = json!({
            "local_ref": "5",
            "ok": false,
            "error": "already_bound",
            "agent_hostname": "DESKTOP-1",
        });
        assert!(resolve_pending(&harness.pending, &result).await);

        let outcome = task.await.unwrap();
        match outcome {
            Outcome::AlreadyBound { hostname, .. } => assert_eq!(hostname.as_deref(), Some("DESKTOP-1")),
            other => panic!("expected AlreadyBound, got {other:?}"),
        }

        cleanup(harness).await;
    }

    #[tokio::test]
    async fn no_result_times_out_to_offline() {
        let harness = harness(json!([account(5, None, "ok")])).await;
        let (sender, _log) = recording_sender();

        let outcome = register_account(
            &harness.workers,
            &harness.pending,
            sender.as_ref(),
            5,
            false,
            Duration::from_millis(100),
        )
        .await;
        assert_eq!(outcome, Outcome::Offline);
        assert!(harness.pending.lock().await.is_empty());

        cleanup(harness).await;
    }

    #[tokio::test]
    async fn release_closes_mailbox_and_keeps_delete_for_the_user() {
        let harness = harness(json!([account(5, Some("srv-5"), "ok")])).await;
        harness.store.set_password(5, "pw").unwrap();

        let notifications = Arc::new(StdMutex::new(Vec::<(String, String)>::new()));
        let sink = notifications.clone();
        let notify = move |title: String, body: String| sink.lock().unwrap().push((title, body));

        let released = release_account(
            &harness.workers,
            &harness.store,
            &notify,
            &json!("srv-5"),
        )
        .await;
        assert_eq!(released, Some(5));
        assert_eq!(harness.store.get_password(5).unwrap(), None);

        let requests = wait_for_request(&harness, "account_close").await;
        let close = requests
            .iter()
            .find(|request| request["type"] == "account_close")
            .unwrap();
        assert_eq!(close["params"], json!({ "account_id": 5 }));
        assert!(
            !requests.iter().any(|request| request["type"] == "delete_account"),
            "release must not delete the local mailbox"
        );

        let notifications = notifications.lock().unwrap();
        assert_eq!(notifications.len(), 1);
        assert_eq!(notifications[0].0, "Mailbox released");

        cleanup(harness).await;
    }

    #[tokio::test]
    async fn connect_registers_only_unbound_mailboxes() {
        let harness = harness(json!([
            account(5, None, "ok"),
            account(6, Some("srv-6"), "error"),
        ]))
        .await;
        let (sender, log) = recording_sender();

        // Simulate the server answering every upsert with a fresh id.
        let resolver = {
            let pending = harness.pending.clone();
            let log = log.clone();
            tokio::spawn(async move {
                loop {
                    let upserts: Vec<Value> = log
                        .lock()
                        .unwrap()
                        .iter()
                        .filter(|message| message["type"] == "mail_account_upsert")
                        .cloned()
                        .collect();
                    for upsert in upserts {
                        let result = json!({
                            "local_ref": upsert["local_ref"],
                            "ok": true,
                            "account_id": format!("srv-{}", upsert["local_ref"]),
                        });
                        resolve_pending(&pending, &result).await;
                    }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
        };

        let report = sync_with_server(
            &harness.workers,
            &harness.pending,
            sender.as_ref(),
            Duration::from_secs(2),
        )
        .await;
        resolver.abort();

        assert_eq!(report.registered, 1);
        assert_eq!(report.statuses, 1);

        let messages = log.lock().unwrap();
        let upserts: Vec<&Value> = messages
            .iter()
            .filter(|message| message["type"] == "mail_account_upsert")
            .collect();
        assert_eq!(upserts.len(), 1, "only the unbound mailbox is registered");
        assert_eq!(upserts[0]["local_ref"], "5");

        let statuses: Vec<&Value> = messages
            .iter()
            .filter(|message| message["type"] == "mail_account_status")
            .collect();
        assert_eq!(statuses.len(), 1);
        assert_eq!(statuses[0]["account_id"], "srv-6");
        assert_eq!(statuses[0]["state"], "error");

        cleanup(harness).await;
    }

    #[test]
    fn status_debounce_suppresses_repeats() {
        let mut debounce = StatusDebounce::new(Duration::from_secs(30));
        let t0 = Instant::now();

        assert!(debounce.allow(1, "ok", t0));
        assert!(!debounce.allow(1, "ok", t0 + Duration::from_secs(1)));
        // A different state is not suppressed.
        assert!(debounce.allow(1, "error", t0 + Duration::from_secs(1)));
        // A different account is not suppressed.
        assert!(debounce.allow(2, "ok", t0 + Duration::from_secs(1)));
        // After the window the same pair may go out again.
        assert!(debounce.allow(1, "ok", t0 + Duration::from_secs(31)));
    }
}
