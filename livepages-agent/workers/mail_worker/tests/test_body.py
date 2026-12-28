"""P1d-1: get_message (body, attachments, offline cache, read marking), attachment_path and full-text search."""

import base64
import os
import sys
import unittest
from datetime import timedelta
from email.message import EmailMessage

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
sys.path.insert(0, HERE)

from imapclient import IMAPClient  # noqa: E402

from errors import WorkerError  # noqa: E402
from fake_pop3_server import FakePop3Server  # noqa: E402
from pymap_server import PymapServer, pymap_available  # noqa: E402
from runner import AccountRunner, Pop3Runner  # noqa: E402
from test_dispatcher import Base  # noqa: E402
from test_imap_sync import BASE_TS  # noqa: E402
from test_watcher import wait_for  # noqa: E402

PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==")
PDF = b"%PDF-1.4\n" + bytes(range(256)) * 8


def build(n, subject=None, frm=None, text="Plain body", html=None, attach=False, inline=False) -> bytes:
    m = EmailMessage()
    m["From"] = frm or f"Sender {n} <sender{n}@example.com>"
    m["To"] = "me@example.com"
    m["Subject"] = subject or f"Subject {n}"
    m["Message-ID"] = f"<d-{n}@test.example>"
    m["Date"] = "Tue, 01 Dec 2026 10:00:00 +0000"
    m.set_content(text)
    if html:
        m.add_alternative(html, subtype="html")
        if inline:
            m.get_payload()[1].add_related(PNG, "image", "png", cid="<logo1>", filename="logo.png")
    if attach:
        m.add_attachment(PDF, maintype="application", subtype="pdf", filename="отчёт.pdf")
    return m.as_bytes()


class ImapBodyTests(Base):
    server: PymapServer

    @classmethod
    def setUpClass(cls):
        if not pymap_available():
            raise unittest.SkipTest("pymap is not installed")
        cls.server = PymapServer()
        cls.server.start()
        AccountRunner.INITIAL_BACKOFF = 0.2

    @classmethod
    def tearDownClass(cls):
        AccountRunner.INITIAL_BACKOFF = 5.0
        cls.server.stop()

    def setUp(self):
        super().setUp()
        self._admin = None

    def tearDown(self):
        super().tearDown()
        try:
            if self._admin is not None:
                self._admin.logout()
        except Exception:
            pass

    @property
    def admin(self):
        if self._admin is not None:
            try:
                self._admin.noop()
                return self._admin
            except Exception:
                self._admin = None
        self._admin = IMAPClient("127.0.0.1", port=self.server.port, ssl=False, use_uid=True)
        self._admin.login(self.server.user, self.server.password)
        return self._admin

    def open(self, dispatcher_on=False):
        acc = self.rpc("save_account", {
            "email": f"b{self.number()}@example.com", "display_name": "B", "protocol": "imap",
            "initial_import": "new_only", "dispatcher": dispatcher_on, "smtp_host": "smtp.example.com",
            **self.server.settings()})["account_id"]
        self.rpc("account_open", {"account_id": acc, "password": self.server.password})
        wait_for(lambda: self.state(acc) == "ok", message="account ok")
        return acc

    def put(self, **kw):
        n = self.number()
        self.admin.append("INBOX", build(n, **kw), msg_time=BASE_TS + timedelta(minutes=n % 1000))
        return n

    def arrived(self, acc, n, state="accepted"):
        return wait_for(lambda: (r := self.row(acc, n)) and r["state"] == state and r, message=f"message {n} {state}")

    def get(self, acc, row):
        return self.rpc("get_message", {"account_id": acc, "id": row["id"]})["message"]

    def inbox_unread(self, acc):
        return self.api.db.one("SELECT unread FROM folders WHERE account_id=? AND role='inbox'", (acc,))["unread"]

    # -------------------------------------------------------------------------------------------------------
    def test_body_comes_from_the_server_once_and_is_then_available_offline(self):
        acc = self.open()
        n = self.put(text="Hello from the server", html="<p>Hello <b>html</b></p>")
        row = self.arrived(acc, n)
        self.assertIsNone(row["raw_path"])
        msg = self.get(acc, row)
        self.assertFalse(msg["_body_error"])
        self.assertIn("<b>html</b>", msg["body_html"])
        self.assertIn("Hello from the server", msg["body_text"])
        self.assertEqual(msg["cc_emails"], [])
        self.assertEqual(msg["message_id"], f"<d-{n}@test.example>")
        self.assertTrue(os.path.isfile(self.raw_file(self.row(acc, n))))

        self.rpc("account_close", {"account_id": acc})                    # no connection, no runner
        again = self.get(acc, self.row(acc, n))
        self.assertFalse(again["_body_error"])
        self.assertIn("<b>html</b>", again["body_html"])

    def test_body_error_when_nothing_is_cached_and_the_mailbox_is_closed(self):
        acc = self.open()
        n = self.put()
        row = self.arrived(acc, n)
        self.rpc("account_close", {"account_id": acc})
        msg = self.get(acc, row)
        self.assertTrue(msg["_body_error"])
        self.assertIsNone(msg["body_html"])
        self.assertIsNone(msg["body_text"])
        self.assertEqual(self.row(acc, n)["flags"] & 1, 0)                 # not marked read without having been read

    def test_opening_an_unread_message_marks_it_read_here_and_on_the_server(self):
        acc = self.open()
        n = self.put()
        row = self.arrived(acc, n)
        self.assertEqual(self.inbox_unread(acc), 1)
        msg = self.get(acc, row)
        self.assertEqual(msg["is_read"], 1)
        self.assertEqual(msg["_folder_unread"], 0)

        def seen_on_server():
            self.admin.select_folder("INBOX")
            uid = self.admin.search(["HEADER", "Message-ID", f"<d-{n}@test.example>"])[0]
            return b"\\Seen" in self.admin.get_flags([uid])[uid]
        wait_for(seen_on_server, message="\\Seen on the server")

    def test_a_pending_message_can_be_previewed_without_reading_it(self):
        acc = self.open(dispatcher_on=True)
        n = self.put(text="preview text")
        row = self.arrived(acc, n, "pending")
        msg = self.get(acc, row)
        self.assertIn("preview text", msg["body_text"])
        self.assertEqual(msg["is_read"], 0)
        self.assertEqual(self.row(acc, n)["flags"] & 1, 0)
        self.assertEqual(self.api.db.one("SELECT COUNT(*) n FROM pending_ops")["n"], 0)

    def test_deleting_a_previewed_pending_message_removes_the_cached_copy(self):
        acc = self.open(dispatcher_on=True)
        n = self.put()
        row = self.arrived(acc, n, "pending")
        self.get(acc, row)
        path = self.raw_file(self.row(acc, n))
        self.assertTrue(path and os.path.isfile(path))
        self.apply(acc, "delete", ids=[row["id"]])
        self.assertFalse(os.path.exists(path))

    def test_attachments_inline_images_and_attachment_path(self):
        acc = self.open()
        n = self.put(html='<p>logo <img src="cid:logo1"></p>', attach=True, inline=True)
        msg = self.get(acc, self.arrived(acc, n))
        by_name = {a["original_name"]: a for a in msg["attachments"]}
        self.assertEqual(set(by_name), {"logo.png", "отчёт.pdf"})
        self.assertTrue(by_name["logo.png"]["is_inline"])
        self.assertEqual(by_name["logo.png"]["content_id"], "logo1")
        self.assertFalse(by_name["отчёт.pdf"]["is_inline"])
        self.assertEqual(msg["has_attachments"], 1)

        got = self.rpc("attachment_path", {"attachment_id": by_name["отчёт.pdf"]["id"]})
        self.assertEqual((got["filename"], got["mime"], got["size"]), ("отчёт.pdf", "application/pdf", len(PDF)))
        with open(got["path"], "rb") as fh:
            self.assertEqual(fh.read(), PDF)
        self.assertEqual(self.rpc("attachment_path", {"attachment_id": by_name["отчёт.pdf"]["id"]})["path"], got["path"])
        png = self.rpc("attachment_path", {"attachment_id": by_name["logo.png"]["id"]})
        with open(png["path"], "rb") as fh:
            self.assertEqual(fh.read(), PNG)

        # opening the message again does not duplicate attachment rows or lose the downloaded paths
        again = self.get(acc, self.row(acc, n))
        self.assertEqual(sorted(a["id"] for a in again["attachments"]), sorted(a["id"] for a in msg["attachments"]))
        self.assertEqual(self.api.db.one("SELECT COUNT(*) n FROM attachments WHERE local_path IS NOT NULL")["n"], 2)

        self.rpc("delete_message", {"account_id": acc, "id": self.row(acc, n)["id"], "permanent": 1})
        self.assertFalse(os.path.exists(os.path.dirname(got["path"])))

    def test_attachment_path_errors(self):
        acc = self.open()
        with self.assertRaises(WorkerError) as ctx:
            self.rpc("attachment_path", {"attachment_id": 999999})
        self.assertEqual(ctx.exception.code, "not_found")
        n = self.put(attach=True)
        att = self.get(acc, self.arrived(acc, n))["attachments"][0]
        self.rpc("account_close", {"account_id": acc})
        # the message was cached when it was opened, so the attachment is still reachable offline
        self.assertTrue(os.path.isfile(self.rpc("attachment_path", {"attachment_id": att["id"]})["path"]))

    def test_message_missing_on_the_server_is_body_unavailable(self):
        acc = self.open()
        n = self.put()
        row = self.arrived(acc, n)
        self.admin.select_folder("INBOX")
        uid = self.admin.search(["HEADER", "Message-ID", f"<d-{n}@test.example>"])[0]
        self.admin.delete_messages([uid])
        self.admin.expunge()
        with self.assertRaises(WorkerError) as ctx:
            self.get(acc, row)
        self.assertEqual(ctx.exception.code, "body_unavailable")

    def test_local_draft_has_a_body(self):
        acc = self.open()
        try:
            self.admin.create_folder("Drafts")
        except Exception:
            pass
        self.rpc("sync_now", {"account_id": acc})
        folder = self.api.db.one("SELECT id FROM folders WHERE account_id=? AND name='Drafts'", (acc,))
        self.rpc("account_set_policy", {"account_id": acc, "folder_roles": {str(folder["id"]): "drafts"}})
        pk = self.rpc("save_draft", {"account_id": acc, "to": [{"email": "to@example.com", "name": "To"}],
                                     "subject": "Draft", "body_html": "<p>draft text</p>"})["draft_id"]
        msg = self.rpc("get_message", {"account_id": acc, "id": pk})["message"]
        self.assertFalse(msg["_body_error"])
        self.assertIn("draft text", msg["body_html"])
        self.assertEqual(msg["to_emails"][0]["email"], "to@example.com")

    def test_deleting_a_draft_removes_it_and_does_not_throw(self):
        """Regression: delete_draft used a non-existent Api._att_dir and died with an internal error, so the
        draft stayed in the folder (the UI removed it optimistically and it came back on reload)."""
        acc = self.open()
        try:
            self.admin.create_folder("Drafts")
        except Exception:
            pass
        self.rpc("sync_now", {"account_id": acc})
        folder = self.api.db.one("SELECT id FROM folders WHERE account_id=? AND name='Drafts'", (acc,))
        self.rpc("account_set_policy", {"account_id": acc, "folder_roles": {str(folder["id"]): "drafts"}})
        pk = self.rpc("save_draft", {"account_id": acc, "to": [{"email": "to@example.com", "name": "To"}],
                                     "subject": "Doomed draft", "body_html": "<p>text</p>"})["draft_id"]
        self.rpc("delete_draft", {"account_id": acc, "id": pk})
        self.assertIsNone(self.api.db.one("SELECT id FROM messages WHERE id=? AND state!='expunged'", (pk,)))
        self.assertEqual(self.rpc("get_messages", {"account_id": acc, "folder_id": folder["id"]})["total"], 0)
        self.assertEqual(self.api.db.one("SELECT total FROM folders WHERE id=?", (folder["id"],))["total"], 0)

    # -- search -------------------------------------------------------------------------------------------
    def ids(self, acc, term, **extra):
        inbox = self.api.db.one("SELECT id FROM folders WHERE account_id=? AND role='inbox'", (acc,))["id"]
        r = self.rpc("get_messages", {"account_id": acc, "folder_id": inbox, "search": term, **extra})
        return {m["subject"] for m in r["messages"]}

    def test_search_by_subject_sender_prefix_and_cyrillic(self):
        acc = self.open()
        a = self.put(subject="Invoice 4711 for March", frm="Alice Smith <alice@acme.example>")
        b = self.put(subject="Счёт на оплату", frm="Борис <boris@firma.example>")
        c = self.put(subject="Unrelated news", frm="News <news@example.org>")
        for n in (a, b, c):
            self.arrived(acc, n)
        self.assertEqual(self.ids(acc, "invoice"), {"Invoice 4711 for March"})
        self.assertEqual(self.ids(acc, "inv 47"), {"Invoice 4711 for March"})          # every word is a prefix
        self.assertEqual(self.ids(acc, "alice"), {"Invoice 4711 for March"})
        self.assertEqual(self.ids(acc, "acme.example"), {"Invoice 4711 for March"})
        self.assertEqual(self.ids(acc, "СЧЕТ"), set())                                   # ё is not е: honest miss
        self.assertEqual(self.ids(acc, "счёт оплат"), {"Счёт на оплату"})
        self.assertEqual(self.ids(acc, "борис"), {"Счёт на оплату"})
        self.assertEqual(self.ids(acc, "nothing-like-this"), set())
        self.assertEqual(self.ids(acc, "%"), set())                                       # no words: LIKE fallback, escaped
        self.assertEqual(self.ids(acc, 'inv" OR "news'), set())                           # operators are plain words

    def test_search_finds_text_in_bodies_that_have_been_read(self):
        acc = self.open()
        n = self.put(subject="Quiet subject", text="the zeppelin leaves at midnight")
        row = self.arrived(acc, n)
        self.assertEqual(self.ids(acc, "zeppelin"), set())               # body not downloaded yet: not searchable
        self.get(acc, row)
        self.assertEqual(self.ids(acc, "zeppelin"), {"Quiet subject"})
        self.assertEqual(self.ids(acc, "zepp midnight"), {"Quiet subject"})

    def test_subject_changes_and_deletions_keep_the_index_consistent(self):
        acc = self.open()
        n = self.put(subject="Original words")
        row = self.arrived(acc, n)
        self.api.db.run("UPDATE messages SET subject='Changed phrase' WHERE id=?", (row["id"],))
        self.assertEqual(self.ids(acc, "original"), set())
        self.assertEqual(self.ids(acc, "changed"), {"Changed phrase"})
        self.api.db.run("DELETE FROM messages WHERE id=?", (row["id"],))
        self.assertEqual(self.api.db.one("SELECT COUNT(*) n FROM messages_fts WHERE messages_fts MATCH 'changed'")["n"], 0)

    def test_global_search_spans_accounts_and_reports_the_folder(self):
        # both accounts log in to the same test mailbox, so each of them holds both messages
        a1, a2 = self.open(), self.open()
        n1 = self.put(subject="Shared keyword alpha")
        n2 = self.put(subject="Shared keyword beta")
        for acc in (a1, a2):
            self.arrived(acc, n1), self.arrived(acc, n2)
        both = self.rpc("search_messages", {"query": "keyword"})
        self.assertEqual(both["total"], 4)
        self.assertEqual({m["account_id"] for m in both["messages"]}, {a1, a2})
        self.assertEqual(both["messages"][0]["folder_type"], "inbox")
        self.assertTrue(both["messages"][0]["folder_name"])
        only = self.rpc("search_messages", {"query": "keyword alpha", "account_id": a1})
        self.assertEqual([(m["account_id"], m["subject"]) for m in only["messages"]], [(a1, "Shared keyword alpha")])
        paged = self.rpc("search_messages", {"query": "keyword", "per_page": 3, "page": 2})
        self.assertEqual((len(paged["messages"]), paged["total_pages"]), (1, 2))
        with self.assertRaises(WorkerError):
            self.rpc("search_messages", {"query": "  "})


class Pop3BodyTests(Base):
    def setUp(self):
        super().setUp()
        self.server = FakePop3Server()
        self.server.start()

    def tearDown(self):
        super().tearDown()
        self.server.stop()

    def open(self, dispatcher_on):
        acc = self.rpc("save_account", {
            "email": f"q{self.number()}@example.com", "display_name": "P", "protocol": "pop3",
            "initial_import": "all", "dispatcher": dispatcher_on, "smtp_host": "smtp.example.com",
            **self.server.settings()})["account_id"]
        runner = Pop3Runner(self.api, acc, self.server.password, poll_interval=1.0)
        self.api.runners[acc] = runner
        runner.start()
        wait_for(lambda: self.state(acc) == "ok", message="pop3 ok")
        return acc

    def test_auto_accepted_pop3_message_has_body_attachments_and_is_searchable(self):
        n = self.number()
        self.server.add(f"u{n}", build(n, subject="POP3 invoice", text="needle in a haystack", attach=True))
        acc = self.open(dispatcher_on=False)
        row = self.row(acc, n)
        self.assertEqual(row["state"], "accepted")
        r = self.rpc("search_messages", {"query": "haystack"})
        self.assertEqual([m["subject"] for m in r["messages"]], ["POP3 invoice"])          # indexed at download time
        msg = self.rpc("get_message", {"account_id": acc, "id": row["id"]})["message"]
        self.assertIn("needle", msg["body_text"])
        self.assertEqual([a["original_name"] for a in msg["attachments"]], ["отчёт.pdf"])
        path = self.rpc("attachment_path", {"attachment_id": msg["attachments"][0]["id"]})["path"]
        with open(path, "rb") as fh:
            self.assertEqual(fh.read(), PDF)
        self.assertEqual(msg["is_read"], 1)

    def test_pending_pop3_message_has_no_body_until_accepted(self):
        acc = self.open(dispatcher_on=True)                           # the first sync takes the (empty) backlog
        n = self.number()
        self.server.add(f"u{n}", build(n))                            # mail arriving later waits in the dispatcher
        row = wait_for(lambda: (r := self.row(acc, n)) and r["state"] == "pending" and r, message="pending")
        msg = self.rpc("get_message", {"account_id": acc, "id": row["id"]})["message"]
        self.assertTrue(msg["_body_error"])
        self.apply(acc, "accept", ids=[row["id"]])
        msg = self.rpc("get_message", {"account_id": acc, "id": row["id"]})["message"]
        self.assertFalse(msg["_body_error"])
        self.assertIn("Plain body", msg["body_text"])


if __name__ == "__main__":
    unittest.main()
