"""Mail dispatcher (ADR-08 section 5.4): decide what to do with new INBOX mail before it is downloaded.

accept          download the whole message to disk (kept on the server)
accept_delete   download, VERIFY the local copy, and only then queue the removal on the server
delete          remove on the server without downloading anything

Removals are never executed inline: they go through the persistent queue (ops.py / pop3 ledger), so an interrupted
job can neither lose a message (nothing is queued before the local copy is verified) nor leave a server copy behind
forever (queued removals survive connection loss).
"""

from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Any, Callable

import attstore
import imap_sync
import mime_parse
import ops
import rawstore
import rules
import search
from db import Database, now
from errors import WorkerError

log = logging.getLogger("mail_worker.dispatcher")

PROGRESS_EVERY = 25
ACTIONS = ("accept", "accept_delete", "delete")


def _ts(value: Any) -> int | None:
    if value in (None, ""):
        return None
    if isinstance(value, (int, float)):
        return int(value)
    text = str(value).strip()
    if text.isdigit():
        return int(text)
    try:
        dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        raise WorkerError("invalid_params", f"Invalid date: {text}")
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return int(dt.timestamp())


def _like(term: str) -> str:
    return "%" + term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"


def pending_where(account_id: int, flt: dict | None) -> tuple[str, list]:
    where = "account_id=? AND state='pending'"
    args: list[Any] = [account_id]
    flt = flt or {}
    if flt.get("from"):
        where += " AND (from_email LIKE ? ESCAPE '\\' OR from_name LIKE ? ESCAPE '\\')"
        args += [_like(str(flt["from"]))] * 2
    if flt.get("subject"):
        where += " AND subject LIKE ? ESCAPE '\\'"
        args.append(_like(str(flt["subject"])))
    after, before = _ts(flt.get("after")), _ts(flt.get("before"))
    if after is not None:
        where += " AND date_ts>=?"
        args.append(after)
    if before is not None:
        where += " AND date_ts<?"
        args.append(before)
    if flt.get("has_attachments") is not None:
        where += " AND has_attachments=?"
        args.append(1 if flt["has_attachments"] else 0)
    return where, args


def pending_count(db: Database, account_id: int) -> int:
    return db.one("SELECT COUNT(*) n FROM messages WHERE account_id=? AND state='pending'", (account_id,))["n"]


def resolve_ids(db: Database, account_id: int, ids: Any, flt: Any) -> list[int]:
    if ids is not None:
        if not isinstance(ids, list) or not all(isinstance(i, int) and not isinstance(i, bool) for i in ids):
            raise WorkerError("invalid_params", "ids must be a list of integers")
        if not ids:
            return []
        marks = ",".join("?" for _ in ids)
        rows = db.query(f"SELECT id FROM messages WHERE account_id=? AND state='pending' AND id IN ({marks})",
                        [account_id, *ids])
        return [r["id"] for r in rows]
    if not isinstance(flt, dict):
        raise WorkerError("invalid_params", "ids or filter is required")
    where, args = pending_where(account_id, flt)
    return [r["id"] for r in db.query(f"SELECT id FROM messages WHERE {where} ORDER BY date_ts DESC, id DESC", args)]


class ImapBackend:
    protocol = "imap"

    def __init__(self, db: Database, client: Any, inbox: Any) -> None:
        self.db, self.client, self.inbox = db, client, inbox
        client.select_folder(inbox["name"], readonly=False)

    def fetch_raw(self, row: Any) -> bytes:
        if row["uid"] is None:
            raise rawstore.MessageGone()
        fetched = self.client.fetch([row["uid"]], ["BODY.PEEK[]"])
        data = fetched.get(row["uid"])
        raw = data.get(b"BODY[]") if data else None
        if raw is None:
            raise rawstore.MessageGone()
        return raw

    def schedule_remove(self, row: Any) -> None:
        if row["uid"] is not None:
            ops.enqueue(self.db, row["account_id"], "delete", row["folder_id"], row["uid"])


class Pop3Backend:
    protocol = "pop3"

    def __init__(self, db: Database, conn: Any, uidl_to_n: dict[str, int]) -> None:
        self.db, self.conn, self.uidl_to_n = db, conn, uidl_to_n

    def fetch_raw(self, row: Any) -> bytes:
        n = self.uidl_to_n.get(row["pop3_uidl"] or "")
        if n is None:
            raise rawstore.MessageGone()
        _resp, lines, _octets = self.conn.retr(n)
        return b"\r\n".join(lines) + b"\r\n"

    def schedule_remove(self, row: Any) -> None:
        ops.enqueue(self.db, row["account_id"], "pop3_dele", row["folder_id"], None, {"uidl": row["pop3_uidl"]})


def save_attachments(db: Database, account_id: int, message_pk: int, raw: bytes, parsed: dict, rule: dict) -> int:
    """Write the attachments of a message whose rule enables auto-saving (ADR-08 mail model section 3).

    Each attachment up to ``attachments_max_bytes`` (0 = no threshold) is written to disk and its local_path is
    recorded; anything larger stays available on demand. Inline images are saved too."""
    attstore.store_rows(db, message_pk, parsed)
    limit = rule["attachments_max_bytes"] or 0
    saved = 0
    for a in parsed["attachments"]:
        if limit and a["size"] > limit:
            continue
        part = mime_parse.extract_part(raw, a["part_num"])
        if part is None:
            continue
        path = attstore.materialize(db.data_dir, account_id, message_pk, a["part_num"], a["filename"], part["data"])
        db.run("UPDATE attachments SET local_path=?, downloaded_at=?, size=? WHERE message_pk=? AND part_num=?",
               (path, now(), len(part["data"]), message_pk, a["part_num"]))
        saved += 1
    return saved


def run_job(db: Database, backend: Any, account: Any, job: dict, emit: Callable[[str, dict], None] | None) -> dict:
    """Execute a dispatcher job. Connection failures propagate (the caller reconnects); everything that was
    already completed stays completed, the rest is still pending and can be applied again."""
    action, ids, job_id = job["action"], job["ids"], job["id"]
    total = len(ids)
    done = failed = 0
    errors: list[str] = []
    account_rules = rules.list_rules(db, account["id"])
    want_body = rules.needs_body(account_rules)

    def progress(error: str | None = None, finished: bool = False) -> None:
        if emit:
            data = {"job_id": job_id, "done": done, "total": total, "failed": failed, "finished": finished}
            if error:
                data["error"] = error
            emit("dispatcher_progress", data)

    try:
        for start in range(0, total, PROGRESS_EVERY):
            marks = ",".join("?" for _ in ids[start:start + PROGRESS_EVERY])
            rows = db.query(f"SELECT * FROM messages WHERE state='pending' AND id IN ({marks}) ORDER BY id",
                            ids[start:start + PROGRESS_EVERY])
            for row in rows:
                if action == "delete":
                    backend.schedule_remove(row)
                    rawstore.remove_raw(db.data_dir, row["raw_path"])      # a preview may have cached it
                    db.run("UPDATE messages SET state='rejected', raw_path=NULL WHERE id=?", (row["id"],))
                    done += 1
                    continue
                try:
                    raw = backend.fetch_raw(row)
                    # Rules decide the offline-storage policy; accept_delete always keeps the copy (the server
                    # copy is removed afterwards, so nothing else could be fetched later).
                    parsed = None
                    if want_body:
                        try:
                            parsed = mime_parse.parse_message(raw)
                        except Exception:
                            parsed = None
                    body_text = (parsed["body_text"] or "") if parsed else ""
                    rule = rules.pick_rule(rules.context_from_row(row, body_text), account_rules)
                    rule_id = rule["id"] if rule else None
                    store = rules.keep_raw(rule, row["date_ts"]) or action == "accept_delete"
                    rel = None
                    if store:
                        rel = rawstore.store_raw(db.data_dir, row["account_id"], row["id"], raw)
                        rawstore.verify_raw(db.data_dir, rel, raw, row["size"], row["message_id"])
                except rawstore.MessageGone:
                    db.run("UPDATE messages SET state='expunged' WHERE id=?", (row["id"],))
                    failed += 1
                    errors.append("A message no longer exists on the server")
                    continue
                except rawstore.Incomplete as exc:
                    rawstore.remove_raw(db.data_dir, rawstore.rel_path(row["account_id"], row["id"]))
                    failed += 1
                    errors.append(f"Message {row['id']} was not saved: {exc}")
                    continue
                if rel is not None:
                    search.index_raw(db, row["id"], raw)
                if rule and rule["save_attachments"]:
                    if parsed is None:
                        try:
                            parsed = mime_parse.parse_message(raw)
                        except Exception:
                            parsed = None
                    if parsed is not None:
                        try:
                            save_attachments(db, row["account_id"], row["id"], raw, parsed, rule)
                        except Exception as exc:                       # attachments never fail the message accept
                            log.warning("attachments of message %s were not saved (%s)", row["id"],
                                        type(exc).__name__)
                with db.tx() as c:
                    c.execute("UPDATE messages SET state='accepted', raw_path=?, body_state=?, rule_id=? WHERE id=?",
                              (rel, "raw" if rel else "none", rule_id, row["id"]))
                    if action == "accept_delete":
                        backend.schedule_remove(row)          # queued only after the copy is verified
                        if backend.protocol == "imap":
                            c.execute("UPDATE messages SET uid=NULL WHERE id=?", (row["id"],))
                done += 1
            progress()
    except Exception as exc:
        progress(str(exc) or type(exc).__name__, finished=True)
        raise
    finally:
        folders = {r["folder_id"] for r in db.query(
            "SELECT DISTINCT folder_id FROM messages WHERE account_id=?", (account["id"],))}
        for folder_id in folders:
            imap_sync.recount_folder(db, folder_id)
    progress(errors[0] if errors else None, finished=True)
    if emit:
        emit("mail_changed", {"account_id": account["id"], "kind": "folders"})
        emit("dispatcher_pending", {"account_id": account["id"], "count": pending_count(db, account["id"])})
    return {"done": done, "failed": failed, "errors": errors[:5]}
