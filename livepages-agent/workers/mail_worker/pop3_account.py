"""POP3 side of the mail worker (ADR-08 section 5.6).

POP3 has no folders, flags or push: one INBOX (plus the local system folders the worker owns), messages
identified by UIDL, the mailbox polled periodically.
The local copy is the only copy once a message is accepted, so the server is never touched before the local file
is verified, and a server-side deletion is only committed at QUIT.
"""

from __future__ import annotations

import json
import logging
import poplib
import socket
import ssl
import time
from typing import Any, Callable

import dispatcher
import imap_sync
import mime_parse
import ops
import rawstore
import rules
import search
from db import Database, now
from errors import WorkerError

log = logging.getLogger("mail_worker.pop3")

Emit = Callable[[str, dict], None]
CHUNK = 50

# poplib refuses lines longer than 2048 bytes ("line too long"), but HTML mail routinely has single lines of
# tens of kilobytes: without this a large part of real-world mail could never be downloaded.
poplib._MAXLINE = 8 * 1024 * 1024


def open_pop3(settings: dict, password: str, timeout: float = 30.0) -> poplib.POP3:
    host, port = settings["imap_host"], int(settings["imap_port"])
    enc = settings.get("imap_encryption", "ssl")
    ctx = ssl.create_default_context()
    if settings.get("allow_invalid_cert"):
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
    conn = None
    stage = "connect"
    try:
        if enc == "ssl":
            conn = poplib.POP3_SSL(host, port, timeout=timeout, context=ctx)
        else:
            conn = poplib.POP3(host, port, timeout=timeout)
            if enc == "tls":
                conn.stls(context=ctx)
        stage = "login"
        conn.user(settings["username"])
        conn.pass_(password)
        return conn
    except Exception as exc:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
        if isinstance(exc, poplib.error_proto) and stage == "login":
            return _raise(WorkerError("auth_error", "Authentication failed: " + " ".join(str(exc).split())[:200]), exc)
        return _raise(map_pop3_error(exc), exc)


def _raise(err: WorkerError, cause: BaseException):
    raise err from cause


def map_pop3_error(exc: BaseException) -> WorkerError:
    if isinstance(exc, WorkerError):
        return exc
    text = " ".join(str(exc).split())[:300]
    if isinstance(exc, ssl.SSLError):
        return WorkerError("tls_error", "TLS error: " + text)
    if isinstance(exc, (socket.timeout, TimeoutError, ConnectionError, socket.gaierror, OSError, EOFError)):
        return WorkerError("network_error", "Network error: " + text)
    if isinstance(exc, poplib.error_proto):
        return WorkerError("network_error", "POP3 error: " + text)
    return WorkerError("internal", f"{type(exc).__name__}: {text}")


def is_connection_error(exc: BaseException) -> bool:
    return isinstance(exc, (OSError, EOFError, socket.timeout, TimeoutError))


# The provider owns no folders on POP3, so the worker owns INBOX and the local system folders (ADR-08 section 2).
# Archive is left out on purpose: the role is optional and the owner does not want an empty Archive folder
# created when the server never offers one.
SYSTEM_FOLDERS = (("sent", "Sent"), ("drafts", "Drafts"), ("trash", "Trash"), ("junk", "Junk"))


def ensure_system_folders(db: Database, account: Any) -> Any:
    """Make sure INBOX and the local system folders exist; returns the INBOX row.

    Idempotent and offline-safe: it touches only ``mail.db``, so the folder tree is populated even when the
    mailbox cannot be reached (M4a). Folders are keyed by role, not name (ADR-08 section 2): a mailbox that
    already carries a 'Sent' folder keeps it under the server spelling instead of gaining a second one after a
    switch from IMAP, and leftovers of an older switch are folded together (section 4).
    """
    rows = db.query("SELECT id, role, role_override FROM folders WHERE account_id=? ORDER BY sort, id",
                    (account["id"],))
    keeper: dict[str, int] = {}
    for row in rows:
        role = row["role_override"] or row["role"]
        if role in imap_sync.SYSTEM_ROLES and role not in keeper:
            keeper[role] = row["id"]
    if "inbox" not in keeper:
        cur = db.run("INSERT INTO folders (account_id, name, delimiter, display_name, role, sort, initial_done)"
                     " VALUES (?, 'INBOX', '/', 'INBOX', 'inbox', ?, 1)",
                     (account["id"], imap_sync.ROLE_SORT["inbox"]))
        keeper["inbox"] = int(cur.lastrowid)
    with db.tx() as c:
        for role, name in SYSTEM_FOLDERS:
            if role in keeper:
                continue
            taken = c.execute("SELECT id FROM folders WHERE account_id=? AND name=?",
                              (account["id"], name)).fetchone()
            if taken is not None:
                # A plain folder already owns the name (a server folder without the special-use attribute):
                # adopt it as the system folder instead of failing the UNIQUE(account_id, name) constraint.
                c.execute("UPDATE folders SET role=?, sort=? WHERE id=?",
                          (role, imap_sync.ROLE_SORT[role], taken["id"]))
                keeper[role] = taken["id"]
                continue
            cur = c.execute("INSERT INTO folders (account_id, name, delimiter, display_name, role, sort)"
                            " VALUES (?,?,?,?,?,?)",
                            (account["id"], name, "/", name, role, imap_sync.ROLE_SORT[role]))
            keeper[role] = int(cur.lastrowid)
        imap_sync.collapse_role_duplicates(c, account["id"], keeper)
    return db.one("SELECT * FROM folders WHERE id=?", (keeper["inbox"],))


def server_listing(conn: poplib.POP3) -> list[tuple[int, str, int]]:
    """[(message number, UIDL, size)] in arrival order. Numbers are valid for this session only."""
    try:
        uidls = {}
        for line in conn.uidl()[1]:
            number, _, uidl = line.decode("ascii", "replace").partition(" ")
            uidls[int(number)] = uidl.strip()
    except poplib.error_proto as exc:
        raise WorkerError("network_error", "The server does not support UIDL, which is required: " + str(exc)) from exc
    sizes = {}
    for line in conn.list()[1]:
        number, _, size = line.decode("ascii", "replace").partition(" ")
        sizes[int(number)] = int(size or 0)
    return [(n, uidls[n], sizes.get(n, 0)) for n in sorted(uidls)]


def uidl_map(listing: list[tuple[int, str, int]]) -> dict[str, int]:
    return {uidl: n for n, uidl, _ in listing}


def _fetch_headers(conn: poplib.POP3, n: int) -> bytes:
    try:
        return b"\r\n".join(conn.top(n, 0)[1]) + b"\r\n\r\n"
    except poplib.error_proto:                    # TOP is optional: fall back to the whole message
        return b"\r\n".join(conn.retr(n)[1]) + b"\r\n"


def _date_ts(header_ts: int | None) -> int:
    t = now()
    return header_ts if header_ts and 0 < header_ts <= t + 86400 else t


def _insert(db: Database, account: Any, folder: Any, uidl: str, size: int, h: dict, state: str) -> int:
    if h["message_id"]:
        local = db.one(
            "SELECT id FROM messages WHERE folder_id=? AND message_id=? AND pop3_uidl IS NULL"
            " AND state!='expunged' LIMIT 1", (folder["id"], h["message_id"]))
        if local is not None:
            # A message already stored under the previous protocol spelling of this mailbox (ADR-08 section 4,
            # D2): attach the UIDL to that row instead of storing a second copy.
            db.run("UPDATE messages SET uid=NULL, pop3_uidl=? WHERE id=?", (uidl, local["id"]))
            return 0
    cur = db.run(
        "INSERT OR IGNORE INTO messages (account_id, folder_id, uid, pop3_uidl, message_id, in_reply_to, refs,"
        " subject, from_name, from_email, to_json, cc_json, reply_to, content_type, date_ts, size, flags, state,"
        " has_attachments, is_auto) VALUES (?,?,NULL,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,?)",
        (account["id"], folder["id"], uidl, h["message_id"], h["in_reply_to"], h["refs"], h["subject"],
         h["from_name"], h["from_email"], json.dumps(h["to"], ensure_ascii=False),
         json.dumps(h["cc"], ensure_ascii=False), h["reply_to"], h["content_type"], _date_ts(h.get("date_header_ts")),
         size, state, imap_sync.has_attachments_hint(h["content_type"]), h["is_auto"]),
    )
    return int(cur.lastrowid) if cur.rowcount else 0


def sync_pop3(db: Database, conn: poplib.POP3, account: Any, folder: Any, emit: Emit | None = None,
              first_sync: bool = False) -> dict:
    """Import messages the mailbox has not shown before. Returns {'new': n}.

    first_sync (ADR-08 section 5.4): the very first pass of the mailbox's life downloads the backlog straight
    into 'accepted', so the dispatcher never sees the pile a new mailbox brings. A later re-import
    (mailbox_reimport, ADR-08 D2) resets the same bookkeeping but calls here with first_sync=False, so its
    backlog is still offered to the dispatcher.
    """
    listing = server_listing(conn)
    known = {r["pop3_uidl"] for r in db.query(
        "SELECT pop3_uidl FROM messages WHERE account_id=? AND pop3_uidl IS NOT NULL", (account["id"],))}
    known |= {r["uidl"] for r in db.query("SELECT uidl FROM pop3_seen WHERE account_id=?", (account["id"],))}

    first_pass = folder["uidvalidity"] is None
    if first_pass:                                        # the very first synchronisation
        if account["initial_import"] == "new_only":
            with db.tx() as c:
                c.executemany("INSERT OR IGNORE INTO pop3_seen (account_id, uidl) VALUES (?,?)",
                              [(account["id"], uidl) for _, uidl, _ in listing])
                c.execute("UPDATE folders SET uidvalidity=1 WHERE id=?", (folder["id"],))
            return {"new": 0}
        db.run("UPDATE folders SET uidvalidity=1 WHERE id=?", (folder["id"],))

    fresh = [(n, uidl, size) for n, uidl, size in reversed(listing) if uidl not in known]     # newest first
    # Only the mailbox's very first pass auto-accepts the backlog (ADR-08 section 5.4); a re-import keeps
    # offering it to the dispatcher.
    backfill = first_pass and account["initial_import"] == "all" and first_sync
    auto_accept = (not account["dispatcher"]) or backfill
    log.info("POP3 sync account=%s folder=%s: server listing=%d msg(s), known=%d, fresh=%d, auto_accept=%s",
             account["id"], folder["id"], len(listing), len(known), len(fresh), auto_accept)
    account_rules = rules.list_rules(db, account["id"])
    want_body = rules.needs_body(account_rules)
    new = 0
    total_fresh = len(fresh)
    for start in range(0, total_fresh, CHUNK):
        added_uidls: list[str] = []                    # letters this chunk actually stored (notification, §9 T2)
        for n, uidl, size in fresh[start:start + CHUNK]:
            if auto_accept:
                # nothing else will ever fetch this message from a POP3 server: keep the whole thing now
                raw = b"\r\n".join(conn.retr(n)[1]) + b"\r\n"
                h = imap_sync.parse_headers(raw.split(b"\r\n\r\n", 1)[0] + b"\r\n\r\n")
                pk = _insert(db, account, folder, uidl, size, h, "accepted")
                if pk:
                    if not _store_raw_for_rules(db, account, account_rules, want_body, pk, raw, h):
                        new += 1
                        continue
                    new += 1
                    added_uidls.append(uidl)
            else:
                h = imap_sync.parse_headers(_fetch_headers(conn, n))
                if _insert(db, account, folder, uidl, size, h, "pending"):
                    new += 1
                    added_uidls.append(uidl)
        imap_sync.recount_folder(db, folder["id"])
        if emit:
            kind = "backfill" if backfill else "new"
            data = {"account_id": account["id"], "folder_id": folder["id"], "kind": kind}
            if kind == "new":                          # enrich for the notification window (ADR-09 §9 T2)
                data.update(imap_sync.new_mail_summary(db, account, folder, added_uidls, "pop3_uidl"))
            emit("mail_changed", data)
            if backfill:
                emit("sync_progress", {"account_id": account["id"], "folder_id": folder["id"],
                                       "phase": "backfill", "done": min(start + CHUNK, total_fresh),
                                       "total": total_fresh})
    if emit and new and not auto_accept:
        emit("dispatcher_pending", {"account_id": account["id"],
                                    "count": db.one("SELECT COUNT(*) n FROM messages WHERE account_id=? AND state='pending'",
                                                    (account["id"],))["n"]})
    return {"new": new}


def _store_raw_for_rules(db: Database, account: Any, account_rules: list[dict], want_body: bool, pk: int,
                         raw: bytes, h: dict) -> bool:
    """Store the POP3 raw message unless the matching rule keeps headers only, and auto-save attachments when the
    rule allows it. False when the row was deleted because the saved copy did not verify (the caller should skip it)."""
    parsed = None
    if want_body:
        try:
            parsed = mime_parse.parse_message(raw)
        except Exception:
            parsed = None
    body_text = (parsed["body_text"] or "") if parsed else ""
    ctx = rules.make_context(from_name=h["from_name"], from_email=h["from_email"], to=h["to"], cc=h["cc"],
                             subject=h["subject"], has_attachments=imap_sync.has_attachments_hint(h["content_type"]),
                             body_text=body_text)
    date_ts = _date_ts(h.get("date_header_ts"))
    rule = rules.pick_rule(ctx, account_rules)
    rule_id = rule["id"] if rule else None
    if rules.keep_raw(rule, date_ts):
        rel = rawstore.store_raw(db.data_dir, account["id"], pk, raw)
        try:
            rawstore.verify_raw(db.data_dir, rel, raw, h.get("size", 0), h["message_id"])
        except rawstore.Incomplete:
            db.run("DELETE FROM messages WHERE id=?", (pk,))
            rawstore.remove_raw(db.data_dir, rel)
            return False
        db.run("UPDATE messages SET raw_path=?, body_state='raw' WHERE id=?", (rel, pk))
        search.index_raw(db, pk, raw)
    db.run("UPDATE messages SET rule_id=? WHERE id=?", (rule_id, pk))
    if rule and rule["save_attachments"]:
        if parsed is None:
            try:
                parsed = mime_parse.parse_message(raw)
            except Exception:
                parsed = None
        if parsed is not None:
            try:
                dispatcher.save_attachments(db, account["id"], pk, raw, parsed, rule)
            except Exception as exc:                       # attachments never fail the message accept
                log.warning("attachments of message %s were not saved (%s)", pk, type(exc).__name__)
    return True


def store_sent(db: Database, account: Any, folder: Any, raw: bytes) -> int:
    """Write a copy of an outgoing message into a local folder (POP3 owns no Sent folder on the server).

    The message has no server counterpart, so it is stored like a synchronised one: a ``messages`` row (accepted,
    flagged ``Seen``, without uid/uidl) plus the raw file. Returns the new message id, or 0 when the write did not
    verify and the row was dropped (M4b).
    """
    h = imap_sync.parse_headers(raw)
    cur = db.run(
        "INSERT INTO messages (account_id, folder_id, uid, pop3_uidl, message_id, in_reply_to, refs, subject,"
        " from_name, from_email, to_json, cc_json, reply_to, content_type, date_ts, size, flags, state,"
        " has_attachments, is_auto) VALUES (?,?,NULL,NULL,?,?,?,?,?,?,?,?,?,?,?,?,?,'accepted',?,?)",
        (account["id"], folder["id"], h["message_id"], h["in_reply_to"], h["refs"], h["subject"], h["from_name"],
         h["from_email"], json.dumps(h["to"], ensure_ascii=False), json.dumps(h["cc"], ensure_ascii=False),
         h["reply_to"], h["content_type"], _date_ts(h.get("date_header_ts")), len(raw), imap_sync.FLAG_SEEN,
         imap_sync.has_attachments_hint(h["content_type"]), h["is_auto"]),
    )
    pk = int(cur.lastrowid)
    rel = rawstore.store_raw(db.data_dir, account["id"], pk, raw)
    try:
        rawstore.verify_raw(db.data_dir, rel, raw, len(raw), h["message_id"])
    except rawstore.Incomplete:
        db.run("DELETE FROM messages WHERE id=?", (pk,))
        rawstore.remove_raw(db.data_dir, rel)
        return 0
    db.run("UPDATE messages SET raw_path=?, body_state='raw' WHERE id=?", (rel, pk))
    search.index_raw(db, pk, raw)
    imap_sync.recount_folder(db, folder["id"])
    return pk


def apply_pop3_deletions(db: Database, conn: poplib.POP3, account: Any, listing: list[tuple[int, str, int]],
                         skip_ids: list[int] | None = None) -> list[int]:
    """DELE every queued UIDL. Returns the queue row ids that become final only after a successful QUIT."""
    numbers = uidl_map(listing)
    done: list[int] = []
    skip = set(skip_ids or [])
    sent: list[tuple[int, str | None]] = []
    not_on_server: list[str | None] = []
    for op in db.query("SELECT * FROM pending_ops WHERE account_id=? AND kind='pop3_dele' ORDER BY id", (account["id"],)):
        if op["id"] in skip:
            continue
        uidl = json.loads(op["payload"] or "{}").get("uidl")
        n = numbers.get(uidl)
        if n is not None:
            conn.dele(n)
            sent.append((n, uidl))
        else:
            not_on_server.append(uidl)
        done.append(op["id"])               # already gone from the server counts as done
    if done:
        log.info("POP3 deletion pass account=%s: DELE sent=%d %s, uidl not on server=%d, already queued=%d",
                 account["id"], len(sent), sent[:5], len(not_on_server), len(skip))
        if not_on_server:
            log.warning("POP3 deletion account=%s: %d queued uidl not in the server listing, row dropped"
                        " without DELE: %s", account["id"], len(not_on_server), not_on_server[:5])
    return done


def finish_session(db: Database, conn: poplib.POP3, committed_ops: list[int]) -> None:
    """QUIT commits the DELEs; only then are the queue entries dropped."""
    conn.quit()
    if committed_ops:
        log.info("POP3 QUIT committed %d server deletion(s)", len(committed_ops))
        marks = ",".join("?" for _ in committed_ops)
        db.run(f"DELETE FROM pending_ops WHERE id IN ({marks})", committed_ops)
