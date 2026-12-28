"""mail.db: SQLite storage owned exclusively by the mail worker (ADR-08 section 6)."""

from __future__ import annotations

import contextlib
import os
import sqlite3
import threading
import time
from typing import Any, Iterable, Iterator

SCHEMA_VERSION = 11

_V1 = """
CREATE TABLE accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  server_account_id INTEGER,
  email TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL DEFAULT '',
  protocol TEXT NOT NULL CHECK (protocol IN ('imap','pop3')),
  color INTEGER NOT NULL DEFAULT 0,
  sort INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  signature TEXT,
  imap_host TEXT NOT NULL DEFAULT '',
  imap_port INTEGER NOT NULL DEFAULT 993,
  imap_encryption TEXT NOT NULL DEFAULT 'ssl',
  smtp_host TEXT NOT NULL DEFAULT '',
  smtp_port INTEGER NOT NULL DEFAULT 465,
  smtp_encryption TEXT NOT NULL DEFAULT 'ssl',
  username TEXT NOT NULL DEFAULT '',
  allow_invalid_cert INTEGER NOT NULL DEFAULT 0,
  initial_import TEXT NOT NULL CHECK (initial_import IN ('all','new_only')),
  dispatcher INTEGER NOT NULL DEFAULT 1,
  auto_download_attachments_max_bytes INTEGER NOT NULL DEFAULT 0,
  pop3_leave_on_server INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL DEFAULT 'disabled',
  last_error TEXT,
  connected_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE folders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  delimiter TEXT,
  display_name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'other',
  role_override TEXT,
  uidvalidity INTEGER,
  last_uid INTEGER NOT NULL DEFAULT 0,
  highest_modseq INTEGER,
  total INTEGER NOT NULL DEFAULT 0,
  unread INTEGER NOT NULL DEFAULT 0,
  initial_done INTEGER NOT NULL DEFAULT 0,
  sort INTEGER NOT NULL DEFAULT 99,
  UNIQUE (account_id, name)
);

CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
  uid INTEGER,
  pop3_uidl TEXT,
  message_id TEXT,
  in_reply_to TEXT,
  refs TEXT,
  subject TEXT NOT NULL DEFAULT '',
  from_name TEXT NOT NULL DEFAULT '',
  from_email TEXT NOT NULL DEFAULT '',
  to_json TEXT NOT NULL DEFAULT '[]',
  cc_json TEXT NOT NULL DEFAULT '[]',
  reply_to TEXT,
  content_type TEXT,
  date_ts INTEGER NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  flags INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL CHECK (state IN ('pending','accepted','rejected','expunged')),
  has_attachments INTEGER NOT NULL DEFAULT 0,
  body_text TEXT,
  body_html TEXT,
  body_state TEXT NOT NULL DEFAULT 'none',
  is_auto INTEGER NOT NULL DEFAULT 0,
  UNIQUE (folder_id, uid)
);
CREATE INDEX idx_messages_folder_date ON messages (folder_id, state, date_ts);
CREATE INDEX idx_messages_account_mid ON messages (account_id, message_id);

CREATE TABLE attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_pk INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  part_num TEXT NOT NULL,
  filename TEXT,
  mime TEXT,
  size INTEGER NOT NULL DEFAULT 0,
  content_id TEXT,
  is_inline INTEGER NOT NULL DEFAULT 0,
  local_path TEXT,
  downloaded_at INTEGER
);
CREATE INDEX idx_attachments_message ON attachments (message_pk);

CREATE TABLE pending_ops (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  folder_id INTEGER,
  uid INTEGER,
  kind TEXT NOT NULL,
  payload TEXT,
  created_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE sent_refs (
  message_id TEXT NOT NULL,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  outbox_id INTEGER,
  delivery_id INTEGER,
  doc_id INTEGER,
  sent_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, message_id)
);

CREATE TABLE correspondents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  email_lc TEXT NOT NULL,
  outbox_id INTEGER,
  delivery_id INTEGER,
  doc_id INTEGER,
  sent_message_id TEXT,
  sent_at INTEGER NOT NULL
);
CREATE INDEX idx_correspondents_email ON correspondents (account_id, email_lc);

CREATE TABLE reply_queue (
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_try_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, message_id)
);
"""

_V2 = """
ALTER TABLE messages ADD COLUMN raw_path TEXT;

CREATE TABLE pop3_seen (
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  uidl TEXT NOT NULL,
  PRIMARY KEY (account_id, uidl)
)
"""

# Full-text search. Triggers keep subject/sender/recipients in sync; the body column is filled when a message body is
# known (opened, accepted). Skipped silently when SQLite was built without FTS5 (search then falls back to LIKE).
_V3 = [
    "CREATE VIRTUAL TABLE messages_fts USING fts5(subject, sender, recipients, body, tokenize='unicode61')",
    "CREATE TRIGGER messages_fts_ai AFTER INSERT ON messages BEGIN "
    "INSERT INTO messages_fts(rowid, subject, sender, recipients, body) "
    "VALUES (new.id, new.subject, new.from_name || ' ' || new.from_email, new.to_json, ''); END",
    "CREATE TRIGGER messages_fts_au AFTER UPDATE OF subject, from_name, from_email, to_json ON messages BEGIN "
    "UPDATE messages_fts SET subject=new.subject, sender=new.from_name || ' ' || new.from_email, "
    "recipients=new.to_json WHERE rowid=new.id; END",
    "CREATE TRIGGER messages_fts_ad AFTER DELETE ON messages BEGIN "
    "DELETE FROM messages_fts WHERE rowid=old.id; END",
    "INSERT INTO messages_fts(rowid, subject, sender, recipients, body) "
    "SELECT id, subject, from_name || ' ' || from_email, to_json, '' FROM messages",
]

# Reply detector: every accepted INBOX message is examined once.
_V4 = """
ALTER TABLE messages ADD COLUMN reply_checked INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_messages_unchecked ON messages (account_id, reply_checked)
"""

# Rules (ADR-08 mail model section 1): offline-storage and attachment policy per smart folder. Every account
# always has one default rule (INBOX); user rules add filters. Matching runs in the worker at accept time.
_V5 = """
CREATE TABLE rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  color INTEGER NOT NULL DEFAULT 0,
  sort INTEGER NOT NULL DEFAULT 0,
  match TEXT NOT NULL CHECK (match IN ('all','any')) DEFAULT 'all',
  conds TEXT NOT NULL DEFAULT '[]',
  keep_offline TEXT NOT NULL CHECK (keep_offline IN ('all','last_n_days','none')) DEFAULT 'all',
  keep_days INTEGER NOT NULL DEFAULT 0,
  save_attachments INTEGER NOT NULL DEFAULT 0,
  attachments_max_bytes INTEGER NOT NULL DEFAULT 0,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_rules_account ON rules (account_id, sort, id);
INSERT INTO rules (account_id, name, color, sort, match, conds, keep_offline, keep_days, save_attachments,
  attachments_max_bytes, is_default, created_at)
SELECT id, 'Inbox', 0, 0, 'all', '[]', 'all', 0, 0, 0, 1, strftime('%s','now') FROM accounts;
ALTER TABLE accounts DROP COLUMN auto_download_attachments_max_bytes
"""

# Rule assignment (P10-M3, ADR-08 mail model section 1): the rule a message matched at accept time is fixed on the
# message, so a smart folder shows the mail that actually landed in it. Editing a rule does not move accepted mail;
# deleting a rule detaches its messages (rule_id -> NULL).
_V6 = """
ALTER TABLE messages ADD COLUMN rule_id INTEGER REFERENCES rules(id) ON DELETE SET NULL;
CREATE INDEX idx_messages_rule ON messages (rule_id, state)
"""

# Offline mode of a mailbox (P10-M3b) plus simplification of the per-rule storage policy: `last_n_days` is dropped
# (section 10.6 of the mail-model ADR), so the rules table is rebuilt without `keep_days` and with
# CHECK (keep_offline IN ('all','none')). Existing 'last_n_days' rules become 'all' (nothing is lost). Foreign keys
# are disabled for this rebuild (see _migrate), otherwise dropping the old table would fire the ON DELETE SET NULL
# on messages.rule_id and detach every accepted message from its rule.
_V7 = [
    "ALTER TABLE accounts ADD COLUMN offline_mode INTEGER NOT NULL DEFAULT 0",
    "CREATE TABLE rules_new ("
    " id INTEGER PRIMARY KEY AUTOINCREMENT,"
    " account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,"
    " name TEXT NOT NULL,"
    " color INTEGER NOT NULL DEFAULT 0,"
    " sort INTEGER NOT NULL DEFAULT 0,"
    " match TEXT NOT NULL CHECK (match IN ('all','any')) DEFAULT 'all',"
    " conds TEXT NOT NULL DEFAULT '[]',"
    " keep_offline TEXT NOT NULL CHECK (keep_offline IN ('all','none')) DEFAULT 'all',"
    " save_attachments INTEGER NOT NULL DEFAULT 0,"
    " attachments_max_bytes INTEGER NOT NULL DEFAULT 0,"
    " is_default INTEGER NOT NULL DEFAULT 0,"
    " created_at INTEGER NOT NULL"
    ")",
    "INSERT INTO rules_new (id, account_id, name, color, sort, match, conds, keep_offline, save_attachments,"
    " attachments_max_bytes, is_default, created_at)"
    " SELECT id, account_id, name, color, sort, match, conds,"
    " CASE WHEN keep_offline='last_n_days' THEN 'all' ELSE keep_offline END,"
    " save_attachments, attachments_max_bytes, is_default, created_at FROM rules",
    "DROP TABLE rules",
    "ALTER TABLE rules_new RENAME TO rules",
    "CREATE INDEX idx_rules_account ON rules (account_id, sort, id)",
]

# Inline images without the privacy bar (P10-M5, ADR-08 mail model section 6): a per-mailbox opt-out. Remote
# images are tracking pixels that leak the reader's IP and read time, so they stay blocked by default; this flag
# only says whether the renderer skips the "Remote images are blocked" bar for this mailbox.
_V8 = "ALTER TABLE accounts ADD COLUMN show_inline_images INTEGER NOT NULL DEFAULT 0"

# How often the mailbox is polled, in seconds (P10-7, ADR-08 mail model section 10.8). 0 = auto: the worker's
# protocol defaults (IMAP full pass 300, light INBOX check 30, POP3 120). A positive value overrides the poll
# interval on both protocols, and for IMAP the light check becomes min(30, value).
_V9 = "ALTER TABLE accounts ADD COLUMN poll_interval INTEGER NOT NULL DEFAULT 0"

# Leftover Archive folders: `archive` is an optional system role the worker no longer creates (owner decision
# 2026-12-12), so an empty local Archive folder a mailbox carries from an earlier run is dropped. Folders that
# still hold mail are kept — nothing is removed silently.
_V10 = ("DELETE FROM folders WHERE role='archive'"
        " AND NOT EXISTS (SELECT 1 FROM messages WHERE folder_id = folders.id)")

# Attachment count known before the body is downloaded (dispatcher list, ADR-09 section 6). IMAP BODYSTRUCTURE
# gives the exact number of attachment parts at header-sync time, so the dispatcher can show it for pending mail;
# POP3 has no such metadata, so the value stays 0 until the message is accepted and parsed.
_V11 = "ALTER TABLE messages ADD COLUMN att_count INTEGER NOT NULL DEFAULT 0"

_MIGRATIONS = {1: _V1, 2: _V2, 3: _V3, 4: _V4, 5: _V5, 6: _V6, 7: _V7, 8: _V8, 9: _V9, 10: _V10, 11: _V11}


class Database:
    """One SQLite file, one connection per thread (WAL), writes serialized by SQLite."""

    def __init__(self, data_dir: str) -> None:
        os.makedirs(os.path.join(data_dir, "mail"), exist_ok=True)
        self.data_dir = data_dir
        self.path = os.path.join(data_dir, "mail", "mail.db")
        self._local = threading.local()
        self._migrate()
        self.has_fts = self.one("SELECT 1 FROM sqlite_master WHERE name='messages_fts'") is not None

    def conn(self) -> sqlite3.Connection:
        c = getattr(self._local, "conn", None)
        if c is None:
            c = sqlite3.connect(self.path, timeout=30, isolation_level=None)
            c.row_factory = sqlite3.Row
            c.execute("PRAGMA journal_mode=WAL")
            c.execute("PRAGMA foreign_keys=ON")
            c.execute("PRAGMA synchronous=NORMAL")
            self._local.conn = c
        return c

    def _migrate(self) -> None:
        c = self.conn()
        version = c.execute("PRAGMA user_version").fetchone()[0]
        for target in range(version + 1, SCHEMA_VERSION + 1):
            # v7 rebuilds the rules table: foreign keys must be off around the DROP, otherwise the
            # ON DELETE SET NULL on messages.rule_id would detach every accepted message from its rule.
            # PRAGMA foreign_keys is a no-op inside a transaction, so it is toggled around BEGIN/COMMIT.
            fk_off = target == 7
            if fk_off:
                c.execute("PRAGMA foreign_keys=OFF")
            c.execute("BEGIN IMMEDIATE")
            try:
                script = _MIGRATIONS[target]
                try:
                    for statement in (script if isinstance(script, list) else _split(script)):
                        c.execute(statement)
                except sqlite3.OperationalError as exc:
                    msg = str(exc).lower()
                    if "duplicate column name" in msg:
                        pass                                   # ADD COLUMN replayed on a DB that already has it
                    elif target == 3 and "fts5" in msg:
                        c.execute("ROLLBACK")                  # no FTS5 in this SQLite build: continue without search index
                        c.execute("BEGIN IMMEDIATE")
                    else:
                        raise
                c.execute(f"PRAGMA user_version={target}")
                c.execute("COMMIT")
            except Exception:
                c.execute("ROLLBACK")
                raise
            finally:
                if fk_off:
                    c.execute("PRAGMA foreign_keys=ON")

    # -- helpers -----------------------------------------------------------
    def query(self, sql: str, args: Iterable[Any] = ()) -> list[sqlite3.Row]:
        return self.conn().execute(sql, tuple(args)).fetchall()

    def one(self, sql: str, args: Iterable[Any] = ()) -> sqlite3.Row | None:
        return self.conn().execute(sql, tuple(args)).fetchone()

    def run(self, sql: str, args: Iterable[Any] = ()) -> sqlite3.Cursor:
        return self.conn().execute(sql, tuple(args))

    @contextlib.contextmanager
    def tx(self) -> Iterator[sqlite3.Connection]:
        c = self.conn()
        c.execute("BEGIN IMMEDIATE")
        try:
            yield c
            c.execute("COMMIT")
        except Exception:
            c.execute("ROLLBACK")
            raise

    def close_thread_connection(self) -> None:
        c = getattr(self._local, "conn", None)
        if c is not None:
            c.close()
            self._local.conn = None


def _split(script: str) -> list[str]:
    return [s.strip() for s in script.split(";") if s.strip()]


def now() -> int:
    return int(time.time())
