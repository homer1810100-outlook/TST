// worker_manager.rs — worker process management and JSON-line IPC.

use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, RwLock as StdRwLock};
use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{broadcast, mpsc, oneshot, RwLock};
use tracing::{info, warn};

use crate::config::{Config, WorkerConfig};

const REQUEST_QUEUE_SIZE: usize = 32;

enum WorkerCommand {
    Request {
        command: Value,
        reply: oneshot::Sender<std::result::Result<Value, String>>,
    },
    Restart,
    Shutdown,
}

#[derive(Clone)]
struct WorkerSpec {
    name: String,
    candidates: Vec<LaunchCandidate>,
    restart_on_crash: bool,
    max_restarts: u32,
}

#[derive(Clone)]
struct LaunchCandidate {
    program: OsString,
    args: Vec<OsString>,
    working_dir: PathBuf,
}

#[derive(Clone, Default)]
struct WorkerStatus {
    state: String,
    pid: Option<u32>,
    restarts: u32,
    error: Option<String>,
}

enum SessionExit {
    Restart,
    Shutdown,
    Crashed(String),
}

/// Actor handles keep process I/O off the WS read loop.
pub struct WorkerManager {
    data_dir: PathBuf,
    workers: RwLock<HashMap<String, mpsc::Sender<WorkerCommand>>>,
    statuses: Arc<StdRwLock<HashMap<String, WorkerStatus>>>,
    /// Unsolicited worker events (lines without `id`, e.g. `{"event":"mail_changed"}`)
    /// are forwarded here; SSE `/mail/events` subscribes to it (PROTOCOL.md §1, §5).
    events_tx: broadcast::Sender<Value>,
    /// Invoked with the worker name right after each successful (re)start of a
    /// worker process (used by the mail boot sequence, ADR-08 §5.1).
    on_started: Arc<StdRwLock<Option<Arc<dyn Fn(&str) + Send + Sync>>>>,
}

impl WorkerManager {
    pub fn new(data_dir: PathBuf, events_tx: broadcast::Sender<Value>) -> Self {
        Self {
            data_dir,
            workers: RwLock::new(HashMap::new()),
            statuses: Arc::new(StdRwLock::new(HashMap::new())),
            events_tx,
            on_started: Arc::new(StdRwLock::new(None)),
        }
    }

    /// Registers a callback invoked with the worker name after each successful
    /// (re)start of a worker process. Applies to workers started afterwards.
    pub fn set_on_started(&self, callback: Arc<dyn Fn(&str) + Send + Sync>) {
        *self
            .on_started
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(callback);
    }

    /// Marks a worker as unavailable (e.g. an unsupported protocol version).
    pub fn set_unavailable(&self, name: &str, error: impl Into<String>) {
        set_status(
            &self.statuses,
            name,
            "unavailable",
            None,
            0,
            Some(error.into()),
        );
    }

    /// Starts enabled workers. Missing, not-yet-built workers remain visible as unavailable.
    pub async fn start_all(&self, cfg: &Config) -> Result<()> {
        self.workers.write().await.clear();
        self.statuses
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clear();

        let mut configured: Vec<_> = cfg.workers.iter().collect();
        configured.sort_by(|a, b| a.0.cmp(b.0));

        let on_started = self
            .on_started
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();

        for (name, worker_config) in configured {
            if !worker_config.enabled {
                set_status(&self.statuses, name, "disabled", None, 0, None);
                continue;
            }

            match resolve_worker_spec(name, worker_config, &self.data_dir) {
                Ok(spec) => {
                    let (tx, rx) = mpsc::channel(REQUEST_QUEUE_SIZE);
                    self.workers.write().await.insert(name.clone(), tx);
                    set_status(&self.statuses, name, "starting", None, 0, None);
                    tokio::spawn(run_worker(
                        spec,
                        rx,
                        self.statuses.clone(),
                        self.events_tx.clone(),
                        on_started.clone(),
                    ));
                    info!("Worker '{name}' starting");
                }
                Err(error) => {
                    set_status(
                        &self.statuses,
                        name,
                        "unavailable",
                        None,
                        0,
                        Some(error.clone()),
                    );
                    warn!("Worker '{name}' unavailable: {error}");
                }
            }
        }
        Ok(())
    }

    /// Enqueues a command and returns a receiver for its eventual JSON response.
    pub async fn dispatch(
        &self,
        worker_name: &str,
        command: Value,
    ) -> Result<oneshot::Receiver<std::result::Result<Value, String>>> {
        let sender = self
            .workers
            .read()
            .await
            .get(worker_name)
            .cloned()
            .ok_or_else(|| anyhow!("Worker '{worker_name}' is unavailable"))?;
        let (reply_tx, reply_rx) = oneshot::channel();
        match sender.try_send(WorkerCommand::Request {
            command,
            reply: reply_tx,
        }) {
            Ok(()) => {}
            Err(mpsc::error::TrySendError::Full(_)) => {
                return Err(anyhow!("Worker '{worker_name}' request queue is full"));
            }
            Err(mpsc::error::TrySendError::Closed(_)) => {
                return Err(anyhow!("Worker '{worker_name}' is stopped"));
            }
        }
        Ok(reply_rx)
    }

    /// Restarts all worker processes through their supervisors.
    pub async fn restart_all(&self) -> Result<()> {
        let senders: Vec<_> = self.workers.read().await.values().cloned().collect();
        if senders.is_empty() {
            return Err(anyhow!("No runnable workers are configured"));
        }
        for sender in senders {
            sender
                .send(WorkerCommand::Restart)
                .await
                .context("Could not send worker restart request")?;
        }
        Ok(())
    }

    /// Requests a graceful stop; closing stdin lets line-oriented workers exit cleanly.
    pub async fn shutdown_all(&self) {
        let workers: Vec<_> = self
            .workers
            .read()
            .await
            .iter()
            .map(|(name, sender)| (name.clone(), sender.clone()))
            .collect();
        if workers.is_empty() {
            return;
        }
        for (_, sender) in &workers {
            let _ = sender.send(WorkerCommand::Shutdown).await;
        }

        let names: Vec<_> = workers.into_iter().map(|(name, _)| name).collect();
        let statuses = self.statuses.clone();
        let _ = tokio::time::timeout(Duration::from_secs(6), async move {
            loop {
                let all_stopped = {
                    let statuses = statuses
                        .read()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    names.iter().all(|name| {
                        statuses.get(name).is_none_or(|status| {
                            status.state != "running"
                                && status.state != "starting"
                                && status.state != "restarting"
                        })
                    })
                };
                if all_stopped {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await;
    }

    /// Status payload for GET /workers and the native status window.
    pub fn status(&self) -> Vec<Value> {
        let statuses = self
            .statuses
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut result: Vec<_> = statuses
            .iter()
            .map(|(name, status)| {
                json!({
                    "name": name,
                    "state": status.state,
                    "pid": status.pid,
                    "restarts": status.restarts,
                    "error": status.error,
                })
            })
            .collect();
        result.sort_by(|a, b| {
            a.get("name")
                .and_then(Value::as_str)
                .cmp(&b.get("name").and_then(Value::as_str))
        });
        result
    }
}

async fn run_worker(
    spec: WorkerSpec,
    mut commands: mpsc::Receiver<WorkerCommand>,
    statuses: Arc<StdRwLock<HashMap<String, WorkerStatus>>>,
    events_tx: broadcast::Sender<Value>,
    on_started: Option<Arc<dyn Fn(&str) + Send + Sync>>,
) {
    let mut restarts = 0;
    loop {
        set_status(
            &statuses,
            &spec.name,
            if restarts == 0 {
                "starting"
            } else {
                "restarting"
            },
            None,
            restarts,
            None,
        );

        let exit = match spawn_worker(&spec).await {
            Ok(mut child) => {
                let pid = child.id();
                info!("Worker '{}' started (pid={pid:?})", spec.name);
                set_status(&statuses, &spec.name, "running", pid, restarts, None);
                if let Some(callback) = &on_started {
                    callback(&spec.name);
                }
                run_worker_session(&spec.name, &mut child, &mut commands, &events_tx).await
            }
            Err(error) => {
                // A spawn error (binary not found, no permissions) is permanent:
                // retrying won't help. Mark the worker as unavailable
                // and exit instead of a series of retries with backoff.
                set_status(
                    &statuses,
                    &spec.name,
                    "unavailable",
                    None,
                    restarts,
                    Some(error.clone()),
                );
                warn!("Worker '{}' unavailable: {error}", spec.name);
                return;
            }
        };

        match exit {
            SessionExit::Restart => {
                info!("Worker '{}' restart requested", spec.name);
                restarts = 0;
            }
            SessionExit::Shutdown => {
                set_status(&statuses, &spec.name, "stopped", None, restarts, None);
                return;
            }
            SessionExit::Crashed(error) => {
                if !spec.restart_on_crash || restarts >= spec.max_restarts {
                    set_status(
                        &statuses,
                        &spec.name,
                        "failed",
                        None,
                        restarts,
                        Some(error.clone()),
                    );
                    warn!("Worker '{}' stopped after failure: {error}", spec.name);
                    return;
                }

                restarts += 1;
                let delay = 1_u64 << (restarts.saturating_sub(1).min(4));
                set_status(
                    &statuses,
                    &spec.name,
                    "restarting",
                    None,
                    restarts,
                    Some(error.clone()),
                );
                warn!(
                    "Worker '{}' failed ({error}); restart {restarts}/{} in {delay}s",
                    spec.name, spec.max_restarts
                );
                tokio::time::sleep(Duration::from_secs(delay)).await;
            }
        }
    }
}

async fn run_worker_session(
    name: &str,
    child: &mut Child,
    commands: &mut mpsc::Receiver<WorkerCommand>,
    events_tx: &broadcast::Sender<Value>,
) -> SessionExit {
    let Some(stdin) = child.stdin.take() else {
        return SessionExit::Crashed("worker stdin was not piped".to_string());
    };
    let Some(stdout) = child.stdout.take() else {
        return SessionExit::Crashed("worker stdout was not piped".to_string());
    };
    if let Some(stderr) = child.stderr.take() {
        let worker_name = name.to_string();
        tokio::spawn(read_worker_stderr(worker_name, stderr));
    }

    let mut stdin = stdin;
    let mut lines = BufReader::new(stdout).lines();
    let mut pending = HashMap::<String, oneshot::Sender<std::result::Result<Value, String>>>::new();

    let exit = loop {
        tokio::select! {
            line = lines.next_line() => {
                match line {
                    Ok(Some(line)) if line.trim().is_empty() => {}
                    Ok(Some(line)) => {
                        let response: Value = match serde_json::from_str(&line) {
                            Ok(response) => response,
                            Err(error) => break SessionExit::Crashed(
                                format!("invalid JSON from worker: {error}")
                            ),
                        };
                        let Some(id) = response.get("id").and_then(Value::as_str) else {
                            // Lines without `id` are unsolicited events
                            // (`{"event":"mail_changed",...}`, PROTOCOL.md §1, §5).
                            if response.get("event").and_then(Value::as_str).is_some() {
                                // No subscribers yet is a normal condition.
                                let _ = events_tx.send(response);
                                continue;
                            }
                            break SessionExit::Crashed(
                                "worker response has no string id".to_string()
                            );
                        };
                        if let Some(reply) = pending.remove(id) {
                            let _ = reply.send(Ok(response));
                        } else {
                            warn!("Worker '{name}' returned an unknown response id");
                        }
                    }
                    Ok(None) => break SessionExit::Crashed("worker stdout closed".to_string()),
                    Err(error) => break SessionExit::Crashed(
                        format!("worker stdout read failed: {error}")
                    ),
                }
            }
            command = commands.recv() => {
                match command {
                    Some(WorkerCommand::Restart) => break SessionExit::Restart,
                    Some(WorkerCommand::Shutdown) => break SessionExit::Shutdown,
                    Some(WorkerCommand::Request { command, reply }) => {
                        let id = uuid::Uuid::new_v4().to_string();
                        let Some(mut object) = command.as_object().cloned() else {
                            let _ = reply.send(Err("worker command must be a JSON object".to_string()));
                            continue;
                        };
                        object.insert("id".to_string(), Value::String(id.clone()));
                        let bytes = match serde_json::to_vec(&Value::Object(object)) {
                            Ok(bytes) => bytes,
                            Err(error) => {
                                let _ = reply.send(Err(format!("cannot encode worker command: {error}")));
                                continue;
                            }
                        };
                        pending.insert(id.clone(), reply);
                        let write_result = async {
                            stdin.write_all(&bytes).await?;
                            stdin.write_all(b"\n").await?;
                            stdin.flush().await
                        }.await;
                        if let Err(error) = write_result {
                            if let Some(reply) = pending.remove(&id) {
                                let _ = reply.send(Err(format!("worker stdin write failed: {error}")));
                            }
                            break SessionExit::Crashed(format!("worker stdin write failed: {error}"));
                        }
                    }
                    None => break SessionExit::Shutdown,
                }
            }
        }
    };

    drop(stdin);
    let process_status = if matches!(&exit, SessionExit::Restart | SessionExit::Shutdown) {
        match tokio::time::timeout(Duration::from_secs(5), child.wait()).await {
            Ok(status) => status.ok(),
            Err(_) => {
                let _ = child.start_kill();
                child.wait().await.ok()
            }
        }
    } else {
        let _ = child.start_kill();
        child.wait().await.ok()
    };
    let pending_error = match &exit {
        SessionExit::Restart => "worker restarted before responding",
        SessionExit::Shutdown => "worker stopped before responding",
        SessionExit::Crashed(_) => "worker exited before responding",
    };
    for (_, reply) in pending {
        let _ = reply.send(Err(pending_error.to_string()));
    }

    match exit {
        SessionExit::Crashed(mut error) => {
            if let Some(status) = process_status {
                error.push_str(&format!(" (exit status: {status})"));
            }
            SessionExit::Crashed(error)
        }
        other => other,
    }
}

async fn read_worker_stderr(name: String, stderr: tokio::process::ChildStderr) {
    let mut lines = BufReader::new(stderr).lines();
    loop {
        match lines.next_line().await {
            Ok(Some(line)) => info!("Worker '{name}' stderr: {line}"),
            Ok(None) => return,
            Err(error) => {
                warn!("Worker '{name}' stderr read failed: {error}");
                return;
            }
        }
    }
}

async fn spawn_worker(spec: &WorkerSpec) -> std::result::Result<Child, String> {
    let mut errors = Vec::new();
    for candidate in &spec.candidates {
        let mut command = Command::new(&candidate.program);
        command
            .args(&candidate.args)
            .current_dir(&candidate.working_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .env("PYTHONUTF8", "1")
            .env("PYTHONUNBUFFERED", "1");
        #[cfg(windows)]
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        match command.spawn() {
            Ok(child) => return Ok(child),
            Err(error) => errors.push(format!("{}: {error}", candidate.program.to_string_lossy())),
        }
    }
    Err(format!(
        "could not spawn worker '{}': {}",
        spec.name,
        errors.join("; ")
    ))
}

fn resolve_worker_spec(
    name: &str,
    config: &WorkerConfig,
    data_dir: &Path,
) -> std::result::Result<WorkerSpec, String> {
    // Dev override: the "mail" worker can be launched from a full command line
    // supplied via LIVEPAGES_MAIL_WORKER_CMD instead of mail_worker[.exe].
    if name == "mail" {
        if let Some(candidate) = mail_worker_command_override(data_dir) {
            info!("Worker '{name}' uses the LIVEPAGES_MAIL_WORKER_CMD override");
            return Ok(WorkerSpec {
                name: name.to_string(),
                candidates: vec![candidate],
                restart_on_crash: config.restart_on_crash,
                max_restarts: config.max_restarts,
            });
        }
    }

    let configured_path = PathBuf::from(&config.executable);
    let executable_name = configured_path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or(&config.executable);
    let worker_dir = if executable_name.ends_with("_worker") {
        executable_name.to_string()
    } else {
        format!("{name}_worker")
    };
    let app_dir = std::env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| PathBuf::from("."));
    let source_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
    let binary_dirs = vec![
        data_dir.join("workers").join(&worker_dir),
        app_dir.join("resources"),
        app_dir.join("resources").join("workers").join(&worker_dir),
        app_dir.join("workers").join(&worker_dir),
        app_dir.clone(),
    ];
    let binary_names = executable_names(&config.executable);

    let mut candidates = Vec::new();
    if configured_path.is_file() && configured_path.extension().is_some_and(|ext| ext == "exe") {
        candidates.push(binary_candidate(configured_path.clone()));
    }
    for dir in &binary_dirs {
        for filename in &binary_names {
            let path = dir.join(filename);
            if path.is_file() {
                candidates.push(binary_candidate(path));
            }
        }
    }

    if candidates.is_empty() {
        let script_name = format!("{worker_dir}.py");
        let script_candidates = [
            configured_path.clone(),
            data_dir
                .join("workers")
                .join(&worker_dir)
                .join(&script_name),
            app_dir.join("workers").join(&worker_dir).join(&script_name),
            app_dir
                .join("resources")
                .join("workers")
                .join(&worker_dir)
                .join(&script_name),
            source_root
                .join("workers")
                .join(&worker_dir)
                .join(&script_name),
        ];
        let script = script_candidates
            .into_iter()
            .find(|path| path.is_file() && path.extension().is_some_and(|ext| ext == "py"));
        if let Some(script) = script {
            let working_dir = script.parent().unwrap_or(Path::new(".")).to_path_buf();
            candidates.extend(python_candidates(&script, &working_dir));
        }
    }

    // Last, allow an executable installed on PATH by a custom deployment.
    if candidates.is_empty() && configured_path.components().count() == 1 {
        candidates.push(LaunchCandidate {
            program: configured_path.as_os_str().to_os_string(),
            args: Vec::new(),
            working_dir: app_dir,
        });
    }

    if candidates.is_empty() {
        return Err(format!(
            "worker executable or script '{}' was not found",
            config.executable
        ));
    }

    Ok(WorkerSpec {
        name: name.to_string(),
        candidates,
        restart_on_crash: config.restart_on_crash,
        max_restarts: config.max_restarts,
    })
}

fn binary_candidate(path: PathBuf) -> LaunchCandidate {
    LaunchCandidate {
        working_dir: path.parent().unwrap_or(Path::new(".")).to_path_buf(),
        program: path.into_os_string(),
        args: Vec::new(),
    }
}

fn executable_names(configured: &str) -> Vec<OsString> {
    let base = Path::new(configured)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(configured)
        .to_string();
    let with_exe = if base.to_ascii_lowercase().ends_with(".exe") {
        base.clone()
    } else {
        format!("{base}.exe")
    };
    if cfg!(windows) {
        vec![OsString::from(with_exe), OsString::from(base)]
    } else {
        vec![OsString::from(base), OsString::from(with_exe)]
    }
}

fn python_candidates(script: &Path, working_dir: &Path) -> Vec<LaunchCandidate> {
    let mut programs: Vec<(OsString, Vec<OsString>)> = Vec::new();
    if let Some(python) = std::env::var_os("PYTHON") {
        programs.push((python, Vec::new()));
    }
    #[cfg(windows)]
    {
        programs.push((OsString::from("python"), Vec::new()));
        programs.push((OsString::from("py"), vec![OsString::from("-3")]));
    }
    #[cfg(not(windows))]
    {
        programs.push((OsString::from("python3"), Vec::new()));
        programs.push((OsString::from("python"), Vec::new()));
    }

    programs
        .into_iter()
        .map(|(program, mut args)| {
            args.push(script.as_os_str().to_os_string());
            LaunchCandidate {
                program,
                args,
                working_dir: working_dir.to_path_buf(),
            }
        })
        .collect()
}

/// Builds a launch candidate from `LIVEPAGES_MAIL_WORKER_CMD` (a full command
/// line such as `python C:\...\mail_worker.py`). Returns `None` when unset.
fn mail_worker_command_override(data_dir: &Path) -> Option<LaunchCandidate> {
    let command = std::env::var("LIVEPAGES_MAIL_WORKER_CMD").ok()?;
    let mut parts = split_command_line(&command).into_iter();
    let program = parts.next()?;
    let args: Vec<OsString> = parts.collect();
    // Run from the script's directory when it can be derived, else the data dir.
    let working_dir = args
        .last()
        .map(PathBuf::from)
        .and_then(|path| path.parent().map(Path::to_path_buf))
        .filter(|dir| dir.is_dir())
        .unwrap_or_else(|| data_dir.to_path_buf());
    Some(LaunchCandidate {
        program,
        args,
        working_dir,
    })
}

/// Splits a command line into a program and its arguments, honouring the
/// double quotes used by Windows-style command lines.
fn split_command_line(command: &str) -> Vec<OsString> {
    let mut parts = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut has_content = false;
    for ch in command.chars() {
        match ch {
            '"' => {
                in_quotes = !in_quotes;
                has_content = true;
            }
            c if c.is_whitespace() && !in_quotes => {
                if has_content {
                    parts.push(OsString::from(std::mem::take(&mut current)));
                    has_content = false;
                }
            }
            c => {
                current.push(c);
                has_content = true;
            }
        }
    }
    if has_content {
        parts.push(OsString::from(current));
    }
    parts
}

fn set_status(
    statuses: &Arc<StdRwLock<HashMap<String, WorkerStatus>>>,
    name: &str,
    state: &str,
    pid: Option<u32>,
    restarts: u32,
    error: Option<String>,
) {
    statuses
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(
            name.to_string(),
            WorkerStatus {
                state: state.to_string(),
                pid,
                restarts,
                error,
            },
        );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn launches_worker_and_roundtrips_json_lines() {
        let temp_dir =
            std::env::temp_dir().join(format!("livepages-worker-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&temp_dir).unwrap();
        let script = temp_dir.join("email_worker.py");
        std::fs::write(
            &script,
            r#"import json, sys
for line in sys.stdin:
    request = json.loads(line)
    print(json.dumps({"id": request["id"], "success": True, "echo": request.get("params")}), flush=True)
"#,
        )
        .unwrap();

        let mut config = Config::default();
        config.workers.clear();
        config.workers.insert(
            "email".to_string(),
            WorkerConfig {
                enabled: true,
                executable: script.to_string_lossy().into_owned(),
                restart_on_crash: true,
                max_restarts: 1,
            },
        );

        let manager = WorkerManager::new(temp_dir.join("data"), broadcast::channel(16).0);
        manager.start_all(&config).await.unwrap();
        let response = manager
            .dispatch(
                "email",
                json!({"type": "echo", "params": {"marker": "ipc-ok"}}),
            )
            .await
            .unwrap();
        let response = tokio::time::timeout(Duration::from_secs(5), response)
            .await
            .expect("worker response timed out")
            .expect("worker response channel closed")
            .expect("worker failed");

        assert_eq!(response["success"], true);
        assert_eq!(response["echo"]["marker"], "ipc-ok");

        manager.shutdown_all().await;
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if manager
                    .status()
                    .iter()
                    .any(|status| status["name"] == "email" && status["state"] == "stopped")
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("worker did not stop");

        std::fs::remove_dir_all(temp_dir).unwrap();
    }

    #[tokio::test]
    async fn forwards_unsolicited_worker_events_without_breaking_requests() {
        let temp_dir =
            std::env::temp_dir().join(format!("livepages-worker-evt-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&temp_dir).unwrap();
        let script = temp_dir.join("mail_worker.py");
        // Emits an event line first (no `id`), then answers the request normally.
        std::fs::write(
            &script,
            r#"import json, sys
print(json.dumps({"event": "mail_changed", "data": {"account_id": 1, "kind": "new"}}), flush=True)
for line in sys.stdin:
    request = json.loads(line)
    print(json.dumps({"id": request["id"], "success": True}), flush=True)
"#,
        )
        .unwrap();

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

        let (events_tx, mut events_rx) = broadcast::channel(16);
        let manager = WorkerManager::new(temp_dir.join("data"), events_tx);
        manager.start_all(&config).await.unwrap();

        let event = tokio::time::timeout(Duration::from_secs(5), events_rx.recv())
            .await
            .expect("worker event timed out")
            .expect("event channel closed");
        assert_eq!(event["event"], "mail_changed");
        assert_eq!(event["data"]["kind"], "new");

        // The session must stay alive after an event line: requests still round-trip.
        let response = manager
            .dispatch("mail", json!({"type": "ping", "params": {}}))
            .await
            .unwrap();
        let response = tokio::time::timeout(Duration::from_secs(5), response)
            .await
            .expect("worker response timed out")
            .expect("response channel closed")
            .expect("worker failed");
        assert_eq!(response["success"], true);

        manager.shutdown_all().await;
        std::fs::remove_dir_all(temp_dir).unwrap();
    }

    #[tokio::test]
    async fn on_started_callback_fires_again_after_restart() {
        let temp_dir = std::env::temp_dir().join(format!(
            "livepages-worker-onstarted-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&temp_dir).unwrap();
        let script = temp_dir.join("mail_worker.py");
        std::fs::write(
            &script,
            r#"import json, sys
for line in sys.stdin:
    request = json.loads(line)
    print(json.dumps({"id": request["id"], "success": True}), flush=True)
"#,
        )
        .unwrap();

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

        let manager = WorkerManager::new(temp_dir.join("data"), broadcast::channel(16).0);
        let calls = Arc::new(StdRwLock::new(Vec::<String>::new()));
        let recorder = calls.clone();
        manager.set_on_started(Arc::new(move |name: &str| {
            recorder.write().unwrap().push(name.to_string());
        }));

        manager.start_all(&config).await.unwrap();
        wait_for_calls(&calls, 1).await;

        // Restarting the process through the supervisor fires the callback again.
        manager.restart_all().await.unwrap();
        wait_for_calls(&calls, 2).await;

        assert_eq!(
            calls.read().unwrap().clone(),
            vec!["mail".to_string(), "mail".to_string()]
        );

        manager.shutdown_all().await;
        std::fs::remove_dir_all(temp_dir).unwrap();
    }

    #[test]
    fn split_command_line_handles_quotes_and_spaces() {
        let parts = split_command_line(r#"python "C:\Program Files\mail_worker.py" --flag"#);
        let strings: Vec<String> = parts
            .iter()
            .map(|part| part.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            strings,
            vec![
                "python".to_string(),
                r"C:\Program Files\mail_worker.py".to_string(),
                "--flag".to_string(),
            ]
        );

        let parts = split_command_line("  python   C:\\x\\mail_worker.py  ");
        let strings: Vec<String> = parts
            .iter()
            .map(|part| part.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            strings,
            vec!["python".to_string(), r"C:\x\mail_worker.py".to_string()]
        );

        assert!(split_command_line("   ").is_empty());
    }

    async fn wait_for_calls(calls: &Arc<StdRwLock<Vec<String>>>, min: usize) {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if calls.read().unwrap().len() >= min {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("on_started callback did not fire in time");
    }
}
