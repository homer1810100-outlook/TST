// ws_client.rs — agent WS client → livepages server.
//
// Life cycle:
//   1. connect to wss://.../pf-ws
//   2. first launch  → agent_register (registration_key)
//      subsequent     → agent_auth (master_token)
//   3. ping every 30 sec
//   4. exponential reconnect 5s → 60s
//
// See ARCHITECTURE.md §4.2 and §8.

use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use std::collections::HashSet;

use anyhow::Result;
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;
use futures_util::{stream, SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::sync::mpsc;
use tokio_tungstenite::{connect_async, tungstenite::Message};
use tracing::{debug, info, trace, warn};

use crate::{fs_ops, mail_send, mail_server, thumbnails, AppState};

const AGENT_TYPE: &str = "livepages_desktop";
const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Heartbeat interval (ARCHITECTURE §8).
const PING_INTERVAL: Duration = Duration::from_secs(30);
/// Reconnect: initial and maximum delay.
const RECONNECT_MIN: u64 = 5;
const RECONNECT_MAX: u64 = 60;

/// Agent capabilities announced to the server on register/auth.
const CAPABILITIES: [&str; 4] = [
    "email_send",
    "file_manager",
    "attachment_cache",
    "mail_receive",
];

/// Outbound WS channel shared with the mail server module (ADR-08 §8).
pub type WsOutbound = Arc<tokio::sync::Mutex<mpsc::UnboundedReceiver<Value>>>;

/// Infinite loop: connect → work → reconnect with backoff.
pub async fn run(state: AppState, outbound: WsOutbound) {
    let mut backoff = RECONNECT_MIN;
    loop {
        match connect_and_run(&state, &outbound).await {
            // The connection was established and closed cleanly — reset backoff.
            Ok(()) => backoff = RECONNECT_MIN,
            Err(e) => warn!("WS error: {e}"),
        }
        state.ws_online.store(false, Ordering::SeqCst);

        // Manual restart (tray / button in the status window) — without waiting for backoff.
        if state.ws_restart.swap(false, Ordering::SeqCst) {
            info!("WS restart requested — reconnecting immediately");
            backoff = RECONNECT_MIN;
            continue;
        }

        warn!("Reconnecting in {backoff}s…");
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(backoff)) => {
                backoff = (backoff * 2).min(RECONNECT_MAX);
            }
            _ = state.ws_reconnect.notified() => {
                info!("WS reconnect signal — reconnecting now");
                state.ws_restart.store(false, Ordering::SeqCst);
                backoff = RECONNECT_MIN;
            }
        }
    }
}

/// A single server connection: handshake + read/ping loop.
/// Returns Ok(()) if the connection was established and closed cleanly.
async fn connect_and_run(state: &AppState, outbound: &WsOutbound) -> Result<()> {
    let (url, is_registered, first_msg) = build_handshake(state).await;

    debug!("Connecting to WS server: {url}");
    let (ws, _resp) = connect_async(url.as_str()).await?;
    state.ws_online.store(true, Ordering::SeqCst);

    let (mut write, mut read) = ws.split();
    write.send(Message::Text(first_msg.to_string())).await?;
    info!(
        "WS connected to {} (sent {})",
        url,
        if is_registered {
            "agent_auth"
        } else {
            "agent_register"
        }
    );

    let mut outbound = outbound.lock().await;

    // Messages queued while offline are flushed on connect; stale statuses are
    // dropped so the server does not receive outdated mailbox states in a burst.
    let mut dropped = 0usize;
    while let Ok(message) = outbound.try_recv() {
        if message.get("type").and_then(Value::as_str) == Some("mail_account_status") {
            dropped += 1;
        } else {
            write.send(Message::Text(message.to_string())).await?;
        }
    }
    if dropped > 0 {
        debug!("Dropped {dropped} stale mail_account_status message(s) queued while offline");
    }

    let (response_tx, mut response_rx) = mpsc::unbounded_channel::<String>();
    let mut ping = tokio::time::interval(PING_INTERVAL);
    ping.tick().await; // the first tick of the interval fires immediately — skip it

    loop {
        tokio::select! {
            Some(reply) = response_rx.recv() => {
                write.send(Message::Text(reply)).await?;
            }
            Some(message) = outbound.recv() => {
                write.send(Message::Text(message.to_string())).await?;
            }
            _ = ping.tick() => {
                let pong = json!({"type": "agent_ping", "timestamp": now_ts()});
                write.send(Message::Text(pong.to_string())).await?;
                trace!("WS heartbeat sent");
            }
            _ = state.ws_reconnect.notified() => {
                // Manual WS restart — break the current connection.
                info!("WS restart signal — closing connection");
                break;
            }
            incoming = read.next() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        for reply in handle_text(state, &text, response_tx.clone()).await {
                            write.send(Message::Text(reply)).await?;
                        }
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        write.send(Message::Pong(payload)).await?;
                    }
                    Some(Ok(Message::Close(_))) => {
                        info!("WS closed by server");
                        break;
                    }
                    Some(Err(e)) => return Err(e.into()),
                    None => {
                        info!("WS stream ended");
                        break;
                    }
                    _ => {}
                }
            }
        }
    }
    Ok(())
}

/// Builds the URL and the first message (register or auth) from the config.
async fn build_handshake(state: &AppState) -> (String, bool, Value) {
    let cfg = state.config.lock().await;
    let is_registered = cfg.is_registered();

    let base = json!({
        "machine_uuid": cfg.machine_uuid,
        "agent_type": AGENT_TYPE,
        "version": VERSION,
        "capabilities": CAPABILITIES,
        "local_ip": local_ip(),
        "http_port": cfg.http_port,
        // Local HTTP server token — the server hands it to the frontend so the browser
        // can reach the agent on this machine (see ARCHITECTURE §11).
        "local_api_token": cfg.local_api_token,
    });

    let msg = if is_registered {
        merge(
            base,
            json!({
                "type": "agent_auth",
                "master_token": cfg.master_token,
            }),
        )
    } else {
        merge(
            base,
            json!({
                "type": "agent_register",
                "registration_key": cfg.registration_key,
                "hostname": hostname(),
                "platform": std::env::consts::OS,
            }),
        )
    };

    (cfg.server_url.clone(), is_registered, msg)
}

/// Handles an incoming server message; long worker replies go through response_tx.
async fn handle_text(
    state: &AppState,
    text: &str,
    response_tx: mpsc::UnboundedSender<String>,
) -> Vec<String> {
    let v: Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(e) => {
            warn!("Bad JSON from server: {e}");
            return vec![];
        }
    };

    match v.get("type").and_then(Value::as_str).unwrap_or("") {
        "agent_register_success" => {
            let agent_id = str_field(&v, "agent_id");
            let master_token = str_field(&v, "master_token");
            {
                let mut cfg = state.config.lock().await;
                cfg.agent_id = agent_id.clone();
                cfg.master_token = master_token;
                cfg.registration_key.clear();
                let _ = cfg.save();
            }
            info!("Registered as {agent_id}");
            vec![]
        }
        "agent_auth_success" => {
            let agent_id = str_field(&v, "agent_id");
            {
                let mut cfg = state.config.lock().await;
                cfg.agent_id = agent_id.clone();
                let _ = cfg.save();
            }
            info!("Authenticated as {agent_id}");
            state.replies_wake.notify_one();
            tokio::spawn(mail_server::on_connected(state.clone()));
            vec![]
        }
        "mail_account_upsert_result" => {
            mail_server::on_upsert_result(state, &v).await;
            vec![]
        }
        "mail_account_remove_result" => {
            debug!("Server acknowledged mail_account_remove");
            vec![]
        }
        "mail_account_released" => {
            mail_server::on_released(state, &v).await;
            vec![]
        }
        "mail_reconcile" => {
            tokio::spawn(mail_server::on_reconcile(state.clone(), v.clone()));
            vec![]
        }
        "email_check_outbox" => {
            let state = state.clone();
            tokio::spawn(async move {
                drain_email_outbox(state, response_tx).await;
            });
            vec![]
        }
        "email_cancel" => {
            let Some(request_id) = request_id(&v) else {
                warn!("email_cancel without request_id");
                return vec![];
            };
            let cancelled = match state.db.cancel_request(&request_id).await {
                Ok(cancelled) => cancelled,
                Err(error) => {
                    warn!("Could not cancel email request {request_id}: {error}");
                    false
                }
            };
            vec![json!({
                "type": "email_cancel_result",
                "request_id": request_id,
                "cancelled": cancelled,
            })
            .to_string()]
        }
        "agent_pong" => vec![],
        "disconnect" => {
            warn!("Server requested disconnect: {}", str_field(&v, "reason"));
            vec![]
        }
        other => {
            let Some(request_id) = request_id(&v) else {
                warn!("Unknown message type without request_id: {other}");
                return vec![];
            };

            // FS tree and operations are handled directly in Rust (no Python worker);
            // the reply is built asynchronously and sent via response_tx.
            if other == "file_operation" {
                let state = state.clone();
                let message = v.clone();
                tokio::spawn(async move {
                    let reply = handle_file_operation(
                        &state,
                        &request_id,
                        &message,
                        response_tx.clone(),
                    )
                    .await;
                    if response_tx.send(reply).is_err() {
                        debug!("WS response channel closed before file_operation reply");
                    }
                });
                return vec![];
            }

            if other == "email_send" {
                let params = worker_params(&v);
                // Keep the server `ref` for sent_ref_add and swap the server SMTP
                // credentials for the local mailbox ones (ADR-08, task P2f).
                let ref_value = v.get("ref").cloned();
                let params = mail_send::prepare_outgoing(
                    &state.workers,
                    &state.mail_store,
                    params,
                    ref_value.as_ref(),
                )
                .await;
                let enqueued = match state.db.enqueue_email(&request_id, params).await {
                    Ok(enqueued) => enqueued,
                    Err(error) => {
                        return vec![agent_error_response(&request_id, error.to_string())];
                    }
                };
                if enqueued.cancelled {
                    return vec![json!({
                        "type": "email_cancel_result",
                        "request_id": request_id,
                        "cancelled": true,
                    })
                    .to_string()];
                }
                if let Some(result) = enqueued.cached_result {
                    return vec![worker_agent_response(&request_id, result)];
                }

                let state = state.clone();
                tokio::spawn(async move {
                    drain_email_outbox(state, response_tx).await;
                });
                return vec![];
            }

            let worker_name = {
                let cfg = state.config.lock().await;
                cfg.route_command(other).map(str::to_owned)
            };
            let Some(worker_name) = worker_name else {
                return vec![agent_error_response(
                    &request_id,
                    format!("No worker route configured for command '{other}'"),
                )];
            };

            let command = json!({
                "type": other,
                "params": worker_params(&v),
            });
            let receiver = match state.workers.dispatch(&worker_name, command).await {
                Ok(receiver) => receiver,
                Err(error) => {
                    return vec![agent_error_response(&request_id, error.to_string())];
                }
            };

            tokio::spawn(async move {
                let result = match receiver.await {
                    Ok(Ok(response)) => worker_agent_response(&request_id, response),
                    Ok(Err(error)) => agent_error_response(&request_id, error),
                    Err(_) => agent_error_response(
                        &request_id,
                        format!("Worker '{worker_name}' closed the response channel"),
                    ),
                };
                if response_tx.send(result).is_err() {
                    debug!("WS response channel closed before worker reply");
                }
            });
            vec![]
        }
    }
}

/// Handles a `file_operation` command directly in Rust (ARCHITECTURE §6).
///
/// Tree and pure-FS operations run in Rust. Download bytes are streamed to the
/// server's private transfer endpoint; file content never travels over WS.
async fn handle_file_operation(
    state: &AppState,
    request_id: &str,
    message: &Value,
    response_tx: mpsc::UnboundedSender<String>,
) -> String {
    let Some(operation) = message.get("operation").and_then(Value::as_str) else {
        return agent_error_response(request_id, "Missing 'operation' field".to_string());
    };

    let params = file_operation_params(message);
    if operation == "download_file" {
        return match upload_agent_file(state, &params, response_tx).await {
            Ok(data) => file_operation_response(request_id, data),
            Err(error) => {
                let transfer_id = params.get("transfer_id").cloned().unwrap_or(Value::Null);
                json!({
                    "type": "agent_response",
                    "request_id": request_id,
                    "success": false,
                    "error": error.to_string(),
                    "transfer_id": transfer_id,
                })
                .to_string()
            }
        };
    }

    if BYTES_VIA_LOCAL_HTTP.contains(&operation) {
        return agent_error_response(
            request_id,
            format!(
                "Operation '{operation}' is served by the local HTTP API (127.0.0.1:{})",
                state.http_port
            ),
        );
    }

    match run_file_operation(state, operation, &params).await {
        Ok(data) => file_operation_response(request_id, data),
        Err(error) => agent_error_response(request_id, error.to_string()),
    }
}

/// Operations that move whole files — these are served by the local HTTP API (§6),
/// never by the WS relay.
const BYTES_VIA_LOCAL_HTTP: [&str; 4] = [
    "upload_file",
    "stream_file_chunks",
    "upload_file_init",
    "upload_file_chunk",
];

/// Streams an agent file to the authenticated, one-time HTTPS transfer endpoint.
async fn upload_agent_file(
    state: &AppState,
    params: &Value,
    response_tx: mpsc::UnboundedSender<String>,
) -> anyhow::Result<Value> {
    use tokio::io::AsyncReadExt;

    let path = params
        .get("path")
        .and_then(Value::as_str)
        .filter(|path| !path.is_empty())
        .ok_or_else(|| anyhow::anyhow!("Missing parameter 'path'"))?;
    let transfer_id = params
        .get("transfer_id")
        .and_then(Value::as_str)
        .filter(|value| is_transfer_id(value))
        .ok_or_else(|| anyhow::anyhow!("Invalid transfer_id"))?;
    let upload_url = params
        .get("upload_url")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| anyhow::anyhow!("Missing parameter 'upload_url'"))?;
    let upload_token = params
        .get("upload_token")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| anyhow::anyhow!("Missing parameter 'upload_token'"))?;

    let expected_prefix = {
        let config = state.config.lock().await;
        let (scheme, rest) = if let Some(rest) = config.server_url.strip_prefix("wss://") {
            ("https", rest)
        } else if let Some(rest) = config.server_url.strip_prefix("ws://") {
            ("http", rest)
        } else {
            anyhow::bail!("Unsupported server URL scheme");
        };
        let authority = rest.split('/').next().unwrap_or_default();
        format!("{scheme}://{authority}/AgentFileTransfer/upload/{transfer_id}")
    };
    if upload_url != expected_prefix {
        anyhow::bail!("Transfer upload URL does not match the configured server");
    }

    let file_path = std::path::PathBuf::from(path);
    let mut file = tokio::fs::File::open(&file_path).await?;
    let metadata = file.metadata().await?;
    if !metadata.is_file() {
        anyhow::bail!("Not a regular file");
    }
    let total = metadata.len();
    const CHUNK_SIZE: usize = 512 * 1024;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(3600))
        .build()?;
    let mut offset = 0u64;
    loop {
        let mut chunk = vec![0; CHUNK_SIZE.min((total - offset) as usize)];
        let count = file.read(&mut chunk).await?;
        if count == 0 && offset < total {
            anyhow::bail!("File changed while it was being transferred");
        }
        chunk.truncate(count);
        let final_chunk = offset + count as u64 == total;
        if final_chunk && file.metadata().await?.len() != total {
            anyhow::bail!("File changed while it was being transferred");
        }

        let response = client
            .put(upload_url)
            .header("X-Agent-Transfer-Token", upload_token)
            .header("X-Transfer-Offset", offset)
            .header("X-Transfer-Total", total)
            .header("X-Transfer-Final", if final_chunk { "1" } else { "0" })
            .body(chunk)
            .send()
            .await?;
        if !response.status().is_success() {
            let status = response.status();
            let body = response.text().await.unwrap_or_default();
            anyhow::bail!(
                "Transfer server returned {status}: {}",
                body.chars().take(300).collect::<String>()
            );
        }

        offset += count as u64;
        let _ = response_tx.send(
            json!({
                "type": "agent_transfer_progress",
                "transfer_id": transfer_id,
                "bytes": offset,
                "total": total,
            })
            .to_string(),
        );
        if final_chunk {
            break;
        }
    }

    Ok(json!({
        "transfer_id": transfer_id,
        "bytes": total,
        "filename": file_path.file_name().map(|name| name.to_string_lossy().to_string()),
    }))
}

fn is_transfer_id(value: &str) -> bool {
    value.len() == 36 && value.starts_with("aft_") &&
        value[4..].bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// Runs one `file_operation`; FS calls go to `fs_ops`, thumbnails to `thumbnails`.
async fn run_file_operation(
    state: &AppState,
    operation: &str,
    params: &Value,
) -> anyhow::Result<Value> {
    match operation {
        "get_thumbnail" => render_thumbnail(state, params).await,
        "get_directory_previews" => render_directory_previews(state, params).await,
        _ => {
            let operation = operation.to_string();
            let params = params.clone();
            tokio::task::spawn_blocking(move || fs_ops::handle(&operation, &params))
                .await
                .map_err(|e| anyhow::anyhow!("File operation task failed: {e}"))?
        }
    }
}

/// Renders a single thumbnail as base64 JPEG/SVG (used by image list previews).
async fn render_thumbnail(state: &AppState, params: &Value) -> anyhow::Result<Value> {
    let path = thumbnail_path(params)?;
    let size = thumbnail_size(params);
    let thumb = thumbnails::render(state, path, size).await?;
    Ok(json!({
        "path": path,
        "content_type": thumb.content_type,
        "preview_b64": BASE64.encode(&thumb.bytes),
    }))
}

/// Renders thumbnails for every supported file in a directory (grid previews).
async fn render_directory_previews(state: &AppState, params: &Value) -> anyhow::Result<Value> {
    let path = thumbnail_path(params)?;
    let size = thumbnail_size(params);
    let requested_paths = params.get("paths").and_then(Value::as_array).map(|paths| {
        paths.iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect::<HashSet<_>>()
    });

    let listing = blocking_list_dir(path.to_string()).await?;
    let entries = listing
        .get("entries")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut file_paths = Vec::new();
    for entry in entries {
        if entry.get("is_dir").and_then(Value::as_bool).unwrap_or(false) {
            continue;
        }
        let Some(file_path) = entry.get("path").and_then(Value::as_str) else {
            continue;
        };
        if requested_paths
            .as_ref()
            .is_some_and(|paths| !paths.contains(file_path))
        {
            continue;
        }
        if !fs_ops::can_thumbnail(Path::new(file_path)) {
            continue;
        }
        file_paths.push(file_path.to_owned());
    }

    let requested_count = file_paths.len();
    let started = Instant::now();
    let items = stream::iter(file_paths)
        .map(|file_path| async move {
            match thumbnails::render(state, &file_path, size).await {
                Ok(thumb) => Some(json!({
                    "path": file_path,
                    "content_type": thumb.content_type,
                    "preview_b64": BASE64.encode(&thumb.bytes),
                })),
                Err(_) => None,
            }
        })
        .buffer_unordered(4)
        .filter_map(async move |item| item)
        .collect::<Vec<_>>()
        .await;
    debug!(
        requested_count,
        rendered_count = items.len(),
        elapsed_ms = started.elapsed().as_millis(),
        "Rendered agent directory preview batch"
    );

    Ok(json!({"path": path, "size": size, "items": items}))
}

/// Lists a directory on the blocking thread pool.
async fn blocking_list_dir(path: String) -> anyhow::Result<Value> {
    tokio::task::spawn_blocking(move || fs_ops::list_dir(&path))
        .await
        .map_err(|e| anyhow::anyhow!("Directory listing task failed: {e}"))?
}

/// Extracts the required `path` parameter for thumbnail operations.
fn thumbnail_path(params: &Value) -> anyhow::Result<&str> {
    params
        .get("path")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow::anyhow!("Missing parameter 'path'"))
}

/// Thumbnail size from `max_size`/`size` (clamped), defaulting to `DEFAULT_SIZE`.
fn thumbnail_size(params: &Value) -> u32 {
    let size = params
        .get("max_size")
        .or_else(|| params.get("size"))
        .and_then(Value::as_u64)
        .map(|s| s as u32);
    thumbnails::clamp_size(size)
}

/// Extracts `file_operation` params: nested `params`/`payload`, or the flat message
/// body without the envelope keys.
fn file_operation_params(message: &Value) -> Value {
    if let Some(params) = message.get("params").or_else(|| message.get("payload")) {
        return params.clone();
    }
    let mut params = message.as_object().cloned().unwrap_or_default();
    for key in ["type", "request_id", "agent_id", "operation"] {
        params.remove(key);
    }
    Value::Object(params)
}

/// Builds a successful `agent_response` with the payload nested under `data`
/// (the frontend reads `data.data`, e.g. `preview_b64`).
fn file_operation_response(request_id: &str, data: Value) -> String {
    json!({
        "type": "agent_response",
        "request_id": request_id,
        "success": true,
        "data": data,
    })
    .to_string()
}

/// Sends queued emails serially and persists each result before replying to the server.
pub(crate) async fn drain_email_outbox(
    state: AppState,
    response_tx: mpsc::UnboundedSender<String>,
) {
    let db = state.db.clone();
    let _processing = db.outbox_processing.lock().await;

    // Retry any sent_ref_add reports that failed earlier (ADR-08, task P2f).
    mail_send::retry_pending_sent_refs(&state.workers, &state.db).await;

    loop {
        // Read throttling params from the head of the queue before claiming the record,
        // so the email does not stay in the 'sending' status while waiting.
        let params = match db.peek_next_queued().await {
            Ok(Some(params)) => params,
            Ok(None) => return,
            Err(error) => {
                warn!("Could not peek email outbox: {error}");
                return;
            }
        };
        let throttle = Throttle::from_params(&params);

        if let Some(account_id) = params.get("account_id").and_then(Value::as_i64) {
            // Pause between sends: interval with random ±jitter spread.
            // The reference point is the persistent time of the last send, so
            // throttling is honored across separate drain passes as well.
            if throttle.interval_sec > 0 {
                if let Ok(Some(last)) = db.last_send_attempt(account_id).await {
                    let elapsed = (now_ts() as i64 - last).max(0) as u64;
                    let delay = throttle.pause().as_secs();
                    if delay > elapsed {
                        tokio::time::sleep(Duration::from_secs(delay - elapsed)).await;
                    }
                }
            }

            // Hourly send ceiling: wait for the window to free up, emails stay in the queue.
            wait_for_send_slot(&db, account_id, throttle.max_per_hour).await;
        }

        let claimed = match db.claim_next_email().await {
            Ok(Some(claimed)) => claimed,
            Ok(None) => return,
            Err(error) => {
                warn!("Could not claim an email from outbox: {error}");
                return;
            }
        };

        let request_id = claimed.item.request_id.clone();
        let worker_name = {
            let config = state.config.lock().await;
            config.route_command("email_send").map(str::to_owned)
        };
        // Swap the server SMTP credentials for the local mailbox ones; the server
        // `ref` stays in claimed.params and never reaches the worker (task P2f).
        let send_params =
            mail_send::worker_params_for_send(&state.workers, &state.mail_store, &claimed.params)
                .await;
        let result = if let Some(worker_name) = worker_name {
            let command = json!({
                "type": "email_send",
                "params": send_params,
            });
            match state.workers.dispatch(&worker_name, command).await {
                Ok(receiver) => match receiver.await {
                    Ok(Ok(response)) => response,
                    Ok(Err(error)) => json!({"success": false, "error": error}),
                    Err(_) => json!({
                        "success": false,
                        "error": format!("Worker '{worker_name}' closed the response channel"),
                    }),
                },
                Err(error) => json!({"success": false, "error": error.to_string()}),
            }
        } else {
            json!({
                "success": false,
                "error": "No worker route configured for command 'email_send'",
            })
        };

        let mut result = normalize_worker_result(result);
        // The raw message (up to tens of MB with attachments) may come back for
        // the Sent copy (task P2i): keep it out of agent.db and the WS reply.
        let raw_b64 = result
            .get("raw_b64")
            .and_then(Value::as_str)
            .map(str::to_owned);
        if raw_b64.is_some() {
            if let Some(object) = result.as_object_mut() {
                object.remove("raw_b64");
            }
        }

        let succeeded = result.get("success").and_then(Value::as_bool) == Some(true);
        let persist_result = if succeeded {
            db.mark_email_sent(claimed.item.id, &result).await
        } else {
            let error = result
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("email worker reported failure");
            let partial_delivery = result
                .get("partial_delivery")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            db.mark_email_failed(claimed.item.id, error, partial_delivery, &result)
                .await
        };
        if let Err(error) = persist_result {
            warn!(
                "Could not persist email outbox result for item {}: {error}",
                claimed.item.id
            );
        }

        // Report the delivery for the server reply detector (task P2f).
        if succeeded {
            let message_id = result
                .get("message_id")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if !message_id.is_empty() {
                mail_send::record_sent_ref(
                    &state.workers,
                    &state.db,
                    &request_id,
                    &claimed.params,
                    message_id,
                )
                .await;
            }
        }

        // Tray notification about the email send result.
        notify_send_result(&state, &claimed.params, &result, succeeded);

        // A locally composed message (task P2h) has no server counterpart: its
        // outcome is reported to the UI and, on success, the source draft is removed.
        if request_id.starts_with(mail_send::LOCAL_REQUEST_PREFIX) {
            let mut data = json!({
                "request_id": request_id.clone(),
                "status": if succeeded { "sent" } else { "failed" },
            });
            if !succeeded {
                let error = result
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("email worker reported failure");
                data["error"] = json!(error);
            }
            let _ = state
                .worker_events
                .send(json!({ "event": "send_status", "data": data }));

            if succeeded {
                if let Some(draft_id) = claimed.params.get("draft_id").and_then(Value::as_i64) {
                    if let Some(account_id) = mail_send::outbox_account_id(&claimed.params) {
                        mail_send::delete_draft(&state.workers, account_id, draft_id).await;
                    }
                }
            }
        }

        if response_tx
            .send(worker_agent_response(&request_id, result).to_string())
            .is_err()
        {
            debug!("WS response channel closed before email outbox reply");
        }

        // Store a copy of the sent message in the mailbox Sent folder (task P2i).
        // Independent of sent_ref_add: a failure never changes the send status.
        if succeeded {
            if let (Some(raw_b64), Some(local_id)) = (
                raw_b64.as_deref(),
                claimed.params.get("_local_account_id").and_then(Value::as_i64),
            ) {
                mail_send::append_sent(&state.workers, local_id, raw_b64).await;
            }
        }
    }
}

/// Shows a notification about the email send result in the agent's notification
/// window (ADR-09 §9 T2), colour-coded by success/failure.
fn notify_send_result(state: &AppState, params: &Value, result: &Value, succeeded: bool) {
    let (title, body) = send_result_notification(params, result, succeeded);
    state.notify_result(title, body, succeeded);
}

/// Builds the (title, body) of the notification about the email send result.
///
/// The first recipient from `params.to` and the email subject are taken from the command itself,
/// so the notification does not depend on the worker response format.
fn send_result_notification(params: &Value, result: &Value, succeeded: bool) -> (String, String) {
    let subject = params
        .get("subject")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("(no subject)");

    let to = params
        .get("to")
        .and_then(Value::as_array)
        .and_then(|list| list.first())
        .and_then(|first| {
            first
                .get("email")
                .and_then(Value::as_str)
                .or_else(|| first.as_str())
        })
        .unwrap_or("");

    if succeeded {
        let body = if to.is_empty() {
            subject.to_string()
        } else {
            format!("{to} — {subject}")
        };
        ("Email sent".to_string(), body)
    } else {
        let error = result
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("unknown error");
        (
            "Email send failed".to_string(),
            format!("{subject}: {error}"),
        )
    }
}

/// Anti-spam throttling params arriving to the agent in the params of the email_send command.
#[derive(Debug, Clone, Copy)]
struct Throttle {
    /// Base pause between sends, sec (0 = disabled).
    interval_sec: u64,
    /// Random pause spread, ±% (0..100).
    jitter_pct: u64,
    /// Hourly send ceiling (0 = no limit).
    max_per_hour: u64,
}

impl Throttle {
    fn from_params(params: &Value) -> Self {
        let num = |key: &str| params.get(key).and_then(Value::as_u64).unwrap_or(0);
        Self {
            interval_sec: num("send_interval_sec").min(3600),
            jitter_pct: num("send_interval_jitter_pct").min(100),
            max_per_hour: num("send_max_per_hour").min(1000),
        }
    }

    /// Pause before the next send: interval ± jitter%.
    fn pause(&self) -> Duration {
        if self.interval_sec == 0 {
            return Duration::ZERO;
        }
        let base = self.interval_sec as f64;
        let spread = base * (self.jitter_pct as f64 / 100.0);
        Duration::from_secs_f64((base + spread * jitter_factor()).max(0.0))
    }
}

/// Pseudo-random multiplier in the range [-1.0, 1.0] without external crates.
fn jitter_factor() -> f64 {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    // xorshift32 for better mixing of nanoseconds.
    let mut x = nanos | 1;
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    (x as f64 / u32::MAX as f64) * 2.0 - 1.0
}

/// Waits until a send slot frees up in the account's hourly window.
/// With `max_per_hour = 0` the limit is disabled and the function returns immediately.
async fn wait_for_send_slot(db: &crate::database::Database, account_id: i64, max_per_hour: u64) {
    if max_per_hour == 0 {
        return;
    }
    loop {
        let now = now_ts() as i64;
        let (count, oldest) = match db.sent_window_stats(account_id, now - 3600).await {
            Ok(stats) => stats,
            Err(error) => {
                warn!("Could not read hourly send stats: {error}");
                return;
            }
        };
        if (count as u64) < max_per_hour {
            return;
        }
        // Wait until the oldest send leaves the hourly window.
        let wait = match oldest {
            Some(ts) => ((ts + 3600) - now).clamp(1, 3600) as u64,
            None => 1,
        };
        info!(
            "Throttle: hourly limit reached for account {account_id} ({count}/{max_per_hour}); waiting {wait}s"
        );
        tokio::time::sleep(Duration::from_secs(wait)).await;
    }
}

fn normalize_worker_result(mut result: Value) -> Value {
    let Some(object) = result.as_object_mut() else {
        return json!({
            "success": false,
            "error": "email worker returned a non-object response",
        });
    };
    if object.get("success").and_then(Value::as_bool).is_none() {
        return json!({
            "success": false,
            "error": "email worker returned an invalid response",
        });
    }
    object.remove("id");
    result
}

fn request_id(message: &Value) -> Option<String> {
    message
        .get("request_id")
        .and_then(|value| {
            value
                .as_str()
                .map(str::to_owned)
                .or_else(|| value.as_i64().map(|id| id.to_string()))
        })
        .filter(|id| !id.is_empty())
}

fn worker_params(message: &Value) -> Value {
    if let Some(params) = message.get("params").or_else(|| message.get("payload")) {
        return params.clone();
    }
    let mut params = message.as_object().cloned().unwrap_or_default();
    for key in ["type", "request_id", "agent_id"] {
        params.remove(key);
    }
    Value::Object(params)
}

fn agent_error_response(request_id: &str, error: String) -> String {
    json!({
        "type": "agent_response",
        "request_id": request_id,
        "success": false,
        "error": error,
    })
    .to_string()
}

fn worker_agent_response(request_id: &str, worker_response: Value) -> String {
    let mut response = json!({
        "type": "agent_response",
        "request_id": request_id,
        "success": false,
        "error": "invalid worker response",
    });
    let Some(object) = worker_response.as_object() else {
        return response.to_string();
    };
    let Some(success) = object.get("success").and_then(Value::as_bool) else {
        return response.to_string();
    };

    response["success"] = Value::Bool(success);
    response.as_object_mut().unwrap().remove("error");
    for (key, value) in object {
        if key != "id" && key != "success" {
            response[key] = value.clone();
        }
    }
    if !success && response.get("error").is_none() {
        response["error"] = Value::String("worker reported failure without an error".to_string());
    }
    response.to_string()
}

// ── Utilities ──────────────────────────────────────────────────────────────────

fn now_ts() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn str_field(v: &Value, key: &str) -> String {
    v.get(key).and_then(Value::as_str).unwrap_or("").to_string()
}

/// Shallowly merges two JSON objects (values of the second overwrite the first).
fn merge(mut a: Value, b: Value) -> Value {
    if let (Some(a_obj), Some(b_obj)) = (a.as_object_mut(), b.as_object()) {
        for (k, val) in b_obj {
            a_obj.insert(k.clone(), val.clone());
        }
    }
    a
}

fn hostname() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "unknown".to_string())
}

/// Local machine IP (without external crates): UDP socket to an external address.
fn local_ip() -> String {
    use std::net::UdpSocket;
    UdpSocket::bind("0.0.0.0:0")
        .and_then(|s| {
            s.connect("8.8.8.8:80")?;
            s.local_addr()
        })
        .map(|addr| addr.ip().to_string())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worker_response_uses_server_request_id_and_preserves_partial_delivery() {
        let result = worker_agent_response(
            "server-req-1",
            json!({
                "id": "worker-local-id",
                "success": false,
                "partial_delivery": true,
                "message_id": "<partial@example.test>",
                "error": "one recipient was rejected",
            }),
        );
        let response: Value = serde_json::from_str(&result).unwrap();

        assert_eq!(response["type"], "agent_response");
        assert_eq!(response["request_id"], "server-req-1");
        assert_eq!(response["success"], false);
        assert_eq!(response["partial_delivery"], true);
        assert!(response.get("id").is_none());
    }

    #[test]
    fn worker_params_strips_server_envelope_when_no_params_object_exists() {
        let params = worker_params(&json!({
            "type": "email_send",
            "request_id": "req-2",
            "agent_id": "agent-1",
            "smtp_host": "smtp.example.test",
        }));

        assert_eq!(params, json!({"smtp_host": "smtp.example.test"}));
        assert_eq!(
            request_id(&json!({"request_id": 123})).as_deref(),
            Some("123")
        );
    }

    #[test]
    fn throttle_defaults_to_disabled_when_params_missing() {
        let throttle = Throttle::from_params(&json!({}));
        assert_eq!(throttle.interval_sec, 0);
        assert_eq!(throttle.jitter_pct, 0);
        assert_eq!(throttle.max_per_hour, 0);
        // Without an interval the pause is zero — throttling is disabled.
        assert_eq!(throttle.pause(), Duration::ZERO);
    }

    #[test]
    fn throttle_clamps_params_to_safe_bounds() {
        let throttle = Throttle::from_params(&json!({
            "send_interval_sec": 99_999,
            "send_interval_jitter_pct": 500,
            "send_max_per_hour": 99_999,
        }));
        assert_eq!(throttle.interval_sec, 3600);
        assert_eq!(throttle.jitter_pct, 100);
        assert_eq!(throttle.max_per_hour, 1000);
    }

    #[test]
    fn throttle_pause_stays_within_jitter_bounds() {
        // Without spread the pause is exactly equal to the base interval.
        let fixed = Throttle::from_params(&json!({"send_interval_sec": 100}));
        assert_eq!(fixed.pause(), Duration::from_secs(100));

        // With a ±50% spread the pause fits in the [50, 150] sec range.
        let jittered = Throttle::from_params(&json!({
            "send_interval_sec": 100,
            "send_interval_jitter_pct": 50,
        }));
        for _ in 0..100 {
            let secs = jittered.pause().as_secs_f64();
            assert!((50.0..=150.0).contains(&secs), "pause out of bounds: {secs}");
        }
    }

    #[test]
    fn send_notification_formats_success_with_recipient() {
        let (title, body) = send_result_notification(
            &json!({"subject": "Invoice", "to": [{"email": "bob@example.test"}]}),
            &json!({"success": true}),
            true,
        );
        assert_eq!(title, "Email sent");
        assert_eq!(body, "bob@example.test — Invoice");
    }

    #[test]
    fn send_notification_formats_failure_with_error() {
        let (title, body) = send_result_notification(
            &json!({"subject": "Invoice", "to": ["bob@example.test"]}),
            &json!({"error": "SMTP timeout"}),
            false,
        );
        assert_eq!(title, "Email send failed");
        assert_eq!(body, "Invoice: SMTP timeout");
    }

    #[test]
    fn send_notification_handles_missing_recipient() {
        let (title, body) =
            send_result_notification(&json!({"subject": "Hello"}), &json!({}), true);
        assert_eq!(title, "Email sent");
        assert_eq!(body, "Hello");
    }

    #[test]
    fn file_operation_params_reads_nested_and_flat_bodies() {
        // Nested form (canonical for file_operation).
        let nested = file_operation_params(&json!({
            "type": "file_operation",
            "operation": "get_directory",
            "params": {"path": "C:\\Users"},
        }));
        assert_eq!(nested, json!({"path": "C:\\Users"}));

        // Flat form: the envelope keys (including `operation`) are stripped.
        let flat = file_operation_params(&json!({
            "type": "file_operation",
            "operation": "create_folder",
            "agent_id": "agent-1",
            "path": "C:\\New",
        }));
        assert_eq!(flat, json!({"path": "C:\\New"}));
    }

    #[test]
    fn file_operation_response_nests_payload_under_data() {
        let reply = file_operation_response("req-fs-1", json!({"preview_b64": "AAAA"}));
        let parsed: Value = serde_json::from_str(&reply).unwrap();
        assert_eq!(parsed["type"], "agent_response");
        assert_eq!(parsed["request_id"], "req-fs-1");
        assert_eq!(parsed["success"], true);
        assert_eq!(parsed["data"]["preview_b64"], "AAAA");
    }

    #[test]
    fn thumbnail_size_prefers_max_size_and_clamps() {
        assert_eq!(thumbnail_size(&json!({"max_size": 150})), 150);
        assert_eq!(thumbnail_size(&json!({"size": 200})), 200);
        assert_eq!(thumbnail_size(&json!({})), thumbnails::DEFAULT_SIZE);
        // Out-of-range values are clamped by clamp_size.
        assert_eq!(thumbnail_size(&json!({"max_size": 99999})), 2048);
    }

    use std::path::PathBuf;
    use std::sync::atomic::AtomicBool;
    use tokio::sync::{broadcast, Mutex, Notify};

    use crate::config::{Config, WorkerConfig};
    use crate::database::Database;
    use crate::mail_store::MailStore;
    use crate::worker_manager::WorkerManager;

    /// Fake email/mail worker: logs every request and answers `email_send`,
    /// `account_get_connection` and `delete_draft`.
    const DRAIN_WORKER: &str = r#"import json, sys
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
    if method == "email_send":
        if scenario.get("fail_send"):
            print(json.dumps({"id": req.get("id"), "success": False, "error": "boom"}), flush=True)
            continue
        resp = {"message_id": "<sent@example.test>"}
        if scenario.get("raw_b64"):
            resp["raw_b64"] = scenario["raw_b64"]
    elif method == "account_get_connection":
        resp = {"email": "user@example.test", "display_name": "User",
                "smtp_host": "local.smtp.test", "smtp_port": 465,
                "smtp_encryption": "ssl", "username": "local-user"}
    elif method == "append_sent":
        if scenario.get("fail_append_sent"):
            print(json.dumps({"id": req.get("id"), "success": False, "error": "boom"}), flush=True)
            continue
        resp = {"stored": True}
    else:
        resp = {}
    print(json.dumps({"id": req.get("id"), "success": True, **resp}), flush=True)
"#;

    struct DrainHarness {
        dir: PathBuf,
        log: PathBuf,
        state: AppState,
        events: broadcast::Receiver<Value>,
    }

    impl DrainHarness {
        async fn new(scenario: Value) -> DrainHarness {
            let dir =
                std::env::temp_dir().join(format!("livepages-drain-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            let log = dir.join("requests.log");
            let scenario_path = dir.join("scenario.json");
            std::fs::write(&scenario_path, scenario.to_string()).unwrap();
            let script = dir.join("email_worker.py");
            let source = DRAIN_WORKER
                .replace("__LOG_PATH__", &format!("{:?}", log.to_string_lossy()))
                .replace(
                    "__SCENARIO_PATH__",
                    &format!("{:?}", scenario_path.to_string_lossy()),
                );
            std::fs::write(&script, source).unwrap();

            let mut config = Config::default();
            config.workers.clear();
            for name in ["email", "mail"] {
                config.workers.insert(
                    name.to_string(),
                    WorkerConfig {
                        enabled: true,
                        executable: script.to_string_lossy().into_owned(),
                        restart_on_crash: true,
                        max_restarts: 1,
                    },
                );
            }

            let (events_tx, events_rx) = broadcast::channel(64);
            let workers = Arc::new(WorkerManager::new(dir.join("data"), events_tx.clone()));
            workers.start_all(&config).await.unwrap();

            let (notify_tx, _notify_rx) = mpsc::unbounded_channel();
            let (hotkey_tx, _hotkey_rx) = mpsc::unbounded_channel();
            let (outbound_tx, _outbound_rx) = mpsc::unbounded_channel();
            let (restart_tx, _restart_rx) = mpsc::unbounded_channel();
            let db = Database::open(&dir.join("db")).await.unwrap();

            let state = AppState {
                config: Arc::new(Mutex::new(config)),
                db: Arc::new(db),
                workers: workers.clone(),
                ws_online: Arc::new(AtomicBool::new(false)),
                ws_reconnect: Arc::new(Notify::new()),
                ws_restart: Arc::new(AtomicBool::new(false)),
                http_port: 0,
                local_api_token: Arc::new(String::new()),
                data_dir: dir.clone(),
                mail_store: Arc::new(MailStore::file_only(dir.join("secrets"))),
                log_dir: dir.clone(),
                notify_tx,
                worker_events: events_tx,
                ws_outbound: outbound_tx,
                pending_upserts: Arc::new(crate::mail_server::PendingUpserts::default()),
                mail_sync_guard: Arc::new(tokio::sync::Semaphore::new(1)),
                replies_wake: Arc::new(Notify::new()),
                general: Arc::new(std::sync::RwLock::new(crate::config::GeneralConfig::default())),
                hotkey_tx,
                restart_tx,
                vf_media: Arc::new(tokio::sync::Mutex::new(crate::routes::videoflow::MediaRefs::default())),
            };

            DrainHarness {
                dir,
                log,
                state,
                events: events_rx,
            }
        }

        fn requests(&self) -> Vec<Value> {
            std::fs::read_to_string(&self.log)
                .unwrap_or_default()
                .lines()
                .filter_map(|line| serde_json::from_str(line).ok())
                .collect()
        }

        fn send_statuses(&mut self) -> Vec<Value> {
            let mut out = Vec::new();
            while let Ok(value) = self.events.try_recv() {
                if value["event"] == "send_status" {
                    out.push(value["data"].clone());
                }
            }
            out
        }

        async fn cleanup(self) {
            self.state.workers.shutdown_all().await;
            std::fs::remove_dir_all(&self.dir).ok();
        }
    }

    fn local_message() -> Value {
        json!({
            "_local_account_id": 5,
            "from_email": "user@example.test",
            "to": [{"email": "to@example.test"}],
            "subject": "Hello",
            "body_html": "<p>Hi</p>",
            "draft_id": 33,
        })
    }

    #[tokio::test]
    async fn drain_reports_local_send_status_and_removes_the_draft() {
        let mut harness = DrainHarness::new(json!({})).await;
        harness.state.mail_store.set_password(5, "local-secret").unwrap();
        harness
            .state
            .db
            .enqueue_email("local-abc", local_message())
            .await
            .unwrap();

        let (tx, _rx) = mpsc::unbounded_channel();
        drain_email_outbox(harness.state.clone(), tx).await;

        let statuses = harness.send_statuses();
        assert_eq!(statuses.len(), 1, "one send_status event is emitted");
        assert_eq!(statuses[0]["request_id"], "local-abc");
        assert_eq!(statuses[0]["status"], "sent");

        let requests = harness.requests();
        assert!(requests.iter().any(|r| r["type"] == "email_send"));
        let deleted = requests
            .iter()
            .find(|r| r["type"] == "delete_draft")
            .expect("the draft must be deleted after a successful send");
        assert_eq!(deleted["params"], json!({ "account_id": 5, "id": 33 }));

        harness.cleanup().await;
    }

    #[tokio::test]
    async fn drain_reports_failed_status_and_keeps_the_draft() {
        let mut harness = DrainHarness::new(json!({ "fail_send": true })).await;
        harness.state.mail_store.set_password(5, "local-secret").unwrap();
        harness
            .state
            .db
            .enqueue_email("local-fail", local_message())
            .await
            .unwrap();

        let (tx, _rx) = mpsc::unbounded_channel();
        drain_email_outbox(harness.state.clone(), tx).await;

        let statuses = harness.send_statuses();
        assert_eq!(statuses.len(), 1);
        assert_eq!(statuses[0]["request_id"], "local-fail");
        assert_eq!(statuses[0]["status"], "failed");
        assert_eq!(statuses[0]["error"], "boom");

        assert!(
            !harness.requests().iter().any(|r| r["type"] == "delete_draft"),
            "a failed send must keep the draft"
        );

        harness.cleanup().await;
    }

    #[tokio::test]
    async fn drain_stores_the_sent_copy_and_hides_the_raw_message() {
        let raw = BASE64.encode(b"raw message");
        let mut harness = DrainHarness::new(json!({ "raw_b64": raw })).await;
        harness.state.mail_store.set_password(5, "local-secret").unwrap();
        harness
            .state
            .db
            .enqueue_email("local-sent", local_message())
            .await
            .unwrap();

        let (tx, mut rx) = mpsc::unbounded_channel();
        drain_email_outbox(harness.state.clone(), tx).await;

        // The Sent copy is requested with the local id and the very same base64.
        let requests = harness.requests();
        let appended = requests
            .iter()
            .find(|request| request["type"] == "append_sent")
            .expect("append_sent must be called after a successful send");
        assert_eq!(appended["params"]["account_id"], 5);
        assert_eq!(appended["params"]["raw_b64"], raw);

        // The raw message never reaches agent.db...
        for item in harness.state.db.list_outbox(50).await.unwrap() {
            if let Some(result) = &item.result {
                assert!(result.get("raw_b64").is_none(), "raw_b64 must not be persisted");
            }
        }
        // ...nor the WS reply.
        if let Ok(reply) = rx.try_recv() {
            assert!(!reply.contains("raw_b64"));
        }

        let statuses = harness.send_statuses();
        assert_eq!(statuses.len(), 1);
        assert_eq!(statuses[0]["request_id"], "local-sent");
        assert_eq!(statuses[0]["status"], "sent");

        harness.cleanup().await;
    }

    #[tokio::test]
    async fn drain_keeps_sent_status_when_the_copy_fails_and_retries_once() {
        let raw = BASE64.encode(b"raw message");
        let mut harness = DrainHarness::new(json!({
            "raw_b64": raw,
            "fail_append_sent": true,
        }))
        .await;
        harness.state.mail_store.set_password(5, "local-secret").unwrap();
        harness
            .state
            .db
            .enqueue_email("local-copy-fail", local_message())
            .await
            .unwrap();

        let (tx, _rx) = mpsc::unbounded_channel();
        drain_email_outbox(harness.state.clone(), tx).await;

        let attempts = harness
            .requests()
            .iter()
            .filter(|request| request["type"] == "append_sent")
            .count();
        assert_eq!(attempts, 2, "the Sent copy is retried exactly once");

        // A failed copy never changes the delivery status.
        let statuses = harness.send_statuses();
        assert_eq!(statuses.len(), 1);
        assert_eq!(statuses[0]["status"], "sent");

        harness.cleanup().await;
    }
}
