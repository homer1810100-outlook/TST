"""Message body and attachments from a raw RFC 822 message (ADR-08 section 5.7).

Part numbers follow IMAP numbering (a nested multipart prefixes its children: 1.2, 2.1.1; a non-multipart message is
part "1"; a message/rfc822 part is an opaque leaf), so they are valid for a server-side `BODY[part]` fetch as well.
"""

from __future__ import annotations

import email
import email.policy
import mimetypes
import re
from typing import Iterator

from ops import _html_to_text

_TEXT_BODY_TYPES = ("text/plain", "text/html")


def _strip_cid(value: object) -> str:
    return str(value or "").strip().strip("<>").strip()


def _leaves(msg: email.message.Message) -> Iterator[tuple[str, email.message.Message]]:
    def walk(node: email.message.Message, prefix: str) -> Iterator[tuple[str, email.message.Message]]:
        for index, child in enumerate(node.iter_parts(), 1):
            number = f"{prefix}.{index}" if prefix else str(index)
            if child.get_content_maintype() == "multipart":
                yield from walk(child, number)
            else:
                yield number, child                      # includes message/rfc822 (an attachment, not recursed)

    if msg.get_content_maintype() == "multipart":
        yield from walk(msg, "")
    else:
        yield "1", msg


def _payload(part: email.message.Message) -> bytes:
    if part.get_content_type() == "message/rfc822":
        inner = part.get_payload()
        if isinstance(inner, list) and inner:
            return inner[0].as_bytes()
        return b""
    return part.get_payload(decode=True) or b""


def _text(part: email.message.Message) -> str:
    try:
        return part.get_content()
    except Exception:                                    # unknown charset, broken encoding
        data = part.get_payload(decode=True) or b""
        try:
            return data.decode(part.get_content_charset() or "utf-8", "replace")
        except LookupError:
            return data.decode("utf-8", "replace")


def _is_body_part(part: email.message.Message) -> bool:
    return (part.get_content_type() in _TEXT_BODY_TYPES
            and part.get_content_disposition() != "attachment" and not part.get_filename())


def _synthetic_name(number: str, ctype: str) -> str:
    ext = (mimetypes.guess_extension(ctype) or "").lstrip(".") or ctype.split("/")[-1] or "bin"
    return f"part-{number}.{re.sub(r'[^A-Za-z0-9]', '', ext) or 'bin'}"


def safe_filename(name: str, limit: int = 150) -> str:
    cleaned = re.sub(r"[^\w.\- ]", "_", name or "", flags=re.UNICODE).strip(" .")
    return (cleaned or "file")[:limit]


def parse_message(raw: bytes) -> dict:
    """{'body_html', 'body_text', 'attachments': [{part_num, filename, mime, size, content_id, is_inline}],
    'has_attachments'} — body_* are None when the message has no such part."""
    msg = email.message_from_bytes(raw, policy=email.policy.default)
    html_body: str | None = None
    text_body: str | None = None
    found: list[dict] = []
    for number, part in _leaves(msg):
        if _is_body_part(part):
            if part.get_content_type() == "text/html":
                if html_body is None:
                    html_body = _text(part)
            elif text_body is None:
                text_body = _text(part)
            continue
        ctype = part.get_content_type()
        found.append({
            "part_num": number,
            "filename": part.get_filename() or _synthetic_name(number, ctype),
            "mime": ctype,
            "size": len(_payload(part)),
            "content_id": _strip_cid(part.get("Content-ID")) or None,
        })

    html_lc = (html_body or "").lower()
    for att in found:
        cid = (att["content_id"] or "").lower()
        att["is_inline"] = bool(cid) and ("cid:" + cid in html_lc or "cid:" + re.sub(r"[^\w]", "", cid) in html_lc
                                          or "cid:" + _urlquote(cid) in html_lc)
    return {
        "body_html": html_body,
        "body_text": text_body,
        "attachments": found,
        "has_attachments": 1 if any(not a["is_inline"] for a in found) else 0,
    }


def _urlquote(value: str) -> str:
    from urllib.parse import quote
    return quote(value, safe="").lower()


def extract_part(raw: bytes, part_num: str) -> dict | None:
    """{'filename', 'mime', 'data'} of one attachment part, or None."""
    msg = email.message_from_bytes(raw, policy=email.policy.default)
    for number, part in _leaves(msg):
        if number == part_num:
            ctype = part.get_content_type()
            return {"filename": part.get_filename() or _synthetic_name(number, ctype),
                    "mime": ctype, "data": _payload(part)}
    return None


def searchable_text(parsed: dict, limit: int = 200_000) -> str:
    text = parsed["body_text"] or (_html_to_text(parsed["body_html"]) if parsed["body_html"] else "")
    return text[:limit]
