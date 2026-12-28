// reply_uploader.rs — uploads queued replies from the mail worker to the server
// (ADR-08, task P2g).
//
// The mail worker keeps outbound replies (auto-replies, forwards) in its own
// queue. This task pulls them with `replies_pending`, POSTs each payload to the
// server's `/Mail/agent_reply` endpoint and reports the outcome back to the
// worker with `replies_ack` / `replies_fail`.
//
// Reply bodies and the X-Agent-Token header are never logged.

use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::{broadcast, Mutex, Semaphore};
use tokio::time::{sleep, Instant};
use tracing::{debug, warn};

use crate::worker_manager::WorkerManager;
use crate::AppState;

const WORKER_NAME: &str = "mail";
/// Worker event that signals new replies are ready to be uploaded.
const REPLIES_READY: &str = "replies_ready";
/// How many pending replies are pulled per request.
const PENDING_LIMIT: usize = 10;
/// How many uploads may be in flight at once.
const MAX_IN_FLIGHT: usize = 10;
/// Minimum delay between two request starts (5 requests/second).
const MIN_REQUEST_INTERVAL: Duration = Duration::from_millis(200);
/// Idle wake-up interval of the uploader loop.
const IDLE_INTERVAL: Duration = Duration::from_secs(60);
/// A single upload request must finish within this time.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
/// The whole uploader pauses this long after a 401 (the token must be renewed).
const UNAUTHORIZED_PAUSE: Duration = Duration::from_secs(60);
/// Default 429 pause when the server sends no Retry-After.
const DEFAULT_RETRY_AFTER: Duration = Duration::from_secs(30);
/// A 403 means the mailbox is not owned by this agent — retry much later.
const FORBIDDEN_RETRY: i64 = 3600;
/// Backoff ceiling for 5xx / network errors.
const MAX_RETRY_SEC: i64 = 3600;

/// What to do with a single reply after the server responded.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    /// The server accepted the reply (or already had it): acknowledge.
    Ack,
    /// The record is invalid and retrying will not help: acknowledge and drop.
    Drop,
    /// Report a failure to the worker and retry after `retry_in_sec`.
    Fail { retry_in_sec: i64 },
    /// Leave the record untouched and pause the whole uploader.
    Pause { duration: Duration },
}

/// Outcome of one uploaded reply, used by `upload_pending`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Sent {
    Acked,
    Failed,
    Paused,
}

/// Exponential backoff for a failed upload: `min(30 * 2^attempts, 3600)`.
pub fn retry_delay(attempts: u32) -> i64 {
    let shift = attempts.min(20);
    30i64.saturating_mul(1i64 << shift).min(MAX_RETRY_SEC)
}

/// The `/Mail/agent_reply` URL derived from `server_url`
/// (`wss://` → `https://`, `ws://` → `http://`), like `upload_agent_file`.
pub fn reply_url(server_url: &str) -> Option<String> {
    let (scheme, rest) = if let Some(rest) = server_url.strip_prefix("wss://") {
        ("https", rest)
    } else if let Some(rest) = server_url.strip_prefix("ws://") {
        ("http", rest)
    } else {
        return None;
    };
    let authority = rest.split('/').next().unwrap_or_default();
    if authority.is_empty() {
        return None;
    }
    Some(format!("{scheme}://{authority}/Mail/agent_reply"))
}

/// Maps an HTTP response to the action taken for the corresponding reply.
pub fn classify_response(
    status: u16,
    body: &Value,
    retry_after: Option<u64>,
    attempts: u32,
) -> Action {
    match status {
        200 => {
            if body.get("ok").and_then(Value::as_bool) == Some(true) {
                Action::Ack
            } else {
                Action::Fail {
                    retry_in_sec: retry_delay(attempts),
                }
            }
        }
        400 => Action::Drop,
        401 => Action::Pause {
            duration: UNAUTHORIZED_PAUSE,
        },
        403 => Action::Fail {
            retry_in_sec: FORBIDDEN_RETRY,
        },
        429 => Action::Pause {
            duration: retry_after.map(Duration::from_secs).unwrap_or(DEFAULT_RETRY_AFTER),
        },
        _ => Action::Fail {
            retry_in_sec: retry_delay(attempts),
        },
    }
}

/// Spaces out request starts so at most one request begins per `interval`.
struct RateLimiter {
    interval: Duration,
    next: Instant,
}

impl RateLimiter {
    fn new(interval: Duration) -> Self {
        Self {
            interval,
            next: Instant::now(),
        }
    }

    async fn wait(&mut self) {
        let now = Instant::now();
        if now < self.next {
            sleep(self.next - now).await;
        }
        self.next = Instant::now() + self.interval;
    }
}

/// Runs the reply uploader loop: wakes on start, on external requests
/// (`replies_ready`, agent auth, mail reconcile) and once a minute.
pub async fn run(state: AppState) {
    let mut events = state.worker_events.subscribe();
    let wake = state.replies_wake.clone();
    tokio::spawn(async move {
        loop {
            match events.recv().await {
                Ok(value) => {
                    if value.get("event").and_then(Value::as_str) == Some(REPLIES_READY) {
                        wake.notify_one();
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    });

    loop {
        let pause = upload_pending(&state).await;
        let wait = if pause.is_zero() { IDLE_INTERVAL } else { pause };
        tokio::select! {
            _ = state.replies_wake.notified() => {}
            _ = sleep(wait) => {}
        }
    }
}

/// Uploads every pending reply; returns the pause to apply before the next pass.
async fn upload_pending(state: &AppState) -> Duration {
    let Some(url) = connection_url(state).await else {
        return Duration::ZERO;
    };
    let (agent_id, token) = {
        let config = state.config.lock().await;
        (config.agent_id.clone(), config.master_token.clone())
    };

    let client = match reqwest::Client::builder().timeout(REQUEST_TIMEOUT).build() {
        Ok(client) => client,
        Err(error) => {
            warn!("Could not build the reply HTTP client: {error}");
            return Duration::ZERO;
        }
    };

    let limiter = Arc::new(Mutex::new(RateLimiter::new(MIN_REQUEST_INTERVAL)));
    let semaphore = Arc::new(Semaphore::new(MAX_IN_FLIGHT));
    let pause = Arc::new(Mutex::new(Duration::ZERO));
    let mut uploaded = 0usize;

    loop {
        let items = match fetch_pending(&state.workers).await {
            Ok(items) => items,
            Err(error) => {
                debug!("Could not read pending replies: {error}");
                break;
            }
        };
        if items.is_empty() {
            break;
        }

        let mut handles = Vec::new();
        for item in items {
            if !pause.lock().await.is_zero() {
                break;
            }
            let Ok(permit) = semaphore.clone().acquire_owned().await else {
                break;
            };
            // Space out the request starts (at most 5 per second).
            limiter.lock().await.wait().await;

            let client = client.clone();
            let url = url.clone();
            let agent_id = agent_id.clone();
            let token = token.clone();
            let state = state.clone();
            let pause = pause.clone();
            handles.push(tokio::spawn(async move {
                let action = send_one(&client, &url, &agent_id, &token, &item).await;
                let sent = apply_action(&state, &item, action, &pause).await;
                drop(permit);
                sent
            }));
        }

        let mut paused_here = false;
        for handle in handles {
            match handle.await {
                Ok(Sent::Acked) => uploaded += 1,
                Ok(Sent::Paused) => paused_here = true,
                Ok(Sent::Failed) | Err(_) => {}
            }
        }
        if paused_here || !pause.lock().await.is_zero() {
            break;
        }
    }

    if uploaded > 0 {
        let _ = state.worker_events.send(json!({
            "event": "replies_uploaded",
            "data": { "count": uploaded },
        }));
    }

    let pause = *pause.lock().await;
    pause
}

/// The reply endpoint when the agent is registered, otherwise `None`.
async fn connection_url(state: &AppState) -> Option<String> {
    let config = state.config.lock().await;
    if config.agent_id.is_empty() || config.master_token.is_empty() {
        return None;
    }
    match reply_url(&config.server_url) {
        Some(url) => Some(url),
        None => {
            debug!("Unsupported server URL scheme; replies will not be uploaded");
            None
        }
    }
}

/// Pulls one batch of pending replies from the mail worker.
async fn fetch_pending(workers: &WorkerManager) -> Result<Vec<Value>, String> {
    let response = dispatch(
        workers,
        "replies_pending",
        json!({ "limit": PENDING_LIMIT }),
    )
    .await?;
    Ok(response
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default())
}

/// POSTs a single reply payload and classifies the response.
async fn send_one(
    client: &reqwest::Client,
    url: &str,
    agent_id: &str,
    token: &str,
    item: &Value,
) -> Action {
    let attempts = item.get("attempts").and_then(Value::as_u64).unwrap_or(0) as u32;
    let Some(payload) = item.get("payload") else {
        return Action::Drop;
    };
    let body = match serde_json::to_vec(payload) {
        Ok(body) => body,
        Err(_) => return Action::Drop,
    };

    let response = client
        .post(url)
        .header("X-Agent-Id", agent_id)
        .header("X-Agent-Token", token)
        .header("Content-Type", "application/json")
        .body(body)
        .send()
        .await;

    match response {
        Ok(response) => {
            let status = response.status().as_u16();
            let retry_after = response
                .headers()
                .get("retry-after")
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.trim().parse::<u64>().ok());
            let text = response.text().await.unwrap_or_default();
            let body = serde_json::from_str::<Value>(&text).unwrap_or(Value::Null);
            classify_response(status, &body, retry_after, attempts)
        }
        Err(_) => Action::Fail {
            retry_in_sec: retry_delay(attempts),
        },
    }
}

/// Reports the outcome to the worker (or records a whole-uploader pause).
async fn apply_action(
    state: &AppState,
    item: &Value,
    action: Action,
    pause: &Mutex<Duration>,
) -> Sent {
    match action {
        Action::Ack => {
            reply_ack(&state.workers, item).await;
            Sent::Acked
        }
        Action::Drop => {
            let message_id = item.get("message_id").cloned().unwrap_or(Value::Null);
            warn!("Reply dropped: invalid message_id={message_id}");
            reply_ack(&state.workers, item).await;
            Sent::Acked
        }
        Action::Fail { retry_in_sec } => {
            reply_fail(&state.workers, item, retry_in_sec).await;
            Sent::Failed
        }
        Action::Pause { duration } => {
            let mut slot = pause.lock().await;
            if *slot < duration {
                *slot = duration;
            }
            Sent::Paused
        }
    }
}

async fn reply_ack(workers: &WorkerManager, item: &Value) {
    let (Some(account_id), Some(message_id)) = (item.get("account_id"), item.get("message_id"))
    else {
        return;
    };
    let _ = dispatch(
        workers,
        "replies_ack",
        json!({ "account_id": account_id, "message_id": message_id }),
    )
    .await;
}

async fn reply_fail(workers: &WorkerManager, item: &Value, retry_in_sec: i64) {
    let (Some(account_id), Some(message_id)) = (item.get("account_id"), item.get("message_id"))
    else {
        return;
    };
    let _ = dispatch(
        workers,
        "replies_fail",
        json!({
            "account_id": account_id,
            "message_id": message_id,
            "retry_in_sec": retry_in_sec,
        }),
    )
    .await;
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
    use std::net::SocketAddr;
    use std::path::PathBuf;
    use std::sync::atomic::AtomicBool;
    use std::sync::{Arc as StdArc, Mutex as StdMutex};

    use axum::body::Bytes;
    use axum::extract::State;
    use axum::http::HeaderMap;
    use axum::routing::post;
    use axum::Router;
    use tokio::sync::{broadcast, mpsc, Notify};

    use super::*;
    use crate::config::{Config, WorkerConfig};
    use crate::database::Database;
    use crate::mail_store::MailStore;
    use crate::worker_manager::WorkerManager;

    /// Fake mail worker: serves the reply queue from a scenario file and records
    /// acknowledgements/failures in a "done" set so pending shrinks over time.
    const FAKE_WORKER: &str = r#"import json, sys
LOG = __LOG_PATH__
SCENARIO = __SCENARIO_PATH__
DONE = __DONE_PATH__
def _log(obj):
    with open(LOG, "a", encoding="utf-8") as f:
        f.write(json.dumps(obj, ensure_ascii=False) + "\n")
def _done():
    try:
        with open(DONE, encoding="utf-8") as f:
            return set(json.load(f))
    except Exception:
        return set()
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    method = req.get("type")
    params = req.get("params", {})
    _log({"type": method, "params": params})
    if method == "replies_pending":
        try:
            with open(SCENARIO, encoding="utf-8") as f:
                scenario = json.load(f)
        except Exception:
            scenario = {}
        done = _done()
        items = [i for i in scenario.get("items", []) if i.get("message_id") not in done]
        resp = {"items": items[: int(params.get("limit", 10))]}
    elif method in ("replies_ack", "replies_fail"):
        done = _done()
        done.add(params.get("message_id"))
        with open(DONE, "w", encoding="utf-8") as f:
            json.dump(sorted(done), f)
        resp = {}
    else:
        resp = {}
    print(json.dumps({"id": req.get("id"), "success": True, **resp}), flush=True)
"#;

    /// Shared state of the fake `/Mail/agent_reply` server.
    #[derive(Default)]
    struct Scenario {
        status: u16,
        retry_after: Option<u64>,
    }

    #[derive(Clone)]
    struct Seen {
        agent_id: Option<String>,
        token: Option<String>,
        content_type: Option<String>,
        received_at: Instant,
    }

    struct ServerShared {
        scenario: StdMutex<Scenario>,
        seen: StdMutex<Vec<Seen>>,
    }

    type Shared = StdArc<ServerShared>;

    struct TestServer {
        addr: SocketAddr,
        shared: Shared,
    }

    impl TestServer {
        async fn start() -> TestServer {
            let shared = StdArc::new(ServerShared {
                scenario: StdMutex::new(Scenario { status: 200, retry_after: None }),
                seen: StdMutex::new(Vec::new()),
            });
            let app = Router::new()
                .route("/Mail/agent_reply", post(reply_endpoint))
                .with_state(shared.clone());
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            tokio::spawn(async move {
                let _ = axum::serve(listener, app).await;
            });
            TestServer { addr, shared }
        }

        fn url(&self) -> String {
            format!("ws://{}", self.addr)
        }

        fn set(&self, status: u16) {
            let mut scenario = self.shared.scenario.lock().unwrap();
            scenario.status = status;
            scenario.retry_after = None;
        }

        fn set_retry_after(&self, status: u16, retry_after: u64) {
            let mut scenario = self.shared.scenario.lock().unwrap();
            scenario.status = status;
            scenario.retry_after = Some(retry_after);
        }

        fn seen(&self) -> Vec<Seen> {
            self.shared.seen.lock().unwrap().clone()
        }
    }

    async fn reply_endpoint(
        State(shared): State<Shared>,
        headers: HeaderMap,
        body: Bytes,
    ) -> axum::response::Response {
        let _ = body;
        let (status, retry_after) = {
            let scenario = shared.scenario.lock().unwrap();
            (scenario.status, scenario.retry_after)
        };
        shared.seen.lock().unwrap().push(Seen {
            agent_id: header(&headers, "x-agent-id"),
            token: header(&headers, "x-agent-token"),
            content_type: header(&headers, "content-type"),
            received_at: Instant::now(),
        });

        use axum::body::Body;
        use axum::http::StatusCode;
        let code = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let payload = match status {
            200 => r#"{"ok":true,"duplicate":true}"#,
            400 => r#"{"ok":false,"error":"invalid"}"#,
            _ => "{}",
        };
        let mut builder = axum::http::Response::builder()
            .status(code)
            .header("content-type", "application/json");
        if let Some(seconds) = retry_after {
            builder = builder.header("retry-after", seconds.to_string());
        }
        builder.body(Body::from(payload)).unwrap()
    }

    fn header(headers: &HeaderMap, name: &str) -> Option<String> {
        headers
            .get(name)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned)
    }

    struct ReplyHarness {
        dir: PathBuf,
        log: PathBuf,
        scenario: PathBuf,
        state: AppState,
        workers: StdArc<WorkerManager>,
        events: broadcast::Receiver<Value>,
    }

    impl ReplyHarness {
        async fn new(server_url: String, items: Value) -> ReplyHarness {
            let dir =
                std::env::temp_dir().join(format!("livepages-replies-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            let log = dir.join("requests.log");
            let scenario = dir.join("scenario.json");
            let done = dir.join("done.json");
            std::fs::write(&scenario, items.to_string()).unwrap();
            let script = dir.join("mail_worker.py");
            let source = FAKE_WORKER
                .replace("__LOG_PATH__", &format!("{:?}", log.to_string_lossy()))
                .replace(
                    "__SCENARIO_PATH__",
                    &format!("{:?}", scenario.to_string_lossy()),
                )
                .replace("__DONE_PATH__", &format!("{:?}", done.to_string_lossy()));
            std::fs::write(&script, source).unwrap();

            let mut config = Config::default();
            config.server_url = server_url;
            config.agent_id = "agent_test".to_string();
            config.master_token = "token_secret".to_string();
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

            let (events_tx, events_rx) = broadcast::channel(64);
            let workers = StdArc::new(WorkerManager::new(dir.join("data"), events_tx.clone()));
            workers.start_all(&config).await.unwrap();

            let (notify_tx, _notify_rx) = mpsc::unbounded_channel();
            let (hotkey_tx, _hotkey_rx) = mpsc::unbounded_channel();
            let (outbound_tx, _outbound_rx) = mpsc::unbounded_channel();
            let (restart_tx, _restart_rx) = mpsc::unbounded_channel();

            let db = Database::open(&dir.join("db")).await.unwrap();
            let state = AppState {
                config: StdArc::new(Mutex::new(config)),
                db: StdArc::new(db),
                workers: workers.clone(),
                ws_online: StdArc::new(AtomicBool::new(false)),
                ws_reconnect: StdArc::new(Notify::new()),
                ws_restart: StdArc::new(AtomicBool::new(false)),
                http_port: 0,
                local_api_token: StdArc::new(String::new()),
                data_dir: dir.clone(),
                mail_store: StdArc::new(MailStore::file_only(dir.join("secrets"))),
                log_dir: dir.clone(),
                notify_tx,
                worker_events: events_tx,
                ws_outbound: outbound_tx,
                pending_upserts: StdArc::new(crate::mail_server::PendingUpserts::default()),
                mail_sync_guard: StdArc::new(tokio::sync::Semaphore::new(1)),
                replies_wake: StdArc::new(Notify::new()),
                general: StdArc::new(std::sync::RwLock::new(crate::config::GeneralConfig::default())),
                hotkey_tx,
                restart_tx,
                vf_media: StdArc::new(tokio::sync::Mutex::new(crate::routes::videoflow::MediaRefs::default())),
            };

            ReplyHarness {
                dir,
                log,
                scenario,
                state,
                workers,
                events: events_rx,
            }
        }

        fn set_items(&self, items: Value) {
            std::fs::write(&self.scenario, items.to_string()).unwrap();
        }

        fn requests(&self) -> Vec<Value> {
            std::fs::read_to_string(&self.log)
                .unwrap_or_default()
                .lines()
                .filter_map(|line| serde_json::from_str(line).ok())
                .collect()
        }

        fn message_ids(&self, method: &str) -> Vec<String> {
            self.requests()
                .into_iter()
                .filter(|request| request["type"] == method)
                .filter_map(|request| {
                    request["params"]["message_id"]
                        .as_str()
                        .map(str::to_owned)
                })
                .collect()
        }

        fn last_params(&self, method: &str) -> Option<Value> {
            self.requests()
                .into_iter()
                .filter(|request| request["type"] == method)
                .last()
                .map(|request| request["params"].clone())
        }

        async fn wait_for_requests(&self, minimum: usize) {
            for _ in 0..250 {
                if self.requests().len() >= minimum {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }

        fn uploaded_events(&mut self) -> Vec<i64> {
            let mut counts = Vec::new();
            while let Ok(value) = self.events.try_recv() {
                if value["event"] == "replies_uploaded" {
                    counts.push(value["data"]["count"].as_i64().unwrap_or(0));
                }
            }
            counts
        }

        async fn cleanup(self) {
            self.workers.shutdown_all().await;
            std::fs::remove_dir_all(&self.dir).ok();
        }
    }

    fn item(message_id: &str) -> Value {
        json!({
            "account_id": 7,
            "local_account_id": 3,
            "message_id": message_id,
            "payload": {"subject": "Hi", "to": [{"email": "a@example.test"}]},
            "attempts": 0,
        })
    }

    #[test]
    fn classify_response_maps_every_status() {
        assert_eq!(classify_response(200, &json!({"ok": true}), None, 0), Action::Ack);
        assert_eq!(
            classify_response(200, &json!({"ok": true, "duplicate": true}), None, 0),
            Action::Ack
        );
        assert_eq!(classify_response(400, &json!({"ok": false}), None, 0), Action::Drop);
        assert_eq!(
            classify_response(401, &Value::Null, None, 0),
            Action::Pause { duration: Duration::from_secs(60) }
        );
        assert_eq!(
            classify_response(403, &Value::Null, None, 0),
            Action::Fail { retry_in_sec: 3600 }
        );
        assert_eq!(
            classify_response(429, &Value::Null, Some(12), 0),
            Action::Pause { duration: Duration::from_secs(12) }
        );
        assert_eq!(
            classify_response(429, &Value::Null, None, 0),
            Action::Pause { duration: Duration::from_secs(30) }
        );
        assert_eq!(
            classify_response(500, &Value::Null, None, 0),
            Action::Fail { retry_in_sec: 30 }
        );
        assert_eq!(
            classify_response(503, &Value::Null, None, 2),
            Action::Fail { retry_in_sec: 120 }
        );
        // 200 without ok:true is not treated as an acknowledgement.
        assert_eq!(
            classify_response(200, &json!({"ok": false}), None, 0),
            Action::Fail { retry_in_sec: 30 }
        );
    }

    #[test]
    fn retry_delay_grows_and_is_capped() {
        assert_eq!(retry_delay(0), 30);
        assert_eq!(retry_delay(1), 60);
        assert_eq!(retry_delay(2), 120);
        assert_eq!(retry_delay(7), 3600);
        assert_eq!(retry_delay(50), 3600);
    }

    #[test]
    fn reply_url_converts_websocket_schemes() {
        assert_eq!(
            reply_url("wss://livepages.test/pf-ws").as_deref(),
            Some("https://livepages.test/Mail/agent_reply")
        );
        assert_eq!(
            reply_url("ws://127.0.0.1:8086/pf-ws").as_deref(),
            Some("http://127.0.0.1:8086/Mail/agent_reply")
        );
        assert_eq!(reply_url("https://livepages.test"), None);
        assert_eq!(reply_url("garbage"), None);
    }

    #[tokio::test]
    async fn rate_limiter_enforces_the_interval() {
        let mut limiter = RateLimiter::new(MIN_REQUEST_INTERVAL);
        limiter.wait().await;
        let start = Instant::now();
        limiter.wait().await;
        assert!(start.elapsed() >= MIN_REQUEST_INTERVAL);
    }

    #[tokio::test]
    async fn uploads_replies_and_handles_server_statuses() {
        let server = TestServer::start().await;
        let mut harness = ReplyHarness::new(server.url(), json!({"items": [item("m-1")]})).await;

        // 200 (duplicate) → ack.
        server.set(200);
        let pause = upload_pending(&harness.state).await;
        assert!(pause.is_zero());
        harness.wait_for_requests(1).await;
        assert!(harness.message_ids("replies_ack").contains(&"m-1".to_string()));

        // 400 → ack as well (the invalid record is dropped).
        harness.set_items(json!({"items": [item("m-2")]}));
        server.set(400);
        upload_pending(&harness.state).await;
        assert!(harness.message_ids("replies_ack").contains(&"m-2".to_string()));

        // 500 → fail with the base backoff.
        harness.set_items(json!({"items": [item("m-3")]}));
        server.set(500);
        upload_pending(&harness.state).await;
        let fail = harness.last_params("replies_fail").unwrap();
        assert_eq!(fail["message_id"], "m-3");
        assert_eq!(fail["retry_in_sec"], 30);

        // 403 → fail with a long retry.
        harness.set_items(json!({"items": [item("m-4")]}));
        server.set(403);
        upload_pending(&harness.state).await;
        let fail = harness.last_params("replies_fail").unwrap();
        assert_eq!(fail["message_id"], "m-4");
        assert_eq!(fail["retry_in_sec"], 3600);

        // 401 → pause for a minute, the record is left untouched.
        harness.set_items(json!({"items": [item("m-5")]}));
        server.set(401);
        let pause = upload_pending(&harness.state).await;
        assert_eq!(pause, UNAUTHORIZED_PAUSE);
        assert!(!harness.message_ids("replies_ack").contains(&"m-5".to_string()));
        assert!(!harness.message_ids("replies_fail").contains(&"m-5".to_string()));

        // The agent headers reached the server; the body was JSON.
        let seen = server.seen();
        assert!(
            seen.iter().any(|s| s.agent_id.as_deref() == Some("agent_test")),
            "X-Agent-Id header is missing"
        );
        assert!(
            seen.iter().any(|s| s.token.as_deref() == Some("token_secret")),
            "X-Agent-Token header is missing"
        );
        assert!(seen
            .iter()
            .any(|s| s.content_type.as_deref() == Some("application/json")));

        // A UI event is emitted for the two acknowledgements.
        assert!(!harness.uploaded_events().is_empty());

        harness.cleanup().await;
    }

    #[tokio::test]
    async fn uploads_respect_the_rate_limit() {
        let server = TestServer::start().await;
        let harness = ReplyHarness::new(
            server.url(),
            json!({"items": [item("r-1"), item("r-2"), item("r-3")]}),
        )
        .await;
        server.set(200);

        upload_pending(&harness.state).await;
        harness.wait_for_requests(6).await;

        let seen = server.seen();
        assert_eq!(seen.len(), 3, "all three replies must be uploaded");
        let span = seen
            .last()
            .unwrap()
            .received_at
            .duration_since(seen.first().unwrap().received_at);
        assert!(
            span >= Duration::from_millis(400),
            "requests were sent too fast: {span:?}"
        );

        harness.cleanup().await;
    }

    #[tokio::test]
    async fn a_429_pauses_without_touching_the_record() {
        let server = TestServer::start().await;
        let harness =
            ReplyHarness::new(server.url(), json!({"items": [item("q-1")]})).await;
        server.set_retry_after(429, 17);

        let pause = upload_pending(&harness.state).await;
        assert_eq!(pause, Duration::from_secs(17));
        assert!(harness.message_ids("replies_ack").is_empty());
        assert!(harness.message_ids("replies_fail").is_empty());

        harness.cleanup().await;
    }
}
