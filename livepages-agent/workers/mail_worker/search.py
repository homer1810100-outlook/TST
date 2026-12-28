"""Full-text search over subject, sender, recipients and (once it is known) the body — SQLite FTS5."""

from __future__ import annotations

import logging
import re

from db import Database

log = logging.getLogger("mail_worker.search")


def match_query(text: str) -> str | None:
    """User text -> FTS5 query: every word must match as a prefix ("inv" finds "invoice"). None if no words."""
    words = re.findall(r"\w+", text or "", flags=re.UNICODE)
    return " ".join(f'"{w}"*' for w in words) if words else None


def index_body(db: Database, message_pk: int, text: str) -> None:
    if db.has_fts:
        db.run("UPDATE messages_fts SET body=? WHERE rowid=?", (text, message_pk))


def index_raw(db: Database, message_pk: int, raw: bytes) -> None:
    """Index the body of a downloaded message and fix has_attachments. Never fails the caller: a message that cannot
    be parsed is simply not searchable by body."""
    import mime_parse
    try:
        parsed = mime_parse.parse_message(raw)
        index_body(db, message_pk, mime_parse.searchable_text(parsed))
        db.run("UPDATE messages SET has_attachments=? WHERE id=?", (parsed["has_attachments"], message_pk))
    except Exception as exc:
        log.warning("message %s was not indexed (%s)", message_pk, type(exc).__name__)
