// mail_boot.rs — mail worker boot sequence (ADR-08 §5.1, tasks P2d).
//
// After every (re)start of the "mail" worker process the agent must:
//   1. init            {data_dir: <data_dir>/mail_data}
//   2. get_accounts
//   3. account_open    for each enabled mailbox with a stored password
// Opening mailboxes is sequential; one failure does not stop the others.

use std::path::Path;

use serde_json::{json, Value};
use tracing::{error, info};

use crate::mail_store::MailStore;
use crate::worker_manager::WorkerManager;
use crate::AppState;

const WORKER_NAME: &str = "mail";
const EXPECTED_PROTOCOL: i64 = 3;

/// Outcome of one boot sequence, used for logging and assertions in tests.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct BootReport {
    /// The worker reported the expected protocol version.
    pub protocol_ok: bool,
    /// Mailboxes opened successfully.
    pub opened: usize,
    /// Mailboxes skipped because no password is stored.
    pub skipped_no_password: usize,
    /// Mailboxes whose open attempt failed.
    pub failed: usize,
}

/// Runs the boot sequence after a (re)start of the "mail" worker process.
pub async fn run(state: AppState) {
    let report = boot(&state.workers, &state.mail_store, &state.data_dir).await;
    info!(
        "Mail worker boot: protocol_ok={}, opened={}, skipped_no_password={}, failed={}",
        report.protocol_ok, report.opened, report.skipped_no_password, report.failed
    );
    // Re-report deliveries whose sent_ref_add failed earlier (ADR-08, task P2f).
    crate::mail_send::retry_pending_sent_refs(&state.workers, &state.db).await;
}

/// Testable boot sequence: init -> get_accounts -> account_open.
pub async fn boot(workers: &WorkerManager, store: &MailStore, data_dir: &Path) -> BootReport {
    let mut report = BootReport::default();

    // 1. init — the worker opens/migrates mail.db under {data_dir}/mail_data.
    let mail_data = data_dir.join("mail_data");
    if let Err(error) = std::fs::create_dir_all(&mail_data) {
        error!("Cannot create the mail data directory: {error}");
        return report;
    }
    let init = match dispatch(workers, "init", json!({ "data_dir": mail_data })).await {
        Ok(response) => response,
        Err(error) => {
            error!("Mail worker init failed: {error}");
            return report;
        }
    };
    if init.get("protocol").and_then(Value::as_i64) != Some(EXPECTED_PROTOCOL) {
        let error = format!(
            "Unsupported mail worker protocol: {}",
            init.get("protocol").unwrap_or(&Value::Null)
        );
        error!("{error}");
        workers.set_unavailable(WORKER_NAME, error);
        return report;
    }
    report.protocol_ok = true;

    // 2. get_accounts — the worker's local mailbox list (never contains passwords).
    let accounts = match dispatch(workers, "get_accounts", json!({})).await {
        Ok(response) => response,
        Err(error) => {
            error!("Mail worker get_accounts failed: {error}");
            return report;
        }
    };
    let Some(list) = accounts.get("accounts").and_then(Value::as_array) else {
        error!("Mail worker get_accounts returned no accounts array");
        return report;
    };

    // 3. Open every enabled mailbox that has a stored password, one by one.
    for account in list {
        open_account(workers, store, account, &mut report).await;
    }
    report
}

/// Opens a single mailbox; failures are counted and never abort the loop.
async fn open_account(
    workers: &WorkerManager,
    store: &MailStore,
    account: &Value,
    report: &mut BootReport,
) {
    let Some(account_id) = account.get("id").and_then(Value::as_i64) else {
        error!("A mail account without a numeric id was skipped");
        return;
    };
    if account.get("state").and_then(Value::as_str) == Some("disabled") {
        return;
    }

    let password = match store.get_password(account_id) {
        Ok(Some(password)) => password,
        Ok(None) => {
            report.skipped_no_password += 1;
            info!("Mail account {account_id} has no stored password; not opened");
            return;
        }
        Err(error) => {
            report.skipped_no_password += 1;
            error!("Cannot read the password for mail account {account_id}: {error}");
            return;
        }
    };

    let params = json!({ "account_id": account_id, "password": password });
    match dispatch(workers, "account_open", params).await {
        Ok(response) if response.get("success").and_then(Value::as_bool) != Some(false) => {
            report.opened += 1;
        }
        Ok(_) => {
            report.failed += 1;
            error!("Mail account {account_id} could not be opened");
        }
        Err(error) => {
            report.failed += 1;
            error!("Mail account {account_id} could not be opened: {error}");
        }
    }
}

/// Sends one request to the mail worker and awaits its reply.
async fn dispatch(workers: &WorkerManager, method: &str, params: Value) -> Result<Value, String> {
    let receiver = workers
        .dispatch(WORKER_NAME, json!({ "type": method, "params": params }))
        .await
        .map_err(|error| error.to_string())?;
    match receiver.await {
        Ok(Ok(response)) => Ok(response),
        Ok(Err(error)) => Err(error),
        Err(error) => Err(format!("worker reply channel closed: {error}")),
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::time::Duration;

    use tokio::sync::broadcast;

    use super::*;
    use crate::config::{Config, WorkerConfig};

    /// Scenario the fake worker reads: protocol version, mailbox list and which
    /// mailboxes fail to open.
    fn scenario_file(dir: &Path, protocol: i64, accounts: Value, fail_open: Value) -> PathBuf {
        let path = dir.join("scenario.json");
        let scenario = json!({
            "protocol": protocol,
            "accounts": accounts,
            "fail_open": fail_open,
        });
        std::fs::write(&path, serde_json::to_string(&scenario).unwrap()).unwrap();
        path
    }

    /// Fake mail worker: logs every request to `log` and answers from `scenario`.
    fn write_fake_worker(dir: &Path, log: &Path, scenario: &Path) -> PathBuf {
        let script = dir.join("mail_worker.py");
        let source = format!(
            r#"import json, sys

LOG = {log:?}
SCENARIO = {scenario:?}

def log_request(obj):
    with open(LOG, "a", encoding="utf-8") as f:
        f.write(json.dumps(obj, ensure_ascii=False) + "\n")

with open(SCENARIO, encoding="utf-8") as f:
    scenario = json.load(f)

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    request = json.loads(line)
    method = request.get("type")
    params = request.get("params", {{}})
    log_request({{"type": method, "params": params}})
    if method == "init":
        resp = {{"version": "test", "protocol": scenario.get("protocol", 3)}}
    elif method == "get_accounts":
        resp = {{"accounts": scenario.get("accounts", [])}}
    elif method == "account_open":
        if params.get("account_id") in scenario.get("fail_open", []):
            print(json.dumps({{"id": request.get("id"), "success": False, "error": "boom", "code": "auth_error"}}), flush=True)
            continue
        resp = {{"state": "ok"}}
    else:
        resp = {{}}
    print(json.dumps({{"id": request.get("id"), "success": True, **resp}}), flush=True)
"#,
            log = log.to_string_lossy(),
            scenario = scenario.to_string_lossy(),
        );
        std::fs::write(&script, source).unwrap();
        script
    }

    struct Harness {
        dir: PathBuf,
        log: PathBuf,
        store: MailStore,
        workers: WorkerManager,
    }

    impl Harness {
        async fn new(accounts: Value, fail_open: Value, protocol: i64) -> Harness {
            let dir = std::env::temp_dir().join(format!(
                "livepages-mail-boot-{}",
                uuid::Uuid::new_v4()
            ));
            std::fs::create_dir_all(&dir).unwrap();
            let log = dir.join("requests.log");
            let scenario = scenario_file(&dir, protocol, accounts, fail_open);
            let script = write_fake_worker(&dir, &log, &scenario);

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
                store,
                workers,
            }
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

    #[tokio::test]
    async fn boot_runs_init_get_accounts_and_opens_enabled_accounts() {
        let harness = Harness::new(
            json!([
                { "id": 1, "state": "ok" },
                { "id": 2, "state": "disabled" },
                { "id": 3, "state": "ok" },
                { "id": 4, "state": "ok" },
            ]),
            json!([]),
            3,
        )
        .await;
        harness.store.set_password(1, "pw-one").unwrap();
        harness.store.set_password(2, "pw-disabled").unwrap();
        harness.store.set_password(4, "pw-four").unwrap();
        // Account 3 has no stored password and must be skipped.

        let report = boot(&harness.workers, &harness.store, &harness.dir.join("data")).await;
        let requests = harness.wait_for_requests(4).await;

        assert!(report.protocol_ok);
        assert_eq!(report.opened, 2);
        assert_eq!(report.skipped_no_password, 1);
        assert_eq!(report.failed, 0);

        let types: Vec<&str> = requests
            .iter()
            .map(|request| request["type"].as_str().unwrap_or_default())
            .collect();
        assert_eq!(types, vec!["init", "get_accounts", "account_open", "account_open"]);
        assert_eq!(requests[2]["params"]["account_id"], 1);
        assert_eq!(requests[3]["params"]["account_id"], 4);
        assert!(requests[0]["params"]["data_dir"].is_string());

        // A second run (e.g. after a worker restart) repeats the whole sequence.
        let report = boot(&harness.workers, &harness.store, &harness.dir.join("data")).await;
        let requests = harness.wait_for_requests(8).await;
        assert!(report.protocol_ok);
        assert_eq!(report.opened, 2);
        assert_eq!(requests.len(), 8);
        let second: Vec<&str> = requests[4..8]
            .iter()
            .map(|request| request["type"].as_str().unwrap_or_default())
            .collect();
        assert_eq!(
            second,
            vec!["init", "get_accounts", "account_open", "account_open"]
        );

        harness.cleanup().await;
    }

    #[tokio::test]
    async fn password_is_sent_only_with_account_open() {
        let harness = Harness::new(json!([{ "id": 1, "state": "ok" }]), json!([]), 3).await;
        harness.store.set_password(1, "top-secret").unwrap();

        boot(&harness.workers, &harness.store, &harness.dir.join("data")).await;
        let requests = harness.wait_for_requests(3).await;

        for request in &requests {
            if request["type"] == "account_open" {
                assert_eq!(request["params"]["password"], "top-secret");
            } else {
                assert!(
                    request["params"].get("password").is_none(),
                    "password leaked into {}",
                    request["type"]
                );
            }
        }

        harness.cleanup().await;
    }

    #[tokio::test]
    async fn a_failing_account_open_does_not_stop_the_next() {
        let harness = Harness::new(
            json!([{ "id": 1, "state": "ok" }, { "id": 2, "state": "ok" }]),
            json!([1]),
            3,
        )
        .await;
        harness.store.set_password(1, "pw-one").unwrap();
        harness.store.set_password(2, "pw-two").unwrap();

        let report = boot(&harness.workers, &harness.store, &harness.dir.join("data")).await;
        let requests = harness.wait_for_requests(4).await;

        assert_eq!(report.opened, 1);
        assert_eq!(report.failed, 1);
        let opened: Vec<i64> = requests
            .iter()
            .filter(|request| request["type"] == "account_open")
            .filter_map(|request| request["params"]["account_id"].as_i64())
            .collect();
        assert_eq!(opened, vec![1, 2]);

        harness.cleanup().await;
    }

    #[tokio::test]
    async fn unsupported_protocol_stops_the_boot_sequence() {
        let harness = Harness::new(json!([{ "id": 1, "state": "ok" }]), json!([]), 999).await;
        harness.store.set_password(1, "pw-one").unwrap();

        let report = boot(&harness.workers, &harness.store, &harness.dir.join("data")).await;
        let requests = harness.wait_for_requests(1).await;

        assert!(!report.protocol_ok);
        assert_eq!(report.opened, 0);
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0]["type"], "init");

        let unavailable = harness
            .workers
            .status()
            .into_iter()
            .any(|status| status["name"] == "mail" && status["state"] == "unavailable");
        assert!(unavailable, "mail worker must be marked unavailable");

        harness.cleanup().await;
    }
}
