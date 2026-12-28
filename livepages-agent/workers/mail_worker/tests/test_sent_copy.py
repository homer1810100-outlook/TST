"""append_sent: a copy of a sent message reaches the Sent folder through the operation queue."""

import base64
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
sys.path.insert(0, HERE)

from imapclient import IMAPClient  # noqa: E402

import imap_sync  # noqa: E402
from errors import WorkerError  # noqa: E402
from fake_pop3_server import FakePop3Server  # noqa: E402
from pymap_server import PymapServer, pymap_available  # noqa: E402
from runner import AccountRunner, Pop3Runner  # noqa: E402
from test_dispatcher import Base  # noqa: E402
from test_watcher import wait_for  # noqa: E402

RAW = (b"From: me@example.com\r\nTo: you@example.com\r\nSubject: Sent copy test\r\n"
       b"Message-ID: <sent-copy-1@test.example>\r\nDate: Tue, 01 Dec 2026 10:00:00 +0000\r\n"
       b"Content-Type: text/plain; charset=utf-8\r\n\r\nHello\r\n")


@unittest.skipUnless(pymap_available(), "pymap is not installed")
class SentCopyTests(Base):
    @classmethod
    def setUpClass(cls):
        cls.server = PymapServer()
        cls.server.start()
        AccountRunner.INITIAL_BACKOFF = 0.2

    @classmethod
    def tearDownClass(cls):
        AccountRunner.INITIAL_BACKOFF = 5.0
        cls.server.stop()

    def admin(self):
        c = IMAPClient("127.0.0.1", port=self.server.port, ssl=False, use_uid=True)
        c.login(self.server.user, self.server.password)
        return c

    def open(self):
        acc = self.rpc("save_account", {
            "email": f"s{self.number()}@example.com", "display_name": "S", "protocol": "imap",
            "initial_import": "new_only", "dispatcher": False, "smtp_host": "smtp.example.com",
            **self.server.settings()})["account_id"]
        self.rpc("account_open", {"account_id": acc, "password": self.server.password})
        wait_for(lambda: self.state(acc) == "ok", message="account ok")
        return acc

    def test_copy_lands_in_the_sent_folder_flagged_seen(self):
        c = self.admin()
        try:
            c.create_folder("SentCopyBox")
        except Exception:
            pass
        acc = self.open()
        self.rpc("sync_now", {"account_id": acc})
        folder = self.api.db.one("SELECT id FROM folders WHERE account_id=? AND name='SentCopyBox'", (acc,))
        self.rpc("account_set_policy", {"account_id": acc, "folder_roles": {str(folder["id"]): "sent"}})
        r = self.rpc("append_sent", {"account_id": acc, "raw_b64": base64.b64encode(RAW).decode()})
        self.assertTrue(r["stored"])

        def stored():
            c = self.admin()
            c.select_folder("SentCopyBox")
            found = c.search(["HEADER", "Message-ID", "<sent-copy-1@test.example>"])
            result = found and (found[0], c.get_flags(found)[found[0]])
            c.logout()
            return result
        uid, flags = wait_for(stored, message="copy appended")
        self.assertIn(b"\\Seen", flags)
        self.assertEqual(os.listdir(os.path.join(self.tmp.name, "mail", str(acc), "outbox_raw")), [])
        self.assertEqual(self.api.db.one("SELECT COUNT(*) n FROM pending_ops")["n"], 0)

    def test_no_sent_folder_or_bad_input(self):
        acc = self.open()
        self.api.db.run("UPDATE folders SET role_override='other' WHERE account_id=?", (acc,))
        self.assertEqual(self.rpc("append_sent", {"account_id": acc, "raw_b64": base64.b64encode(RAW).decode()})
                         ["reason"], "no_sent_folder")
        for bad in ("", "***not base64***"):
            with self.assertRaises(WorkerError) as ctx:
                self.rpc("append_sent", {"account_id": acc, "raw_b64": bad})
            self.assertEqual(ctx.exception.code, "invalid_params")


class Pop3SentCopyTests(Base):
    def setUp(self):
        super().setUp()
        self.server = FakePop3Server()
        self.server.start()

    def tearDown(self):
        super().tearDown()
        self.server.stop()

    def open(self):
        acc = self.rpc("save_account", {
            "email": f"ps{self.number()}@example.com", "display_name": "PS", "protocol": "pop3",
            "initial_import": "new_only", "dispatcher": False, "smtp_host": "smtp.example.com",
            **self.server.settings()})["account_id"]
        runner = Pop3Runner(self.api, acc, self.server.password, poll_interval=1.0)
        self.api.runners[acc] = runner
        runner.start()
        wait_for(lambda: self.state(acc) == "ok", message="pop3 account ok")
        return acc

    def test_pop3_sent_copy_is_stored_in_the_local_sent_folder(self):
        acc = self.open()
        r = self.rpc("append_sent", {"account_id": acc, "raw_b64": base64.b64encode(RAW).decode()})
        self.assertTrue(r["stored"])
        sent = self.api.db.one("SELECT * FROM folders WHERE account_id=? AND role='sent'", (acc,))
        row = self.api.db.one("SELECT * FROM messages WHERE folder_id=?", (sent["id"],))
        self.assertEqual(row["state"], "accepted")
        self.assertEqual(row["message_id"], "<sent-copy-1@test.example>")
        self.assertTrue(row["flags"] & imap_sync.FLAG_SEEN)
        self.assertIsNone(row["uid"])                          # no server counterpart on POP3
        self.assertIsNone(row["pop3_uidl"])
        with open(os.path.join(self.tmp.name, *row["raw_path"].split("/")), "rb") as fh:
            self.assertEqual(fh.read(), RAW)
        self.assertEqual(self.api.db.one("SELECT unread FROM folders WHERE id=?", (sent["id"],))["unread"], 0)
        self.assertEqual(self.api.db.one("SELECT COUNT(*) n FROM pending_ops")["n"], 0)   # nothing to queue
        body = self.rpc("get_message", {"account_id": acc, "id": row["id"]})["message"]
        self.assertIn("Hello", body["body_text"])


if __name__ == "__main__":
    unittest.main()
