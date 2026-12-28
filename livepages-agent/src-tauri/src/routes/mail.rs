// routes/mail.rs — universal proxy `POST /mail` to the "mail" worker (ADR-08 §7).
//
// Contract: the request body is `{"metod": "<name>", ...fields}`. The worker
// receives `{"type": "<name>", "params": {...fields without metod}}` (the worker
// manager adds the correlation `id` itself). The worker reply with the `id`
// field removed becomes the HTTP body; the HTTP status is always 200 (the
// client looks at `success`), matching the legacy Mail.php.
//
// Methods handled by Rust itself (all others are proxied verbatim):
//   save_account     — the password is kept out of the worker and stored locally
//   test_connection  — the password is injected from the request or the store
//   delete_account   — the stored password is removed on success
//   send_message     — queues a locally composed message in the outbox (P2h)
//
// Passwords never reach the worker, the response or the logs.

use std::collections::HashMap;
use std::convert::Infallible;
use std::path::{Path as FsPath, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use axum::body::{Body, Bytes};
use axum::extract::{Multipart, Path, Query, Request, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::Json;
use futures_util::stream;
use serde_json::{json, Map, Value};
use tokio::sync::broadcast;
use tokio_util::io::ReaderStream;

use crate::database::Database;
use crate::mail_send;
use crate::mail_server::{self, PendingUpserts};
use crate::mail_store::MailStore;
use crate::worker_manager::WorkerManager;
use crate::AppState;

/// Worker name in the worker manager.
const WORKER_NAME: &str = "mail";
/// Maximum accepted request body size for `/mail*` (2 MiB).
pub const MAX_MAIL_BODY_BYTES: usize = 2 * 1024 * 1024;

// ── Attachment upload limits (task P3) ───────────────────────────────────────
// The client rejects the same files with the same messages before uploading.

/// Maximum size of one attachment (25 MiB).
pub const MAX_ATTACHMENT_BYTES: u64 = 25 * 1024 * 1024;
/// Maximum total size of the attachments of one message (25 MiB).
pub const MAX_ATTACHMENTS_BYTES: u64 = 25 * 1024 * 1024;
/// Body limit for `POST /mail/upload`: one attachment plus the multipart framing.
pub const MAX_UPLOAD_BODY_BYTES: usize = (MAX_ATTACHMENT_BYTES as usize) + 1024 * 1024;
/// How long an uploaded file that never made it into a sent message is kept.
const UPLOAD_TTL: Duration = Duration::from_secs(24 * 60 * 60);

const ERR_ATTACHMENT_TOO_LARGE: &str = "Attachment is too large (max 25 MB)";
const ERR_ATTACHMENTS_TOO_LARGE: &str = "Total size of attachments exceeds 25 MB";
const ERR_ATTACHMENT_MISSING: &str = "Attachment upload was not found or has expired";
const ERR_ATTACHMENT_UNAVAILABLE: &str = "Attachment could not be stored";

/// How long `save_account` waits for the mailbox registration before replying
/// `pending` and letting it finish in the background (ADR-08 §8, task P2e).
const SAVE_REGISTER_WAIT: Duration = Duration::from_secs(5);

const ERR_INVALID_PARAMS: &str = "invalid_params";
const ERR_WORKER_UNAVAILABLE: &str = "worker_unavailable";
const ERR_INTERNAL: &str = "internal";

const WORKER_UNAVAILABLE_MESSAGE: &str = "Mail worker is not available";

/// Maximum `send_message` subject length (RFC 5322 line limit).
const MAX_SUBJECT_CHARS: usize = 998;

/// Everything needed to talk to the livepages server over WS from a `/mail` call.
/// Kept separate from `AppState` so the handlers stay testable without a network.
#[derive(Clone)]
pub struct ServerLink {
    pub workers: Arc<WorkerManager>,
    /// Local outbox database (used by `send_message`).
    pub db:      Arc<Database>,
    pub pending: Arc<PendingUpserts>,
    /// Temporary store of the files attached to a composed message (task P3).
    pub uploads: Arc<UploadStore>,
    /// Sends one already-built WS message to the server.
    pub sender:  Arc<dyn Fn(Value) + Send + Sync>,
}

/// Builds a Rust-generated error body (same envelope as the worker/Mail.php).
fn error_json(code: &str, message: &str) -> Value {
    json!({ "success": false, "error": message, "code": code })
}

/// A `metod` is valid when it matches `[a-z_]+` (worker method names).
fn is_valid_method(method: &str) -> bool {
    !method.is_empty() && method.chars().all(|c| c.is_ascii_lowercase() || c == '_')
}

/// Account id from a `save_account` reply. The worker contract uses `id`, while
/// the legacy `Mail.php` envelope uses `account_id`; accept either.
fn response_account_id(response: &Value) -> Option<i64> {
    response
        .get("account_id")
        .and_then(Value::as_i64)
        .or_else(|| response.get("id").and_then(Value::as_i64))
}

/// Sends one request to the worker and returns its reply.
/// `Err(value)` is a ready-made error body (`worker_unavailable`).
async fn dispatch(workers: &WorkerManager, method: &str, params: Value) -> Result<Value, Value> {
    let payload = json!({ "type": method, "params": params });
    let receiver = workers
        .dispatch(WORKER_NAME, payload)
        .await
        .map_err(|_| error_json(ERR_WORKER_UNAVAILABLE, WORKER_UNAVAILABLE_MESSAGE))?;
    match receiver.await {
        Ok(Ok(response)) => Ok(response),
        _ => Err(error_json(
            ERR_WORKER_UNAVAILABLE,
            WORKER_UNAVAILABLE_MESSAGE,
        )),
    }
}

/// Removes the transport correlation `id` (and any stray `password`) so the
/// reply matches the legacy `Mail.php` shape.
fn strip_transport_id(mut response: Value) -> Value {
    if let Some(object) = response.as_object_mut() {
        object.remove("id");
        object.remove("password");
    }
    response
}

/// Proxies a request verbatim (`params` must not contain `metod`).
async fn dispatch_body(workers: &WorkerManager, method: &str, params: Map<String, Value>) -> Value {
    match dispatch(workers, method, Value::Object(params)).await {
        Ok(response) => strip_transport_id(response),
        Err(error) => error,
    }
}

/// Universal `/mail` proxy. Testable without HTTP.
pub async fn handle_mail(store: &MailStore, server: &ServerLink, body: Value) -> Value {
    let Some(object) = body.as_object() else {
        return error_json(ERR_INVALID_PARAMS, "Request body must be a JSON object");
    };
    let Some(method) = object.get("metod").and_then(Value::as_str) else {
        return error_json(ERR_INVALID_PARAMS, "Field 'metod' is required");
    };
    if !is_valid_method(method) {
        return error_json(ERR_INVALID_PARAMS, "Field 'metod' must match [a-z_]+");
    }

    // `params` = body without `metod` (PROTOCOL §1).
    let mut params = object.clone();
    params.remove("metod");
    let workers = server.workers.as_ref();

    match method {
        "save_account" => handle_save_account(workers, store, server, params).await,
        "test_connection" => handle_test_connection(workers, store, params).await,
        "delete_account" => handle_delete_account(workers, store, server, params).await,
        "mail_account_move" => handle_account_move(server, params).await,
        "send_message" => handle_send_message(workers, store, server, params).await,
        "upload_discard" => handle_upload_discard(server, params).await,
        _ => {
            // Credentials are never forwarded to the worker.
            params.remove("password");
            dispatch_body(workers, method, params).await
        }
    }
}

/// `save_account`: keeps the password out of the worker, stores it locally,
/// (re)opens the mailbox observer and registers the mailbox with the server.
async fn handle_save_account(
    workers: &WorkerManager,
    store: &MailStore,
    server: &ServerLink,
    mut params: Map<String, Value>,
) -> Value {
    let password = params
        .get("password")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let is_create = params
        .get("id")
        .and_then(Value::as_i64)
        .map_or(true, |id| id == 0);
    params.remove("password");

    // A brand-new mailbox cannot be opened without a password.
    if is_create && password.is_none() {
        return error_json(ERR_INVALID_PARAMS, "password is required");
    }

    let response = match dispatch(workers, "save_account", Value::Object(params)).await {
        Ok(response) => response,
        Err(error) => return error,
    };

    let success = response
        .get("success")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !success {
        return strip_transport_id(response);
    }

    let Some(account_id) = response_account_id(&response) else {
        return error_json(ERR_INTERNAL, "Mail worker did not return an account id");
    };
    let reset = response
        .get("reset")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    if let Some(password) = password {
        if let Err(error) = store.set_password(account_id, &password) {
            tracing::warn!("Could not store mailbox password: {error}");
        }
        let _ = open_account(workers, account_id, &password).await;
    } else if reset || is_create {
        // No new password, but the mailbox was reset (or is new) — reopen it
        // with the password already held in the store.
        match store.get_password(account_id) {
            Ok(Some(password)) => {
                let _ = open_account(workers, account_id, &password).await;
            }
            Ok(None) => {}
            Err(error) => tracing::warn!("Could not read mailbox password: {error}"),
        }
    }

    let mut response = strip_transport_id(response);
    response["server"] = register_with_timeout(server, account_id, false).await;
    response
}

/// Registers a mailbox with the server, waiting at most [`SAVE_REGISTER_WAIT`].
/// On timeout the reply is `{"registered":false,"error":"pending"}` and the
/// registration keeps running in the background (the task is detached).
async fn register_with_timeout(server: &ServerLink, account_id: i64, move_account: bool) -> Value {
    let workers = server.workers.clone();
    let pending = server.pending.clone();
    let sender = server.sender.clone();
    let task = tokio::spawn(async move {
        mail_server::register_account(
            &workers,
            &pending,
            sender.as_ref(),
            account_id,
            move_account,
            mail_server::UPSERT_TIMEOUT,
        )
        .await
    });

    match tokio::time::timeout(SAVE_REGISTER_WAIT, task).await {
        Ok(Ok(outcome)) => outcome.to_json(),
        _ => json!({ "registered": false, "error": "pending" }),
    }
}

/// `mail_account_move` (the "Move here" button): re-registers a local mailbox
/// with `move: true` so the server hands it over from the other agent.
async fn handle_account_move(server: &ServerLink, params: Map<String, Value>) -> Value {
    let Some(account_id) = params.get("account_id").and_then(Value::as_i64) else {
        return error_json(ERR_INVALID_PARAMS, "Field 'account_id' is required");
    };

    let outcome = mail_server::register_account(
        &server.workers,
        &server.pending,
        server.sender.as_ref(),
        account_id,
        true,
        mail_server::UPSERT_TIMEOUT,
    )
    .await;

    json!({ "success": true, "server": outcome.to_json() })
}

/// Asks the worker to open (connect and start the observer of) a mailbox.
async fn open_account(
    workers: &WorkerManager,
    account_id: i64,
    password: &str,
) -> Result<Value, Value> {
    dispatch(
        workers,
        "account_open",
        json!({ "account_id": account_id, "password": password }),
    )
    .await
}

/// `test_connection`: injects the password from the request or, when absent,
/// from the store by `account_id`.
async fn handle_test_connection(
    workers: &WorkerManager,
    store: &MailStore,
    mut params: Map<String, Value>,
) -> Value {
    let password = match params
        .get("password")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
    {
        Some(password) => Some(password.to_string()),
        None => match params.get("account_id").and_then(Value::as_i64) {
            Some(account_id) => match store.get_password(account_id) {
                Ok(password) => password,
                Err(error) => {
                    tracing::warn!("Could not read mailbox password: {error}");
                    None
                }
            },
            None => None,
        },
    };

    let Some(password) = password else {
        return error_json(ERR_INVALID_PARAMS, "password is required");
    };
    params.insert("password".to_string(), Value::String(password));

    dispatch_body(workers, "test_connection", params).await
}

/// `delete_account`: removes the account in the worker, clears the stored
/// password on success and tells the server to drop (or keep) the mailbox.
async fn handle_delete_account(
    workers: &WorkerManager,
    store: &MailStore,
    server: &ServerLink,
    params: Map<String, Value>,
) -> Value {
    let account_id = params.get("account_id").and_then(Value::as_i64);
    let keep_replies = params
        .get("keep_replies")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    // Read the server id while the mailbox still exists (its binding is gone after delete).
    let server_id = match account_id {
        Some(id) => mail_server::server_id_for(workers, id).await,
        None => None,
    };

    let response = match dispatch(workers, "delete_account", Value::Object(params)).await {
        Ok(response) => response,
        Err(error) => return error,
    };

    let success = response
        .get("success")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if success {
        if let Some(account_id) = account_id {
            if let Err(error) = store.delete_password(account_id) {
                tracing::warn!("Could not delete mailbox password: {error}");
            }
        }
        // Only unbound mailboxes are announced to the server (ADR-08 §8).
        if let Some(server_id) = server_id {
            (server.sender)(json!({
                "type": "mail_account_remove",
                "account_id": server_id,
                "keep_replies": keep_replies,
            }));
        }
    }

    strip_transport_id(response)
}

// ── send_message (task P2h) ──────────────────────────────────────────────────

/// A minimal e-mail check: no spaces, exactly one `@`, a non-empty local part
/// and a dotted domain (`x@y.z`).
fn is_valid_address(address: &str) -> bool {
    if address.chars().any(char::is_whitespace) {
        return false;
    }
    let mut parts = address.split('@');
    let (Some(local), Some(domain)) = (parts.next(), parts.next()) else {
        return false;
    };
    if parts.next().is_some() {
        return false;
    }
    !local.is_empty() && domain.contains('.') && !domain.starts_with('.') && !domain.ends_with('.')
}

/// True when every entry of an address list carries a valid e-mail address.
/// A missing list (or `null`) is empty and valid.
fn valid_recipients(list: Option<&Value>) -> bool {
    let Some(list) = list.and_then(Value::as_array) else {
        return list.is_none();
    };
    list.iter().all(|item| {
        let email = item
            .get("email")
            .and_then(Value::as_str)
            .or_else(|| item.as_str())
            .unwrap_or_default();
        is_valid_address(email)
    })
}

/// Validates the address lists and the text fields of a composed message.
/// Attachments are resolved separately ([`resolve_attachments`]).
fn validate_message(params: &Map<String, Value>) -> Result<(), Value> {
    if params
        .get("to")
        .and_then(Value::as_array)
        .map_or(true, |list| list.is_empty())
    {
        return Err(error_json(
            ERR_INVALID_PARAMS,
            "Field 'to' must not be empty",
        ));
    }
    if !valid_recipients(params.get("to"))
        || !valid_recipients(params.get("cc"))
        || !valid_recipients(params.get("bcc"))
    {
        return Err(error_json(ERR_INVALID_PARAMS, "Invalid e-mail address"));
    }
    match params.get("subject").and_then(Value::as_str) {
        Some(subject) if subject.chars().count() > MAX_SUBJECT_CHARS => {
            return Err(error_json(ERR_INVALID_PARAMS, "Field 'subject' is too long"));
        }
        Some(_) => {}
        None => return Err(error_json(ERR_INVALID_PARAMS, "Field 'subject' is required")),
    }
    match params.get("body_html").and_then(Value::as_str) {
        Some(body) if body.len() > MAX_MAIL_BODY_BYTES => {
            return Err(error_json(ERR_INVALID_PARAMS, "Field 'body_html' is too large"));
        }
        Some(_) => {}
        None => return Err(error_json(ERR_INVALID_PARAMS, "Field 'body_html' is required")),
    }
    Ok(())
}

/// Resolves the Message-ID of the message being replied to (`get_message`).
async fn resolve_reply_message_id(
    workers: &WorkerManager,
    account_id: i64,
    message_id: i64,
) -> Result<String, Value> {
    let reply = dispatch(
        workers,
        "get_message",
        json!({ "account_id": account_id, "id": message_id }),
    )
    .await?;
    reply
        .get("message")
        .and_then(|message| message.get("message_id"))
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .ok_or_else(|| {
            error_json(
                ERR_INVALID_PARAMS,
                "Could not resolve the message being replied to",
            )
        })
}

/// `send_message`: validates a manually composed message and queues it in the
/// local outbox (ADR-08 §9). SMTP credentials and the password are not stored —
/// they are resolved at send time — and the message never reaches the server.
async fn handle_send_message(
    workers: &WorkerManager,
    store: &MailStore,
    server: &ServerLink,
    params: Map<String, Value>,
) -> Value {
    let Some(account_id) = params
        .get("account_id")
        .and_then(Value::as_i64)
        .filter(|id| *id > 0)
    else {
        return error_json(ERR_INVALID_PARAMS, "Field 'account_id' is required");
    };

    if let Err(error) = validate_message(&params) {
        return error;
    }

    // Attachments are validated (existence and size) before the worker is asked.
    let attachments = match resolve_attachments(server.uploads.as_ref(), &params).await {
        Ok(attachments) => attachments,
        Err(error) => return error,
    };

    // The mailbox must exist locally; its connection also carries from_email/from_name.
    let connection = match dispatch(
        workers,
        "account_get_connection",
        json!({ "account_id": account_id }),
    )
    .await
    {
        Ok(connection) if connection.get("success").and_then(Value::as_bool) != Some(false) => {
            connection
        }
        Ok(_) => return error_json(ERR_INVALID_PARAMS, "Mailbox was not found"),
        Err(error) => return error,
    };

    match store.get_password(account_id) {
        Ok(Some(_)) => {}
        Ok(None) => return error_json(ERR_INVALID_PARAMS, "Mailbox password is not stored"),
        Err(error) => {
            tracing::warn!("Could not read mailbox password: {error}");
            return error_json(ERR_INVALID_PARAMS, "Mailbox password is not stored");
        }
    }

    // A reply keeps the original Message-ID so the threading headers are set.
    // `0` is the front-end sentinel for "not a reply" and must not be resolved.
    let reply_to_message_id = match params
        .get("reply_to_id")
        .and_then(Value::as_i64)
        .filter(|id| *id > 0)
    {
        Some(message_id) => match resolve_reply_message_id(workers, account_id, message_id).await {
            Ok(message_id) => Some(message_id),
            Err(error) => return error,
        },
        None => None,
    };

    let mut send_params = mail_send::manual_send_params(
        account_id,
        &connection,
        &Value::Object(params),
        reply_to_message_id.as_deref(),
    );
    if !attachments.is_empty() {
        // The email worker expects `[{local_path, filename, mime}]`.
        send_params["attachments"] = Value::Array(attachments);
    }
    let request_id = format!("{}{}", mail_send::LOCAL_REQUEST_PREFIX, uuid::Uuid::new_v4());

    match server.db.enqueue_email(&request_id, send_params).await {
        Ok(_) => json!({ "success": true, "queued": true, "request_id": request_id }),
        Err(error) => {
            tracing::warn!("Could not queue a local message: {error}");
            error_json(ERR_INTERNAL, "Could not queue the message")
        }
    }
}

/// POST /mail — parses the JSON body and delegates to [`handle_mail`].
pub async fn post_mail(State(state): State<AppState>, body: Bytes) -> Response {
    let body: Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(_) => {
            return (
                StatusCode::OK,
                Json(error_json(
                    ERR_INVALID_PARAMS,
                    "Request body must be valid JSON",
                )),
            )
                .into_response()
        }
    };
    let is_local_send = body.get("metod").and_then(Value::as_str) == Some("send_message");
    let server = ServerLink {
        workers: state.workers.clone(),
        db:      state.db.clone(),
        pending: state.pending_upserts.clone(),
        uploads: Arc::new(UploadStore::new(&state.data_dir)),
        sender:  {
            let tx = state.ws_outbound.clone();
            Arc::new(move |message: Value| {
                let _ = tx.send(message);
            })
        },
    };
    let response = handle_mail(&state.mail_store, &server, body).await;

    // A manually composed message only lands in the local outbox; the server normally
    // wakes the drain via `email_check_outbox`, but nothing does that for a local send,
    // so drain it here (task P2h). The empty channel only disables the WS reply.
    if is_local_send && response.get("success").and_then(Value::as_bool) == Some(true) {
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        tokio::spawn(crate::ws_client::drain_email_outbox(state, tx));
    }

    (StatusCode::OK, Json(response)).into_response()
}

/// Middleware for `/mail*`: rejects requests whose `Host` header is not the
/// loopback address (DNS-rebinding protection, ADR §7).
pub async fn host_guard(State(state): State<AppState>, req: Request, next: Next) -> Response {
    let host = req
        .headers()
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    if !is_allowed_host(host, state.http_port) {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "success": false, "code": "forbidden" })),
        )
            .into_response();
    }
    next.run(req).await
}

/// True when `host` is exactly `127.0.0.1:{port}` or `localhost:{port}`.
pub fn is_allowed_host(host: &str, port: u16) -> bool {
    host == format!("127.0.0.1:{port}") || host == format!("localhost:{port}")
}

// ── Attachment uploads (POST /mail/upload, task P3) ──────────────────────────
//
// `upload` / `upload_discard` are Rust-only methods: the worker never sees an
// upload id and the contract with the worker is unchanged. Files live in
// `{data_dir}/mail/tmp` until `send_message` turns them into the
// `[{local_path, filename, mime}]` form the email worker already accepts.

/// Temporary store of the files attached to a message being composed.
#[derive(Clone)]
pub struct UploadStore {
    dir: PathBuf,
}

/// One stored upload: the file on disk plus the metadata the worker needs.
#[derive(Debug, Clone)]
pub struct Upload {
    pub upload_id: String,
    pub filename:  String,
    pub mime:      String,
    pub size:      u64,
    pub path:      PathBuf,
}

impl UploadStore {
    /// Creates the store rooted at `{data_dir}/mail/tmp` (the directory is
    /// created lazily on the first upload).
    pub fn new(data_dir: &FsPath) -> Self {
        Self {
            dir: data_dir.join("mail").join("tmp"),
        }
    }

    /// Stores one uploaded file and returns its metadata.
    pub async fn save(&self, filename: &str, mime: &str, bytes: &[u8]) -> Result<Upload, String> {
        tokio::fs::create_dir_all(&self.dir)
            .await
            .map_err(|error| error.to_string())?;
        // Drops files that were never attached to a sent message.
        self.cleanup_expired().await;

        let upload_id = uuid::Uuid::new_v4().to_string();
        let path = self.dir.join(format!("{upload_id}.bin"));
        tokio::fs::write(&path, bytes)
            .await
            .map_err(|error| error.to_string())?;

        let meta = json!({ "filename": filename, "mime": mime, "size": bytes.len() });
        if let Err(error) = tokio::fs::write(self.meta_path(&upload_id), meta.to_string()).await {
            let _ = tokio::fs::remove_file(&path).await;
            return Err(error.to_string());
        }

        Ok(Upload {
            upload_id,
            filename: filename.to_string(),
            mime: mime.to_string(),
            size: bytes.len() as u64,
            path,
        })
    }

    /// Resolves an `upload_id` back to its file and metadata (`None` when the id
    /// is unknown, malformed or has expired).
    pub async fn resolve(&self, upload_id: &str) -> Option<Upload> {
        let path = self.file_path(upload_id)?;
        let meta_text = tokio::fs::read_to_string(self.meta_path(upload_id))
            .await
            .ok()?;
        let meta: Value = serde_json::from_str(&meta_text).ok()?;
        let filename = meta.get("filename").and_then(Value::as_str)?.to_string();
        let mime = meta
            .get("mime")
            .and_then(Value::as_str)
            .unwrap_or("application/octet-stream")
            .to_string();
        let size = meta.get("size").and_then(Value::as_u64).unwrap_or(0);
        let is_file = tokio::fs::metadata(&path)
            .await
            .map(|metadata| metadata.is_file())
            .unwrap_or(false);
        if !is_file {
            return None;
        }
        Some(Upload {
            upload_id: upload_id.to_string(),
            filename,
            mime,
            size,
            path,
        })
    }

    /// Deletes one stored upload; `true` when the file existed.
    pub async fn discard(&self, upload_id: &str) -> bool {
        let Some(path) = self.file_path(upload_id) else {
            return false;
        };
        let existed = tokio::fs::remove_file(&path).await.is_ok();
        let _ = tokio::fs::remove_file(self.meta_path(upload_id)).await;
        existed
    }

    /// Removes files not attached to a sent message after [`UPLOAD_TTL`].
    pub async fn cleanup_expired(&self) {
        let Ok(mut entries) = tokio::fs::read_dir(&self.dir).await else {
            return;
        };
        let now = SystemTime::now();
        while let Ok(Some(entry)) = entries.next_entry().await {
            let Ok(metadata) = entry.metadata().await else {
                continue;
            };
            let Ok(modified) = metadata.modified() else {
                continue;
            };
            let Ok(age) = now.duration_since(modified) else {
                continue;
            };
            if age >= UPLOAD_TTL {
                let _ = tokio::fs::remove_file(entry.path()).await;
            }
        }
    }

    fn file_path(&self, upload_id: &str) -> Option<PathBuf> {
        is_valid_upload_id(upload_id).then(|| self.dir.join(format!("{upload_id}.bin")))
    }

    fn meta_path(&self, upload_id: &str) -> PathBuf {
        self.dir.join(format!("{upload_id}.json"))
    }
}

/// An upload id is a generated UUID: only hex digits and dashes are accepted,
/// which also rules out path traversal.
fn is_valid_upload_id(upload_id: &str) -> bool {
    !upload_id.is_empty()
        && upload_id.len() <= 64
        && upload_id
            .chars()
            .all(|character| character.is_ascii_hexdigit() || character == '-')
}

/// The multipart field of one upload.
struct UploadField {
    filename: String,
    mime:     String,
    bytes:    Bytes,
}

/// POST /mail/upload — stores one attachment (the `file` multipart field) and
/// returns `{upload_id, filename, mime, size}`.
pub async fn upload(State(state): State<AppState>, mut multipart: Multipart) -> Response {
    let field = match read_upload_field(&mut multipart).await {
        Ok(Some(field)) => field,
        Ok(None) => {
            return (
                StatusCode::OK,
                Json(error_json(ERR_INVALID_PARAMS, "Field 'file' is required")),
            )
                .into_response()
        }
        Err(error) => return (StatusCode::OK, Json(error)).into_response(),
    };

    let store = UploadStore::new(&state.data_dir);
    match store.save(&field.filename, &field.mime, &field.bytes).await {
        Ok(upload) => (
            StatusCode::OK,
            Json(json!({
                "success": true,
                "upload_id": upload.upload_id,
                "filename": upload.filename,
                "mime": upload.mime,
                "size": upload.size,
            })),
        )
            .into_response(),
        Err(error) => {
            tracing::warn!("Could not store an uploaded attachment: {error}");
            (
                StatusCode::OK,
                Json(error_json(ERR_INTERNAL, ERR_ATTACHMENT_UNAVAILABLE)),
            )
                .into_response()
        }
    }
}

/// Reads the first `file` field of a multipart body, enforcing the per-file size
/// limit with the same message the client uses.
async fn read_upload_field(multipart: &mut Multipart) -> Result<Option<UploadField>, Value> {
    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|_| error_json(ERR_INVALID_PARAMS, "Malformed multipart request"))?
    {
        if field.name() != Some("file") {
            continue;
        }
        let filename = field
            .file_name()
            .map(sanitize_filename)
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| "attachment".to_string());
        let mime = mime_for(field.content_type(), &filename);
        let bytes = field
            .bytes()
            .await
            .map_err(|_| error_json(ERR_INVALID_PARAMS, "Could not read the uploaded file"))?;
        if bytes.len() as u64 > MAX_ATTACHMENT_BYTES {
            return Err(error_json(ERR_INVALID_PARAMS, ERR_ATTACHMENT_TOO_LARGE));
        }
        return Ok(Some(UploadField {
            filename,
            mime,
            bytes,
        }));
    }
    Ok(None)
}

/// `upload_discard`: deletes an uploaded file that will not be sent (the compose
/// window calls it for every removed attachment).
async fn handle_upload_discard(server: &ServerLink, params: Map<String, Value>) -> Value {
    let Some(upload_id) = params.get("upload_id").and_then(Value::as_str) else {
        return error_json(ERR_INVALID_PARAMS, "Field 'upload_id' is required");
    };
    if server.uploads.discard(upload_id).await {
        json!({ "success": true })
    } else {
        error_json("not_found", ERR_ATTACHMENT_MISSING)
    }
}

/// Resolves the `attachments:[{upload_id}]` of a composed message into the
/// `[{local_path, filename, mime}]` form the email worker expects, enforcing the
/// per-file and total size limits. An empty or missing list is valid.
async fn resolve_attachments(
    uploads: &UploadStore,
    params: &Map<String, Value>,
) -> Result<Vec<Value>, Value> {
    let Some(list) = params.get("attachments").and_then(Value::as_array) else {
        return Ok(Vec::new());
    };
    let mut resolved = Vec::with_capacity(list.len());
    let mut total: u64 = 0;
    for item in list {
        let upload_id = item
            .get("upload_id")
            .and_then(Value::as_str)
            .or_else(|| item.as_str())
            .unwrap_or_default();
        let Some(upload) = uploads.resolve(upload_id).await else {
            return Err(error_json(ERR_INVALID_PARAMS, ERR_ATTACHMENT_MISSING));
        };
        if upload.size > MAX_ATTACHMENT_BYTES {
            return Err(error_json(ERR_INVALID_PARAMS, ERR_ATTACHMENT_TOO_LARGE));
        }
        total = total.saturating_add(upload.size);
        if total > MAX_ATTACHMENTS_BYTES {
            return Err(error_json(ERR_INVALID_PARAMS, ERR_ATTACHMENTS_TOO_LARGE));
        }
        resolved.push(json!({
            "local_path": upload.path.to_string_lossy().to_string(),
            "filename": upload.filename,
            "mime": upload.mime,
        }));
    }
    Ok(resolved)
}

/// Basename of an uploaded file with control characters removed.
fn sanitize_filename(name: &str) -> String {
    let base = name.rsplit(|character| character == '/' || character == '\\').next().unwrap_or(name);
    base.chars()
        .filter(|character| !character.is_control())
        .collect::<String>()
        .trim()
        .to_string()
}

/// MIME type of an upload: the multipart content type when specific enough,
/// otherwise a guess from the file extension.
fn mime_for(content_type: Option<&str>, filename: &str) -> String {
    if let Some(value) = content_type {
        let value = value.split(';').next().unwrap_or_default().trim();
        if !value.is_empty() && value != "application/octet-stream" {
            return value.to_ascii_lowercase();
        }
    }
    mime_from_extension(filename)
}

/// A small extension → MIME map for the types the UI uploads.
fn mime_from_extension(filename: &str) -> String {
    let extension = filename
        .rsplit_once('.')
        .map(|(_, extension)| extension.to_ascii_lowercase())
        .unwrap_or_default();
    let mime = match extension.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        "txt" => "text/plain",
        "csv" => "text/csv",
        "zip" => "application/zip",
        "doc" => "application/msword",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xls" => "application/vnd.ms-excel",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        _ => "application/octet-stream",
    };
    mime.to_string()
}

// ── Attachments (GET /mail/attachment/:id) ───────────────────────────────────

/// How an attachment is served: shown in the browser or downloaded.
#[derive(Debug, PartialEq, Eq)]
pub enum Disposition {
    Inline,
    Attachment,
}

/// Inline is allowed only for passive raster image types (never for SVG, which
/// is active content) and only when the request did not ask for a download.
pub fn disposition_for(mime: &str, download: bool) -> Disposition {
    let inline_ok = !download
        && matches!(
            mime.to_ascii_lowercase().as_str(),
            "image/png" | "image/jpeg" | "image/gif" | "image/webp"
        );
    if inline_ok {
        Disposition::Inline
    } else {
        Disposition::Attachment
    }
}

/// True when the (canonicalized) `path` stays inside the (canonicalized) `base`.
pub fn path_is_inside(base: &FsPath, path: &FsPath) -> bool {
    path.starts_with(base)
}

/// Builds the value for `filename*=UTF-8''…` (RFC 5987). Control characters are
/// dropped, path separators become `_`, everything else is percent-encoded.
pub fn safe_download_name(name: &str) -> String {
    let mut out = String::new();
    for ch in name.chars() {
        if ch.is_control() {
            continue;
        }
        if ch == '/' || ch == '\\' {
            out.push('_');
            continue;
        }
        let mut buffer = [0u8; 4];
        for &byte in ch.encode_utf8(&mut buffer).as_bytes() {
            if is_attr_char(byte) {
                out.push(byte as char);
            } else {
                out.push_str(&format!("%{byte:02X}"));
            }
        }
    }
    if out.is_empty() {
        "attachment".to_string()
    } else {
        out
    }
}

/// RFC 5987 `attr-char` — the bytes left as-is in a `filename*` value.
fn is_attr_char(byte: u8) -> bool {
    byte.is_ascii_alphanumeric()
        || matches!(
            byte,
            b'!' | b'#' | b'$' | b'&' | b'+' | b'-' | b'.' | b'^' | b'_' | b'`' | b'|' | b'~'
        )
}

/// 403 body used for both the Host guard and the attachment containment check.
fn forbidden_response() -> Response {
    (
        StatusCode::FORBIDDEN,
        Json(json!({ "success": false, "code": "forbidden" })),
    )
        .into_response()
}

/// GET /mail/attachment/{id}[?dl=1] — resolves and streams a worker-produced
/// attachment file, restricted to the agent's `mail` data directory.
pub async fn attachment(
    State(state): State<AppState>,
    Path(id): Path<i64>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let download = query.get("dl").is_some_and(|value| value != "0");

    let reply = match dispatch(
        &state.workers,
        "attachment_path",
        json!({ "attachment_id": id }),
    )
    .await
    {
        Ok(reply) => reply,
        Err(error) => return (StatusCode::BAD_GATEWAY, Json(error)).into_response(),
    };

    // A worker error reply becomes 404 (`not_found`) or 502 (anything else).
    if reply.get("success").and_then(Value::as_bool) == Some(false) {
        let code = reply
            .get("code")
            .and_then(Value::as_str)
            .unwrap_or(ERR_INTERNAL);
        let status = if code == "not_found" {
            StatusCode::NOT_FOUND
        } else {
            StatusCode::BAD_GATEWAY
        };
        return (status, Json(strip_transport_id(reply))).into_response();
    }

    let Some(worker_path) = reply.get("path").and_then(Value::as_str) else {
        return (
            StatusCode::BAD_GATEWAY,
            Json(error_json(ERR_INTERNAL, "Mail worker did not return an attachment path")),
        )
            .into_response();
    };
    let mime = reply
        .get("mime")
        .and_then(Value::as_str)
        .unwrap_or("application/octet-stream");
    let filename = reply
        .get("filename")
        .and_then(Value::as_str)
        .unwrap_or("attachment");

    // The resolved file must stay inside {data_dir}/mail_data/mail: the worker is
    // initialised with data_dir = {data_dir}/mail_data (mail_boot.rs), and stores
    // raw messages and extracted attachments under {mail_data}/mail.
    let (Ok(base), Ok(path)) = (
        state.data_dir.join("mail_data").join("mail").canonicalize(),
        FsPath::new(worker_path).canonicalize(),
    ) else {
        return forbidden_response();
    };
    if !path_is_inside(&base, &path) {
        return forbidden_response();
    }

    let file = match tokio::fs::File::open(&path).await {
        Ok(file) => file,
        Err(_) => {
            return (
                StatusCode::NOT_FOUND,
                Json(error_json(ERR_INTERNAL, "Attachment file is unavailable")),
            )
                .into_response()
        }
    };
    let size = match reply.get("size").and_then(Value::as_u64) {
        Some(size) => Some(size),
        None => file.metadata().await.ok().map(|meta| meta.len()),
    };

    let disposition = disposition_for(mime, download);
    let mut response = Body::from_stream(ReaderStream::new(file)).into_response();
    let headers = response.headers_mut();

    match disposition {
        Disposition::Inline => {
            let value = HeaderValue::from_str(mime)
                .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream"));
            headers.insert(header::CONTENT_TYPE, value);
        }
        Disposition::Attachment => {
            headers.insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/octet-stream"),
            );
            let value = format!("attachment; filename*=UTF-8''{}", safe_download_name(filename));
            if let Ok(value) = HeaderValue::from_str(&value) {
                headers.insert(header::CONTENT_DISPOSITION, value);
            }
        }
    }

    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("sandbox; default-src 'none'"),
    );
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=3600"),
    );
    if let Some(size) = size {
        if let Ok(value) = HeaderValue::from_str(&size.to_string()) {
            headers.insert(header::CONTENT_LENGTH, value);
        }
    }
    response
}

// ── SSE (GET /mail/events) ───────────────────────────────────────────────────

/// Converts a worker event (`{"event":"x","data":{...}}`) into an SSE event.
/// Returns `None` for lines that do not carry an `event` name.
pub fn sse_event(value: &Value) -> Option<Event> {
    let name = value.get("event").and_then(Value::as_str)?;
    let data = value.get("data").cloned().unwrap_or(Value::Null);
    Some(Event::default().event(name.to_string()).data(data.to_string()))
}

/// GET /mail/events — streams unsolicited worker events as Server-Sent Events
/// (ADR-08 §5.1). A lagged subscriber gets a `resync` event and keeps going.
pub async fn events(State(state): State<AppState>) -> Response {
    let receiver = state.worker_events.subscribe();
    let stream = stream::unfold(receiver, |mut receiver| async move {
        loop {
            match receiver.recv().await {
                Ok(value) => {
                    if let Some(event) = sse_event(&value) {
                        return Some((Ok::<_, Infallible>(event), receiver));
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    let event = Event::default().event("resync").data("{}");
                    return Some((Ok(event), receiver));
                }
                Err(broadcast::error::RecvError::Closed) => return None,
            }
        }
    });
    Sse::new(stream)
        .keep_alive(KeepAlive::new().interval(Duration::from_secs(15)))
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::Mutex as StdMutex;

    use tokio::sync::broadcast;

    use crate::config::{Config, WorkerConfig};

    /// Fake python worker that logs every request it receives to a file.
    const FAKE_WORKER: &str = r#"import json, sys
LOG = __LOG_PATH__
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
    if rtype == "save_account":
        resp = {"account_id": params.get("id") or 7, "reset": bool(params.get("_reset"))}
    elif rtype == "account_open":
        resp = {"state": "ok"}
    elif rtype == "test_connection":
        resp = {"message": "ok"}
    elif rtype == "account_get_connection":
        if params.get("account_id") == 404:
            print(json.dumps({"id": req.get("id"), "success": False, "error": "not found"}), flush=True)
            continue
        resp = {
            "email": "user@example.test",
            "display_name": "User",
            "smtp_host": "local.smtp.test",
            "smtp_port": 465,
            "smtp_encryption": "ssl",
            "username": "local-user",
        }
    elif rtype == "get_message":
        resp = {"message": {"message_id": "<orig@example.test>"}}
    elif rtype == "delete_draft":
        resp = {}
    else:
        resp = {}
    print(json.dumps({"id": req.get("id"), "success": True, **resp}), flush=True)
"#;

    struct Harness {
        dir:     PathBuf,
        log:     PathBuf,
        store:   MailStore,
        workers: Arc<WorkerManager>,
        server:  ServerLink,
        /// WS messages produced by the handlers under test.
        ws:      Arc<StdMutex<Vec<Value>>>,
    }

    impl Harness {
        fn requests(&self) -> Vec<Value> {
            let text = std::fs::read_to_string(&self.log).unwrap_or_default();
            text.lines()
                .filter(|line| !line.trim().is_empty())
                .map(|line| serde_json::from_str(line).expect("worker log line is JSON"))
                .collect()
        }

        async fn call(&self, body: Value) -> Value {
            handle_mail(&self.store, &self.server, body).await
        }

        fn ws_messages(&self) -> Vec<Value> {
            self.ws.lock().unwrap().clone()
        }
    }

    /// Starts a worker manager with a fake "mail" worker that logs its requests.
    async fn harness() -> Harness {
        let dir = std::env::temp_dir().join(format!("livepages-mail-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let script = dir.join("mail_worker.py");
        let log = dir.join("requests.log");
        let source = FAKE_WORKER.replace("__LOG_PATH__", &format!("{:?}", log.to_string_lossy()));
        std::fs::write(&script, source).unwrap();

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

        let ws = Arc::new(StdMutex::new(Vec::new()));
        let sink = ws.clone();
        let server = ServerLink {
            workers: workers.clone(),
            db:      Arc::new(Database::open(&dir.join("db")).await.unwrap()),
            pending: Arc::new(PendingUpserts::default()),
            uploads: Arc::new(UploadStore::new(&dir)),
            sender:  Arc::new(move |message: Value| sink.lock().unwrap().push(message)),
        };

        Harness {
            store: MailStore::file_only(dir.join("secrets")),
            server,
            ws,
            dir,
            log,
            workers,
        }
    }

    async fn cleanup(harness: Harness) {
        harness.workers.shutdown_all().await;
        let _ = std::fs::remove_dir_all(harness.dir);
    }

    fn wait_for_requests(harness: &Harness, count: usize) -> Vec<Value> {
        // The fake worker logs before replying, so the file is ready by the time
        // `handle_mail` returns; assert anyway to fail loudly if that changes.
        let requests = harness.requests();
        assert_eq!(requests.len(), count, "unexpected worker request count");
        requests
    }

    #[tokio::test]
    async fn proxies_params_without_metod_and_strips_id() {
        let harness = harness().await;
        let response = harness
            .call(json!({ "metod": "get_messages", "account_id": 1, "page": 2 }))
            .await;

        assert_eq!(response["success"], true);
        assert!(response.get("id").is_none(), "transport id must be stripped");

        let requests = wait_for_requests(&harness, 1);
        assert_eq!(requests[0]["type"], "get_messages");
        assert_eq!(requests[0]["params"], json!({ "account_id": 1, "page": 2 }));

        cleanup(harness).await;
    }

    #[tokio::test]
    async fn save_account_hides_password_opens_account_and_registers() {
        let harness = harness().await;
        let response = harness
            .call(json!({
                "metod": "save_account",
                "id": 5,
                "email": "user@example.test",
                "password": "secret",
            }))
            .await;

        assert_eq!(response["success"], true);
        assert!(response.get("password").is_none());
        assert_eq!(harness.store.get_password(5).unwrap(), Some("secret".to_string()));

        // The fake worker has no such mailbox in `get_accounts`, so the server
        // registration is rejected — the reply still carries a `server` field.
        assert_eq!(response["server"]["registered"], false);
        assert_eq!(response["server"]["error"], "rejected");

        let requests = wait_for_requests(&harness, 3);
        assert_eq!(requests[0]["type"], "save_account");
        assert!(
            requests[0]["params"].get("password").is_none(),
            "the worker must not receive the password on save_account"
        );
        assert_eq!(requests[0]["params"]["email"], "user@example.test");

        assert_eq!(requests[1]["type"], "account_open");
        assert_eq!(
            requests[1]["params"],
            json!({ "account_id": 5, "password": "secret" })
        );
        assert_eq!(requests[2]["type"], "get_accounts");

        cleanup(harness).await;
    }

    #[tokio::test]
    async fn test_connection_uses_stored_password() {
        let harness = harness().await;
        harness.store.set_password(9, "stored-pw").unwrap();

        let response = harness
            .call(json!({ "metod": "test_connection", "account_id": 9, "imap_host": "imap.test" }))
            .await;

        assert_eq!(response["success"], true);

        let requests = wait_for_requests(&harness, 1);
        assert_eq!(requests[0]["type"], "test_connection");
        assert_eq!(requests[0]["params"]["password"], "stored-pw");
        assert_eq!(requests[0]["params"]["account_id"], 9);

        cleanup(harness).await;
    }

    #[tokio::test]
    async fn delete_account_clears_stored_password() {
        let harness = harness().await;
        harness.store.set_password(3, "pw").unwrap();

        let response = harness
            .call(json!({ "metod": "delete_account", "account_id": 3 }))
            .await;

        assert_eq!(response["success"], true);
        assert_eq!(harness.store.get_password(3).unwrap(), None);

        // The server id is read first; the mailbox has no server binding, so no
        // `mail_account_remove` is sent.
        let requests = wait_for_requests(&harness, 2);
        assert_eq!(requests[0]["type"], "get_accounts");
        assert_eq!(requests[1]["type"], "delete_account");
        assert_eq!(requests[1]["params"], json!({ "account_id": 3 }));
        assert!(harness.ws_messages().is_empty(), "no server message expected");

        cleanup(harness).await;
    }

    #[tokio::test]
    async fn rejects_bad_bodies_with_invalid_params() {
        let harness = harness().await;

        for body in [
            json!({ "foo": 1 }),
            json!("not an object"),
            json!({ "metod": "Bad-Method" }),
            json!({ "metod": "UPPER" }),
            json!({ "metod": "" }),
        ] {
            let response = harness.call(body).await;
            assert_eq!(response["success"], false);
            assert_eq!(response["code"], ERR_INVALID_PARAMS);
        }

        // No request must have reached the worker.
        assert!(harness.requests().is_empty());
        cleanup(harness).await;
    }

    #[tokio::test]
    async fn reports_worker_unavailable_when_no_worker() {
        let dir = std::env::temp_dir().join(format!("livepages-mail-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let workers = Arc::new(WorkerManager::new(dir.join("data"), broadcast::channel(16).0));
        let store = MailStore::file_only(dir.join("secrets"));
        let server = ServerLink {
            workers,
            db:      Arc::new(Database::open(&dir.join("db")).await.unwrap()),
            pending: Arc::new(PendingUpserts::default()),
            uploads: Arc::new(UploadStore::new(&dir)),
            sender:  Arc::new(|_: Value| {}),
        };

        let response = handle_mail(&store, &server, json!({ "metod": "get_accounts" })).await;
        assert_eq!(response["success"], false);
        assert_eq!(response["code"], ERR_WORKER_UNAVAILABLE);

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn host_guard_allows_only_loopback() {
        assert!(is_allowed_host("127.0.0.1:8090", 8090));
        assert!(is_allowed_host("localhost:8090", 8090));
        assert!(!is_allowed_host("evil.example:8090", 8090));
        assert!(!is_allowed_host("127.0.0.1:1234", 8090));
        assert!(!is_allowed_host("localhost", 8090));
        assert!(!is_allowed_host("", 8090));
    }

    #[tokio::test]
    async fn send_message_requires_a_valid_body() {
        let harness = harness().await;
        harness.store.set_password(5, "local-secret").unwrap();

        // `to` must not be empty.
        let response = harness
            .call(json!({
                "metod": "send_message", "account_id": 5,
                "to": [], "subject": "Hi", "body_html": "<p>Hi</p>",
            }))
            .await;
        assert_eq!(response["code"], ERR_INVALID_PARAMS);
        assert_eq!(response["error"], "Field 'to' must not be empty");

        // Addresses are checked with a simple `x@y.z` rule.
        let response = harness
            .call(json!({
                "metod": "send_message", "account_id": 5,
                "to": ["not-an-address"], "subject": "Hi", "body_html": "<p>Hi</p>",
            }))
            .await;
        assert_eq!(response["error"], "Invalid e-mail address");

        // An unknown upload id is rejected (attachments are resolved in Rust).
        let response = harness
            .call(json!({
                "metod": "send_message", "account_id": 5,
                "to": ["to@example.test"], "subject": "Hi", "body_html": "<p>Hi</p>",
                "attachments": [{ "upload_id": "00000000-0000-0000-0000-000000000000" }],
            }))
            .await;
        assert_eq!(response["error"], ERR_ATTACHMENT_MISSING);

        // `account_id` is mandatory.
        let response = harness
            .call(json!({ "metod": "send_message", "to": ["to@example.test"] }))
            .await;
        assert_eq!(response["error"], "Field 'account_id' is required");

        // A rejected message never reaches the worker and is never queued.
        assert!(harness.requests().is_empty());
        assert!(harness.server.db.peek_next_queued().await.unwrap().is_none());

        cleanup(harness).await;
    }

    #[tokio::test]
    async fn send_message_needs_a_stored_password_and_an_existing_mailbox() {
        let harness = harness().await;

        // The mailbox exists but has no stored password.
        let response = harness
            .call(json!({
                "metod": "send_message", "account_id": 5,
                "to": ["to@example.test"], "subject": "Hi", "body_html": "<p>Hi</p>",
            }))
            .await;
        assert_eq!(response["error"], "Mailbox password is not stored");

        // The worker does not know the mailbox.
        harness.store.set_password(404, "local-secret").unwrap();
        let response = harness
            .call(json!({
                "metod": "send_message", "account_id": 404,
                "to": ["to@example.test"], "subject": "Hi", "body_html": "<p>Hi</p>",
            }))
            .await;
        assert_eq!(response["error"], "Mailbox was not found");

        assert!(harness.server.db.peek_next_queued().await.unwrap().is_none());
        cleanup(harness).await;
    }

    #[tokio::test]
    async fn send_message_queues_a_local_message_without_credentials() {
        let harness = harness().await;
        harness.store.set_password(5, "local-secret").unwrap();

        let response = harness
            .call(json!({
                "metod": "send_message", "account_id": 5,
                "to": [{ "email": "to@example.test", "name": "To" }],
                "cc": [{ "email": "cc@example.test" }],
                "subject": "Hello", "body_html": "<p>Hi</p>",
                "draft_id": 33,
            }))
            .await;

        assert_eq!(response["success"], true);
        assert_eq!(response["queued"], true);
        let request_id = response["request_id"].as_str().unwrap();
        assert!(request_id.starts_with("local-"));

        // The mailbox connection is read from the worker for from_email/from_name.
        let requests = wait_for_requests(&harness, 1);
        assert_eq!(requests[0]["type"], "account_get_connection");
        assert_eq!(requests[0]["params"], json!({ "account_id": 5 }));

        // The queue stores the local mailbox id and the draft, but never secrets,
        // and a locally composed message gets no server `ref`.
        let queued = harness
            .server
            .db
            .peek_next_queued()
            .await
            .unwrap()
            .expect("a queued message");
        assert_eq!(queued["_local_account_id"], 5);
        assert!(queued.get("password").is_none(), "the password must not reach agent.db");
        assert!(queued.get("smtp_host").is_none());
        assert!(queued.get("_ref").is_none(), "local messages never carry a server ref");
        assert_eq!(queued["from_email"], "user@example.test");
        assert_eq!(queued["from_name"], "User");
        assert_eq!(queued["subject"], "Hello");
        assert_eq!(queued["draft_id"], 33);
        assert_eq!(queued["to"], json!([{ "email": "to@example.test", "name": "To" }]));

        cleanup(harness).await;
    }

    #[tokio::test]
    async fn send_message_resolves_credentials_only_at_send_time() {
        let harness = harness().await;
        harness.store.set_password(5, "local-secret").unwrap();

        harness
            .call(json!({
                "metod": "send_message", "account_id": 5,
                "to": ["to@example.test"], "subject": "Hello", "body_html": "<p>Hi</p>",
                "draft_id": 33,
            }))
            .await;

        let queued = harness.server.db.peek_next_queued().await.unwrap().unwrap();
        assert!(queued.get("password").is_none());

        // The SMTP connection and the password are added only for the email worker.
        let payload =
            crate::mail_send::worker_params_for_send(&harness.workers, &harness.store, &queued)
                .await;
        assert_eq!(payload["smtp_host"], "local.smtp.test");
        assert_eq!(payload["smtp_port"], 465);
        assert_eq!(payload["smtp_enc"], "ssl");
        assert_eq!(payload["username"], "local-user");
        assert_eq!(payload["password"], "local-secret");
        assert!(payload.get("_local_account_id").is_none());
        assert!(payload.get("draft_id").is_none(), "the email worker has no use for the draft id");

        cleanup(harness).await;
    }

    #[tokio::test]
    async fn send_message_resolves_reply_to_message_id() {
        let harness = harness().await;
        harness.store.set_password(5, "local-secret").unwrap();

        let response = harness
            .call(json!({
                "metod": "send_message", "account_id": 5,
                "to": ["to@example.test"], "subject": "Re", "body_html": "<p>Re</p>",
                "reply_to_id": 42,
            }))
            .await;
        assert_eq!(response["success"], true);

        // The original Message-ID is looked up so the reply threads correctly.
        let requests = wait_for_requests(&harness, 2);
        assert_eq!(requests[0]["type"], "account_get_connection");
        assert_eq!(requests[1]["type"], "get_message");
        assert_eq!(requests[1]["params"], json!({ "account_id": 5, "id": 42 }));

        let queued = harness.server.db.peek_next_queued().await.unwrap().unwrap();
        assert_eq!(queued["reply_to_message_id"], "<orig@example.test>");

        cleanup(harness).await;
    }

    #[tokio::test]
    async fn send_message_ignores_zero_reply_to_id() {
        let harness = harness().await;
        harness.store.set_password(5, "local-secret").unwrap();

        let response = harness
            .call(json!({
                "metod": "send_message", "account_id": 5,
                "to": ["to@example.test"], "subject": "Hi", "body_html": "<p>Hi</p>",
                "reply_to_id": 0,
            }))
            .await;
        assert_eq!(response["success"], true);

        // `0` is the "not a reply" sentinel: the worker is only asked for the connection.
        let requests = wait_for_requests(&harness, 1);
        assert_eq!(requests[0]["type"], "account_get_connection");

        let queued = harness.server.db.peek_next_queued().await.unwrap().unwrap();
        assert!(queued.get("reply_to_message_id").is_none());

        cleanup(harness).await;
    }

    #[tokio::test]
    async fn send_message_resolves_uploaded_attachments_for_the_worker() {
        let harness = harness().await;
        harness.store.set_password(5, "local-secret").unwrap();

        let upload = harness
            .server
            .uploads
            .save("report.txt", "text/plain", b"hello")
            .await
            .unwrap();

        let response = harness
            .call(json!({
                "metod": "send_message", "account_id": 5,
                "to": ["to@example.test"], "subject": "Hi", "body_html": "<p>Hi</p>",
                "attachments": [{ "upload_id": upload.upload_id }],
            }))
            .await;
        assert_eq!(response["success"], true);

        // The worker form is `[{local_path, filename, mime}]` and no secret leaks.
        let queued = harness.server.db.peek_next_queued().await.unwrap().unwrap();
        assert_eq!(
            queued["attachments"],
            json!([{
                "local_path": upload.path.to_string_lossy().to_string(),
                "filename": "report.txt",
                "mime": "text/plain",
            }])
        );
        assert!(queued.get("password").is_none());

        cleanup(harness).await;
    }

    #[tokio::test]
    async fn upload_discard_removes_the_stored_file() {
        let harness = harness().await;
        let upload = harness
            .server
            .uploads
            .save("a.txt", "text/plain", b"x")
            .await
            .unwrap();
        assert!(upload.path.exists());

        let response = harness
            .call(json!({ "metod": "upload_discard", "upload_id": upload.upload_id }))
            .await;
        assert_eq!(response["success"], true);
        assert!(!upload.path.exists());

        // A second discard reports the file as gone.
        let response = harness
            .call(json!({ "metod": "upload_discard", "upload_id": upload.upload_id }))
            .await;
        assert_eq!(response["code"], "not_found");
        assert_eq!(response["error"], ERR_ATTACHMENT_MISSING);

        cleanup(harness).await;
    }

    #[tokio::test]
    async fn send_message_rejects_an_oversized_attachment_set() {
        let harness = harness().await;
        harness.store.set_password(5, "local-secret").unwrap();

        // Two files whose combined size exceeds the total limit.
        let half = (MAX_ATTACHMENTS_BYTES / 2 + 1) as usize;
        let first = harness
            .server
            .uploads
            .save("a.bin", "application/octet-stream", &vec![0u8; half])
            .await
            .unwrap();
        let second = harness
            .server
            .uploads
            .save("b.bin", "application/octet-stream", &vec![0u8; half])
            .await
            .unwrap();

        let response = harness
            .call(json!({
                "metod": "send_message", "account_id": 5,
                "to": ["to@example.test"], "subject": "Hi", "body_html": "<p>Hi</p>",
                "attachments": [{ "upload_id": first.upload_id }, { "upload_id": second.upload_id }],
            }))
            .await;
        assert_eq!(response["error"], ERR_ATTACHMENTS_TOO_LARGE);

        // Nothing was queued and the worker was not asked.
        assert!(harness.server.db.peek_next_queued().await.unwrap().is_none());
        assert!(harness.requests().is_empty());

        cleanup(harness).await;
    }

    #[test]
    fn mime_and_filename_helpers() {
        assert_eq!(sanitize_filename("dir\\a b.txt"), "a b.txt");
        assert_eq!(sanitize_filename("/etc/passwd"), "passwd");
        assert_eq!(sanitize_filename(""), "");
        assert_eq!(mime_for(Some("image/png"), "x.bin"), "image/png");
        assert_eq!(mime_for(Some("application/octet-stream"), "pic.PNG"), "image/png");
        assert_eq!(mime_for(Some("text/plain; charset=utf-8"), "x"), "text/plain");
        assert_eq!(mime_for(None, "file.pdf"), "application/pdf");
        assert_eq!(mime_for(None, "noext"), "application/octet-stream");
        assert!(is_valid_upload_id("123e4567-e89b-12d3-a456-426614174000"));
        assert!(!is_valid_upload_id("../escape"));
        assert!(!is_valid_upload_id(""));
    }

    #[test]
    fn path_is_inside_accepts_only_contained_paths() {
        let root = std::env::temp_dir().join(format!("livepages-path-{}", uuid::Uuid::new_v4()));
        let base = root.join("mail");
        let foreign = root.join("other");
        std::fs::create_dir_all(&base).unwrap();
        std::fs::create_dir_all(&foreign).unwrap();
        let inside = base.join("att.txt");
        let outside = foreign.join("secret.txt");
        std::fs::write(&inside, b"x").unwrap();
        std::fs::write(&outside, b"x").unwrap();

        let canon_base = base.canonicalize().unwrap();

        // A plain file inside the base.
        assert!(path_is_inside(&canon_base, &inside.canonicalize().unwrap()));

        // A path with `..` that resolves back inside the base.
        let climbed = base.join("..").join("mail").join("att.txt");
        assert!(path_is_inside(&canon_base, &climbed.canonicalize().unwrap()));

        // A file outside the base.
        assert!(!path_is_inside(
            &canon_base,
            &outside.canonicalize().unwrap()
        ));

        // A symlink inside the base pointing outside resolves outside it.
        #[cfg(unix)]
        {
            let link = base.join("link.txt");
            std::os::unix::fs::symlink(&outside, &link).unwrap();
            assert!(!path_is_inside(&canon_base, &link.canonicalize().unwrap()));
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn safe_download_name_sanitizes() {
        assert_eq!(safe_download_name("my file.pdf"), "my%20file.pdf");
        assert_eq!(safe_download_name("файл.png"), "%D1%84%D0%B0%D0%B9%D0%BB.png");
        assert_eq!(safe_download_name("bad\"name.txt"), "bad%22name.txt");
        assert_eq!(safe_download_name("it's.txt"), "it%27s.txt");
        assert_eq!(safe_download_name("../x"), ".._x");
        assert_eq!(safe_download_name("a\\b"), "a_b");
        assert_eq!(safe_download_name("\u{7}file.txt"), "file.txt");
        assert_eq!(safe_download_name(""), "attachment");
    }

    #[test]
    fn disposition_for_selects_inline_only_for_raster_images() {
        assert_eq!(disposition_for("image/png", false), Disposition::Inline);
        assert_eq!(disposition_for("image/jpeg", false), Disposition::Inline);
        assert_eq!(disposition_for("image/gif", false), Disposition::Inline);
        assert_eq!(disposition_for("image/webp", false), Disposition::Inline);
        // SVG is active content — never inline.
        assert_eq!(
            disposition_for("image/svg+xml", false),
            Disposition::Attachment
        );
        assert_eq!(
            disposition_for("application/pdf", false),
            Disposition::Attachment
        );
        // An explicit download forces attachment even for images.
        assert_eq!(disposition_for("image/png", true), Disposition::Attachment);
    }

    #[tokio::test]
    async fn sse_event_formats_worker_events() {
        let value = json!({ "event": "mail_changed", "data": { "account_id": 1 } });
        let event = sse_event(&value).expect("an event with a name is converted");
        let response =
            Sse::new(stream::once(async move { Ok::<_, Infallible>(event) })).into_response();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let text = String::from_utf8(bytes.to_vec()).unwrap();
        assert!(text.contains("event: mail_changed"), "unexpected SSE: {text}");
        assert!(
            text.contains(r#"data: {"account_id":1}"#),
            "unexpected SSE: {text}"
        );

        // A line without an event name is ignored.
        assert!(sse_event(&json!({ "data": {} })).is_none());
    }
}
