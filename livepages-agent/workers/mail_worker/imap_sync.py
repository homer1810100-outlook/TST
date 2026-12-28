"""IMAP side of the mail worker: connection, folder discovery, header catch-up (ADR-08 section 5.3-5.5)."""

from __future__ import annotations

import email
import imaplib
import email.policy
import email.utils
import json
import logging
import socket
import ssl
from collections import defaultdict
from typing import Any, Callable, Iterable

import imapclient
from imapclient import IMAPClient
from imapclient.exceptions import IMAPClientError, LoginError

import mime_parse
import rawstore
import replies
import rules
import search
from db import Database, now
from errors import WorkerError

log = logging.getLogger("mail_worker.imap")

HEADER_FIELDS = (
    "FROM TO CC SUBJECT MESSAGE-ID IN-REPLY-TO REFERENCES REPLY-TO CONTENT-TYPE "
    "AUTO-SUBMITTED PRECEDENCE X-AUTOREPLY"
)
CHUNK = 200

FLAG_SEEN, FLAG_FLAGGED, FLAG_DRAFT, FLAG_ANSWERED = 1, 2, 4, 8
_FLAG_BITS = {b"\\seen": FLAG_SEEN, b"\\flagged": FLAG_FLAGGED, b"\\draft": FLAG_DRAFT, b"\\answered": FLAG_ANSWERED}

ROLE_SORT = {"inbox": 1, "sent": 2, "drafts": 3, "junk": 4, "trash": 5, "archive": 6, "other": 99}
# Roles the worker owns a single folder for. The role, not the name, is the folder key (ADR-08 section 2), so a
# folder carrying one of these roles is reused on a protocol switch instead of a second one being created (§4).
SYSTEM_ROLES = ("inbox", "sent", "drafts", "junk", "trash", "archive")

Emit = Callable[[str, dict], None]


# ---------------------------------------------------------------------------
# Folder roles: special-use attributes (RFC 6154), never folder names (ADR D14)
# ---------------------------------------------------------------------------

def role_from_flags(flags: Iterable[Any], name: str) -> str | None:
    """Return a role, 'skip' (virtual folder, not synchronised), 'noselect', or None (plain folder)."""
    lowered = {(f if isinstance(f, bytes) else str(f).encode()).lower() for f in flags}
    if b"\\noselect" in lowered or b"\\nonexistent" in lowered:
        return "noselect"
    if name.upper() == "INBOX":
        return "inbox"
    for attr, role in (
        (b"\\all", "skip"), (b"\\flagged", "skip"), (b"\\important", "skip"),
        (b"\\sent", "sent"), (b"\\drafts", "drafts"), (b"\\trash", "trash"),
        # RFC 6154 spells it \Junk; Gmail answers \Spam, so both must map to the same role or the folder
        # would land in "other" and never merge with the local junk folder on a protocol switch.
        (b"\\junk", "junk"), (b"\\spam", "junk"), (b"\\archive", "archive"),
    ):
        if attr in lowered:
            return role
    return None


def effective_role(folder: Any) -> str:
    return folder["role_override"] or folder["role"]


def client_role(role: str) -> str:
    """Role name exposed to NexusMail.js (junk is called 'spam' there)."""
    return "spam" if role == "junk" else role


# ---------------------------------------------------------------------------
# Connection
# ---------------------------------------------------------------------------

def open_imap(settings: dict, password: str, read_timeout: float = 60.0) -> IMAPClient:
    host = settings["imap_host"]
    port = int(settings["imap_port"])
    enc = settings.get("imap_encryption", "ssl")
    ctx = ssl.create_default_context()
    if settings.get("allow_invalid_cert"):
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE

    client = None
    try:
        client = IMAPClient(
            host, port=port, ssl=(enc == "ssl"), ssl_context=ctx if enc == "ssl" else None,
            use_uid=True, timeout=imapclient.SocketTimeout(30, read_timeout),
        )
        client.normalise_times = False      # keep timezone-aware INTERNALDATE (no conversion to local naive time)
        if enc == "tls":
            client.starttls(ssl_context=ctx)
        client.login(settings["username"], password)
        return client
    except Exception as exc:
        if client is not None:
            try:
                client.shutdown()
            except Exception:
                pass
        raise map_imap_error(exc) from exc


def map_imap_error(exc: BaseException) -> WorkerError:
    if isinstance(exc, WorkerError):
        return exc
    text = str(exc)
    low = text.lower()
    if isinstance(exc, LoginError) or "authenticationfailed" in low or "invalid credentials" in low:
        if "sasl" in low or "login disabled" in low or "disables login" in low or "oauth" in low or "xoauth" in low:
            return WorkerError("provider_requires_oauth",
                               "The provider requires OAuth2; password login is not supported")
        return WorkerError("auth_error", "Authentication failed: " + _clean(text))
    if isinstance(exc, imaplib.IMAP4.abort):
        return WorkerError("network_error", "Connection lost: " + _clean(text))
    if isinstance(exc, ssl.SSLError):
        return WorkerError("tls_error", "TLS error: " + _clean(text))
    if isinstance(exc, (socket.timeout, TimeoutError, ConnectionError, socket.gaierror, OSError)):
        return WorkerError("network_error", "Network error: " + _clean(text))
    if isinstance(exc, IMAPClientError) or "imap" in type(exc).__module__.lower():
        if "disables login" in low or "sasl" in low:
            return WorkerError("provider_requires_oauth",
                               "The provider requires OAuth2; password login is not supported")
        return WorkerError("network_error", "IMAP error: " + _clean(text))
    return WorkerError("internal", f"{type(exc).__name__}: {_clean(text)}")


def _clean(text: str) -> str:
    return " ".join(text.split())[:300]


# ---------------------------------------------------------------------------
# Folder list
# ---------------------------------------------------------------------------

def _local_folder_of_role(rows: list[Any], taken: set[int], seen: dict, role: str) -> Any | None:
    """A local folder with the same role that no server folder has claimed (ADR-08 section 4).

    A folder the server actually lists under this name is matched by name instead, so it is skipped here:
    the role merge only picks up local-only folders (a POP3 system folder, or a folder renamed on the server).
    """
    for row in rows:
        if row["id"] in taken or row["name"] in seen:
            continue
        if effective_role(row) == role:
            return row
    return None


def _merge_folder_into(c: Any, keep_id: int, drop_id: int) -> None:
    """Re-point everything that belongs to the dropped folder at the kept one, then remove the empty row."""
    c.execute("UPDATE messages SET folder_id=? WHERE folder_id=?", (keep_id, drop_id))
    c.execute("UPDATE pending_ops SET folder_id=? WHERE folder_id=?", (keep_id, drop_id))
    c.execute("DELETE FROM folders WHERE id=?", (drop_id,))


def collapse_role_duplicates(c: Any, account_id: int, keeper: dict[str, int]) -> None:
    """At most one folder per system role (ADR-08 section 2: the role, not the name, is the folder key).

    A protocol switch that keyed folders by name (POP3 ``ensure_system_folders``, §4) can leave a second local
    row for a role a server folder already took over. At ''sync_folder_list'' time the server row is the one to
    keep; locally only (POP3), the oldest row wins. Every other row of the role has its mail folded into the
    survivor and is then removed, so the tree never shows two 'Sent' folders. Must run inside a transaction.
    """
    rows = c.execute("SELECT id, role, role_override FROM folders WHERE account_id=? ORDER BY sort, id",
                     (account_id,)).fetchall()
    kept: dict[str, int] = {}
    for row in rows:
        role = row["role_override"] or row["role"]
        if role not in SYSTEM_ROLES:
            continue
        keep_id = keeper.get(role) or kept.get(role) or row["id"]
        kept[role] = keep_id
        if keep_id != row["id"]:
            _merge_folder_into(c, keep_id, row["id"])


def sync_folder_list(db: Database, client: IMAPClient, account: Any) -> list[Any]:
    listed = client.list_folders()
    seen: dict[str, tuple[str, str, str | None]] = {}
    for flags, delim, name in listed:
        role = role_from_flags(flags, name)
        if role in ("skip", "noselect"):
            continue
        delimiter = delim.decode() if isinstance(delim, bytes) else (delim or "/")
        display = name.split(delimiter)[-1] if delimiter else name
        seen[name] = (display, delimiter, role)

    if not any(r == "inbox" for _, _, r in seen.values()):
        # Never touch the local copy when the server answer looks broken.
        raise WorkerError("network_error", "Folder list from the server has no INBOX")

    with db.tx() as c:
        rows = c.execute("SELECT id, name, role, role_override FROM folders WHERE account_id=?",
                         (account["id"],)).fetchall()
        by_name = {row["name"]: row for row in rows}
        taken: set[int] = set()
        keeper: dict[str, int] = {}      # role -> the row a system role must survive on
        for name, (display, delimiter, role) in seen.items():
            role = role or "other"
            row = by_name.get(name)
            if row is not None and row["id"] in taken:
                row = None
            if row is None and role != "other":
                # The protocol may have changed (ADR-08 section 4): the folder key is the role, not the name.
                # A local folder with the same role is the same logical folder, so it is renamed to the server
                # spelling and keeps its messages instead of a duplicate empty folder appearing beside it.
                row = _local_folder_of_role(rows, taken, seen, role)
            if row is None:
                cur = c.execute(
                    "INSERT INTO folders (account_id, name, delimiter, display_name, role, sort) VALUES (?,?,?,?,?,?)",
                    (account["id"], name, delimiter, display, role, ROLE_SORT.get(role, 99)),
                )
                row_id = int(cur.lastrowid)
            else:
                taken.add(row["id"])
                row_id = row["id"]
                c.execute(
                    "UPDATE folders SET name=?, delimiter=?, display_name=?, role=?, sort=? WHERE id=?",
                    (name, delimiter, display, role, ROLE_SORT.get(role, 99), row_id),
                )
            if role in SYSTEM_ROLES and role not in keeper:
                keeper[role] = row_id
        # Whatever is left over for a system role (a POP3 folder from a previous switch, ADR-08 section 4)
        # is folded into the row the server just claimed, so no duplicate system folder survives.
        collapse_role_duplicates(c, account["id"], keeper)
        # Local folders the server does not list are kept, with their messages: POP3 owns the local system
        # folders, and a folder someone deleted remotely must not silently take local mail with it (§4).
    return db.query("SELECT * FROM folders WHERE account_id=? ORDER BY sort, name", (account["id"],))


# ---------------------------------------------------------------------------
# Headers
# ---------------------------------------------------------------------------

def _addr_list(msg: email.message.Message, name: str) -> list[dict]:
    values = [str(v) for v in (msg.get_all(name) or [])]
    return [{"email": addr.strip(), "name": nm.strip()} for nm, addr in email.utils.getaddresses(values) if addr]


def _first_addr(msg: email.message.Message, name: str) -> tuple[str, str]:
    items = _addr_list(msg, name)
    return (items[0]["name"], items[0]["email"]) if items else ("", "")


def parse_headers(raw: bytes) -> dict:
    msg = email.message_from_bytes(raw or b"", policy=email.policy.default)

    def text(name: str) -> str:
        try:
            value = msg.get(name)
            return " ".join(str(value).split()) if value is not None else ""
        except Exception:  # malformed header: keep the message importable
            return ""

    from_name, from_email = _first_addr(msg, "from")
    ctype = (msg.get_content_type() if msg.get("content-type") else "text/plain").lower()
    is_auto = replies.is_auto(msg)
    date_ts = None
    try:
        raw_date = msg.get("date")
        if raw_date:
            parsed = email.utils.parsedate_to_datetime(str(raw_date))
            date_ts = int(parsed.timestamp()) if parsed is not None else None
    except Exception:
        date_ts = None
    return {
        "date_header_ts": date_ts,
        "message_id": text("message-id") or None,
        "in_reply_to": text("in-reply-to") or None,
        "refs": text("references") or None,
        "subject": text("subject"),
        "from_name": from_name,
        "from_email": from_email,
        "to": _addr_list(msg, "to"),
        "cc": _addr_list(msg, "cc"),
        "reply_to": text("reply-to") or None,
        "content_type": ctype,
        "is_auto": 1 if is_auto else 0,
    }


def has_attachments_hint(content_type: str | None) -> int:
    """Cheap list-level guess from the top-level Content-Type; exact value is set when the body is parsed."""
    ct = (content_type or "").lower()
    if ct == "multipart/mixed":
        return 1
    major = ct.split("/")[0]
    return 1 if major in ("application", "image", "audio", "video") else 0


def _param_names(params: Any) -> set[bytes]:
    names: set[bytes] = set()
    if isinstance(params, (tuple, list)):
        for i in range(0, len(params) - 1, 2):
            key = params[i]
            if isinstance(key, bytes):
                names.add(key.lower())
    return names


def _is_attachment_leaf(leaf: Any) -> bool:
    """A body part that carries a file. A text part without a filename is the message body, not an attachment
    (imapclient returns BODYSTRUCTURE as nested tuples, params/disposition as flat tuples of atoms)."""
    ctype = leaf[0].lower() if len(leaf) > 0 and isinstance(leaf[0], bytes) else b""
    subtype = leaf[1].lower() if len(leaf) > 1 and isinstance(leaf[1], bytes) else b""
    if ctype == b"message" and subtype == b"rfc822":
        return True                                    # a forwarded message is an attachment
    names = _param_names(leaf[2] if len(leaf) > 2 else None)
    if b"name" in names or b"filename" in names:
        return True
    for item in leaf[3:]:
        if isinstance(item, (tuple, list)) and item and isinstance(item[0], bytes) \
                and item[0].lower() == b"attachment":
            return True
    return ctype not in (b"text", b"")


def count_attachments(structure: Any) -> int | None:
    """Number of attachment parts in an IMAP BODYSTRUCTURE, or None when it cannot be read. A multipart node
    starts with a list of its children; a leaf is a flat tuple starting with the media type."""
    if not isinstance(structure, (tuple, list)) or not structure:
        return None
    if isinstance(structure[0], (tuple, list)):
        total = 0
        for part in structure:
            if not isinstance(part, (tuple, list)):
                break
            count = count_attachments(part)
            if count is None:
                return None
            total += count
        return total
    try:
        return 1 if _is_attachment_leaf(structure) else 0
    except Exception:
        return None


def flags_to_bits(flags: Iterable[Any]) -> int:
    bits = 0
    for f in flags or ():
        b = f if isinstance(f, bytes) else str(f).encode()
        bits |= _FLAG_BITS.get(b.lower(), 0)
    return bits


def _header_blob(data: dict) -> bytes:
    for key, value in data.items():
        if isinstance(key, bytes) and key.startswith(b"BODY[HEADER"):
            return value or b""
    return b""


def fetch_headers(client: IMAPClient, uids: list[int]) -> dict[int, dict]:
    """UID -> parsed header dict (+ flags bits, date_ts, size, attachment count)."""
    out: dict[int, dict] = {}
    if not uids:
        return out
    fields = ["FLAGS", "INTERNALDATE", "RFC822.SIZE", f"BODY.PEEK[HEADER.FIELDS ({HEADER_FIELDS})]"]
    try:
        fetched = client.fetch(uids, [*fields, "BODYSTRUCTURE"])
    except Exception:
        # A server that refuses BODYSTRUCTURE must not break the header sync: the attachment column then keeps the
        # cheap Content-Type hint instead of the exact part count.
        log.warning("BODYSTRUCTURE is unavailable for %d message(s); falling back to the Content-Type hint", len(uids))
        fetched = client.fetch(uids, fields)
    for uid, data in fetched.items():
        h = parse_headers(_header_blob(data))
        dt = data.get(b"INTERNALDATE")
        h["date_ts"] = int(dt.timestamp()) if dt is not None else now()
        h["size"] = int(data.get(b"RFC822.SIZE") or 0)
        h["flags"] = flags_to_bits(data.get(b"FLAGS"))
        count = count_attachments(data.get(b"BODYSTRUCTURE"))
        h["att_count"] = count if count is not None else has_attachments_hint(h["content_type"])
        h["has_attachments"] = 1 if h["att_count"] else 0
        out[int(uid)] = h
    return out


def fetch_message_ids(client: IMAPClient, uids: list[int]) -> dict[int, str]:
    out: dict[int, str] = {}
    for i in range(0, len(uids), 500):
        chunk = uids[i:i + 500]
        fetched = client.fetch(chunk, ["BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)]"])
        for uid, data in fetched.items():
            mid = parse_headers(_header_blob(data))["message_id"]
            if mid:
                out[int(uid)] = mid
    return out


# ---------------------------------------------------------------------------
# Folder synchronisation
# ---------------------------------------------------------------------------

def _state_for(account: Any, folder: Any) -> str:
    """The dispatcher only governs INBOX; every other folder is accepted automatically."""
    return "pending" if (effective_role(folder) == "inbox" and account["dispatcher"]) else "accepted"


def recount_folder(db: Database, folder_id: int) -> None:
    db.run(
        "UPDATE folders SET total=(SELECT COUNT(*) FROM messages WHERE folder_id=? AND state='accepted'),"
        " unread=(SELECT COUNT(*) FROM messages WHERE folder_id=? AND state='accepted' AND (flags & 1)=0)"
        " WHERE id=?",
        (folder_id, folder_id, folder_id),
    )


def _insert_messages(db: Database, account: Any, folder: Any, headers: dict[int, dict],
                     min_ts: int | None = None, force_accept: bool = False) -> tuple[int, int]:
    """Returns (inserted, adopted). A local row without a server uid (draft, message just moved here)
    is 'adopted' by Message-ID instead of being duplicated. force_accept: the very first synchronisation
    writes straight to 'accepted', bypassing the dispatcher (ADR-08 section 5.4)."""
    state = "accepted" if force_accept else _state_for(account, folder)
    inserted = adopted = 0
    with db.tx() as c:
        for uid in sorted(headers):
            h = headers[uid]
            if min_ts is not None and h["date_ts"] < min_ts:
                continue
            if h["message_id"]:
                local = c.execute(
                    "SELECT id FROM messages WHERE folder_id=? AND message_id=? AND uid IS NULL"
                    " AND state!='expunged' LIMIT 1", (folder["id"], h["message_id"])).fetchone()
                if local is not None:
                    c.execute("UPDATE messages SET uid=?, flags=?, has_attachments=MAX(has_attachments,?),"
                              " att_count=MAX(att_count,?) WHERE id=?",
                              (uid, h["flags"], h["has_attachments"], h["att_count"], local["id"]))
                    adopted += 1
                    continue
            cur = c.execute(
                "INSERT OR IGNORE INTO messages (account_id, folder_id, uid, message_id, in_reply_to, refs, subject,"
                " from_name, from_email, to_json, cc_json, reply_to, content_type, date_ts, size, flags, state,"
                " has_attachments, att_count, is_auto) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (account["id"], folder["id"], uid, h["message_id"], h["in_reply_to"], h["refs"], h["subject"],
                 h["from_name"], h["from_email"], json.dumps(h["to"], ensure_ascii=False),
                 json.dumps(h["cc"], ensure_ascii=False), h["reply_to"], h["content_type"], h["date_ts"], h["size"],
                 h["flags"], state, h["has_attachments"], h["att_count"], h["is_auto"]),
            )
            inserted += cur.rowcount
    return inserted, adopted


def _apply_inbox_rules(db: Database, client: IMAPClient, account: Any, folder: Any, uids: list[int],
                       emit: Emit | None, force_accept: bool = False) -> None:
    """Apply the smart-folder rules to INBOX mail the background sync accepted itself (ADR-08 mail model sections 9, 10).

    This is the path rules were missing: with the dispatcher off, the sync writes messages straight to 'accepted'
    without a rule. Rules are applied here regardless, but the body is fetched only with offline_mode ON: then Body
    conditions and keep_offline (raw on disk, attachments by rule) work; with it OFF the sync stays header-only and a
    Body condition counts as not matching (the context tells the matcher the body is unavailable). Only INBOX is
    handled: rules match at intake, and intake is INBOX (section 10.1). Pending INBOX mail (dispatcher on) is the
    dispatcher's job, not ours.
    """
    if not uids or effective_role(folder) != "inbox":
        return
    if not force_accept and _state_for(account, folder) != "accepted":
        return
    account_rules = rules.list_rules(db, account["id"])
    if not account_rules:
        return
    offline = bool(account["offline_mode"])
    marks = ",".join("?" for _ in uids)
    rows = db.query(
        f"SELECT * FROM messages WHERE folder_id=? AND state='accepted' AND uid IN ({marks})",
        [folder["id"], *uids],
    )
    changed = False
    for row in rows:
        raw = parsed = None
        body_text = ""
        body_available = False
        if offline:
            try:
                fetched = client.fetch([row["uid"]], ["BODY.PEEK[]"])
                data = fetched.get(row["uid"])
                raw = data.get(b"BODY[]") if data else None
            except Exception as exc:
                log.warning("rules: message %s body unavailable (%s)", row["id"], type(exc).__name__)
                continue
            if raw:
                try:
                    parsed = mime_parse.parse_message(raw)
                    body_text = parsed["body_text"] or ""
                    body_available = True
                except Exception as exc:
                    log.warning("rules: message %s cannot be parsed (%s)", row["id"], type(exc).__name__)
                    raw = None
        rule = rules.pick_rule(
            rules.context_from_row(row, body_text, body_available=body_available), account_rules)
        rule_id = rule["id"] if rule else None
        rel = None
        if raw is not None and rules.keep_raw(rule, row["date_ts"]):
            try:
                rel = rawstore.store_raw(db.data_dir, row["account_id"], row["id"], raw)
                rawstore.verify_raw(db.data_dir, rel, raw, row["size"], row["message_id"])
            except rawstore.Incomplete as exc:
                rawstore.remove_raw(db.data_dir, rawstore.rel_path(row["account_id"], row["id"]))
                log.warning("rules: message %s was not saved: %s", row["id"], exc)
                rel = None
        if rel is not None:
            search.index_raw(db, row["id"], raw)
        if raw is not None and parsed is not None and rule and rule["save_attachments"]:
            import dispatcher  # local import: dispatcher imports this module
            try:
                dispatcher.save_attachments(db, row["account_id"], row["id"], raw, parsed, rule)
            except Exception as exc:                       # attachments never fail the message accept
                log.warning("rules: attachments of message %s were not saved (%s)", row["id"], type(exc).__name__)
        stored = rel or row["raw_path"]
        db.run("UPDATE messages SET rule_id=?, raw_path=?, body_state=? WHERE id=?",
               (rule_id, stored, "raw" if stored else "none", row["id"]))
        changed = True
    if changed:
        recount_folder(db, folder["id"])
        if emit:
            emit("mail_changed", {"account_id": account["id"], "folder_id": folder["id"], "kind": "rules"})


# How many newest letters the notification window shows (ADR-09 §9 T2).
NOTIFY_MAX = 5


def new_mail_summary(db: Database, account: Any, folder: Any, keys: list, key_column: str = "uid") -> dict:
    """Summary of the letters just imported, for the agent's notification window (ADR-09 §9 T2).

    ``keys`` are the identifiers of the letters this sync added (IMAP ``uid`` or POP3 ``pop3_uidl``), so a
    letter already present in the mailbox is never reported twice. Returns a partial event payload:
    ``dispatcher`` is the mailbox flag (the agent skips the notification for mailboxes served by a dispatcher)
    and ``messages`` are up to ``NOTIFY_MAX`` of the new letters as ``{from, subject}``. Only INBOX is
    reported; other folders, or an empty ``keys``, return {}.
    """
    if effective_role(folder) != "inbox" or not keys:
        return {}
    placeholders = ",".join("?" * len(keys))
    rows = db.query(
        f"SELECT from_name, from_email, subject FROM messages"
        f" WHERE account_id=? AND folder_id=? AND {key_column} IN ({placeholders})"
        f" ORDER BY date_ts DESC, id DESC LIMIT ?",
        (account["id"], folder["id"], *keys, NOTIFY_MAX),
    )
    return {
        "dispatcher": bool(account["dispatcher"]),
        "messages": [
            {"from": (row["from_name"] or row["from_email"] or "").strip(),
             "subject": (row["subject"] or "").strip()}
            for row in rows
        ],
    }


def _import_uids(db: Database, client: IMAPClient, account: Any, folder: Any, uids: list[int],
                 emit: Emit | None, kind: str, min_ts: int | None = None,
                 force_accept: bool = False) -> tuple[int, int]:
    total = adopted = 0
    count = len(uids)
    for i in range(0, count, CHUNK):
        chunk = uids[i:i + CHUNK]
        ins, ado = _insert_messages(db, account, folder, fetch_headers(client, chunk), min_ts, force_accept)
        total += ins
        adopted += ado
        _apply_inbox_rules(db, client, account, folder, chunk, emit, force_accept)
        if emit:
            data = {"account_id": account["id"], "folder_id": folder["id"], "kind": kind}
            if kind == "new":                          # enrich for the notification window (ADR-09 §9 T2)
                data.update(new_mail_summary(db, account, folder, chunk))
            emit("mail_changed", data)
            if kind == "backfill":                     # bulk download: the mailbox card shows the progress bar
                emit("sync_progress", {"account_id": account["id"], "folder_id": folder["id"],
                                       "phase": kind, "done": min(i + CHUNK, count), "total": count})
    if emit and total and not force_accept and _state_for(account, folder) == "pending":
        emit("dispatcher_pending", {"account_id": account["id"], "count": db.one(
            "SELECT COUNT(*) n FROM messages WHERE account_id=? AND state='pending'", (account["id"],))["n"]})
    return total, adopted


def _local_uids(db: Database, folder_id: int) -> set[int]:
    return {r["uid"] for r in db.query("SELECT uid FROM messages WHERE folder_id=? AND uid IS NOT NULL", (folder_id,))}


def _search_all(client: IMAPClient) -> list[int]:
    return sorted(int(u) for u in client.search(["ALL"]))


def sync_folder(db: Database, client: IMAPClient, account: Any, folder: Any, emit: Emit | None = None,
                full: bool = True, recent: int | None = None, first_sync: bool = False) -> dict:
    """Bring the local copy of one folder up to date.

    full=False: only new messages (cheap, used after an IDLE 'EXISTS'). full=True also reconciles flags and
    deletions made elsewhere (phone, webmail); `recent` limits that to the N newest messages (cheap enough to
    run every few seconds on a huge mailbox). Returns {'new', 'changed', 'expunged', 'reset'}.

    first_sync: the very first pass of the mailbox's life (ADR-08 section 5.4). Its backlog is written straight
    to 'accepted', so the dispatcher never sees the pile a new mailbox brings. A later re-import (mailbox_reimport,
    ADR-08 D2) re-runs the same backlog branch with first_sync=False and keeps offering mail to the dispatcher.
    """
    info = client.select_folder(folder["name"], readonly=True)
    uidvalidity = int(info[b"UIDVALIDITY"])
    uidnext = info.get(b"UIDNEXT")
    result = {"new": 0, "changed": 0, "expunged": 0, "reset": False}
    mode_all = account["initial_import"] == "all"
    last_uid = int(folder["last_uid"])

    if folder["uidvalidity"] is None:
        server_uids = _search_all(client)
        if mode_all:
            have = _local_uids(db, folder["id"])
            missing = [u for u in reversed(server_uids) if u not in have]      # newest first
            ins, ado = _import_uids(db, client, account, folder, missing, emit, "backfill", force_accept=first_sync)
            result["new"] += ins
            result["changed"] += ado
            last_uid = max(server_uids) if server_uids else 0
        else:
            last_uid = max(server_uids) if server_uids else max(0, int(uidnext or 1) - 1)
        db.run("UPDATE folders SET uidvalidity=?, last_uid=?, initial_done=1 WHERE id=?",
               (uidvalidity, last_uid, folder["id"]))
    elif int(folder["uidvalidity"]) != uidvalidity:
        result.update(_remap_after_uidvalidity_change(db, client, account, folder, uidvalidity, emit))
        result["reset"] = True
    else:
        if not folder["initial_done"]:
            server_uids = _search_all(client)
            have = _local_uids(db, folder["id"])
            missing = [u for u in reversed(server_uids) if u not in have]
            ins, ado = _import_uids(db, client, account, folder, missing, emit, "backfill", force_accept=first_sync)
            result["new"] += ins
            result["changed"] += ado
            db.run("UPDATE folders SET initial_done=1 WHERE id=?", (folder["id"],))
            last_uid = max([last_uid] + server_uids)
        new_uids = sorted(u for u in map(int, client.search(["UID", f"{last_uid + 1}:*"])) if u > last_uid)
        if new_uids:
            ins, ado = _import_uids(db, client, account, folder, new_uids, emit, "new")
            result["new"] += ins
            result["changed"] += ado
            last_uid = max(new_uids)
        db.run("UPDATE folders SET last_uid=? WHERE id=?", (last_uid, folder["id"]))
        if full:
            rec = reconcile_folder(db, client, account, folder, emit, recent=recent)
            result["changed"] += rec["flags"]
            result["expunged"] += rec["expunged"]

    recount_folder(db, folder["id"])
    return result


def reconcile_folder(db: Database, client: IMAPClient, account: Any, folder: Any, emit: Emit | None = None,
                     recent: int | None = None) -> dict:
    """Flags and deletions made on the server side (other clients) -> local copy.

    A flag with an unfinished local operation is never overwritten (local intent wins until it reaches the server).
    Assumes the folder is already selected.
    """
    import ops  # local import: ops depends on this module

    sql = ("SELECT id, uid, flags FROM messages WHERE folder_id=? AND uid IS NOT NULL AND state!='expunged'"
           " ORDER BY uid DESC")
    local = db.query(sql.replace("SELECT id, uid, flags", "SELECT id, uid, flags, raw_path")
                     + (f" LIMIT {int(recent)}" if recent else ""), (folder["id"],))
    out = {"flags": 0, "expunged": 0}
    if not local:
        return out
    if recent:
        # only the tail of the folder is compared: ask the server for just that UID range
        server_uids = {int(u) for u in client.search(["UID", f"{min(r['uid'] for r in local)}:*"])}
    else:
        server_uids = {int(u) for u in client.search(["ALL"])}
    pending = ops.pending_for_folder(db, account["id"], folder["id"])

    gone = [r for r in local if r["uid"] not in server_uids]
    present = [r for r in local if r["uid"] in server_uids]
    new_flags: dict[int, int] = {}
    for i in range(0, len(present), 1000):
        chunk = present[i:i + 1000]
        fetched = client.fetch([r["uid"] for r in chunk], ["FLAGS"])
        for r in chunk:
            data = fetched.get(r["uid"])
            if data is None:
                continue
            bits = flags_to_bits(data.get(b"FLAGS"))
            kinds = pending.get(r["uid"], ())
            if "seen" in kinds:
                bits = (bits & ~FLAG_SEEN) | (r["flags"] & FLAG_SEEN)
            if "flagged" in kinds:
                bits = (bits & ~FLAG_FLAGGED) | (r["flags"] & FLAG_FLAGGED)
            if bits != r["flags"]:
                new_flags[r["id"]] = bits

    with db.tx() as c:
        for message_pk, bits in new_flags.items():
            c.execute("UPDATE messages SET flags=? WHERE id=?", (bits, message_pk))
        for r in gone:
            c.execute("UPDATE messages SET state='expunged' WHERE id=?", (r["id"],))
    for r in gone:                       # the message is gone on the server: so is its downloaded copy
        rawstore.remove_raw(db.data_dir, r["raw_path"])
    out["flags"], out["expunged"] = len(new_flags), len(gone)
    if emit and (new_flags or gone):
        if new_flags:
            emit("mail_changed", {"account_id": account["id"], "folder_id": folder["id"], "kind": "flags"})
        if gone:
            emit("mail_changed", {"account_id": account["id"], "folder_id": folder["id"], "kind": "expunged"})
    return out


def _remap_after_uidvalidity_change(db: Database, client: IMAPClient, account: Any, folder: Any,
                                    new_uidvalidity: int, emit: Emit | None) -> dict:
    """UIDVALIDITY changed: UIDs are meaningless. Re-attach local rows by Message-ID, never lose silently."""
    server_uids = _search_all(client)
    uid_by_mid: dict[str, list[int]] = defaultdict(list)
    for uid, mid in sorted(fetch_message_ids(client, server_uids).items()):
        uid_by_mid[mid].append(uid)

    used: set[int] = set()
    with db.tx() as c:
        rows = c.execute("SELECT id, message_id FROM messages WHERE folder_id=? AND state!='expunged'",
                         (folder["id"],)).fetchall()
        c.execute("UPDATE messages SET uid=NULL WHERE folder_id=?", (folder["id"],))      # free UNIQUE slots
        for row in rows:
            candidates = uid_by_mid.get(row["message_id"] or "", [])
            if candidates:
                uid = candidates.pop(0)
                used.add(uid)
                c.execute("UPDATE messages SET uid=? WHERE id=?", (uid, row["id"]))
            else:
                c.execute("UPDATE messages SET state='expunged' WHERE id=?", (row["id"],))

    unmatched = [u for u in server_uids if u not in used]
    # In "new only" mode old server mail must not suddenly appear: keep what arrived after connecting.
    min_ts = None if account["initial_import"] == "all" else int(account["connected_at"] or 0)
    imported, adopted = _import_uids(db, client, account, folder, list(reversed(unmatched)), emit, "new", min_ts=min_ts)
    db.run("UPDATE folders SET uidvalidity=?, last_uid=?, initial_done=1 WHERE id=?",
           (new_uidvalidity, max(server_uids) if server_uids else 0, folder["id"]))
    log.warning("UIDVALIDITY changed for folder %s: remapped %d, imported %d", folder["id"], len(used), imported)
    return {"new": imported, "changed": adopted}


def sync_account(db: Database, client: IMAPClient, account: Any, emit: Emit | None = None,
                 first_sync: bool = False) -> dict:
    """One full pass: folder list, then every folder (INBOX first)."""
    folders = sync_folder_list(db, client, account)
    total_new = 0
    for folder in folders:
        fresh = db.one("SELECT * FROM folders WHERE id=?", (folder["id"],))
        if fresh is None:
            continue
        try:
            total_new += sync_folder(db, client, account, fresh, emit, first_sync=first_sync)["new"]
        except WorkerError:
            raise
        except Exception as exc:
            raise map_imap_error(exc) from exc
    if emit:
        emit("mail_changed", {"account_id": account["id"], "kind": "folders"})
    return {"new": total_new}
