"""Standalone stub of the mail worker for Rust-side development (PROTOCOL.md section 6).

It speaks the same JSON-lines protocol as ``mail_worker.py`` but keeps all data
in memory: no IMAP/POP3, no ``mail.db``. It exists so the Rust integration in
``src-tauri`` can be built and tested before P1 is finished. P2 tests run the
whole Rust pipeline against this script; once the real worker is ready, this
file is dropped without touching the Rust code.

Run directly:  python stub_mail_worker.py
It reads one JSON object per stdin line and writes one JSON object per stdout
line. A background timer emits ``mail_changed`` events (no ``id``) so the Rust
SSE bridge can be exercised.
"""

from __future__ import annotations

import json
import os
import sys
import threading
import time
from typing import Any

_WRITE_LOCK = threading.Lock()

ACCOUNTS = [
    {
        "id": 1,
        "server_account_id": None,
        "email": "stub@example.test",
        "display_name": "Stub Mailbox",
        "protocol": "imap",
        "color": "#3b82f6",
        "imap_host": "imap.example.test",
        "imap_port": 993,
        "imap_encryption": "ssl",
        "smtp_host": "smtp.example.test",
        "smtp_port": 465,
        "smtp_encryption": "ssl",
        "username": "stub@example.test",
        "allow_invalid_cert": 0,
        "initial_import": "new_only",
        "dispatcher": 1,
        "offline_mode": 0,
        "show_inline_images": 0,
        "poll_interval": 0,
        "state": "ok",
        "last_error": None,
        "signature": "",
    }
]

FOLDERS = [
    {"id": 1, "account_id": 1, "name": "INBOX", "display_name": "INBOX", "type": "inbox",
     "unread_count": 1, "total_count": 1, "sort": 0},
    {"id": 2, "account_id": 1, "name": "Sent", "display_name": "Sent", "type": "sent",
     "unread_count": 0, "total_count": 0, "sort": 1},
]

SMART_FOLDERS = [
    {"id": 1, "account_id": 1, "name": "Inbox", "color": 0, "sort": 0, "match": "all", "conds": [],
     "keep_offline": "all", "save_attachments": 0, "attachments_max_bytes": 0,
     "is_default": 1},
]

MESSAGES = [
    {
        "id": 10,
        "account_id": 1,
        "folder_id": 1,
        "uid": 101,
        "subject": "Stub message",
        "from_email": "sender@example.test",
        "from_name": "Sender",
        "to_emails": [{"email": "stub@example.test", "name": "Stub Mailbox"}],
        "has_attachments": 1,
        "is_read": 0,
        "is_starred": 0,
        "received_at": "2026-01-01T00:00:00Z",
        "state": "accepted",
    }
]


def _write(obj: dict) -> None:
    line = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    with _WRITE_LOCK:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


def _emit_pending(request_id: Any) -> dict:
    return {"id": request_id, "success": False, "error": "method not implemented in stub",
            "code": "invalid_params"}


def handle(request: Any) -> dict:
    if not isinstance(request, dict):
        return {"id": None, "success": False, "error": "request must be a JSON object",
                "code": "invalid_params"}
    request_id = request.get("id")
    rtype = request.get("type")
    if rtype == "ping":
        return {"id": request_id, "success": True}
    if rtype == "init":
        # ``protocol`` lets Rust refuse an unknown contract version (PROTOCOL section 7).
        return {"id": request_id, "success": True, "version": "stub-0.0.1", "protocol": 3}
    if rtype == "get_accounts":
        return {"id": request_id, "success": True, "accounts": ACCOUNTS}
    if rtype == "get_folders":
        return {"id": request_id, "success": True,
                "accounts": [{"id": 1, "display_name": "Stub Mailbox",
                              "email": "stub@example.test", "color": "#3b82f6",
                              "signature": "", "protocol": "imap", "offline_mode": 0,
                              "show_inline_images": 0, "poll_interval": 0,
                              "folders": FOLDERS, "smart_folders": SMART_FOLDERS}]}
    if rtype == "get_messages":
        return {"id": request_id, "success": True, "messages": MESSAGES,
                "total": len(MESSAGES), "page": 1, "per_page": 50, "total_pages": 1}
    if rtype == "get_message":
        message = dict(MESSAGES[0])
        message.update({
            "body_html": "<p>Stub body</p>",
            "body_text": "Stub body",
            "attachments": [{"id": 100, "original_name": "note.txt", "size": 5,
                             "mime": "text/plain", "content_id": None, "is_inline": 0}],
            "_folder_unread": 1,
        })
        return {"id": request_id, "success": True, "message": message}
    if rtype == "account_open":
        return {"id": request_id, "success": True, "state": "ok"}
    if rtype == "account_close":
        return {"id": request_id, "success": True}
    if rtype == "shutdown":
        return {"id": request_id, "success": True}
    if rtype == "attachment_path":
        return {"id": request_id, "success": True, "path": "", "filename": "note.txt",
                "mime": "text/plain", "size": 5}
    return _emit_pending(request_id)


def _event_loop(interval: float) -> None:
    while True:
        time.sleep(interval)
        _write({"event": "mail_changed",
                "data": {"account_id": 1, "folder_id": 1, "kind": "new"}})


def main() -> int:
    for stream in (sys.stdin, sys.stdout):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")

    interval = float(os.environ.get("STUB_MAIL_EVENT_INTERVAL", "1.0"))
    if interval > 0:
        threading.Thread(target=_event_loop, args=(interval,), daemon=True).start()

    for line in sys.stdin:
        if not line.strip():
            continue
        try:
            request = json.loads(line)
        except json.JSONDecodeError:
            _write({"id": None, "success": False, "error": "invalid JSON",
                    "code": "invalid_params"})
            continue
        response = handle(request)
        _write(response)
        if isinstance(request, dict) and request.get("type") == "shutdown" and response.get("success"):
            return 0
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
