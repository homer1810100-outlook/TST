"""Pending operations: local user intent that must reach the mail server (ADR-08 section 5.5 item 6, 8, 9).

Every action in the mail window is applied to mail.db at once and queued here. The queue is persistent, so an
action survives a dropped connection or a restart and is applied as soon as a connection exists.
"""

from __future__ import annotations

import html
import imaplib
import json
import logging
import os
import re
import socket
from datetime import datetime, timezone
from email.message import EmailMessage
from email.utils import formataddr, formatdate
from typing import Any

from imapclient import IMAPClient
from imapclient.exceptions import IMAPClientAbortError, IMAPClientError

from db import Database, now
from errors import WorkerError
import imap_sync

log = logging.getLogger("mail_worker.ops")

MAX_ATTEMPTS = 5
CHUNK = 500


def enqueue(db: Database, account_id: int, kind: str, folder_id: int | None = None,
            uid: int | None = None, payload: dict | None = None) -> None:
    db.run(
        "INSERT INTO pending_ops (account_id, folder_id, uid, kind, payload, created_at) VALUES (?,?,?,?,?,?)",
        (account_id, folder_id, uid, kind, json.dumps(payload or {}), now()),
    )


def pending_for_folder(db: Database, account_id: int, folder_id: int) -> dict[int, set[str]]:
    """uid -> kinds of unfinished operations (used so that server flags never overwrite local intent)."""
    out: dict[int, set[str]] = {}
    for r in db.query("SELECT uid, kind FROM pending_ops WHERE account_id=? AND folder_id=? AND uid IS NOT NULL",
                      (account_id, folder_id)):
        out.setdefault(int(r["uid"]), set()).add(r["kind"])
    return out


def is_connection_error(exc: BaseException) -> bool:
    return isinstance(exc, (imaplib.IMAP4.abort, IMAPClientAbortError, OSError, socket.timeout, TimeoutError))


def _html_to_text(markup: str) -> str:
    text = re.sub(r"(?is)<(script|style).*?</\1>", " ", markup or "")
    text = re.sub(r"(?i)<br\s*/?>|</p>|</div>|</li>|</tr>", "\n", text)
    text = re.sub(r"<[^>]+>", " ", text)
    return re.sub(r"[ \t]+", " ", html.unescape(text)).strip()


def build_draft_mime(account: Any, row: Any) -> bytes:
    msg = EmailMessage()
    msg["From"] = formataddr((account["display_name"] or "", account["email"]))
    to = json.loads(row["to_json"] or "[]")
    cc = json.loads(row["cc_json"] or "[]")
    if to:
        msg["To"] = ", ".join(formataddr((a.get("name", ""), a["email"])) for a in to)
    if cc:
        msg["Cc"] = ", ".join(formataddr((a.get("name", ""), a["email"])) for a in cc)
    msg["Subject"] = row["subject"] or ""
    msg["Date"] = formatdate(row["date_ts"], localtime=False)
    msg["Message-ID"] = row["message_id"]
    if row["in_reply_to"]:
        msg["In-Reply-To"] = row["in_reply_to"]
    body_html = row["body_html"] or ""
    msg.set_content(_html_to_text(body_html) or " ")
    msg.add_alternative(body_html or "<p></p>", subtype="html")
    return msg.as_bytes()


def apply_pending_ops(db: Database, client: IMAPClient, account: Any, emit=None) -> set[int]:
    """Apply queued operations in order (consecutive removals in one folder are sent as one command).
    Connection problems propagate (the operation stays queued); server-side refusals are retried up to
    MAX_ATTEMPTS and then dropped with a recorded error."""
    touched: set[int] = set()
    selected: int | None = None
    rows = db.query("SELECT * FROM pending_ops WHERE account_id=? AND kind!='pop3_dele' ORDER BY id", (account["id"],))
    i = 0
    while i < len(rows):
        group = [rows[i]]
        if rows[i]["kind"] == "delete" and rows[i]["uid"] is not None:
            while (i + len(group) < len(rows) and len(group) < CHUNK
                   and rows[i + len(group)]["kind"] == "delete"
                   and rows[i + len(group)]["uid"] is not None
                   and rows[i + len(group)]["folder_id"] == rows[i]["folder_id"]):
                group.append(rows[i + len(group)])
        i += len(group)
        try:
            if group[0]["kind"] == "delete" and group[0]["uid"] is not None:
                selected = _apply_delete_group(db, client, group, touched, selected)
            else:
                selected = _apply(db, client, account, group[0], touched, selected)
            marks = ",".join("?" for _ in group)
            db.run(f"DELETE FROM pending_ops WHERE id IN ({marks})", [op["id"] for op in group])
        except Exception as exc:
            if is_connection_error(exc):
                raise imap_sync.map_imap_error(exc) from exc
            if not isinstance(exc, (IMAPClientError, imaplib.IMAP4.error)):
                raise
            selected = None
            for op in group:
                attempts = op["attempts"] + 1
                if attempts >= MAX_ATTEMPTS:
                    log.warning("dropping %s after %d failed attempts: %s", op["kind"], attempts, type(exc).__name__)
                    db.run("DELETE FROM pending_ops WHERE id=?", (op["id"],))
                    db.run("UPDATE accounts SET last_error=? WHERE id=?",
                           (f"The mail server refused the '{op['kind']}' action", account["id"]))
                else:
                    db.run("UPDATE pending_ops SET attempts=? WHERE id=?", (attempts, op["id"]))
    return touched


def _apply_delete_group(db: Database, client: IMAPClient, group: list, touched: set[int], selected: int | None):
    folder = db.one("SELECT * FROM folders WHERE id=?", (group[0]["folder_id"],))
    if folder is None:
        return selected
    selected = _select(client, folder, selected)
    _remove_from(client, [int(op["uid"]) for op in group])
    touched.add(folder["id"])
    return selected


def _select(client: IMAPClient, folder: Any, selected: int | None) -> int:
    if selected != folder["id"]:
        client.select_folder(folder["name"], readonly=False)
    return folder["id"]


def _remove_from(client: IMAPClient, uids: list[int]) -> None:
    client.add_flags(uids, [b"\\Deleted"], silent=True)
    if client.has_capability("UIDPLUS"):
        client.uid_expunge(uids)
    else:
        client.expunge()


def _apply(db: Database, client: IMAPClient, account: Any, op: Any, touched: set[int], selected: int | None):
    kind = op["kind"]
    payload = json.loads(op["payload"] or "{}")
    folder = db.one("SELECT * FROM folders WHERE id=?", (op["folder_id"],)) if op["folder_id"] else None
    if folder is None:
        log.info("operation %s skipped: folder no longer exists", kind)
        return selected
    uid = op["uid"]

    if kind in ("seen", "flagged"):
        selected = _select(client, folder, selected)
        flag = b"\\Seen" if kind == "seen" else b"\\Flagged"
        (client.add_flags if payload.get("value") else client.remove_flags)([uid], [flag], silent=True)
    elif kind == "seen_all":
        selected = _select(client, folder, selected)
        unseen = [int(u) for u in client.search(["UNSEEN"])]
        for i in range(0, len(unseen), CHUNK):
            client.add_flags(unseen[i:i + CHUNK], [b"\\Seen"], silent=True)
    elif kind == "move":
        dest = db.one("SELECT * FROM folders WHERE id=?", (payload.get("dest_folder_id"),))
        if dest is None:
            return selected
        selected = _select(client, folder, selected)
        if client.has_capability("MOVE"):
            client.move([uid], dest["name"])
        else:
            client.copy([uid], dest["name"])
            _remove_from(client, [uid])
        touched.update((folder["id"], dest["id"]))
    elif kind == "delete":
        selected = _select(client, folder, selected)
        _remove_from(client, [uid])
        touched.add(folder["id"])
    elif kind == "append_draft":
        row = db.one(
            "SELECT * FROM messages WHERE id=? AND message_id=? AND uid IS NULL AND state!='expunged'",
            (payload.get("message_pk"), payload.get("message_id")),
        )
        if row is None:
            log.info("append_draft skipped: draft was deleted or replaced")
            return selected
        client.append(folder["name"], build_draft_mime(account, row), flags=[b"\\Draft", b"\\Seen"],
                      msg_time=datetime.now(timezone.utc))
        touched.add(folder["id"])
    elif kind == "append_sent":
        path = payload.get("path")
        try:
            with open(path, "rb") as fh:
                raw = fh.read()
        except (OSError, TypeError):
            log.info("append_sent skipped: the copy is gone")
            return selected
        client.append(folder["name"], raw, flags=[b"\\Seen"], msg_time=datetime.now(timezone.utc))
        touched.add(folder["id"])
        try:
            os.remove(path)
        except OSError:
            pass
    else:
        log.warning("unknown operation kind: %s", kind)
    return selected


def attach_uids_for_appended_drafts(db: Database, client: IMAPClient, account: Any) -> None:
    """Fallback when the server rewrote Message-ID on APPEND and adoption by Message-ID found nothing."""
    rows = db.query(
        "SELECT m.id, m.message_id, f.name FROM messages m JOIN folders f ON f.id=m.folder_id "
        "WHERE m.account_id=? AND m.uid IS NULL AND (m.flags & 4)!=0 AND m.state!='expunged'"
        " AND NOT EXISTS (SELECT 1 FROM pending_ops p WHERE p.account_id=m.account_id AND p.kind='append_draft'"
        "                 AND p.payload LIKE '%\"message_pk\": ' || m.id || ',%')",
        (account["id"],),
    )
    for r in rows:
        client.select_folder(r["name"], readonly=True)
        found = [int(u) for u in client.search(["HEADER", "Message-ID", r["message_id"]])]
        if found:
            try:
                db.run("UPDATE messages SET uid=? WHERE id=? AND uid IS NULL", (max(found), r["id"]))
            except Exception:
                db.run("DELETE FROM messages WHERE id=? AND uid IS NULL", (r["id"],))   # synced copy already exists
