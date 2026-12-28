// database.rs — local agent storage (SQLite via sqlx).
//
// The outbox stores the original email_send params so that Rust does not duplicate
// the Python worker contract. The SMTP password is kept only in the agent's local DB.

use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use serde_json::Value;
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteRow};
use sqlx::{Row, SqlitePool};
use tokio::sync::Mutex;
use tracing::info;

const INTERRUPTED_SEND_ERROR: &str =
    "Agent restarted while email was sending; delivery status is unknown. Check the Sent folder before retrying.";

/// Agent data storage.
pub struct Database {
    /// Path to the SQLite file (agent.db).
    pub path: PathBuf,
    pool: SqlitePool,
    pub(crate) outbox_processing: Mutex<()>,
}

#[derive(Debug, Clone)]
pub struct OutboxItem {
    pub id: i64,
    pub request_id: String,
    pub account_id: i64,
    pub status: String,
    pub attempts: i64,
    pub created_at: i64,
    pub last_attempt: Option<i64>,
    pub message_id: Option<String>,
    pub error: Option<String>,
    pub partial_delivery: bool,
    pub result: Option<Value>,
}

#[derive(Debug, Clone)]
pub struct ClaimedOutboxItem {
    pub item: OutboxItem,
    pub params: Value,
}

#[derive(Debug, Clone)]
pub struct EnqueueResult {
    pub id: i64,
    /// Cached worker response for a duplicate request_id that already finished.
    pub cached_result: Option<Value>,
    /// True when the request was cancelled before enqueue: nothing was queued.
    pub cancelled: bool,
}

impl Database {
    /// Opens the database and creates the tables required by the current stages.
    pub async fn open(data_dir: &Path) -> Result<Self> {
        std::fs::create_dir_all(data_dir)
            .with_context(|| format!("Cannot create data dir: {data_dir:?}"))?;

        let path = data_dir.join("agent.db");
        let options = SqliteConnectOptions::new()
            .filename(&path)
            .create_if_missing(true)
            .foreign_keys(true)
            .journal_mode(SqliteJournalMode::Wal)
            .busy_timeout(Duration::from_secs(5));
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await
            .with_context(|| format!("Cannot open SQLite database: {path:?}"))?;

        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS outbox (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                request_id TEXT NOT NULL UNIQUE,
                account_id INTEGER NOT NULL CHECK (account_id > 0),
                payload_json TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'queued'
                    CHECK (status IN ('queued', 'sending', 'sent', 'failed', 'cancelled')),
                attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
                created_at INTEGER NOT NULL,
                last_attempt INTEGER,
                message_id TEXT,
                error TEXT,
                partial_delivery INTEGER NOT NULL DEFAULT 0
                    CHECK (partial_delivery IN (0, 1)),
                result_json TEXT
            )
            "#,
        )
        .execute(&pool)
        .await
        .context("Cannot create SQLite outbox table")?;
        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS cancelled_requests (
                request_id TEXT PRIMARY KEY,
                created_at INTEGER NOT NULL
            )
            "#,
        )
        .execute(&pool)
        .await
        .context("Cannot create SQLite cancelled_requests table")?;
        sqlx::query(
            r#"
            CREATE TABLE IF NOT EXISTS pending_sent_refs (
                request_id TEXT PRIMARY KEY,
                payload_json TEXT NOT NULL,
                created_at INTEGER NOT NULL
            )
            "#,
        )
        .execute(&pool)
        .await
        .context("Cannot create SQLite pending_sent_refs table")?;

        migrate_outbox_cancelled(&pool).await?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS idx_outbox_status_created ON outbox(status, created_at, id)",
        )
        .execute(&pool)
        .await
        .context("Cannot create SQLite outbox index")?;

        recover_interrupted_sends(&pool).await?;
        info!("SQLite database ready at {path:?}");

        Ok(Self {
            path,
            pool,
            outbox_processing: Mutex::new(()),
        })
    }

    /// Persists an email_send command. Repeated request IDs are idempotent.
    pub async fn enqueue_email(&self, request_id: &str, params: Value) -> Result<EnqueueResult> {
        if request_id.trim().is_empty() {
            bail!("email_send request_id is required");
        }
        // The column stores the local mailbox id when the email was prepared for
        // one, otherwise the server account id (throttling must not mix mailboxes).
        let account_id = crate::mail_send::outbox_account_id(&params)
            .ok_or_else(|| anyhow!("email_send account_id must be a positive integer"))?;
        if !params.is_object() {
            bail!("email_send params must be a JSON object");
        }

        let cancelled: Option<i64> =
            sqlx::query_scalar("SELECT 1 FROM cancelled_requests WHERE request_id = ?")
                .bind(request_id)
                .fetch_optional(&self.pool)
                .await
                .context("Could not read cancellation markers")?;
        if cancelled.is_some() {
            return Ok(EnqueueResult {
                id: 0,
                cached_result: None,
                cancelled: true,
            });
        }

        let payload_json = serde_json::to_string(&params)?;
        let created_at = chrono::Utc::now().timestamp();

        let inserted = sqlx::query(
            r#"
            INSERT INTO outbox (request_id, account_id, payload_json, created_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(request_id) DO NOTHING
            "#,
        )
        .bind(request_id)
        .bind(account_id)
        .bind(&payload_json)
        .bind(created_at)
        .execute(&self.pool)
        .await
        .context("Cannot enqueue email")?;

        if inserted.rows_affected() == 1 {
            return Ok(EnqueueResult {
                id: inserted.last_insert_rowid(),
                cached_result: None,
                cancelled: false,
            });
        }

        let existing = sqlx::query(
            "SELECT id, account_id, payload_json, status, result_json FROM outbox WHERE request_id = ?",
        )
        .bind(request_id)
        .fetch_one(&self.pool)
        .await
        .context("Could not read existing email request")?;
        let existing_account_id: i64 = existing.try_get("account_id")?;
        let existing_payload: String = existing.try_get("payload_json")?;
        let existing_status: String = existing.try_get("status")?;
        let expected_payload = if existing_status == "sent" {
            sanitized_payload(&params)?
        } else {
            payload_json
        };
        if existing_account_id != account_id || existing_payload != expected_payload {
            bail!("email_send request_id was reused with different payload");
        }
        let cached_result: Option<String> = existing.try_get("result_json")?;

        Ok(EnqueueResult {
            id: existing.try_get("id")?,
            cached_result: cached_result
                .map(|value| serde_json::from_str(&value))
                .transpose()
                .context("Stored email response is invalid JSON")?,
            cancelled: false,
        })
    }

    /// Cancels a queued email by request id. Returns true when the request is
    /// (now) cancelled: a queued item is moved to 'cancelled', an unknown request
    /// id is remembered so a late `email_send` never enters the queue. An item
    /// already sending/sent/failed cannot be cancelled and returns false.
    /// The operation is idempotent.
    pub async fn cancel_request(&self, request_id: &str) -> Result<bool> {
        if request_id.trim().is_empty() {
            bail!("email_cancel request_id is required");
        }
        let updated = sqlx::query(
            "UPDATE outbox SET status = 'cancelled' WHERE request_id = ? AND status = 'queued'",
        )
        .bind(request_id)
        .execute(&self.pool)
        .await
        .context("Could not cancel queued email")?;
        if updated.rows_affected() == 1 {
            return Ok(true);
        }

        let existing: Option<String> =
            sqlx::query_scalar("SELECT status FROM outbox WHERE request_id = ?")
                .bind(request_id)
                .fetch_optional(&self.pool)
                .await
                .context("Could not read outbox status while cancelling")?;
        match existing.as_deref() {
            Some("cancelled") | Some("queued") => Ok(true),
            Some(_) => Ok(false),
            None => {
                let created_at = chrono::Utc::now().timestamp();
                sqlx::query(
                    "INSERT INTO cancelled_requests (request_id, created_at) VALUES (?, ?) \
                     ON CONFLICT(request_id) DO NOTHING",
                )
                .bind(request_id)
                .bind(created_at)
                .execute(&self.pool)
                .await
                .context("Could not record cancellation marker")?;
                Ok(true)
            }
        }
    }

    /// Persists a sent_ref_add command that could not be delivered to the worker yet.
    pub async fn save_pending_sent_ref(&self, request_id: &str, payload: &Value) -> Result<()> {
        let payload_json = serde_json::to_string(payload)?;
        let created_at = chrono::Utc::now().timestamp();
        sqlx::query(
            "INSERT INTO pending_sent_refs (request_id, payload_json, created_at) VALUES (?, ?, ?) \
             ON CONFLICT(request_id) DO UPDATE SET payload_json = excluded.payload_json",
        )
        .bind(request_id)
        .bind(&payload_json)
        .bind(created_at)
        .execute(&self.pool)
        .await
        .context("Could not persist pending sent_ref")?;
        Ok(())
    }

    /// Lists queued sent_ref_add commands in insertion order.
    pub async fn list_pending_sent_refs(&self) -> Result<Vec<(String, Value)>> {
        let rows = sqlx::query(
            "SELECT request_id, payload_json FROM pending_sent_refs ORDER BY created_at, request_id",
        )
        .fetch_all(&self.pool)
        .await
        .context("Could not list pending sent_refs")?;
        rows.iter()
            .map(|row| {
                let request_id: String = row.try_get("request_id")?;
                let payload: String = row.try_get("payload_json")?;
                let value = serde_json::from_str(&payload)
                    .context("Stored pending sent_ref payload is invalid JSON")?;
                Ok((request_id, value))
            })
            .collect()
    }

    /// Removes a sent_ref_add command after the worker accepted it.
    pub async fn delete_pending_sent_ref(&self, request_id: &str) -> Result<()> {
        sqlx::query("DELETE FROM pending_sent_refs WHERE request_id = ?")
            .bind(request_id)
            .execute(&self.pool)
            .await
            .context("Could not delete pending sent_ref")?;
        Ok(())
    }

    /// Atomically marks the oldest queued email as sending and increments attempts.
    pub async fn claim_next_email(&self) -> Result<Option<ClaimedOutboxItem>> {
        let now = chrono::Utc::now().timestamp();
        let row = sqlx::query(
            r#"
            UPDATE outbox
            SET status = 'sending', attempts = attempts + 1, last_attempt = ?
            WHERE id = (
                SELECT id FROM outbox
                WHERE status = 'queued'
                ORDER BY created_at, id
                LIMIT 1
            )
            AND status = 'queued'
            RETURNING id, request_id, account_id, payload_json, status, attempts,
                      created_at, last_attempt, message_id, error,
                      partial_delivery, result_json
            "#,
        )
        .bind(now)
        .fetch_optional(&self.pool)
        .await
        .context("Could not claim next email from outbox")?;

        row.map(|row| {
            let payload: String = row.try_get("payload_json")?;
            let params =
                serde_json::from_str(&payload).context("Stored email payload is invalid JSON")?;
            Ok(ClaimedOutboxItem {
                item: map_outbox_item(&row)?,
                params,
            })
        })
        .transpose()
    }

    /// Reads the payload of the oldest queued item without claiming it.
    /// Used by throttling: the pause parameters are known before the record is claimed,
    /// so the email does not stay in the 'sending' status while waiting.
    pub async fn peek_next_queued(&self) -> Result<Option<Value>> {
        let row = sqlx::query(
            "SELECT payload_json FROM outbox WHERE status = 'queued' ORDER BY created_at, id LIMIT 1",
        )
        .fetch_optional(&self.pool)
        .await
        .context("Could not peek next queued email")?;

        match row {
            Some(row) => {
                let payload: String = row.try_get("payload_json")?;
                Ok(Some(
                    serde_json::from_str(&payload)
                        .context("Stored email payload is invalid JSON")?,
                ))
            }
            None => Ok(None),
        }
    }

    /// Number of successful sends of an account within the window and the time of the oldest of them.
    /// Returns `(count, oldest_unix_ts)`; oldest = None if there are no sends.
    pub async fn sent_window_stats(
        &self,
        account_id: i64,
        since: i64,
    ) -> Result<(i64, Option<i64>)> {
        let row = sqlx::query(
            r#"
            SELECT COUNT(*) AS cnt, MIN(last_attempt) AS oldest
            FROM outbox
            WHERE account_id = ? AND status = 'sent'
              AND last_attempt IS NOT NULL AND last_attempt >= ?
            "#,
        )
        .bind(account_id)
        .bind(since)
        .fetch_one(&self.pool)
        .await
        .context("Could not count sent emails in window")?;

        Ok((row.try_get("cnt")?, row.try_get("oldest")?))
    }

    /// Time of the last send attempt for the account (unix ts).
    /// Only sent/sending are counted: failed attempts do not create a pause.
    pub async fn last_send_attempt(&self, account_id: i64) -> Result<Option<i64>> {
        let row = sqlx::query(
            "SELECT MAX(last_attempt) AS last FROM outbox \
             WHERE account_id = ? AND status IN ('sent', 'sending')",
        )
        .bind(account_id)
        .fetch_one(&self.pool)
        .await
        .context("Could not read last send attempt")?;
        Ok(row.try_get("last")?)
    }

    /// Marks a successful send and clears the no-longer-needed SMTP password.
    pub async fn mark_email_sent(&self, id: i64, result: &Value) -> Result<()> {
        let result_json = serde_json::to_string(result)?;
        let message_id = result
            .get("message_id")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let payload =
            sqlx::query("SELECT payload_json FROM outbox WHERE id = ? AND status = 'sending'")
                .bind(id)
                .fetch_optional(&self.pool)
                .await
                .context("Could not read email payload before completing send")?
                .ok_or_else(|| {
                    anyhow!("Outbox item {id} is not in the expected state (sending)")
                })?;
        let payload_json: String = payload.try_get("payload_json")?;
        let params: Value =
            serde_json::from_str(&payload_json).context("Stored email payload is invalid JSON")?;
        let payload_json = sanitized_payload(&params)?;
        let updated = sqlx::query(
            r#"
            UPDATE outbox
            SET status = 'sent', payload_json = ?, message_id = ?,
                error = NULL, partial_delivery = 0, result_json = ?
            WHERE id = ? AND status = 'sending'
            "#,
        )
        .bind(payload_json)
        .bind(message_id)
        .bind(result_json)
        .bind(id)
        .execute(&self.pool)
        .await
        .context("Could not mark email as sent")?;
        require_outbox_update(updated.rows_affected(), id, "sending")?;
        Ok(())
    }

    /// Records a failed/partially delivered send without logging its payload.
    pub async fn mark_email_failed(
        &self,
        id: i64,
        error: &str,
        partial_delivery: bool,
        result: &Value,
    ) -> Result<()> {
        let result_json = serde_json::to_string(result)?;
        let error = truncate_error(error);
        let updated = sqlx::query(
            r#"
            UPDATE outbox
            SET status = 'failed', error = ?, partial_delivery = ?, result_json = ?
            WHERE id = ? AND status = 'sending'
            "#,
        )
        .bind(error)
        .bind(partial_delivery)
        .bind(result_json)
        .bind(id)
        .execute(&self.pool)
        .await
        .context("Could not mark email as failed")?;
        require_outbox_update(updated.rows_affected(), id, "sending")?;
        Ok(())
    }

    /// Requeues a failed item only after an explicit retry request.
    pub async fn retry_email(&self, id: i64) -> Result<()> {
        let updated = sqlx::query(
            r#"
            UPDATE outbox
            SET status = 'queued', error = NULL, partial_delivery = 0, result_json = NULL
            WHERE id = ? AND status = 'failed' AND payload_json != '{}'
            "#,
        )
        .bind(id)
        .execute(&self.pool)
        .await
        .context("Could not retry email")?;
        require_outbox_update(updated.rows_affected(), id, "failed and retryable")?;
        Ok(())
    }

    /// Returns queue metadata without exposing saved email payloads or credentials.
    pub async fn list_outbox(&self, limit: i64) -> Result<Vec<OutboxItem>> {
        let limit = limit.clamp(1, 500);
        let rows = sqlx::query(
            r#"
            SELECT id, request_id, account_id, status, attempts, created_at,
                   last_attempt, message_id, error, partial_delivery, result_json
            FROM outbox
            ORDER BY created_at DESC, id DESC
            LIMIT ?
            "#,
        )
        .bind(limit)
        .fetch_all(&self.pool)
        .await
        .context("Could not list email outbox")?;

        rows.iter().map(map_outbox_item).collect()
    }
}

/// Adds the 'cancelled' status to the outbox CHECK constraint. SQLite cannot
/// alter a CHECK, so the table is rebuilt once, guarded by `PRAGMA user_version`.
/// Existing rows keep their data and status; only the constraint changes.
async fn migrate_outbox_cancelled(pool: &SqlitePool) -> Result<()> {
    let version: i64 = sqlx::query_scalar("PRAGMA user_version")
        .fetch_one(pool)
        .await
        .context("Could not read SQLite schema version")?;
    if version >= 1 {
        return Ok(());
    }

    let mut tx = pool
        .begin()
        .await
        .context("Could not start outbox migration")?;
    sqlx::query("ALTER TABLE outbox RENAME TO outbox_migration_old")
        .execute(&mut *tx)
        .await
        .context("Could not rename outbox during migration")?;
    sqlx::query(
        r#"
        CREATE TABLE outbox (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            request_id TEXT NOT NULL UNIQUE,
            account_id INTEGER NOT NULL CHECK (account_id > 0),
            payload_json TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'queued'
                CHECK (status IN ('queued', 'sending', 'sent', 'failed', 'cancelled')),
            attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
            created_at INTEGER NOT NULL,
            last_attempt INTEGER,
            message_id TEXT,
            error TEXT,
            partial_delivery INTEGER NOT NULL DEFAULT 0
                CHECK (partial_delivery IN (0, 1)),
            result_json TEXT
        )
        "#,
    )
    .execute(&mut *tx)
    .await
    .context("Could not recreate outbox during migration")?;
    sqlx::query(
        r#"
        INSERT INTO outbox (id, request_id, account_id, payload_json, status, attempts,
                            created_at, last_attempt, message_id, error, partial_delivery, result_json)
        SELECT id, request_id, account_id, payload_json, status, attempts,
               created_at, last_attempt, message_id, error, partial_delivery, result_json
        FROM outbox_migration_old
        "#,
    )
    .execute(&mut *tx)
    .await
    .context("Could not copy outbox rows during migration")?;
    sqlx::query("DROP TABLE outbox_migration_old")
        .execute(&mut *tx)
        .await
        .context("Could not drop old outbox during migration")?;
    sqlx::query("PRAGMA user_version = 1")
        .execute(&mut *tx)
        .await
        .context("Could not bump SQLite schema version")?;
    tx.commit()
        .await
        .context("Could not commit outbox migration")?;
    Ok(())
}

async fn recover_interrupted_sends(pool: &SqlitePool) -> Result<()> {
    let result = serde_json::json!({
        "success": false,
        "error": INTERRUPTED_SEND_ERROR,
    });
    sqlx::query(
        r#"
        UPDATE outbox
        SET status = 'failed', error = ?, result_json = ?, partial_delivery = 0
        WHERE status = 'sending'
        "#,
    )
    .bind(INTERRUPTED_SEND_ERROR)
    .bind(serde_json::to_string(&result)?)
    .execute(pool)
    .await
    .context("Could not recover interrupted email sends")?;
    Ok(())
}

fn map_outbox_item(row: &SqliteRow) -> Result<OutboxItem> {
    let result_json: Option<String> = row.try_get("result_json")?;
    Ok(OutboxItem {
        id: row.try_get("id")?,
        request_id: row.try_get("request_id")?,
        account_id: row.try_get("account_id")?,
        status: row.try_get("status")?,
        attempts: row.try_get("attempts")?,
        created_at: row.try_get("created_at")?,
        last_attempt: row.try_get("last_attempt")?,
        message_id: row.try_get("message_id")?,
        error: row.try_get("error")?,
        partial_delivery: row.try_get("partial_delivery")?,
        result: result_json
            .map(|value| serde_json::from_str(&value))
            .transpose()
            .context("Stored email result is invalid JSON")?,
    })
}

fn sanitized_payload(params: &Value) -> Result<String> {
    let mut params = params.clone();
    if let Some(object) = params.as_object_mut() {
        object.insert("password".to_string(), Value::String(String::new()));
    }
    serde_json::to_string(&params).context("Could not encode email payload")
}

fn require_outbox_update(rows_affected: u64, id: i64, expected_status: &str) -> Result<()> {
    if rows_affected == 0 {
        bail!("Outbox item {id} update affected no rows; expected state {expected_status}");
    }
    Ok(())
}

fn truncate_error(error: &str) -> String {
    const MAX_ERROR_CHARS: usize = 4000;
    let mut value: String = error.chars().take(MAX_ERROR_CHARS).collect();
    if error.chars().count() > MAX_ERROR_CHARS {
        value.push_str("...");
    }
    value
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_dir() -> PathBuf {
        std::env::temp_dir().join(format!("livepages-db-test-{}", uuid::Uuid::new_v4()))
    }

    fn email_params() -> Value {
        serde_json::json!({
            "account_id": 7,
            "smtp_host": "smtp.example.test",
            "smtp_port": 465,
            "smtp_enc": "ssl",
            "username": "sender@example.test",
            "password": "test-secret",
            "from_email": "sender@example.test",
            "to": [{"email": "recipient@example.test"}],
            "subject": "Test",
            "body_html": "<p>Test</p>",
            "attachments": []
        })
    }

    #[tokio::test]
    async fn outbox_is_idempotent_and_records_success() {
        let dir = test_dir();
        let db = Database::open(&dir).await.unwrap();

        let first = db.enqueue_email("request-1", email_params()).await.unwrap();
        let duplicate = db.enqueue_email("request-1", email_params()).await.unwrap();
        assert_eq!(first.id, duplicate.id);
        assert!(duplicate.cached_result.is_none());

        let mut changed = email_params();
        changed["subject"] = Value::String("Different".to_string());
        assert!(db
            .enqueue_email("request-1", changed.clone())
            .await
            .is_err());

        let claimed = db.claim_next_email().await.unwrap().unwrap();
        assert_eq!(claimed.item.status, "sending");
        assert_eq!(claimed.item.attempts, 1);
        assert_eq!(claimed.params["password"], "test-secret");

        let result = serde_json::json!({
            "success": true,
            "message_id": "<test@example.test>"
        });
        db.mark_email_sent(claimed.item.id, &result).await.unwrap();
        assert!(db.claim_next_email().await.unwrap().is_none());

        let duplicate = db.enqueue_email("request-1", email_params()).await.unwrap();
        assert_eq!(duplicate.cached_result, Some(result));
        assert!(db.enqueue_email("request-1", changed).await.is_err());

        let rows = db.list_outbox(20).await.unwrap();
        assert_eq!(rows[0].status, "sent");
        assert_eq!(rows[0].message_id.as_deref(), Some("<test@example.test>"));
        assert_eq!(rows[0].result, duplicate.cached_result);

        db.pool.close().await;
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn failed_email_requires_explicit_retry_and_counts_attempts() {
        let dir = test_dir();
        let db = Database::open(&dir).await.unwrap();
        let queued = db.enqueue_email("request-2", email_params()).await.unwrap();
        let first = db.claim_next_email().await.unwrap().unwrap();
        let failure = serde_json::json!({
            "success": false,
            "partial_delivery": true,
            "error": "some recipients were refused"
        });
        db.mark_email_failed(
            first.item.id,
            "some recipients were refused",
            true,
            &failure,
        )
        .await
        .unwrap();

        assert!(db.claim_next_email().await.unwrap().is_none());
        db.retry_email(queued.id).await.unwrap();
        let second = db.claim_next_email().await.unwrap().unwrap();
        assert_eq!(second.item.attempts, 2);
        assert!(!second.item.partial_delivery);

        db.pool.close().await;
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn interrupted_send_is_not_retried_automatically() {
        let dir = test_dir();
        let db = Database::open(&dir).await.unwrap();
        let queued = db.enqueue_email("request-3", email_params()).await.unwrap();
        db.claim_next_email().await.unwrap().unwrap();
        db.pool.close().await;

        let reopened = Database::open(&dir).await.unwrap();
        let rows = reopened.list_outbox(20).await.unwrap();
        assert_eq!(rows[0].status, "failed");
        assert!(rows[0]
            .error
            .as_deref()
            .unwrap()
            .contains("status is unknown"));
        assert!(rows[0].result.is_some());
        assert!(reopened.claim_next_email().await.unwrap().is_none());
        assert!(reopened.retry_email(queued.id).await.is_ok());

        reopened.pool.close().await;
        drop(reopened);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn migration_preserves_rows_and_adds_cancelled_status() {
        let dir = test_dir();
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("agent.db");
        let options = SqliteConnectOptions::new()
            .filename(&path)
            .create_if_missing(true);
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await
            .unwrap();
        sqlx::query(
            r#"
            CREATE TABLE outbox (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                request_id TEXT NOT NULL UNIQUE,
                account_id INTEGER NOT NULL CHECK (account_id > 0),
                payload_json TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'queued'
                    CHECK (status IN ('queued', 'sending', 'sent', 'failed')),
                attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
                created_at INTEGER NOT NULL,
                last_attempt INTEGER,
                message_id TEXT,
                error TEXT,
                partial_delivery INTEGER NOT NULL DEFAULT 0
                    CHECK (partial_delivery IN (0, 1)),
                result_json TEXT
            )
            "#,
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO outbox (request_id, account_id, payload_json, status, created_at, message_id) \
             VALUES ('old-1', 5, '{}', 'sent', 1, '<old@example.test>')",
        )
        .execute(&pool)
        .await
        .unwrap();
        pool.close().await;

        let db = Database::open(&dir).await.unwrap();
        let rows = db.list_outbox(20).await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].request_id, "old-1");
        assert_eq!(rows[0].status, "sent");
        assert_eq!(rows[0].message_id.as_deref(), Some("<old@example.test>"));

        // The rebuilt constraint now accepts the 'cancelled' status.
        let enqueued = db.enqueue_email("new-1", email_params()).await.unwrap();
        assert!(db.cancel_request("new-1").await.unwrap());
        let rows = db.list_outbox(20).await.unwrap();
        let status = rows
            .iter()
            .find(|row| row.id == enqueued.id)
            .map(|row| row.status.clone())
            .unwrap();
        assert_eq!(status, "cancelled");

        db.pool.close().await;
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn cancel_request_states_are_idempotent() {
        let dir = test_dir();
        let db = Database::open(&dir).await.unwrap();

        // Unknown request id -> marker; a late email_send is not queued.
        assert!(db.cancel_request("unknown-1").await.unwrap());
        assert!(db.cancel_request("unknown-1").await.unwrap());
        let blocked = db.enqueue_email("unknown-1", email_params()).await.unwrap();
        assert!(blocked.cancelled);
        assert!(db.claim_next_email().await.unwrap().is_none());

        // Queued -> cancelled; idempotent.
        db.enqueue_email("queued-1", email_params()).await.unwrap();
        assert!(db.cancel_request("queued-1").await.unwrap());
        assert!(db.cancel_request("queued-1").await.unwrap());
        assert!(db.claim_next_email().await.unwrap().is_none());

        // Sending -> not cancellable.
        db.enqueue_email("sending-1", email_params()).await.unwrap();
        db.claim_next_email().await.unwrap().unwrap();
        assert!(!db.cancel_request("sending-1").await.unwrap());

        // Sent -> not cancellable.
        db.enqueue_email("sent-1", email_params()).await.unwrap();
        let claimed = db.claim_next_email().await.unwrap().unwrap();
        db.mark_email_sent(
            claimed.item.id,
            &serde_json::json!({"success": true, "message_id": "<x@y>"}),
        )
        .await
        .unwrap();
        assert!(!db.cancel_request("sent-1").await.unwrap());

        // Failed -> not cancellable.
        db.enqueue_email("failed-1", email_params()).await.unwrap();
        let claimed = db.claim_next_email().await.unwrap().unwrap();
        db.mark_email_failed(
            claimed.item.id,
            "boom",
            false,
            &serde_json::json!({"success": false}),
        )
        .await
        .unwrap();
        assert!(!db.cancel_request("failed-1").await.unwrap());

        db.pool.close().await;
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn pending_sent_refs_round_trip() {
        let dir = test_dir();
        let db = Database::open(&dir).await.unwrap();
        let payload = serde_json::json!({"account_id": 3, "message_id": "<m@x>"});
        db.save_pending_sent_ref("ref-1", &payload).await.unwrap();
        db.save_pending_sent_ref("ref-1", &payload).await.unwrap();
        let rows = db.list_pending_sent_refs().await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].0, "ref-1");
        assert_eq!(rows[0].1, payload);
        db.delete_pending_sent_ref("ref-1").await.unwrap();
        assert!(db.list_pending_sent_refs().await.unwrap().is_empty());

        db.pool.close().await;
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
