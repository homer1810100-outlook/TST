"""Smart-folder rules engine (ADR-08 mail model section 1).

A rule is a filter over an incoming message plus a per-rule offline-storage policy, mirroring the smart folds of
the old client (static/components/EmailClient/old/NexusMail.js):
`{id, name, color, sort, match: 'all'|'any', conds: [{f, op, v}], keep_offline, save_attachments, ...}`.
Matching runs in the worker at accept time, before the raw message (and later its attachments) is written.

Every account always has exactly one default rule (INBOX, `is_default=1`); a message that matches no user rule
falls back to it. The default rule's filter is fixed (empty) and only its storage/attachment policy is editable.
"""

from __future__ import annotations

import json
from typing import Any, Iterable

from db import Database, now

# Condition fields and the operators the client offers for each, identical to NexusMail.js COND_FIELDS / OPS.
COND_FIELD_OPS = {
    "from": ("has", "nohas", "eq", "domain"),
    "to": ("has", "nohas", "eq"),
    "subj": ("has", "nohas", "eq", "starts"),
    "body": ("has", "nohas"),
    "att": ("is",),
    "prio": ("eq",),
}
COND_FIELDS = tuple(COND_FIELD_OPS)
KEEP_OFFLINE = ("all", "none")
MATCH_MODES = ("all", "any")


def parse_conds(raw: Any) -> list[dict]:
    if isinstance(raw, list):
        return raw
    try:
        value = json.loads(raw or "[]")
    except (TypeError, ValueError):
        return []
    return value if isinstance(value, list) else []


def row_to_rule(row: Any) -> dict:
    return {
        "id": row["id"], "account_id": row["account_id"], "name": row["name"], "color": row["color"],
        "sort": row["sort"], "match": row["match"], "conds": parse_conds(row["conds"]),
        "keep_offline": row["keep_offline"],
        "save_attachments": bool(row["save_attachments"]),
        "attachments_max_bytes": row["attachments_max_bytes"],
        "is_default": bool(row["is_default"]),
    }


def list_rules(db: Database, account_id: int) -> list[dict]:
    rows = db.query("SELECT * FROM rules WHERE account_id=? ORDER BY sort, id", (account_id,))
    return [row_to_rule(r) for r in rows]


def ensure_default_rule(db: Database, account_id: int) -> None:
    if db.one("SELECT 1 FROM rules WHERE account_id=? AND is_default=1", (account_id,)):
        return
    db.run(
        "INSERT INTO rules (account_id, name, color, sort, match, conds, keep_offline, save_attachments,"
        " attachments_max_bytes, is_default, created_at) VALUES (?, 'Inbox', 0, 0, 'all', '[]', 'all', 0, 0, 1, ?)",
        (account_id, now()),
    )


# ---------------------------------------------------------------------------
# Matching
# ---------------------------------------------------------------------------

def make_context(from_name: str = "", from_email: str = "", to: Iterable = (), cc: Iterable = (),
                 subject: str = "", has_attachments: int = 0, body_text: str = "", prio: str = "",
                 body_available: bool = True) -> dict:
    return {
        "from_name": from_name or "", "from_email": from_email or "", "to": list(to or ()), "cc": list(cc or ()),
        "subject": subject or "", "has_attachments": has_attachments or 0, "body_text": body_text or "",
        "prio": prio or "", "body_available": bool(body_available),
    }


def context_from_row(row: Any, body_text: str = "", body_available: bool = True) -> dict:
    return make_context(
        from_name=row["from_name"], from_email=row["from_email"],
        to=json.loads(row["to_json"] or "[]"), cc=json.loads(row["cc_json"] or "[]"),
        subject=row["subject"], has_attachments=row["has_attachments"], body_text=body_text,
        body_available=body_available,
    )


def cond_value(ctx: dict, field: str) -> str:
    if field == "from":
        return (str(ctx.get("from_name") or "") + " " + str(ctx.get("from_email") or "")).lower()
    if field == "to":
        parts = list(ctx.get("to") or []) + list(ctx.get("cc") or [])
        return " ".join((str(p.get("name") or "") + " " + str(p.get("email") or "")) for p in parts).lower()
    if field == "subj":
        return str(ctx.get("subject") or "").lower()
    if field == "body":
        return str(ctx.get("body_text") or "").lower()
    if field == "prio":
        return str(ctx.get("prio") or "")
    return ""


def eval_cond(ctx: dict, cond: dict) -> bool:
    field, op = cond.get("f"), cond.get("op")
    value = str(cond.get("v") or "").lower().strip()
    # Body conditions are gated by offline_mode (ADR-08 mail model sections 9, 10.11): when the body was not
    # downloaded for matching, a body condition counts as not matching, whatever the operator.
    if field == "body" and not ctx.get("body_available", True):
        return False
    if field == "att":
        has = (ctx.get("has_attachments") or 0) > 0
        return has if value in ("есть", "yes", "") else (not has)
    text = cond_value(ctx, field)
    if op == "has":
        return value in text
    if op == "nohas":
        return value not in text
    if op == "eq":
        return text == value
    if op == "starts":
        return text.startswith(value)
    if op == "domain":
        parts = str(ctx.get("from_email") or "").lower().split("@")
        return (parts[1] if len(parts) > 1 else "") == value.lstrip("@")
    if op == "is":
        return True
    return False


def match_rule(ctx: dict, rule: dict) -> bool:
    conds = rule.get("conds") or []
    if not conds:
        return False
    if rule.get("match") == "all":
        return all(eval_cond(ctx, c) for c in conds)
    return any(eval_cond(ctx, c) for c in conds)


def pick_rule(ctx: dict, rules: list[dict]) -> dict | None:
    """First matching user rule, else the default rule (INBOX), else None."""
    fallback = None
    for rule in rules:
        if rule.get("is_default"):
            fallback = rule
            continue
        if match_rule(ctx, rule):
            return rule
    return fallback


def needs_body(rules: Iterable[dict]) -> bool:
    return any(c.get("f") == "body" for r in rules for c in (r.get("conds") or []))


# ---------------------------------------------------------------------------
# Offline storage policy
# ---------------------------------------------------------------------------

def keep_raw(rule: dict | None, date_ts: Any) -> bool:
    """Whether the whole raw message should be stored for a message picked by this rule."""
    if rule is None:
        return True
    return (rule.get("keep_offline") or "all") != "none"
