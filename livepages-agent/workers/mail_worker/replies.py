"""Reply detector (ADR-08 section 9): which incoming mail answers a mailing that this service sent.

The functions at the top are pure (no database, no network) and work on parsed messages and plain dicts.
`scan_account` at the bottom applies them to the mail that has just arrived in an INBOX and queues the result in
`reply_queue`, from where the agent delivers it to the server.

Kinds (the values of the server column `pf_mail_replies.kind`), in priority order:
  bounce     a delivery failure report that can be tied to a sent message
  reply      In-Reply-To / References contain the Message-ID of a sent message
  recipient  the sender is a recipient of a mailing and wrote after it was sent
"""

from __future__ import annotations

import base64
import email
import email.policy
import email.utils
import logging
import re
from datetime import datetime, timezone
from typing import Any, Mapping
from urllib.parse import unquote

log = logging.getLogger("mail_worker.replies")

BOUNCE_SENDERS = ("mailer-daemon", "postmaster")
HTML_LIMIT = 2 * 1024 * 1024
TEXT_LIMIT = 512 * 1024
INLINE_IMAGE_LIMIT = 256 * 1024
INLINE_TOTAL_LIMIT = 1024 * 1024

_ID_RE = re.compile(r"<[^<>\s]+>")
_EMAIL_RE = re.compile(r"[A-Za-z0-9._%+'-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+")
_STATUS_RE = re.compile(r"\b([45]\.\d{1,3}\.\d{1,3})\b")
_CID_RE = re.compile(r"cid:([^\"'\s)>]+)", re.IGNORECASE)


# ---------------------------------------------------------------------------------------------------------------
# identifiers and addresses
# ---------------------------------------------------------------------------------------------------------------

def norm_id(value: Any) -> str | None:
    """'<Abc@Host>' / 'abc@host' -> '<abc@host>' (Message-IDs are compared case-insensitively)."""
    text = " ".join(str(value or "").split()).strip("<>").strip()
    return f"<{text.lower()}>" if text and " " not in text else None


def message_ids(*headers: Any) -> list[str]:
    """Every Message-ID mentioned in the given header values, normalised, in order, without duplicates."""
    seen: list[str] = []
    for header in headers:
        for found in _ID_RE.findall(str(header or "")):
            n = norm_id(found)
            if n and n not in seen:
                seen.append(n)
    return seen


def addresses(*headers: Any) -> list[str]:
    out: list[str] = []
    for _name, addr in email.utils.getaddresses([str(h) for h in headers if h]):
        addr = addr.strip().lower()
        if addr and "@" in addr and addr not in out:
            out.append(addr)
    return out


def _header(msg: email.message.Message, name: str) -> str:
    try:
        value = msg.get(name)
        return " ".join(str(value).split()) if value is not None else ""
    except Exception:
        return ""


# ---------------------------------------------------------------------------------------------------------------
# auto replies
# ---------------------------------------------------------------------------------------------------------------

def is_auto(msg: email.message.Message) -> bool:
    """ADR 9.2: Auto-Submitted (except 'no'), X-Autoreply, Precedence: auto_reply / bulk."""
    auto = _header(msg, "auto-submitted").split(";")[0].strip().lower()
    if auto and auto != "no":
        return True
    if _header(msg, "x-autoreply") or _header(msg, "x-autorespond"):
        return True
    return _header(msg, "precedence").strip().lower() in ("auto_reply", "auto-reply", "bulk")


# ---------------------------------------------------------------------------------------------------------------
# bounces
# ---------------------------------------------------------------------------------------------------------------

def is_bounce_candidate(content_type: str | None, from_email: str | None) -> bool:
    """Header-level test (works on what is stored in the database): a delivery report or a postmaster sender."""
    local = (from_email or "").split("@")[0].strip().lower()
    return (content_type or "").lower() == "multipart/report" or local in BOUNCE_SENDERS


def is_bounce(msg: email.message.Message) -> bool:
    ctype = msg.get_content_type()
    if ctype == "multipart/report" and (msg.get_param("report-type") or "").lower() in ("delivery-status", ""):
        return True
    if addresses(_header(msg, "from")) and addresses(_header(msg, "from"))[0].split("@")[0] in BOUNCE_SENDERS:
        return True
    auto = _header(msg, "auto-submitted").split(";")[0].strip().lower()
    return auto == "auto-generated" and any(p.get_content_type() == "message/delivery-status" for p in msg.walk())


def _field_value(block: Any, name: str) -> str:
    value = " ".join(str(block.get(name) or "").split())
    return value


def _rfc822_address(value: str) -> str:
    """'rfc822; user@example.com' -> 'user@example.com'"""
    tail = value.split(";", 1)[1] if ";" in value else value
    found = _EMAIL_RE.search(tail)
    return found.group(0).lower() if found else ""


def _original_id_of(part: Any) -> str | None:
    payload = part.get_payload()
    if isinstance(payload, list) and payload and hasattr(payload[0], "get"):
        return norm_id(payload[0].get("message-id"))
    if isinstance(payload, str):
        return norm_id(email.message_from_string(payload).get("message-id"))
    return None


def parse_bounce(msg: email.message.Message) -> dict | None:
    """{'recipient', 'status', 'diagnostic', 'original_message_id'} of a delivery failure report; None when the
    message holds nothing that identifies a failure."""
    status_part = original_id = None
    text_part = None
    for part in msg.walk():
        ctype = part.get_content_type()
        if ctype == "message/delivery-status" and status_part is None:
            status_part = part
        elif ctype in ("message/rfc822", "text/rfc822-headers", "message/global-headers") and original_id is None:
            try:
                original_id = _original_id_of(part) if ctype == "message/rfc822" else norm_id(
                    email.message_from_string(part.get_content()).get("message-id"))
            except Exception:
                original_id = None
        elif ctype == "text/plain" and text_part is None and part.get_content_disposition() != "attachment":
            text_part = part

    recipient = status = diagnostic = ""
    if status_part is not None:
        blocks = status_part.get_payload()
        blocks = [b for b in blocks if hasattr(b, "get")] if isinstance(blocks, list) else []
        per_recipient = [b for b in blocks if b.get("final-recipient") or b.get("original-recipient")]
        chosen = next((b for b in per_recipient if _field_value(b, "action").lower() == "failed"),
                      per_recipient[0] if per_recipient else None)
        if chosen is not None:
            recipient = _rfc822_address(_field_value(chosen, "final-recipient")
                                        or _field_value(chosen, "original-recipient"))
            status = _field_value(chosen, "status")
            diagnostic = _field_value(chosen, "diagnostic-code")
            if diagnostic.lower().startswith("smtp;"):
                diagnostic = diagnostic[5:].strip()
        if not original_id and blocks:
            original_id = norm_id(blocks[0].get("x-original-message-id"))

    if text_part is not None and not (recipient and status):
        try:
            body = text_part.get_content()
        except Exception:
            body = ""
        head = body[:4000]
        if not recipient:
            skip = ("mailer-daemon", "postmaster")
            for found in _EMAIL_RE.findall(head):
                if found.split("@")[0].lower() not in skip:
                    recipient = found.lower()
                    break
        if not status:
            m = _STATUS_RE.search(head)
            status = m.group(1) if m else ""
        if not diagnostic:
            for line in head.splitlines():
                if _STATUS_RE.search(line) or re.search(r"\b[45]\d\d\b", line):
                    diagnostic = " ".join(line.split())[:500]
                    break

    if not (recipient or original_id):
        return None
    return {"recipient": recipient, "status": status, "diagnostic": diagnostic[:500],
            "original_message_id": original_id}


# ---------------------------------------------------------------------------------------------------------------
# classification
# ---------------------------------------------------------------------------------------------------------------

def info_from_message(msg: email.message.Message) -> dict:
    """What `classify` needs from a parsed message (the scanner builds the same dict from database columns)."""
    return {
        "ids": message_ids(_header(msg, "in-reply-to"), _header(msg, "references")),
        "addresses": addresses(_header(msg, "from"), _header(msg, "reply-to")),
        "date_ts": _date_ts(msg),
    }


def _date_ts(msg: email.message.Message) -> int | None:
    try:
        parsed = email.utils.parsedate_to_datetime(_header(msg, "date"))
        return int(parsed.timestamp()) if parsed is not None else None
    except Exception:
        return None


def _target(ref: Mapping[str, Any], kind: str) -> dict:
    return {"kind": kind, "delivery_id": ref.get("delivery_id"), "outbox_id": ref.get("outbox_id"),
            "doc_id": ref.get("doc_id")}


def classify(info: dict, sent_refs: Mapping[str, Mapping], correspondents: Mapping[str, list],
             bounce: dict | None = None) -> dict | None:
    """None, or {'kind', 'delivery_id', 'outbox_id', 'doc_id'}.

    info            {'ids': [Message-IDs of In-Reply-To then References], 'addresses': [sender, reply-to], 'date_ts'}
    sent_refs       {normalised Message-ID: {delivery_id, outbox_id, doc_id, sent_at}}
    correspondents  {lowercase address: [{delivery_id, outbox_id, doc_id, sent_at}, ...]}
    bounce          parse_bounce() of the message when it is a delivery report, else None
    """
    if bounce:
        ref = sent_refs.get(bounce.get("original_message_id") or "")
        if ref is None and bounce.get("recipient"):                    # the report did not carry our Message-ID
            ref = _latest(correspondents.get(bounce["recipient"].lower(), []))
        if ref is not None:
            return _target(ref, "bounce")

    ids = info.get("ids") or []
    for mid in ids:
        if mid in sent_refs:
            return _target(sent_refs[mid], "reply")

    date_ts = info.get("date_ts")
    for addr in info.get("addresses") or []:
        ref = _latest([c for c in correspondents.get(addr.lower(), [])
                       if date_ts is None or date_ts >= c["sent_at"]])
        if ref is not None:
            return _target(ref, "recipient")
    return None


def _latest(entries: list) -> Mapping | None:
    return max(entries, key=lambda e: e["sent_at"]) if entries else None


# ---------------------------------------------------------------------------------------------------------------
# body and pictures for the server
# ---------------------------------------------------------------------------------------------------------------

def embed_inline_images(html: str, attachments: list[dict], per_image: int = INLINE_IMAGE_LIMIT,
                        total: int = INLINE_TOTAL_LIMIT) -> tuple[str, list[str]]:
    """Replace `cid:` references by `data:` URIs. attachments: [{'content_id', 'mime', 'data'}].
    Only images up to `per_image` bytes, `total` bytes together, are embedded; the rest stays as it is.
    Returns (html, [embedded content ids])."""
    by_cid: dict[str, dict] = {}
    for att in attachments:
        cid = (att.get("content_id") or "").strip("<> ").lower()
        if cid and str(att.get("mime", "")).startswith("image/") and cid not in by_cid:
            by_cid[cid] = att
    used = 0
    embedded: list[str] = []
    uris: dict[str, str] = {}

    def lookup(raw_cid: str) -> str | None:
        nonlocal used
        key = unquote(raw_cid).strip("<> ").lower()
        if key in uris:
            return uris[key]
        att = by_cid.get(key)
        if att is None or not att.get("data"):
            return None
        size = len(att["data"])
        if size > per_image or used + size > total:
            return None
        used += size
        embedded.append(key)
        uris[key] = f"data:{att['mime']};base64,{base64.b64encode(att['data']).decode('ascii')}"
        return uris[key]

    def replace(m: re.Match) -> str:
        return lookup(m.group(1)) or m.group(0)

    return _CID_RE.sub(replace, html), embedded


def _cut(text: str | None, limit: int) -> tuple[str | None, bool]:
    if text is None or len(text.encode("utf-8")) <= limit:
        return text, False
    return text.encode("utf-8")[:limit].decode("utf-8", "ignore"), True


def _iso(ts: int) -> str:
    return datetime.fromtimestamp(int(ts), tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def build_payload(*, row: Mapping, parsed: dict, raw: bytes, target: dict, bounce: dict | None,
                  inline: list[dict]) -> dict:
    """The record sent to the server (ADR 9.3). `account_id` is added when it is handed out."""
    import json
    html = parsed["body_html"]
    if html and inline:
        html, _ = embed_inline_images(html, inline)
    html, cut_html = _cut(html, HTML_LIMIT)
    text, cut_text = _cut(parsed["body_text"], TEXT_LIMIT)
    return {
        "message_id": row["message_id"] or f"<local-{row['id']}@mail-worker.invalid>",
        "kind": target["kind"],
        "is_auto": row["is_auto"],
        "delivery_id": target["delivery_id"], "outbox_id": target["outbox_id"], "doc_id": target["doc_id"],
        "in_reply_to": row["in_reply_to"],
        "from": {"name": row["from_name"], "email": row["from_email"]},
        "to": json.loads(row["to_json"] or "[]"), "cc": json.loads(row["cc_json"] or "[]"),
        "subject": row["subject"], "received_at": _iso(row["date_ts"]),
        "body_text": text, "body_html": html,
        "attachments": [{"name": a["filename"], "size": a["size"], "mime": a["mime"], "is_inline": a["is_inline"],
                         "part": a["part_num"]} for a in parsed["attachments"]],
        "bounce": ({"recipient": bounce["recipient"], "status": bounce["status"], "diagnostic": bounce["diagnostic"]}
                   if bounce else None),
        "size_bytes": len(raw),
        "truncated": cut_html or cut_text,
    }


# ---------------------------------------------------------------------------------------------------------------
# scanning the mailbox
# ---------------------------------------------------------------------------------------------------------------

class Retry(Exception):
    """The message cannot be examined right now (no connection); look at it again on the next pass."""


def _in_marks(values: list) -> str:
    return ",".join("?" for _ in values)


def scan_account(api: Any, account_id: int, limit: int = 300) -> int:
    """Examine accepted INBOX messages that were not examined yet. Returns the number of replies queued.
    `api` provides db, emit and _raw_bytes(row)."""
    import imap_sync
    import mime_parse
    from db import now
    from errors import WorkerError

    db = api.db
    inbox_ids = [f["id"] for f in db.query("SELECT * FROM folders WHERE account_id=?", (account_id,))
                 if imap_sync.effective_role(f) == "inbox"]
    if not inbox_ids:
        return 0
    rows = db.query(
        f"SELECT * FROM messages WHERE account_id=? AND state='accepted' AND reply_checked=0"
        f" AND folder_id IN ({_in_marks(inbox_ids)}) ORDER BY id LIMIT ?", [account_id, *inbox_ids, limit])
    if not rows:
        return 0

    nothing_sent = db.one("SELECT (SELECT COUNT(*) FROM sent_refs WHERE account_id=?)"
                          " + (SELECT COUNT(*) FROM correspondents WHERE account_id=?) AS n",
                          (account_id, account_id))["n"] == 0
    queued = 0
    for row in rows:
        try:
            payload = None if nothing_sent else _examine(api, db, row, mime_parse)
        except Retry:
            break
        except WorkerError as exc:
            if exc.code == "body_unavailable":                 # gone from the server meanwhile: nothing to report
                payload = None
            elif exc.code in ("network_error", "tls_error", "auth_error", "account_not_open"):
                break
            else:
                log.warning("message %s was not examined (%s)", row["id"], exc.code)
                payload = None
        except Exception as exc:
            log.warning("message %s was not examined (%s)", row["id"], type(exc).__name__)
            payload = None
        import json
        with db.tx() as c:
            if payload is not None:
                cur = c.execute("INSERT OR IGNORE INTO reply_queue (account_id, message_id, payload, attempts,"
                                " next_try_at) VALUES (?,?,?,0,?)",
                                (account_id, payload["message_id"], json.dumps(payload, ensure_ascii=False), now()))
                queued += cur.rowcount
            c.execute("UPDATE messages SET reply_checked=1 WHERE id=?", (row["id"],))
    if queued:
        api.emit("replies_ready", {"count": db.one("SELECT COUNT(*) n FROM reply_queue")["n"]})
    return queued


def _examine(api: Any, db: Any, row: Any, mime_parse: Any) -> dict | None:
    account_id = row["account_id"]
    own = norm_id(row["message_id"])
    if own and db.one("SELECT 1 FROM sent_refs WHERE account_id=? AND message_id=?", (account_id, own)):
        return None                                            # our own mailing coming back (for example to ourselves)

    raw: bytes | None = None
    msg = None
    bounce = None
    if is_bounce_candidate(row["content_type"], row["from_email"]):
        raw = api._raw_bytes(row)
        if not raw:
            raise Retry()
        msg = email.message_from_bytes(raw, policy=email.policy.default)
        if is_bounce(msg):
            bounce = parse_bounce(msg)

    ids = message_ids(row["in_reply_to"], row["refs"])
    addrs = addresses(row["from_email"], row["reply_to"])
    lookup_ids = list(ids)
    if bounce and bounce["original_message_id"]:
        lookup_ids.append(bounce["original_message_id"])
    lookup_addrs = list(addrs)
    if bounce and bounce["recipient"]:
        lookup_addrs.append(bounce["recipient"].lower())

    sent_refs: dict[str, dict] = {}
    if lookup_ids:
        for r in db.query(f"SELECT * FROM sent_refs WHERE account_id=? AND message_id IN ({_in_marks(lookup_ids)})",
                          [account_id, *lookup_ids]):
            sent_refs[r["message_id"]] = dict(r)
    correspondents: dict[str, list] = {}
    if lookup_addrs:
        for r in db.query(f"SELECT * FROM correspondents WHERE account_id=? AND email_lc IN ({_in_marks(lookup_addrs)})",
                          [account_id, *lookup_addrs]):
            correspondents.setdefault(r["email_lc"], []).append(dict(r))

    target = classify({"ids": ids, "addresses": addrs, "date_ts": row["date_ts"]}, sent_refs, correspondents, bounce)
    if target is None:
        return None
    if target["kind"] != "bounce":
        bounce = None

    if raw is None:
        raw = api._raw_bytes(row)
        if not raw:
            raise Retry()
    parsed = mime_parse.parse_message(raw)
    inline = []
    for att in parsed["attachments"]:
        if att["is_inline"] and att["size"] <= INLINE_IMAGE_LIMIT and att["mime"].startswith("image/"):
            part = mime_parse.extract_part(raw, att["part_num"])
            if part:
                inline.append({"content_id": att["content_id"], "mime": att["mime"], "data": part["data"]})
    return build_payload(row=row, parsed=parsed, raw=raw, target=target, bounce=bounce, inline=inline)
