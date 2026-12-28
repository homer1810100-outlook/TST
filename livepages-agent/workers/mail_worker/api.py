"""Method handlers of the mail worker (PROTOCOL.md section 3). Pure Python, no stdin/stdout here."""

from __future__ import annotations

import base64
import json
import logging
import os
import re
import shutil
import threading
import uuid
from datetime import datetime, timezone
from typing import Any, Callable

import attstore
import dispatcher
import imap_sync
import mime_parse
import search
import ops
import pop3_account
import rawstore
import replies
import rules
from db import Database, now
from errors import WorkerError
from runner import AccountRunner, make_runner  # noqa: F401  (AccountRunner re-exported for tests)

log = logging.getLogger("mail_worker.api")

PROTOCOL_VERSION = 3
VERSION = "0.1.0"

_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
_ENC = ("ssl", "tls", "none")

ACCOUNT_COLUMNS = (
    "id", "server_account_id", "email", "display_name", "protocol", "color", "imap_host", "imap_port",
    "imap_encryption", "smtp_host", "smtp_port", "smtp_encryption", "username", "allow_invalid_cert",
    "initial_import", "dispatcher", "offline_mode", "show_inline_images", "poll_interval",
    "state", "last_error", "signature",
)
# The mailbox identity is the login plus the mail domain, not the protocol spelling of the host: imap.gmail.com
# and pop.gmail.com are the same mailbox, so switching IMAP<->POP3 keeps the mail (ADR-08 section 4). A real
# server or login change points the account at another mailbox, so its local mail is dropped.
_IDENTITY_HOST_PREFIXES = ("imap.", "pop.")

_STATE_BY_CODE = {
    "auth_error": "auth_error", "provider_requires_oauth": "auth_error",
    "tls_error": "tls_error", "network_error": "offline",
}


def iso(ts: int) -> str:
    return datetime.fromtimestamp(int(ts), tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _like(term: str) -> str:
    return "%" + term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"


def normalize_host(host: Any) -> str:
    """The mail domain behind the protocol spelling of the host (ADR-08 section 4).

    Providers name the same mailbox differently per protocol (imap.gmail.com vs pop.gmail.com), so the leading
    protocol label is dropped before hosts are compared. A genuinely different server keeps its full spelling and
    therefore differs, which is what the identity check relies on.
    """
    value = str(host or "").strip().lower()
    for prefix in _IDENTITY_HOST_PREFIXES:
        if value.startswith(prefix):
            return value[len(prefix):]
    return value


def same_mailbox(existing: Any, values: dict) -> bool:
    """Whether an account update still points at the same mailbox: same login, same mail domain."""
    return (normalize_host(existing["imap_host"]) == normalize_host(values["imap_host"])
            and str(existing["username"]) == str(values["username"]))


def _int(params: dict, key: str, default: int | None = None, lo: int | None = None, hi: int | None = None) -> int:
    value = params.get(key, default)
    if value is None or isinstance(value, bool):
        raise WorkerError("invalid_params", f"{key} is required")
    try:
        number = int(value)
    except (TypeError, ValueError):
        raise WorkerError("invalid_params", f"{key} must be an integer")
    if lo is not None:
        number = max(lo, number)
    if hi is not None:
        number = min(hi, number)
    return number


# Poll interval in seconds (ADR-08 section 10.8): 0 = auto (the worker's protocol defaults). A positive value
# must stay sane - too small hammers the provider, too large means mail is effectively never polled.
POLL_INTERVAL_MIN = 10
POLL_INTERVAL_MAX = 86400


def _poll_interval(value: Any) -> int:
    if value in (None, "", 0, "0"):
        return 0
    if isinstance(value, bool):
        raise WorkerError("invalid_params", "poll_interval must be an integer number of seconds")
    try:
        number = int(value)
    except (TypeError, ValueError):
        raise WorkerError("invalid_params", "poll_interval must be an integer number of seconds")
    if not POLL_INTERVAL_MIN <= number <= POLL_INTERVAL_MAX:
        raise WorkerError("invalid_params",
                          f"poll_interval must be between {POLL_INTERVAL_MIN} and {POLL_INTERVAL_MAX} seconds")
    return number


class Api:
    def __init__(self, emit: Callable[[str, dict], None]) -> None:
        self.emit = emit
        self.db: Database | None = None
        self.runners: dict[int, AccountRunner] = {}
        self._lock = threading.Lock()

    # -- dispatch ------------------------------------------------------------
    def handle(self, rtype: str, params: dict) -> dict:
        method: Callable[[dict], dict] | None = getattr(self, "m_" + rtype, None) if re.fullmatch(r"[a-z_]+", rtype) else None
        if method is None:
            raise WorkerError("invalid_params", f"Unknown method: {rtype}")
        if self.db is None and rtype not in ("ping", "init"):
            raise WorkerError("internal", "Worker is not initialised: call init first")
        return method(params) or {}

    def set_state(self, account_id: int, state: str, error: str | None = None) -> None:
        self.db.run("UPDATE accounts SET state=?, last_error=? WHERE id=?", (state, error, account_id))
        data: dict[str, Any] = {"account_id": account_id, "state": state}
        if error:
            data["error"] = error
        self.emit("account_state", data)

    def _stop_runner(self, account_id: int) -> None:
        with self._lock:
            runner = self.runners.pop(account_id, None)
        if runner is not None:
            runner.stop()

    def _wake(self, account_id: int) -> None:
        runner = self.runners.get(account_id)
        if runner is not None:
            runner.wake()

    def _account(self, account_id: int) -> Any:
        row = self.db.one("SELECT * FROM accounts WHERE id=?", (account_id,))
        if row is None:
            raise WorkerError("not_found", "Account not found")
        return row

    # -- lifecycle -----------------------------------------------------------
    def m_ping(self, params: dict) -> dict:
        return {}

    def m_init(self, params: dict) -> dict:
        data_dir = params.get("data_dir")
        if not isinstance(data_dir, str) or not data_dir:
            raise WorkerError("invalid_params", "data_dir is required")
        self.db = Database(data_dir)
        return {"version": VERSION, "protocol": PROTOCOL_VERSION}

    def m_account_open(self, params: dict) -> dict:
        account_id = _int(params, "account_id")
        password = params.get("password")
        if not isinstance(password, str) or password == "":
            raise WorkerError("invalid_params", "password is required")
        account = self._account(account_id)
        if not account["enabled"]:
            self.set_state(account_id, "disabled")
            return {"state": "disabled"}
        with self._lock:
            previous = self.runners.pop(account_id, None)
        if previous is not None:
            previous.stop()
        runner = make_runner(self, account, password)
        with self._lock:
            self.runners[account_id] = runner
        self.set_state(account_id, "syncing")
        runner.start()
        return {"state": "syncing"}

    def m_account_close(self, params: dict) -> dict:
        account_id = _int(params, "account_id")
        with self._lock:
            runner = self.runners.pop(account_id, None)
        if runner is not None:
            runner.stop()
        if self.db.one("SELECT 1 FROM accounts WHERE id=?", (account_id,)):
            self.set_state(account_id, "disabled")
        return {}

    def m_sync_now(self, params: dict) -> dict:
        account_id = _int(params, "account_id")
        runner = self.runners.get(account_id)
        if runner is None:
            raise WorkerError("account_not_open", "Account is not open")
        return runner.sync_now()

    def m_shutdown(self, params: dict) -> dict:
        with self._lock:
            runners, self.runners = list(self.runners.values()), {}
        for runner in runners:
            runner.stop()
        return {}

    # -- accounts ------------------------------------------------------------
    def m_get_accounts(self, params: dict) -> dict:
        rows = self.db.query("SELECT * FROM accounts ORDER BY sort, id")
        accounts = []
        for row in rows:
            acc = self._public_account(row)
            # The dispatcher badge needs the queue size as soon as the client connects: it otherwise only
            # arrives with a later `dispatcher_pending` event, so the count is read here as well (P10 step 7).
            acc["pending"] = dispatcher.pending_count(self.db, row["id"])
            accounts.append(acc)
        return {"accounts": accounts}

    @staticmethod
    def _public_account(row: Any) -> dict:
        out = {k: row[k] for k in ACCOUNT_COLUMNS}
        for flag in ("allow_invalid_cert", "dispatcher", "offline_mode", "show_inline_images"):
            out[flag] = bool(out[flag])
        return out

    def m_save_account(self, params: dict) -> dict:
        if "password" in params:
            raise WorkerError("invalid_params", "password must not be sent to the worker")
        account_id = int(params["id"]) if params.get("id") else 0
        email_addr = str(params.get("email", "")).strip().lower()
        if not _EMAIL_RE.match(email_addr):
            raise WorkerError("invalid_params", "Invalid email address")
        protocol = params.get("protocol", "imap")
        if protocol not in ("imap", "pop3"):
            raise WorkerError("invalid_params", "protocol must be imap or pop3")
        for key in ("imap_encryption", "smtp_encryption"):
            if params.get(key, "ssl") not in _ENC:
                raise WorkerError("invalid_params", f"{key} must be one of ssl, tls, none")
        if not str(params.get("imap_host", "")).strip():
            raise WorkerError("invalid_params", "imap_host is required")
        if not str(params.get("username", "")).strip():
            raise WorkerError("invalid_params", "username is required")

        values = {
            "email": email_addr,
            "display_name": str(params.get("display_name", "")).strip() or email_addr,
            "protocol": protocol,
            "color": _int(params, "color", 0, 0, 7),
            "signature": params.get("signature"),
            "imap_host": str(params["imap_host"]).strip(),
            "imap_port": _int(params, "imap_port", 993, 1, 65535),
            "imap_encryption": params.get("imap_encryption", "ssl"),
            "smtp_host": str(params.get("smtp_host", "")).strip(),
            "smtp_port": _int(params, "smtp_port", 465, 1, 65535),
            "smtp_encryption": params.get("smtp_encryption", "ssl"),
            "username": str(params["username"]).strip(),
            "allow_invalid_cert": 1 if params.get("allow_invalid_cert") else 0,
            "dispatcher": 0 if params.get("dispatcher") in (0, False, "0") else 1,
            "offline_mode": 1 if params.get("offline_mode") else 0,
            "show_inline_images": 1 if params.get("show_inline_images") else 0,
            "poll_interval": _poll_interval(params.get("poll_interval")),
        }

        try:
            if not account_id:
                initial = params.get("initial_import")
                if initial not in ("all", "new_only"):
                    raise WorkerError("invalid_params", "initial_import (all or new_only) must be chosen explicitly")
                values["initial_import"] = initial
                values["created_at"] = now()
                cols = ", ".join(values)
                marks = ", ".join("?" for _ in values)
                cur = self.db.run(f"INSERT INTO accounts ({cols}) VALUES ({marks})", values.values())
                account_id = int(cur.lastrowid)
                rules.ensure_default_rule(self.db, account_id)
                return {"account_id": account_id}

            existing = self._account(account_id)
            reset = not same_mailbox(existing, values)
            protocol_changed = str(existing["protocol"]) != str(values["protocol"])
            poll_changed = int(existing["poll_interval"] or 0) != int(values["poll_interval"])
            sets = ", ".join(f"{k}=?" for k in values)
            self.db.run(f"UPDATE accounts SET {sets} WHERE id=?", [*values.values(), account_id])
            if reset:
                self._wipe_mail_data(account_id)
            elif protocol_changed:
                self._reset_protocol_state(account_id, values["protocol"])
            elif poll_changed:
                # The observer captured the interval when it started; restart it so the new frequency applies now.
                self._restart_runner(account_id)
            return {"account_id": account_id, "reset": reset}
        except Exception as exc:
            if "UNIQUE constraint failed: accounts.email" in str(exc):
                raise WorkerError("conflict", "A mailbox with this address already exists") from exc
            raise

    def _wipe_mail_data(self, account_id: int) -> None:
        """Server or login changed: the old local mail belongs to another mailbox."""
        with self.db.tx() as c:
            c.execute("DELETE FROM messages WHERE account_id=?", (account_id,))
            c.execute("DELETE FROM folders WHERE account_id=?", (account_id,))
            c.execute("DELETE FROM pending_ops WHERE account_id=?", (account_id,))
            c.execute("UPDATE accounts SET connected_at=0, state='disabled', last_error=NULL WHERE id=?", (account_id,))
        self._stop_runner(account_id)
        shutil.rmtree(os.path.join(self.db.data_dir, "mail", str(account_id)), ignore_errors=True)

    def _forget_import_state(self, account_id: int) -> None:
        """Drop every trace of which server messages were already imported (ADR-08 D2).

        The per-protocol pointers (uidvalidity/last_uid/initial_done) describe the old view of the mailbox and
        the POP3 seen-list records UIDLs that were skipped; both are cleared, so the next pass treats every
        server message as new. The first-sync mode is lifted back to 'all' too, otherwise a mailbox created
        with 'new_only' would silently swallow the whole mailbox on its first pass under the new protocol.
        """
        with self.db.tx() as c:
            c.execute("UPDATE folders SET uidvalidity=NULL, last_uid=0, highest_modseq=NULL, initial_done=0"
                      " WHERE account_id=?", (account_id,))
            c.execute("DELETE FROM pop3_seen WHERE account_id=?", (account_id,))
            c.execute("UPDATE accounts SET initial_import='all' WHERE id=?", (account_id,))

    def _restart_runner(self, account_id: int) -> None:
        """Restart an open mailbox so a re-import starts at once; a closed one stays disabled until next opened.

        The password the observer already holds is reused, so nothing is needed from Rust.
        """
        with self._lock:
            runner = self.runners.pop(account_id, None)
        if runner is None:
            self.db.run("UPDATE accounts SET state='disabled', last_error=NULL WHERE id=?", (account_id,))
            return
        runner.stop()
        fresh = make_runner(self, self._account(account_id), runner.password)
        with self._lock:
            self.runners[account_id] = fresh
        self.set_state(account_id, "syncing")
        fresh.start()

    def _reset_protocol_state(self, account_id: int, protocol: str) -> None:
        """The protocol changed (ADR-08 section 4): keep the local mail, forget the stale per-protocol state.

        Folder UIDs belong to the old protocol (IMAP UIDs or POP3 UIDLs) and queued operations target the old
        server view, so both are dropped; the folders themselves and every message stay in place. The import
        bookkeeping is cleared as well, so the mailbox is re-imported in full under the new protocol (D2):
        messages already stored are re-attached to the server copy by Message-ID instead of being duplicated
        (imap_sync._insert_messages, pop3_account._insert). A mailbox that is currently open is restarted under
        the new protocol with the password its observer already holds, so the switch needs no reopen from Rust.
        """
        other = "kind='pop3_dele'" if protocol == "imap" else "kind!='pop3_dele'"
        self._forget_import_state(account_id)
        self.db.run(f"DELETE FROM pending_ops WHERE account_id=? AND {other}", (account_id,))
        self._restart_runner(account_id)

    def m_mailbox_reimport(self, params: dict) -> dict:
        """Offer the whole mailbox to the dispatcher again on demand (ADR-08 D2, the "Re-import mail" button).

        Clears the import bookkeeping so the next pass treats every server message as new; already stored
        messages are kept and re-attached by Message-ID (no duplicates). An open mailbox is restarted so the
        pass runs immediately; a closed one picks it up when it is next opened.
        """
        account_id = _int(params, "account_id")
        self._account(account_id)
        self._forget_import_state(account_id)
        self._restart_runner(account_id)
        return {}

    def m_delete_account(self, params: dict) -> dict:
        account_id = _int(params, "account_id")
        self._account(account_id)
        self._stop_runner(account_id)
        self.db.run("DELETE FROM accounts WHERE id=?", (account_id,))       # cascades
        shutil.rmtree(os.path.join(self.db.data_dir, "mail", str(account_id)), ignore_errors=True)
        return {}

    def m_test_connection(self, params: dict) -> dict:
        protocol = params.get("protocol", "imap")
        if protocol not in ("imap", "pop3"):
            raise WorkerError("invalid_params", "protocol must be imap or pop3")
        password = params.get("password")
        if not isinstance(password, str) or password == "":
            raise WorkerError("invalid_params", "password is required")
        for key in ("imap_host", "username"):
            if not str(params.get(key, "")).strip():
                raise WorkerError("invalid_params", f"{key} is required")
        settings = {"imap_host": str(params["imap_host"]).strip(),
                    "imap_port": _int(params, "imap_port", 995 if protocol == "pop3" else 993, 1, 65535),
                    "imap_encryption": params.get("imap_encryption", "ssl"),
                    "username": str(params["username"]).strip(),
                    "allow_invalid_cert": bool(params.get("allow_invalid_cert"))}
        if protocol == "pop3":
            conn = pop3_account.open_pop3(settings, password)
            try:
                count = conn.stat()[0]
            except Exception as exc:
                raise pop3_account.map_pop3_error(exc) from exc
            finally:
                try:
                    conn.quit()
                except Exception:
                    pass
            return {"message": f"Connection successful ({count} messages on the server)"}
        client = imap_sync.open_imap(settings, password)
        try:
            folders = client.list_folders()
        except Exception as exc:
            raise imap_sync.map_imap_error(exc) from exc
        finally:
            try:
                client.logout()
            except Exception:
                pass
        return {"message": f"Connection successful ({len(folders)} folders)"}

    def m_account_set_policy(self, params: dict) -> dict:
        account_id = _int(params, "account_id")
        account = self._account(account_id)
        sets: dict[str, Any] = {}
        if "initial_import" in params:
            if params["initial_import"] not in ("all", "new_only"):
                raise WorkerError("invalid_params", "initial_import must be all or new_only")
            if account["connected_at"] and params["initial_import"] != account["initial_import"]:
                raise WorkerError("conflict", "initial_import cannot be changed after the first synchronisation")
            sets["initial_import"] = params["initial_import"]
        if "dispatcher" in params:
            sets["dispatcher"] = 0 if params["dispatcher"] in (0, False, "0") else 1
        if "offline_mode" in params:
            sets["offline_mode"] = 1 if params["offline_mode"] else 0
        if "show_inline_images" in params:
            sets["show_inline_images"] = 1 if params["show_inline_images"] else 0
        if "poll_interval" in params:
            sets["poll_interval"] = _poll_interval(params["poll_interval"])
        poll_changed = "poll_interval" in sets and int(account["poll_interval"] or 0) != int(sets["poll_interval"])
        with self.db.tx() as c:
            if sets:
                c.execute("UPDATE accounts SET " + ", ".join(f"{k}=?" for k in sets) + " WHERE id=?",
                          [*sets.values(), account_id])
            for folder_id, role in (params.get("folder_roles") or {}).items():
                if role not in ("inbox", "sent", "drafts", "junk", "trash", "archive", "other", None):
                    raise WorkerError("invalid_params", f"Unknown role: {role}")
                c.execute("UPDATE folders SET role_override=? WHERE id=? AND account_id=?",
                          (role, int(folder_id), account_id))
        if poll_changed:
            self._restart_runner(account_id)
        return {}

    # -- smart-folder rules -----------------------------------------------------
    def _rule(self, account_id: int, rule_id: int) -> Any:
        row = self.db.one("SELECT * FROM rules WHERE id=? AND account_id=?", (rule_id, account_id))
        if row is None:
            raise WorkerError("not_found", "Rule not found")
        return row

    @staticmethod
    def _rule_conds(raw: Any) -> str:
        if not isinstance(raw, list):
            raise WorkerError("invalid_params", "conds must be a list")
        out = []
        for cond in raw:
            if not isinstance(cond, dict):
                raise WorkerError("invalid_params", "each condition must be an object")
            field = cond.get("f")
            if field not in rules.COND_FIELDS:
                raise WorkerError("invalid_params", f"Unknown condition field: {field}")
            op = cond.get("op")
            if op not in rules.COND_FIELD_OPS[field]:
                raise WorkerError("invalid_params", f"Operator {op} is not allowed for field {field}")
            out.append({"f": field, "op": op, "v": str(cond.get("v") or "")})
        return json.dumps(out, ensure_ascii=False)

    def m_rules_list(self, params: dict) -> dict:
        account_id = _int(params, "account_id")
        self._account(account_id)
        return {"rules": rules.list_rules(self.db, account_id)}

    def m_rules_save(self, params: dict) -> dict:
        account_id = _int(params, "account_id")
        self._account(account_id)
        rule_id = _int(params, "rule_id") if params.get("rule_id") is not None else None
        existing = self._rule(account_id, rule_id) if rule_id is not None else None
        is_default = bool(existing and existing["is_default"])

        values: dict[str, Any] = {}
        if "color" in params:
            values["color"] = _int(params, "color", 0, 0, 7)
        if "sort" in params:
            values["sort"] = _int(params, "sort", 0, 0)
        if "keep_offline" in params:
            if params["keep_offline"] not in rules.KEEP_OFFLINE:
                raise WorkerError("invalid_params", "keep_offline must be all or none")
            values["keep_offline"] = params["keep_offline"]
        if "save_attachments" in params:
            values["save_attachments"] = 0 if params["save_attachments"] in (0, False, "0") else 1
        if "attachments_max_bytes" in params:
            values["attachments_max_bytes"] = _int(params, "attachments_max_bytes", 0, 0)

        if is_default:
            for key in ("name", "match", "conds"):
                if key in params:
                    raise WorkerError("invalid_params", "The default inbox rule filter cannot be changed")
        else:
            name = str(params.get("name", "")).strip()
            if not name:
                raise WorkerError("invalid_params", "name is required")
            if params.get("match", "all") not in rules.MATCH_MODES:
                raise WorkerError("invalid_params", "match must be all or any")
            values["name"] = name
            values["match"] = params.get("match", "all")
            values["conds"] = self._rule_conds(params.get("conds") or [])

        if rule_id is None:
            values.setdefault("sort", 0)
            values["is_default"] = 0
            values["created_at"] = now()
            cols = ", ".join(values)
            marks = ", ".join("?" for _ in values)
            cur = self.db.run(f"INSERT INTO rules (account_id, {cols}) VALUES (?, {marks})",
                              [account_id, *values.values()])
            return {"rule_id": int(cur.lastrowid)}

        if values:
            sets = ", ".join(f"{k}=?" for k in values)
            self.db.run(f"UPDATE rules SET {sets} WHERE id=? AND account_id=?",
                        [*values.values(), rule_id, account_id])
        return {"rule_id": rule_id}

    def m_rules_delete(self, params: dict) -> dict:
        account_id = _int(params, "account_id")
        self._account(account_id)
        rule_id = _int(params, "rule_id")
        if self._rule(account_id, rule_id)["is_default"]:
            raise WorkerError("invalid_params", "The default inbox rule cannot be deleted")
        self.db.run("DELETE FROM rules WHERE id=? AND account_id=?", (rule_id, account_id))
        return {}

    def m_rules_rescan(self, params: dict) -> dict:
        """Re-run the smart-folder rules over mail already accepted in INBOX (ADR-08 mail model sections 9, 10.3).

        This backfills a rule created after the mail arrived: it re-marks `messages.rule_id` so that accepted mail
        appears in the right smart folder. A body condition is evaluated only when the body is available locally
        (raw kept, or its text cached on read); otherwise - offline_mode OFF, or the raw is gone - a body condition
        counts as not matching. Stored raw is left in place: `keep_offline` acts at accept time and a lazily cached
        raw is not discarded (section 10.10).
        """
        account_id = _int(params, "account_id")
        self._account(account_id)
        account_rules = rules.list_rules(self.db, account_id)
        inbox_ids = [f["id"] for f in self.db.query("SELECT * FROM folders WHERE account_id=?", (account_id,))
                     if imap_sync.effective_role(f) == "inbox"]
        if not inbox_ids or not account_rules:
            return {"scanned": 0, "changed": 0}
        marks = ", ".join("?" for _ in inbox_ids)
        rows = self.db.query(
            f"SELECT * FROM messages WHERE account_id=? AND state='accepted' AND folder_id IN ({marks})",
            [account_id, *inbox_ids],
        )
        scanned = changed = 0
        for row in rows:
            scanned += 1
            body_text = row["body_text"] or ""
            body_available = bool(row["raw_path"]) or bool(body_text)
            if not body_text and row["raw_path"]:
                try:
                    with open(rawstore.absolute(self.db.data_dir, row["raw_path"]), "rb") as fh:
                        body_text = mime_parse.parse_message(fh.read())["body_text"] or ""
                except Exception as exc:
                    log.warning("rescan: message %s raw unreadable (%s)", row["id"], type(exc).__name__)
            ctx = rules.context_from_row(row, body_text, body_available=body_available)
            rule = rules.pick_rule(ctx, account_rules)
            new_rule_id = rule["id"] if rule else None
            if new_rule_id != row["rule_id"]:
                self.db.run("UPDATE messages SET rule_id=? WHERE id=?", (new_rule_id, row["id"]))
                changed += 1
        return {"scanned": scanned, "changed": changed}

    def m_server_account_set(self, params: dict) -> dict:
        account_id = _int(params, "account_id")
        self._account(account_id)
        self.db.run("UPDATE accounts SET server_account_id=? WHERE id=?",
                    (_int(params, "server_account_id"), account_id))
        return {}

    def m_account_get_connection(self, params: dict) -> dict:
        a = self._account(_int(params, "account_id"))
        keys = ("imap_host", "imap_port", "imap_encryption", "smtp_host", "smtp_port", "smtp_encryption",
                "username", "email", "display_name", "signature", "allow_invalid_cert")
        return {k: a[k] for k in keys}

    # -- folders and messages ---------------------------------------------------
    def m_get_folders(self, params: dict) -> dict:
        accounts = []
        for a in self.db.query("SELECT * FROM accounts WHERE enabled=1 ORDER BY sort, id"):
            folders = [
                {"id": f["id"], "account_id": f["account_id"], "name": f["name"],
                 "display_name": f["display_name"], "type": imap_sync.client_role(imap_sync.effective_role(f)),
                 "unread_count": f["unread"], "total_count": f["total"], "sort": f["sort"]}
                for f in self.db.query("SELECT * FROM folders WHERE account_id=? ORDER BY sort, name", (a["id"],))
            ]
            accounts.append({
                "id": a["id"], "display_name": a["display_name"], "email": a["email"], "color": a["color"],
                "signature": a["signature"], "state": a["state"], "protocol": a["protocol"],
                "offline_mode": bool(a["offline_mode"]), "show_inline_images": bool(a["show_inline_images"]),
                "poll_interval": int(a["poll_interval"]),
                "folders": folders,
                "smart_folders": rules.list_rules(self.db, a["id"]),
            })
        return {"accounts": accounts}

    @staticmethod
    def _message_row(r: Any) -> dict:
        return {
            "id": r["id"], "account_id": r["account_id"], "folder_id": r["folder_id"], "uid": r["uid"],
            "subject": r["subject"], "from_email": r["from_email"], "from_name": r["from_name"],
            "to_emails": json.loads(r["to_json"] or "[]"), "has_attachments": r["has_attachments"],
            "is_read": 1 if r["flags"] & imap_sync.FLAG_SEEN else 0,
            "is_starred": 1 if r["flags"] & imap_sync.FLAG_FLAGGED else 0,
            "received_at": iso(r["date_ts"]), "state": r["state"], "rule_id": r["rule_id"],
        }

    def m_get_messages(self, params: dict) -> dict:
        account_id = _int(params, "account_id")
        page = _int(params, "page", 1, 1)
        per_page = _int(params, "per_page", 50, 1, 200)
        state = params.get("state", "accepted")
        if state not in ("accepted", "pending"):
            raise WorkerError("invalid_params", "state must be accepted or pending")
        self._account(account_id)

        rule_id = params.get("rule_id")
        if rule_id is not None:
            # Smart folder (P10-M3): mail fixed to a rule at accept time, independent of the folder it sits in.
            rule_id = _int(params, "rule_id")
            if self.db.one("SELECT 1 FROM rules WHERE id=? AND account_id=?", (rule_id, account_id)) is None:
                raise WorkerError("not_found", "Rule not found")
            where = "account_id=? AND rule_id=? AND state=?"
            args: list[Any] = [account_id, rule_id, state]
        else:
            folder_id = _int(params, "folder_id")
            where = "account_id=? AND folder_id=? AND state=?"
            args = [account_id, folder_id, state]

        term = str(params.get("search", "")).strip()
        if term:
            clause, extra = self._search_clause(term)
            where += " AND " + clause
            args += extra
        total = self.db.one(f"SELECT COUNT(*) AS n FROM messages WHERE {where}", args)["n"]
        rows = self.db.query(
            f"SELECT * FROM messages WHERE {where} ORDER BY date_ts DESC, id DESC LIMIT ? OFFSET ?",
            [*args, per_page, (page - 1) * per_page],
        )
        return {
            "messages": [self._message_row(r) for r in rows],
            "total": total, "page": page, "per_page": per_page,
            "total_pages": max(1, -(-total // per_page)),
        }

    # -- actions on messages (applied locally at once, queued for the mail server) -------------------
    def _message(self, account_id: int, message_id: int) -> Any:
        row = self.db.one("SELECT * FROM messages WHERE id=? AND account_id=? AND state!='expunged'",
                          (message_id, account_id))
        if row is None:
            raise WorkerError("not_found", "Message not found")
        return row

    def _folder_by_role(self, account_id: int, role: str) -> Any:
        for f in self.db.query("SELECT * FROM folders WHERE account_id=? ORDER BY sort, id", (account_id,)):
            if imap_sync.effective_role(f) == role:
                return f
        return None

    def _set_flag_bit(self, row: Any, bit: int, on: bool) -> int:
        bits = (row["flags"] | bit) if on else (row["flags"] & ~bit)
        if bits != row["flags"]:
            self.db.run("UPDATE messages SET flags=? WHERE id=?", (bits, row["id"]))
            imap_sync.recount_folder(self.db, row["folder_id"])
        return bits

    def m_mark_read(self, params: dict) -> dict:
        account_id, message_id = _int(params, "account_id"), _int(params, "id")
        is_read = bool(_int(params, "is_read", 1))
        row = self._message(account_id, message_id)
        if bool(row["flags"] & imap_sync.FLAG_SEEN) != is_read:
            self._set_flag_bit(row, imap_sync.FLAG_SEEN, is_read)
            if row["uid"] is not None:
                ops.enqueue(self.db, account_id, "seen", row["folder_id"], row["uid"], {"value": int(is_read)})
                self._wake(account_id)
        folder = self.db.one("SELECT unread FROM folders WHERE id=?", (row["folder_id"],))
        return {"unread_count": folder["unread"] if folder else None}

    def m_toggle_star(self, params: dict) -> dict:
        account_id, message_id = _int(params, "account_id"), _int(params, "id")
        row = self._message(account_id, message_id)
        starred = not (row["flags"] & imap_sync.FLAG_FLAGGED)
        self._set_flag_bit(row, imap_sync.FLAG_FLAGGED, starred)
        if row["uid"] is not None:
            ops.enqueue(self.db, account_id, "flagged", row["folder_id"], row["uid"], {"value": int(starred)})
            self._wake(account_id)
        return {"is_starred": 1 if starred else 0}

    def m_mark_all_read(self, params: dict) -> dict:
        account_id, folder_id = _int(params, "account_id"), _int(params, "folder_id")
        self._account(account_id)
        if self.db.one("SELECT 1 FROM folders WHERE id=? AND account_id=?", (folder_id, account_id)) is None:
            raise WorkerError("not_found", "Folder not found")
        self.db.run("UPDATE messages SET flags=flags|1 WHERE folder_id=? AND state='accepted' AND (flags & 1)=0",
                    (folder_id,))
        imap_sync.recount_folder(self.db, folder_id)
        ops.enqueue(self.db, account_id, "seen_all", folder_id)
        self._wake(account_id)
        return {}

    def _drop_pending_appends(self, message_pk: int) -> None:
        for op in self.db.query("SELECT id, payload FROM pending_ops WHERE kind='append_draft'"):
            if json.loads(op["payload"] or "{}").get("message_pk") == message_pk:
                self.db.run("DELETE FROM pending_ops WHERE id=?", (op["id"],))

    def _remove_message(self, row: Any) -> None:
        """Permanent delete: hidden locally at once, removed on the server by a queued operation."""
        rawstore.remove_raw(self.db.data_dir, row["raw_path"])
        shutil.rmtree(attstore.att_dir(self.db.data_dir, row["account_id"], row["id"]), ignore_errors=True)
        if row["uid"] is not None:
            ops.enqueue(self.db, row["account_id"], "delete", row["folder_id"], row["uid"])
            self.db.run("UPDATE messages SET state='expunged' WHERE id=?", (row["id"],))
        else:
            self._drop_pending_appends(row["id"])
            self.db.run("DELETE FROM messages WHERE id=?", (row["id"],))
        imap_sync.recount_folder(self.db, row["folder_id"])

    def _move_message(self, row: Any, dest: Any) -> None:
        """Move on the server; locally the row follows at once. Its uid is unknown until the destination folder is
        synchronised, where the row is re-attached by Message-ID (never a stale uid pointing at a different mail)."""
        if row["folder_id"] == dest["id"]:
            return
        if row["uid"] is None:
            self.db.run("UPDATE messages SET folder_id=? WHERE id=?", (dest["id"], row["id"]))
        else:
            ops.enqueue(self.db, row["account_id"], "move", row["folder_id"], row["uid"],
                        {"dest_folder_id": dest["id"]})
            if row["message_id"]:
                self.db.run("UPDATE messages SET folder_id=?, uid=NULL WHERE id=?", (dest["id"], row["id"]))
            else:       # cannot be re-attached: hide it, the destination sync imports the moved copy
                self.db.run("UPDATE messages SET state='expunged' WHERE id=?", (row["id"],))
        imap_sync.recount_folder(self.db, row["folder_id"])
        imap_sync.recount_folder(self.db, dest["id"])

    def m_delete_message(self, params: dict) -> dict:
        account_id, message_id = _int(params, "account_id"), _int(params, "id")
        permanent = bool(_int(params, "permanent", 0))
        row = self._message(account_id, message_id)
        folder = self.db.one("SELECT * FROM folders WHERE id=?", (row["folder_id"],))
        trash = self._folder_by_role(account_id, "trash")
        if permanent or trash is None or imap_sync.effective_role(folder) == "trash":
            self._remove_message(row)
            self._wake(account_id)
            return {"permanent": True}
        self._move_message(row, trash)
        self._wake(account_id)
        return {"permanent": False, "trash_folder_id": trash["id"]}

    def m_restore_message(self, params: dict) -> dict:
        account_id, message_id = _int(params, "account_id"), _int(params, "id")
        row = self._message(account_id, message_id)
        folder = self.db.one("SELECT * FROM folders WHERE id=?", (row["folder_id"],))
        if imap_sync.effective_role(folder) != "trash":
            raise WorkerError("invalid_params", "The message is not in Trash")
        inbox = self._folder_by_role(account_id, "inbox")
        if inbox is None:
            raise WorkerError("not_found", "Inbox not found")
        self._move_message(row, inbox)
        self._wake(account_id)
        return {"inbox_folder_id": inbox["id"]}

    def m_move_message(self, params: dict) -> dict:
        account_id, message_id = _int(params, "account_id"), _int(params, "id")
        row = self._message(account_id, message_id)
        dest = self.db.one("SELECT * FROM folders WHERE id=? AND account_id=?",
                           (_int(params, "dest_folder_id"), account_id))
        if dest is None:
            raise WorkerError("not_found", "Destination folder not found")
        self._move_message(row, dest)
        self._wake(account_id)
        return {}

    # -- drafts --------------------------------------------------------------------------------------
    @staticmethod
    def _recipients(value: Any) -> list[dict]:
        out = []
        for item in value or []:
            if isinstance(item, dict) and _EMAIL_RE.match(str(item.get("email", "")).strip()):
                out.append({"email": str(item["email"]).strip(), "name": str(item.get("name", "")).strip()})
        return out

    def m_save_draft(self, params: dict) -> dict:
        account_id = _int(params, "account_id")
        account = self._account(account_id)
        drafts = self._folder_by_role(account_id, "drafts")
        if drafts is None:
            raise WorkerError("not_found", "Drafts folder not found: assign the Drafts role to a folder")
        draft_id = int(params.get("id") or 0)
        reply_to = int(params.get("reply_to_id") or 0)
        in_reply_to = None
        if reply_to:
            src = self.db.one("SELECT message_id FROM messages WHERE id=? AND account_id=?", (reply_to, account_id))
            in_reply_to = src["message_id"] if src else None
        fields = {
            "subject": str(params.get("subject", "")).strip(),
            "to_json": json.dumps(self._recipients(params.get("to")), ensure_ascii=False),
            "cc_json": json.dumps(self._recipients(params.get("cc")), ensure_ascii=False),
            "body_html": str(params.get("body_html", "")),
            "in_reply_to": in_reply_to,
            "message_id": "<draft-" + uuid.uuid4().hex + "@livepages.local>",
            "date_ts": now(),
        }
        if draft_id:
            row = self.db.one("SELECT * FROM messages WHERE id=? AND account_id=? AND folder_id=? AND state!='expunged'",
                              (draft_id, account_id, drafts["id"]))
            if row is None:
                raise WorkerError("not_found", "Draft not found")
            if row["uid"] is not None:
                ops.enqueue(self.db, account_id, "delete", drafts["id"], row["uid"])
            self._drop_pending_appends(draft_id)
            sets = ", ".join(f"{k}=?" for k in fields)
            self.db.run(f"UPDATE messages SET {sets}, uid=NULL, body_state='cached' WHERE id=?", [*fields.values(), draft_id])
            pk = draft_id
        else:
            cur = self.db.run(
                "INSERT INTO messages (account_id, folder_id, uid, message_id, in_reply_to, subject, from_name,"
                " from_email, to_json, cc_json, content_type, date_ts, flags, state, body_html, body_state)"
                " VALUES (?,?,NULL,?,?,?,?,?,?,?,'text/html',?,5,'accepted',?,'cached')",
                (account_id, drafts["id"], fields["message_id"], in_reply_to, fields["subject"],
                 account["display_name"], account["email"], fields["to_json"], fields["cc_json"],
                 fields["date_ts"], fields["body_html"]),
            )
            pk = int(cur.lastrowid)
        ops.enqueue(self.db, account_id, "append_draft", drafts["id"], None,
                    {"message_pk": pk, "message_id": fields["message_id"]})
        imap_sync.recount_folder(self.db, drafts["id"])
        self._wake(account_id)
        return {"draft_id": pk}

    def m_delete_draft(self, params: dict) -> dict:
        account_id, draft_id = _int(params, "account_id"), _int(params, "id")
        row = self._message(account_id, draft_id)
        folder = self.db.one("SELECT * FROM folders WHERE id=?", (row["folder_id"],))
        if imap_sync.effective_role(folder) != "drafts":
            raise WorkerError("invalid_params", "The message is not a draft")
        self._remove_message(row)
        self._wake(account_id)
        return {}

    # -- dispatcher ----------------------------------------------------------------------------------
    def m_dispatcher_list(self, params: dict) -> dict:
        account_id = _int(params, "account_id")
        self._account(account_id)
        page = _int(params, "page", 1, 1)
        per_page = _int(params, "per_page", 100, 1, 500)
        where, args = dispatcher.pending_where(account_id, params.get("filter"))
        total = self.db.one(f"SELECT COUNT(*) n FROM messages WHERE {where}", args)["n"]
        if params.get("group_by") == "sender":
            rows = self.db.query(
                f"SELECT from_email, MAX(from_name) AS from_name, COUNT(*) AS count FROM messages WHERE {where}"
                " GROUP BY from_email ORDER BY count DESC, from_email LIMIT ? OFFSET ?",
                [*args, per_page, (page - 1) * per_page])
            return {"groups": [{"from_email": r["from_email"], "from_name": r["from_name"], "count": r["count"]}
                               for r in rows], "total": total}
        rows = self.db.query(
            f"SELECT * FROM messages WHERE {where} ORDER BY date_ts DESC, id DESC LIMIT ? OFFSET ?",
            [*args, per_page, (page - 1) * per_page])
        return {"items": [{"id": r["id"], "from_email": r["from_email"], "from_name": r["from_name"],
                           "subject": r["subject"], "received_at": iso(r["date_ts"]), "size": r["size"],
                           "has_attachments": r["has_attachments"], "att_count": r["att_count"],
                           "is_read": 1 if (r["flags"] & imap_sync.FLAG_SEEN) else 0} for r in rows],
                "total": total}

    def m_dispatcher_apply(self, params: dict) -> dict:
        account_id = _int(params, "account_id")
        self._account(account_id)
        action = params.get("action")
        if action not in dispatcher.ACTIONS:
            raise WorkerError("invalid_params", "action must be accept, accept_delete or delete")
        ids = dispatcher.resolve_ids(self.db, account_id, params.get("ids"),
                                     None if "ids" in params else params.get("filter"))
        runner = self.runners.get(account_id)
        if runner is None or not runner.running:
            raise WorkerError("account_not_open", "Account is not open")
        if not ids:
            return {"job_id": 0, "total": 0}
        return {"job_id": runner.submit_job(action, ids), "total": len(ids)}

    def m_dispatcher_read(self, params: dict) -> dict:
        """Flag pending INBOX mail as read on the server without downloading it (The Bat! 'Read' column)."""
        account_id = _int(params, "account_id")
        self._account(account_id)
        ids = dispatcher.resolve_ids(self.db, account_id, params.get("ids"),
                                     None if "ids" in params else params.get("filter"))
        if not ids:
            return {"count": 0}
        marks = ",".join("?" for _ in ids)
        rows = self.db.query(
            f"SELECT * FROM messages WHERE account_id=? AND state='pending' AND id IN ({marks})",
            [account_id, *ids])
        changed = 0
        folders: set[int] = set()
        for row in rows:
            if row["flags"] & imap_sync.FLAG_SEEN:
                continue
            if row["uid"] is not None:
                ops.enqueue(self.db, account_id, "seen", row["folder_id"], row["uid"], {"value": 1})
            self.db.run("UPDATE messages SET flags=flags|? WHERE id=?", (imap_sync.FLAG_SEEN, row["id"]))
            folders.add(row["folder_id"])
            changed += 1
        for folder_id in folders:
            imap_sync.recount_folder(self.db, folder_id)
        if changed:
            self._wake(account_id)
        return {"count": changed}

    # -- search ----------------------------------------------------------------------------------------
    def _search_clause(self, term: str, col: str = "") -> tuple[str, list]:
        """SQL condition for a user search text. FTS5 prefix match on every word; LIKE when FTS is unavailable
        or the text has no word characters (for example only punctuation)."""
        query = search.match_query(term) if self.db.has_fts else None
        if query:
            return f"{col}id IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)", [query]
        like = _like(term)
        return (f"({col}subject LIKE ? ESCAPE '\\' OR {col}from_email LIKE ? ESCAPE '\\' OR "
                f"{col}from_name LIKE ? ESCAPE '\\' OR {col}to_json LIKE ? ESCAPE '\\')"), [like] * 4

    def m_search_messages(self, params: dict) -> dict:
        term = str(params.get("query", "")).strip()
        if not term:
            raise WorkerError("invalid_params", "query is required")
        account_id = int(params.get("account_id") or 0)
        page = _int(params, "page", 1, 1)
        per_page = _int(params, "per_page", 50, 1, 200)
        clause, extra = self._search_clause(term, "m.")
        where = "m.state='accepted' AND " + clause
        args: list[Any] = list(extra)
        if account_id:
            self._account(account_id)
            where += " AND m.account_id=?"
            args.append(account_id)
        total = self.db.one(f"SELECT COUNT(*) AS n FROM messages m WHERE {where}", args)["n"]
        rows = self.db.query(
            "SELECT m.*, f.name AS folder_name, f.display_name AS folder_display, f.role AS folder_role,"
            f" f.role_override AS folder_role_override FROM messages m JOIN folders f ON f.id=m.folder_id"
            f" WHERE {where} ORDER BY m.date_ts DESC, m.id DESC LIMIT ? OFFSET ?",
            [*args, per_page, (page - 1) * per_page])
        messages = []
        for r in rows:
            item = self._message_row(r)
            item["folder_name"] = r["folder_display"] or r["folder_name"]
            item["folder_type"] = imap_sync.client_role(r["folder_role_override"] or r["folder_role"] or "other")
            messages.append(item)
        return {"messages": messages, "total": total, "page": page, "per_page": per_page,
                "total_pages": max(1, -(-total // per_page))}

    # -- message body and attachments -----------------------------------------------------------------
    def _raw_bytes(self, row: Any, cache: bool = True) -> bytes | None:
        """The whole message: the local file, else (IMAP) one download on a short second connection that is cached.
        None when there is no way to get it right now; WorkerError when the server says it is gone."""
        if row["raw_path"]:
            path = rawstore.absolute(self.db.data_dir, row["raw_path"])
            try:
                with open(path, "rb") as fh:
                    return fh.read()
            except OSError:
                self.db.run("UPDATE messages SET raw_path=NULL WHERE id=?", (row["id"],))
        if row["uid"] is None:
            return None
        account = self._account(row["account_id"])
        runner = self.runners.get(row["account_id"])
        if account["protocol"] != "imap" or runner is None or not hasattr(runner, "fetch_raw_aux"):
            return None
        folder = self.db.one("SELECT name FROM folders WHERE id=?", (row["folder_id"],))
        try:
            raw = runner.fetch_raw_aux(folder["name"], row["uid"])
        except rawstore.MessageGone:
            raise WorkerError("body_unavailable", "The message no longer exists on the mail server")
        if cache and raw:
            rel = rawstore.store_raw(self.db.data_dir, row["account_id"], row["id"], raw)
            self.db.run("UPDATE messages SET raw_path=?, body_state='raw' WHERE id=?", (rel, row["id"]))
            search.index_raw(self.db, row["id"], raw)
        return raw

    def _store_parsed(self, message_pk: int, parsed: dict) -> list[dict]:
        attstore.store_rows(self.db, message_pk, parsed)
        return self._attachment_list(message_pk)

    def _attachment_list(self, message_pk: int) -> list[dict]:
        return [{"id": a["id"], "original_name": a["filename"], "size": a["size"], "mime": a["mime"],
                 "content_id": a["content_id"], "is_inline": a["is_inline"]}
                for a in self.db.query("SELECT * FROM attachments WHERE message_pk=? ORDER BY id", (message_pk,))]

    def m_get_message(self, params: dict) -> dict:
        account_id, message_id = _int(params, "account_id"), _int(params, "id")
        row = self._message(account_id, message_id)
        body_html: str | None = None
        body_text: str | None = None
        attachments: list[dict] = []
        body_error = False

        try:
            raw = self._raw_bytes(row)
        except WorkerError as exc:
            if exc.code == "body_unavailable":
                raise
            raw = None
        if raw:
            try:
                parsed = mime_parse.parse_message(raw)
            except Exception as exc:
                log.warning("message %s cannot be parsed (%s)", message_id, type(exc).__name__)
                raise WorkerError("body_unavailable", "The message cannot be read") from exc
            body_html, body_text = parsed["body_html"], parsed["body_text"]
            attachments = self._store_parsed(message_id, parsed)
            search.index_body(self.db, message_id, mime_parse.searchable_text(parsed))
        elif row["body_html"] or row["body_text"]:          # local drafts keep their text in the database
            body_html, body_text = row["body_html"], row["body_text"]
            attachments = self._attachment_list(message_id)
        else:
            body_error = True

        if row["state"] == "accepted" and not body_error and not row["flags"] & imap_sync.FLAG_SEEN:
            self.m_mark_read({"account_id": account_id, "id": message_id, "is_read": 1})
        row = self._message(account_id, message_id)
        folder = self.db.one("SELECT unread FROM folders WHERE id=?", (row["folder_id"],))
        out = self._message_row(row)
        out.update({
            "message_id": row["message_id"], "in_reply_to": row["in_reply_to"], "reply_to": row["reply_to"],
            "cc_emails": json.loads(row["cc_json"] or "[]"), "body_html": body_html, "body_text": body_text,
            "attachments": attachments, "has_attachments": row["has_attachments"],
            "_folder_unread": folder["unread"] if folder else None, "_body_error": body_error,
        })
        return {"message": out}

    def m_attachment_path(self, params: dict) -> dict:
        att = self.db.one(
            "SELECT a.*, m.account_id AS account_id FROM attachments a JOIN messages m ON m.id=a.message_pk"
            " WHERE a.id=?", (_int(params, "attachment_id"),))
        if att is None:
            raise WorkerError("not_found", "Attachment not found")
        if att["local_path"] and os.path.isfile(att["local_path"]):
            return {"path": att["local_path"], "filename": att["filename"], "mime": att["mime"],
                    "size": os.path.getsize(att["local_path"])}
        row = self._message(att["account_id"], att["message_pk"])
        raw = self._raw_bytes(row)
        if not raw:
            raise WorkerError("body_unavailable", "The message is not available offline and the mail server cannot be reached")
        part = mime_parse.extract_part(raw, att["part_num"])
        if part is None:
            raise WorkerError("not_found", "Attachment part not found in the message")
        path = attstore.materialize(self.db.data_dir, att["account_id"], att["message_pk"], att["part_num"],
                                    att["filename"] or "", part["data"])
        self.db.run("UPDATE attachments SET local_path=?, downloaded_at=?, size=? WHERE id=?",
                    (path, now(), len(part["data"]), att["id"]))
        return {"path": path, "filename": att["filename"], "mime": att["mime"], "size": len(part["data"])}

    # -- copy of a sent message in the Sent folder ------------------------------------------------------
    def m_append_sent(self, params: dict) -> dict:
        """Store the sent message (base64 RFC 822) in the account's Sent folder.
        IMAP goes through the operation queue (the copy is appended on the server, repeats after a reconnect).
        POP3 has no server Sent folder, so the copy is written to the local folder of role 'sent' right away (M4b).
        Not an error when there is nowhere to put it (no Sent folder): {stored:false, reason}."""
        account_id = _int(params, "account_id")
        account = self._account(account_id)
        try:
            raw = base64.b64decode(str(params.get("raw_b64", "")), validate=True)
        except (ValueError, TypeError):
            raise WorkerError("invalid_params", "raw_b64 must be base64")
        if not raw:
            raise WorkerError("invalid_params", "raw_b64 is required")
        sent = self._folder_by_role(account_id, "sent")
        if sent is None:
            return {"stored": False, "reason": "no_sent_folder"}
        if account["protocol"] == "pop3":
            if not pop3_account.store_sent(self.db, account, sent, raw):
                raise WorkerError("internal", "The sent copy could not be stored")
            self.emit("mail_changed", {"account_id": account_id, "folder_id": sent["id"], "kind": "new"})
            return {"stored": True}
        directory = os.path.join(self.db.data_dir, "mail", str(account_id), "outbox_raw")
        os.makedirs(directory, exist_ok=True)
        path = os.path.join(directory, uuid.uuid4().hex + ".eml")
        with open(path, "wb") as fh:
            fh.write(raw)
        ops.enqueue(self.db, account_id, "append_sent", sent["id"], None, {"path": path})
        self._wake(account_id)
        return {"stored": True}

    # -- replies to mailings (ADR-08 section 9) ----------------------------------------------------------
    def m_sent_ref_add(self, params: dict) -> dict:
        account_id = _int(params, "account_id")
        self._account(account_id)
        message_id = replies.norm_id(params.get("message_id"))
        if not message_id:
            raise WorkerError("invalid_params", "message_id is required")
        sent_at = dispatcher._ts(params.get("sent_at")) or now()
        ids = {k: (int(params[k]) if params.get(k) not in (None, "") else None)
               for k in ("outbox_id", "delivery_id", "doc_id")}
        recipients = params.get("recipients") or []
        if not isinstance(recipients, list):
            raise WorkerError("invalid_params", "recipients must be a list of addresses")
        emails = []
        for item in recipients:
            for addr in replies.addresses(item):
                if addr not in emails:
                    emails.append(addr)
        with self.db.tx() as c:
            c.execute("INSERT OR REPLACE INTO sent_refs (message_id, account_id, outbox_id, delivery_id, doc_id,"
                      " sent_at) VALUES (?,?,?,?,?,?)",
                      (message_id, account_id, ids["outbox_id"], ids["delivery_id"], ids["doc_id"], sent_at))
            for addr in emails:
                c.execute("INSERT INTO correspondents (account_id, email_lc, outbox_id, delivery_id, doc_id,"
                          " sent_message_id, sent_at) VALUES (?,?,?,?,?,?,?)",
                          (account_id, addr, ids["outbox_id"], ids["delivery_id"], ids["doc_id"], message_id, sent_at))
        return {}

    def _server_account(self, params: dict) -> int:
        row = self.db.one("SELECT id FROM accounts WHERE server_account_id=?", (_int(params, "account_id"),))
        if row is None:
            raise WorkerError("not_found", "Account not found")
        return row["id"]

    def m_replies_pending(self, params: dict) -> dict:
        limit = _int(params, "limit", 20, 1, 200)
        rows = self.db.query(
            "SELECT q.*, a.server_account_id AS server_id FROM reply_queue q JOIN accounts a ON a.id=q.account_id"
            " WHERE q.next_try_at<=? AND a.server_account_id IS NOT NULL ORDER BY q.next_try_at, q.rowid LIMIT ?",
            (now(), limit))
        items = []
        for r in rows:
            payload = json.loads(r["payload"])
            payload["account_id"] = r["server_id"]
            items.append({"account_id": r["server_id"], "local_account_id": r["account_id"],
                          "message_id": r["message_id"], "payload": payload, "attempts": r["attempts"]})
        return {"items": items}

    def m_replies_ack(self, params: dict) -> dict:
        account_id = self._server_account(params)
        self.db.run("DELETE FROM reply_queue WHERE account_id=? AND message_id=?",
                    (account_id, str(params.get("message_id", ""))))
        return {}

    def m_replies_fail(self, params: dict) -> dict:
        account_id = self._server_account(params)
        retry = _int(params, "retry_in_sec", 60, 1, 86400)
        self.db.run("UPDATE reply_queue SET attempts=attempts+1, next_try_at=? WHERE account_id=? AND message_id=?",
                    (now() + retry, account_id, str(params.get("message_id", ""))))
        return {}
