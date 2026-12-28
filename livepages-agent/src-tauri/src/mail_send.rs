// mail_send.rs — outgoing email pipeline for the agent (ADR-08, task P2f).
//
// `email_send` commands from the server are queued in the local outbox
// (agent.db) and drained by the email worker. This module:
//   * maps a server account id to the local mailbox (get_accounts + cache),
//   * keeps the server `ref` envelope so sent_ref_add can report the delivery,
//   * swaps the server SMTP credentials for the local mailbox ones (the server
//     password never touches agent.db — it is read from MailStore at send time),
//   * reports sent_ref_add with retries when the worker is briefly unavailable.
//
// Passwords are never logged.

use std::collections::HashMap;
use std::sync::Mutex as StdMutex;
use std::time::Duration;

use once_cell::sync::Lazy;
use serde_json::{json, Value};
use tokio::time::sleep;
use tracing::{debug, warn};

use crate::database::Database;
use crate::mail_store::MailStore;
use crate::worker_manager::WorkerManager;

const WORKER_NAME: &str = "mail";

/// Request-id prefix of a locally composed message (task P2h). Such a message
/// has no server counterpart: its status is reported to the UI only.
pub const LOCAL_REQUEST_PREFIX: &str = "local-";

/// Delay before the single retry of `append_sent` (task P2i).
pub const SENT_COPY_RETRY_DELAY: Duration = Duration::from_secs(5);

/// Local mailbox bound to a server account id.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalAccount {
    pub id: i64,
}

/// server account id → local mailbox id; rebuilt from `get_accounts` on a miss.
static ACCOUNT_CACHE: Lazy<StdMutex<HashMap<i64, i64>>> =
    Lazy::new(|| StdMutex::new(HashMap::new()));

/// Numeric id from a JSON number or a numeric string.
fn as_id(value: &Value) -> Option<i64> {
    value
        .as_i64()
        .or_else(|| value.as_str().and_then(|text| text.parse().ok()))
}

/// The account id stored in `outbox.account_id`: the local mailbox id when the
/// email was prepared for a local mailbox, otherwise the server account id.
pub fn outbox_account_id(params: &Value) -> Option<i64> {
    params
        .get("_local_account_id")
        .and_then(as_id)
        .or_else(|| params.get("account_id").and_then(as_id))
        .filter(|id| *id > 0)
}

/// Resolves the local mailbox bound to a server account id.
/// On a cache miss the whole map is refreshed from the worker's `get_accounts`.
pub async fn local_account_for(workers: &WorkerManager, server_id: i64) -> Option<LocalAccount> {
    if let Some(local_id) = ACCOUNT_CACHE.lock().unwrap().get(&server_id).copied() {
        return Some(LocalAccount { id: local_id });
    }

    let accounts = match crate::mail_server::fetch_accounts(workers).await {
        Ok(accounts) => accounts,
        Err(error) => {
            debug!("Mail account lookup failed: {error}");
            return None;
        }
    };

    let mut cache = ACCOUNT_CACHE.lock().unwrap();
    cache.clear();
    let mut found = None;
    for account in accounts {
        if let Some(server) = account.server_account_id.as_ref().and_then(as_id) {
            if server == server_id {
                found = Some(LocalAccount { id: account.id });
            }
            cache.insert(server, account.id);
        }
    }
    found
}

/// Puts the server `ref` envelope into `params` so it survives into payload_json.
pub fn insert_ref(params: &mut Value, ref_value: Option<&Value>) {
    let Some(reference) = ref_value.filter(|value| !value.is_null()) else {
        return;
    };
    if let Some(object) = params.as_object_mut() {
        object.insert("_ref".to_string(), reference.clone());
    }
}

/// Drops the server SMTP credentials and records the local mailbox id.
/// Calls happen only when the local mailbox and its password are available.
pub fn apply_local_account(params: &mut Value, local_id: i64) {
    let Some(object) = params.as_object_mut() else {
        return;
    };
    object.insert("_local_account_id".to_string(), json!(local_id));
    object.remove("password");
    object.retain(|key, _| !key.starts_with("smtp_"));
}

/// The payload sent to the email worker: internal `_`-keys are removed so the
/// worker never sees the server `ref` envelope.
pub fn worker_email_params(params: &Value) -> Value {
    let mut payload = params.clone();
    if let Some(object) = payload.as_object_mut() {
        object.remove("_ref");
        object.remove("_local_account_id");
        // A locally composed message may carry the draft it was created from;
        // the email worker has no use for it (task P2h).
        object.remove("draft_id");
    }
    payload
}

/// Builds the outbox params for a manually composed message (task P2h).
///
/// `connection` is the mail worker's `account_get_connection` reply. Only the
/// local mailbox id is stored: the SMTP connection and the password are
/// resolved at send time by [`worker_params_for_send`], so they never touch
/// agent.db. When `reply_to_message_id` is set it is passed to the email worker.
pub fn manual_send_params(
    account_id: i64,
    connection: &Value,
    request: &Value,
    reply_to_message_id: Option<&str>,
) -> Value {
    let field = |key: &str| request.get(key).cloned().unwrap_or_else(|| json!([]));
    let mut params = json!({
        "_local_account_id": account_id,
        "from_email": connection.get("email").cloned().unwrap_or(Value::Null),
        "from_name": connection.get("display_name").cloned().unwrap_or(Value::Null),
        "to": field("to"),
        "cc": field("cc"),
        "bcc": field("bcc"),
        "subject": request.get("subject").cloned().unwrap_or(Value::Null),
        "body_html": request.get("body_html").cloned().unwrap_or(Value::Null),
    });
    if let Some(reply_to_message_id) = reply_to_message_id {
        params["reply_to_message_id"] = Value::String(reply_to_message_id.to_string());
    }
    if let Some(draft_id) = request.get("draft_id").and_then(as_id) {
        params["draft_id"] = json!(draft_id);
    }
    params
}

/// Asks the mail worker to delete the draft a manually composed message was
/// created from (task P2h). A failure is only logged — the message is already sent.
pub async fn delete_draft(workers: &WorkerManager, account_id: i64, draft_id: i64) {
    match dispatch(
        workers,
        "delete_draft",
        json!({ "account_id": account_id, "id": draft_id }),
    )
    .await
    {
        Ok(response) if response_ok(&response) => {}
        Ok(_) => warn!("Mailbox {account_id} rejected deleting draft {draft_id}"),
        Err(error) => warn!("Could not delete draft {draft_id}: {error}"),
    }
}

fn collect_addresses(value: Option<&Value>, out: &mut Vec<String>) {
    let Some(list) = value.and_then(Value::as_array) else {
        return;
    };
    for item in list {
        let email = item
            .get("email")
            .and_then(Value::as_str)
            .or_else(|| item.as_str());
        if let Some(email) = email.filter(|email| !email.is_empty()) {
            out.push(email.to_string());
        }
    }
}

/// Addresses of a message for sent_ref_add: `to` + `cc` + `bcc`.
pub fn recipient_addresses(params: &Value) -> Vec<String> {
    let mut out = Vec::new();
    collect_addresses(params.get("to"), &mut out);
    collect_addresses(params.get("cc"), &mut out);
    collect_addresses(params.get("bcc"), &mut out);
    out
}

/// Builds the `sent_ref_add` payload when both `_ref` and the local id are known.
pub fn build_sent_ref(params: &Value, message_id: &str) -> Option<Value> {
    let reference = params.get("_ref")?;
    if reference.is_null() {
        return None;
    }
    let local_id = params.get("_local_account_id").and_then(as_id)?;
    let field = |key: &str| reference.get(key).cloned().unwrap_or(Value::Null);
    Some(json!({
        "account_id": local_id,
        "message_id": message_id,
        "outbox_id": field("outbox_id"),
        "delivery_id": field("delivery_id"),
        "doc_id": field("doc_id"),
        "sent_at": chrono::Utc::now().timestamp(),
        "recipients": recipient_addresses(params),
    }))
}

/// Prepares server `email_send` params for the local outbox.
///
/// When a matching local mailbox with a stored password exists, the server SMTP
/// credentials are replaced by `_local_account_id` (the password is resolved at
/// send time). Otherwise the server data is kept untouched (compatibility).
pub async fn prepare_outgoing(
    workers: &WorkerManager,
    store: &MailStore,
    mut params: Value,
    ref_value: Option<&Value>,
) -> Value {
    insert_ref(&mut params, ref_value);

    let local_id = match params.get("account_id").and_then(as_id) {
        Some(server_id) => local_account_for(workers, server_id)
            .await
            .map(|account| account.id),
        None => None,
    };
    let Some(local_id) = local_id else {
        return params;
    };

    match store.get_password(local_id) {
        Ok(Some(_)) => apply_local_account(&mut params, local_id),
        Ok(None) => debug!("Local mailbox {local_id} has no stored password; keeping server SMTP"),
        Err(error) => warn!("Could not read the mailbox password before queueing: {error}"),
    }
    params
}

/// Payload for the email worker: internal keys stripped and, for a local mailbox,
/// the SMTP connection taken from the mail worker plus the password from MailStore.
pub async fn worker_params_for_send(
    workers: &WorkerManager,
    store: &MailStore,
    params: &Value,
) -> Value {
    let mut payload = worker_email_params(params);
    let Some(local_id) = params.get("_local_account_id").and_then(as_id) else {
        return payload;
    };

    // Any local mailbox needs the raw message so the Sent copy can be stored after
    // a successful send (task P2i): IMAP keeps it in the server Sent folder, POP3
    // keeps it in the local folder with role 'sent'.
    if let Some(object) = payload.as_object_mut() {
        object.insert("return_raw".to_string(), json!(true));
    }

    let password = match store.get_password(local_id) {
        Ok(Some(password)) => password,
        Ok(None) => {
            warn!("Local mailbox {local_id} has no stored password; cannot send");
            return payload;
        }
        Err(error) => {
            warn!("Could not read the mailbox password for sending: {error}");
            return payload;
        }
    };

    let connection = match dispatch(workers, "account_get_connection", json!({ "account_id": local_id }))
        .await
    {
        Ok(connection) if response_ok(&connection) => connection,
        Ok(_) => {
            warn!("Mailbox connection for {local_id} was rejected by the worker");
            return payload;
        }
        Err(error) => {
            warn!("Could not read the mailbox connection for {local_id}: {error}");
            return payload;
        }
    };

    if let Some(object) = payload.as_object_mut() {
        for key in ["smtp_host", "smtp_port", "username"] {
            if let Some(value) = connection.get(key) {
                object.insert(key.to_string(), value.clone());
            }
        }
        if let Some(encryption) = connection
            .get("smtp_encryption")
            .or_else(|| connection.get("smtp_enc"))
        {
            object.insert("smtp_enc".to_string(), encryption.clone());
        }
        object.insert("password".to_string(), Value::String(password));
    }
    payload
}

/// Reports a successful delivery via `sent_ref_add`; on failure the command is
/// stored in `pending_sent_refs` for a later retry.
pub async fn record_sent_ref(
    workers: &WorkerManager,
    db: &Database,
    request_id: &str,
    params: &Value,
    message_id: &str,
) {
    let Some(payload) = build_sent_ref(params, message_id) else {
        return;
    };
    match dispatch(workers, "sent_ref_add", payload.clone()).await {
        Ok(response) if response_ok(&response) => {}
        Ok(_) => {
            warn!("sent_ref_add was rejected; will retry");
            save_pending(db, request_id, &payload).await;
        }
        Err(error) => {
            warn!("sent_ref_add failed; will retry: {error}");
            save_pending(db, request_id, &payload).await;
        }
    }
}

async fn save_pending(db: &Database, request_id: &str, payload: &Value) {
    if let Err(error) = db.save_pending_sent_ref(request_id, payload).await {
        warn!("Could not persist a pending sent_ref: {error}");
    }
}

/// Retries every stored sent_ref_add command; called on boot and on each drain.
pub async fn retry_pending_sent_refs(workers: &WorkerManager, db: &Database) {
    let pending = match db.list_pending_sent_refs().await {
        Ok(pending) => pending,
        Err(error) => {
            debug!("Could not read pending sent_refs: {error}");
            return;
        }
    };
    for (request_id, payload) in pending {
        match dispatch(workers, "sent_ref_add", payload).await {
            Ok(response) if response_ok(&response) => {
                if let Err(error) = db.delete_pending_sent_ref(&request_id).await {
                    warn!("Could not clear a delivered sent_ref: {error}");
                }
            }
            Ok(_) => debug!("sent_ref_add still rejected for request {request_id}"),
            Err(error) => {
                debug!("sent_ref_add retry failed for request {request_id}: {error}");
                return;
            }
        }
    }
}

/// Stores a copy of a sent message in the mailbox Sent folder (task P2i).
///
/// A failure — or a worker without a Sent folder (`{stored:false}`) — never
/// affects the delivery status. Only one retry is attempted; message contents
/// are never logged.
pub async fn append_sent(workers: &WorkerManager, account_id: i64, raw_b64: &str) {
    let payload = json!({ "account_id": account_id, "raw_b64": raw_b64 });
    for attempt in 0..2 {
        match dispatch(workers, "append_sent", payload.clone()).await {
            Ok(response) if response_ok(&response) => return,
            Ok(_) => debug!("Mailbox {account_id} did not store the Sent copy"),
            Err(error) => debug!("Sent copy request failed for mailbox {account_id}: {error}"),
        }
        if attempt == 0 {
            sleep(SENT_COPY_RETRY_DELAY).await;
        }
    }
    warn!("Could not store the Sent copy for mailbox {account_id}");
}

fn response_ok(value: &Value) -> bool {
    value.get("success").and_then(Value::as_bool).unwrap_or(true)
}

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

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::time::Duration;

    use tokio::sync::broadcast;

    use crate::config::{Config, WorkerConfig};

    /// Fake mail worker: logs every request, answers `get_accounts`,
    /// `account_get_connection` and `sent_ref_add` from a scenario file read
    /// on every request (so tests can toggle failures at runtime).
    const FAKE_WORKER: &str = r#"import json, sys
LOG = __LOG_PATH__
SCENARIO = __SCENARIO_PATH__
def _log(obj):
    with open(LOG, "a", encoding="utf-8") as f:
        f.write(json.dumps(obj, ensure_ascii=False) + "\n")
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    method = req.get("type")
    params = req.get("params", {})
    _log({"type": method, "params": params})
    try:
        with open(SCENARIO, encoding="utf-8") as f:
            scenario = json.load(f)
    except Exception:
        scenario = {}
    if method == "get_accounts":
        resp = {"accounts": scenario.get("accounts", [])}
    elif method == "account_get_connection":
        resp = dict(scenario.get("connections", {}).get(str(params.get("account_id")), {}))
    elif method == "sent_ref_add":
        if scenario.get("fail_sent_ref"):
            print(json.dumps({"id": req.get("id"), "success": False, "error": "boom"}), flush=True)
            continue
        resp = {}
    elif method == "append_sent":
        if scenario.get("fail_append_sent"):
            print(json.dumps({"id": req.get("id"), "success": False, "error": "boom"}), flush=True)
            continue
        resp = {"stored": True}
    else:
        resp = {}
    print(json.dumps({"id": req.get("id"), "success": True, **resp}), flush=True)
"#;

    struct Harness {
        dir: PathBuf,
        log: PathBuf,
        scenario: PathBuf,
        store: MailStore,
        workers: WorkerManager,
    }

    impl Harness {
        async fn new(scenario: Value) -> Harness {
            let dir =
                std::env::temp_dir().join(format!("livepages-mail-send-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            let log = dir.join("requests.log");
            let scenario_path = dir.join("scenario.json");
            std::fs::write(&scenario_path, scenario.to_string()).unwrap();
            let script = dir.join("mail_worker.py");
            let source = FAKE_WORKER
                .replace("__LOG_PATH__", &format!("{:?}", log.to_string_lossy()))
                .replace(
                    "__SCENARIO_PATH__",
                    &format!("{:?}", scenario_path.to_string_lossy()),
                );
            std::fs::write(&script, source).unwrap();

            let mut config = Config::default();
            config.workers.clear();
            config.workers.insert(
                "mail".to_string(),
                WorkerConfig {
                    enabled: true,
                    executable: script.to_string_lossy().into_owned(),
                    restart_on_crash: true,
                    max_restarts: 1,
                },
            );

            let store = MailStore::file_only(dir.join("secrets"));
            let workers = WorkerManager::new(dir.join("data"), broadcast::channel(16).0);
            workers.start_all(&config).await.unwrap();

            Harness {
                dir,
                log,
                scenario: scenario_path,
                store,
                workers,
            }
        }

        fn set_scenario(&self, scenario: Value) {
            std::fs::write(&self.scenario, scenario.to_string()).unwrap();
        }

        fn requests(&self) -> Vec<Value> {
            std::fs::read_to_string(&self.log)
                .unwrap_or_default()
                .lines()
                .filter_map(|line| serde_json::from_str(line).ok())
                .collect()
        }

        async fn wait_for_requests(&self, minimum: usize) -> Vec<Value> {
            let mut last = Vec::new();
            for _ in 0..250 {
                last = self.requests();
                if last.len() >= minimum {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            last
        }

        async fn cleanup(self) {
            self.workers.shutdown_all().await;
            std::fs::remove_dir_all(self.dir).ok();
        }
    }

    fn account(id: i64, server_id: i64) -> Value {
        json!({
            "id": id,
            "server_account_id": server_id,
            "email": format!("user{id}@example.test"),
            "display_name": "User",
            "protocol": "imap",
            "color": "#123456",
            "state": "ok",
        })
    }

    fn server_params(account_id: i64) -> Value {
        json!({
            "account_id": account_id,
            "smtp_host": "server.smtp.test",
            "smtp_port": 587,
            "smtp_enc": "tls",
            "username": "server-user",
            "password": "server-secret",
            "from_email": "user@example.test",
            "to": [{"email": "to@example.test"}],
            "cc": [{"email": "cc@example.test"}],
            "bcc": ["bcc@example.test"],
            "subject": "Test",
            "body_html": "<p>Test</p>",
        })
    }

    async fn test_db(dir: &std::path::Path) -> Database {
        Database::open(dir).await.unwrap()
    }

    #[tokio::test]
    async fn prepare_outgoing_hides_server_credentials_for_a_local_mailbox() {
        let harness = Harness::new(json!({"accounts": [account(5, 77)]})).await;
        harness.store.set_password(5, "local-secret").unwrap();
        let reference = json!({"outbox_id": 1, "delivery_id": 2, "doc_id": 3});

        let params = prepare_outgoing(
            &harness.workers,
            &harness.store,
            server_params(77),
            Some(&reference),
        )
        .await;

        assert_eq!(params["_local_account_id"], 5);
        assert_eq!(params["account_id"], 77);
        assert_eq!(params["_ref"], reference);
        assert!(params.get("password").is_none());
        assert!(params.get("smtp_host").is_none());
        assert!(params.get("smtp_port").is_none());
        assert!(params.get("smtp_enc").is_none());
        assert_eq!(outbox_account_id(&params), Some(5));

        harness.cleanup().await;
    }

    #[tokio::test]
    async fn prepare_outgoing_keeps_server_credentials_without_a_local_mailbox() {
        // No mailbox bound to server id 88.
        let harness = Harness::new(json!({"accounts": [account(5, 77)]})).await;

        let params = prepare_outgoing(&harness.workers, &harness.store, server_params(88), None).await;

        assert_eq!(params["password"], "server-secret");
        assert_eq!(params["smtp_host"], "server.smtp.test");
        assert!(params.get("_local_account_id").is_none());
        assert_eq!(outbox_account_id(&params), Some(88));

        // A bound mailbox without a stored password keeps the server data too.
        let params = prepare_outgoing(&harness.workers, &harness.store, server_params(77), None).await;
        assert_eq!(params["password"], "server-secret");
        assert!(params.get("_local_account_id").is_none());
        assert_eq!(outbox_account_id(&params), Some(77));

        harness.cleanup().await;
    }

    #[tokio::test]
    async fn worker_params_use_local_connection_and_strip_the_ref() {
        let harness = Harness::new(json!({
            "accounts": [account(5, 77)],
            "connections": {"5": {
                "smtp_host": "local.smtp.test",
                "smtp_port": 465,
                "smtp_encryption": "ssl",
                "username": "local-user",
            }},
        }))
        .await;
        harness.store.set_password(5, "local-secret").unwrap();

        let mut params = server_params(77);
        apply_local_account(&mut params, 5);
        insert_ref(&mut params, Some(&json!({"outbox_id": 1})));

        let payload = worker_params_for_send(&harness.workers, &harness.store, &params).await;

        assert!(payload.get("_ref").is_none(), "the ref must not reach the worker");
        assert!(payload.get("_local_account_id").is_none());
        assert_eq!(payload["smtp_host"], "local.smtp.test");
        assert_eq!(payload["smtp_port"], 465);
        assert_eq!(payload["smtp_enc"], "ssl");
        assert_eq!(payload["username"], "local-user");
        assert_eq!(payload["password"], "local-secret");
        assert_eq!(payload["from_email"], "user@example.test");

        harness.cleanup().await;
    }

    #[tokio::test]
    async fn record_sent_ref_posts_message_id_and_all_recipients() {
        let harness = Harness::new(json!({"accounts": [account(5, 77)]})).await;
        let db = test_db(&harness.dir.join("db")).await;

        let mut params = server_params(77);
        apply_local_account(&mut params, 5);
        insert_ref(
            &mut params,
            Some(&json!({"outbox_id": 11, "delivery_id": 22, "doc_id": 33})),
        );

        record_sent_ref(
            &harness.workers,
            &db,
            "req-1",
            &params,
            "<message@example.test>",
        )
        .await;

        let requests = harness.wait_for_requests(1).await;
        let sent = requests
            .iter()
            .find(|request| request["type"] == "sent_ref_add")
            .expect("sent_ref_add must be sent");
        assert_eq!(sent["params"]["account_id"], 5);
        assert_eq!(sent["params"]["message_id"], "<message@example.test>");
        assert_eq!(sent["params"]["outbox_id"], 11);
        assert_eq!(sent["params"]["delivery_id"], 22);
        assert_eq!(sent["params"]["doc_id"], 33);
        assert_eq!(
            sent["params"]["recipients"],
            json!(["to@example.test", "cc@example.test", "bcc@example.test"])
        );

        assert!(db.list_pending_sent_refs().await.unwrap().is_empty());

        drop(db);
        harness.cleanup().await;
    }

    #[tokio::test]
    async fn failed_sent_ref_is_stored_and_retried() {
        let harness = Harness::new(json!({
            "accounts": [account(5, 77)],
            "fail_sent_ref": true,
        }))
        .await;
        let db = test_db(&harness.dir.join("db")).await;

        let mut params = server_params(77);
        apply_local_account(&mut params, 5);
        insert_ref(&mut params, Some(&json!({"outbox_id": 1})));

        record_sent_ref(&harness.workers, &db, "req-fail", &params, "<m@example.test>").await;
        let pending = db.list_pending_sent_refs().await.unwrap();
        assert_eq!(pending.len(), 1, "a failed sent_ref_add must be persisted");
        assert_eq!(pending[0].0, "req-fail");

        // The worker recovers; the retry delivers and clears the record.
        harness.set_scenario(json!({"accounts": [account(5, 77)], "fail_sent_ref": false}));
        retry_pending_sent_refs(&harness.workers, &db).await;
        assert!(db.list_pending_sent_refs().await.unwrap().is_empty());

        drop(db);
        harness.cleanup().await;
    }

    #[tokio::test]
    async fn delete_draft_asks_the_worker() {
        let harness = Harness::new(json!({"accounts": [account(5, 77)]})).await;

        delete_draft(&harness.workers, 5, 33).await;

        let requests = harness.wait_for_requests(1).await;
        let request = requests
            .iter()
            .find(|request| request["type"] == "delete_draft")
            .expect("delete_draft must be sent");
        assert_eq!(request["params"], json!({ "account_id": 5, "id": 33 }));

        harness.cleanup().await;
    }

    #[tokio::test]
    async fn worker_params_request_the_raw_message_for_a_local_imap_mailbox() {
        let harness = Harness::new(json!({"accounts": [account(5, 77)]})).await;
        harness.store.set_password(5, "local-secret").unwrap();
        let mut params = server_params(77);
        apply_local_account(&mut params, 5);

        let payload = worker_params_for_send(&harness.workers, &harness.store, &params).await;

        assert_eq!(payload["return_raw"], json!(true));
        assert!(payload.get("_local_account_id").is_none());

        harness.cleanup().await;
    }

    #[tokio::test]
    async fn worker_params_request_the_raw_message_for_a_pop3_mailbox() {
        // POP3 keeps the Sent copy in the local folder with role 'sent', so the raw
        // message is requested just like for IMAP (task P2i).
        let mut pop3 = account(5, 77);
        pop3["protocol"] = json!("pop3");
        let harness = Harness::new(json!({"accounts": [pop3]})).await;
        harness.store.set_password(5, "local-secret").unwrap();
        let mut params = server_params(77);
        apply_local_account(&mut params, 5);

        let payload = worker_params_for_send(&harness.workers, &harness.store, &params).await;

        assert_eq!(payload["return_raw"], json!(true));

        harness.cleanup().await;
    }

    #[tokio::test]
    async fn worker_params_skip_the_raw_message_without_a_local_mailbox() {
        // Server-originated send with no local mailbox bound: server SMTP data.
        let harness = Harness::new(json!({"accounts": [account(5, 77)]})).await;

        let payload = worker_params_for_send(&harness.workers, &harness.store, &server_params(88)).await;

        assert!(payload.get("return_raw").is_none());
        assert_eq!(payload["password"], "server-secret");

        harness.cleanup().await;
    }

    #[tokio::test]
    async fn send_copy_is_stored_without_retry() {
        let harness = Harness::new(json!({"accounts": [account(5, 77)]})).await;

        append_sent(&harness.workers, 5, "cmF3").await;

        let requests = harness.requests();
        let attempts: Vec<_> = requests
            .iter()
            .filter(|request| request["type"] == "append_sent")
            .collect();
        assert_eq!(attempts.len(), 1, "a successful copy is not retried");
        assert_eq!(attempts[0]["params"]["account_id"], 5);
        assert_eq!(attempts[0]["params"]["raw_b64"], "cmF3");

        harness.cleanup().await;
    }
}
