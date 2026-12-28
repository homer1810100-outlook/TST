import os
import sys
import tempfile
import time
import unittest
from datetime import datetime, timedelta, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
sys.path.insert(0, HERE)

from imapclient import IMAPClient  # noqa: E402

from api import Api, AccountRunner  # noqa: E402
from errors import WorkerError  # noqa: E402
from mail_worker import handle_request  # noqa: E402
from pymap_server import PymapServer, pymap_available  # noqa: E402

BASE_TS = datetime(2026, 12, 1, 10, 0, 0, tzinfo=timezone.utc)


def raw_message(n: int, subject: str | None = None, mid: str | None = None, ctype: str = "text/plain") -> bytes:
    subject = subject or f"Subject {n}"
    mid = mid or f"<msg-{n}@test.example>"
    return (
        f"From: Sender {n} <sender{n}@example.com>\r\nTo: Me <me@example.com>\r\nSubject: {subject}\r\n"
        f"Message-ID: {mid}\r\nDate: Tue, 01 Dec 2026 10:00:00 +0000\r\n"
        f"Content-Type: {ctype}; charset=utf-8\r\n\r\nBody {n}\r\n"
    ).encode()


@unittest.skipUnless(pymap_available(), "pymap is not installed (pip install -r requirements-dev.txt)")
class ImapSyncTests(unittest.TestCase):
    server: PymapServer

    @classmethod
    def setUpClass(cls):
        cls.server = PymapServer()
        cls.server.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.stop()

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.events = []
        self.api = Api(lambda name, data: self.events.append((name, data)))
        self.rpc("init", {"data_dir": self.tmp.name})
        self._admin = None

    @property
    def admin(self):
        """Test-side IMAP connection that always works (the server may drop idle connections)."""
        if self._admin is not None:
            try:
                self._admin.noop()
                return self._admin
            except Exception:
                self._admin = None
        self._admin = IMAPClient("127.0.0.1", port=self.server.port, ssl=False, use_uid=True)
        self._admin.login(self.server.user, self.server.password)
        return self._admin

    def tearDown(self):
        try:
            if self._admin is not None:
                self._admin.logout()
        except Exception:
            pass
        self.api.db.close_thread_connection()
        self.tmp.cleanup()

    # -- helpers ---------------------------------------------------------------
    def rpc(self, rtype, params=None):
        r = handle_request(self.api, {"id": "t", "type": rtype, "params": params or {}})
        if not r["success"]:
            raise WorkerError(r["code"], r["error"])
        return r

    def make_account(self, initial_import="new_only", dispatcher=True, password=None, email="test@example.com"):
        s = self.server.settings()
        account_id = self.rpc("save_account", {
            "email": email, "display_name": "Test", "protocol": "imap", "initial_import": initial_import,
            "dispatcher": dispatcher, "smtp_host": "smtp.example.com", **s})["account_id"]
        self.api.runners[account_id] = AccountRunner(self.api, account_id, password or self.server.password)
        return account_id

    def sync(self, account_id):
        return self.rpc("sync_now", {"account_id": account_id})

    def folder(self, account_id, role):
        for a in self.rpc("get_folders")["accounts"]:
            if a["id"] == account_id:
                for f in a["folders"]:
                    if f["type"] == role:
                        return f
        raise AssertionError(f"no {role} folder")

    def folder_named(self, account_id, name):
        # pymap sends no special-use attributes, so this server's folders are plain: look them up by name.
        for a in self.rpc("get_folders")["accounts"]:
            if a["id"] == account_id:
                for f in a["folders"]:
                    if f["name"] == name:
                        return f
        raise AssertionError(f"no folder {name}")

    def append(self, folder, start, count, **kw):
        for i in range(start, start + count):
            self.admin.append(folder, raw_message(i, **kw), msg_time=BASE_TS + timedelta(minutes=i))

    def local_count(self, account_id, folder_id, state=None):
        sql, args = "SELECT COUNT(*) n FROM messages WHERE account_id=? AND folder_id=?", [account_id, folder_id]
        if state:
            sql += " AND state=?"
            args.append(state)
        return self.api.db.one(sql, args)["n"]

    # -- tests -----------------------------------------------------------------
    def test_new_only_ignores_existing_mail_and_imports_later_mail(self):
        acc = self.make_account("new_only", dispatcher=False)
        self.sync(acc)
        inbox = self.folder(acc, "inbox")
        self.assertEqual(self.local_count(acc, inbox["id"]), 0)       # demo INBOX had messages: not imported

        self.append("INBOX", 1000, 3)
        self.sync(acc)
        msgs = self.rpc("get_messages", {"account_id": acc, "folder_id": inbox["id"]})
        self.assertEqual(msgs["total"], 3)
        self.assertEqual(msgs["messages"][0]["subject"], "Subject 1002")      # newest first
        self.assertEqual(msgs["messages"][0]["from_email"], "sender1002@example.com")
        # INTERNALDATE of the appended message is preserved and exposed as UTC ISO-8601
        self.assertEqual(msgs["messages"][0]["received_at"], "2026-12-02T02:42:00Z")

    def test_all_mode_imports_everything_newest_first(self):
        acc = self.make_account("all", dispatcher=False)
        self.sync(acc)
        inbox = self.folder(acc, "inbox")
        total_on_server = self.admin.select_folder("INBOX", readonly=True)[b"EXISTS"]
        self.assertGreaterEqual(total_on_server, 1)
        self.assertEqual(self.local_count(acc, inbox["id"]), total_on_server)
        self.assertEqual(self.folder(acc, "inbox")["total_count"], total_on_server)

    def test_catch_up_after_downtime_imports_500_messages_without_duplicates(self):
        acc = self.make_account("new_only", dispatcher=False)
        self.sync(acc)
        inbox = self.folder(acc, "inbox")
        self.append("INBOX", 2000, 500)
        first = self.sync(acc)
        self.assertEqual(first["new"], 500)
        self.assertEqual(self.local_count(acc, inbox["id"]), 500)
        self.assertEqual(self.sync(acc)["new"], 0)                     # nothing new: nothing duplicated
        self.assertEqual(self.local_count(acc, inbox["id"]), 500)
        uids = [r["uid"] for r in self.api.db.query("SELECT uid FROM messages WHERE folder_id=?", (inbox["id"],))]
        self.assertEqual(len(set(uids)), 500)

    def test_dispatcher_governs_only_inbox(self):
        acc = self.make_account("new_only", dispatcher=True)
        self.sync(acc)
        self.append("INBOX", 3000, 2)
        self.append("Sent", 3100, 2)
        self.sync(acc)
        inbox, sent = self.folder(acc, "inbox"), self.folder_named(acc, "Sent")
        self.assertEqual(self.local_count(acc, inbox["id"], "pending"), 2)
        self.assertEqual(self.local_count(acc, inbox["id"], "accepted"), 0)
        self.assertEqual(self.local_count(acc, sent["id"], "accepted"), 2)
        self.assertEqual(self.rpc("get_messages", {"account_id": acc, "folder_id": inbox["id"]})["total"], 0)
        self.assertEqual(
            self.rpc("get_messages", {"account_id": acc, "folder_id": inbox["id"], "state": "pending"})["total"], 2)

    def test_pagination_and_search(self):
        acc = self.make_account("new_only", dispatcher=False)
        self.sync(acc)
        self.append("INBOX", 4000, 7)
        self.append("INBOX", 4100, 1, subject="Invoice 100%_special")
        self.sync(acc)
        inbox = self.folder(acc, "inbox")
        page1 = self.rpc("get_messages", {"account_id": acc, "folder_id": inbox["id"], "per_page": 5})
        self.assertEqual((page1["total"], page1["total_pages"], len(page1["messages"])), (8, 2, 5))
        page2 = self.rpc("get_messages", {"account_id": acc, "folder_id": inbox["id"], "per_page": 5, "page": 2})
        self.assertEqual(len(page2["messages"]), 3)
        found = self.rpc("get_messages", {"account_id": acc, "folder_id": inbox["id"], "search": "100%_special"})
        self.assertEqual(found["total"], 1)                                   # wildcards are escaped
        self.assertEqual(self.rpc("get_messages", {"account_id": acc, "folder_id": inbox["id"],
                                                   "search": "sender4003"})["total"], 1)

    def test_uidvalidity_change_reattaches_rows_by_message_id(self):
        acc = self.make_account("all", dispatcher=False)
        self.sync(acc)
        trash = self.folder_named(acc, "Trash")
        self.append("Trash", 5000, 3)                  # message ids <msg-5000..5002@test.example>
        self.sync(acc)
        before = {r["message_id"]: (r["id"], r["uid"]) for r in
                  self.api.db.query("SELECT id, uid, message_id FROM messages WHERE folder_id=? AND state='accepted'",
                                    (trash["id"],))}
        self.assertIn("<msg-5001@test.example>", before)
        old_validity = self.api.db.one("SELECT uidvalidity v FROM folders WHERE id=?", (trash["id"],))["v"]

        self.admin.delete_folder("Trash")
        self.admin.create_folder("Trash")
        self.admin.append("Trash", raw_message(5001), msg_time=BASE_TS)
        self.admin.append("Trash", raw_message(5002), msg_time=BASE_TS)
        self.admin.append("Trash", raw_message(5003), msg_time=BASE_TS + timedelta(minutes=1))
        result = self.sync(acc)

        new_validity = self.api.db.one("SELECT uidvalidity v FROM folders WHERE id=?", (trash["id"],))["v"]
        self.assertNotEqual(old_validity, new_validity, "test server must change UIDVALIDITY on re-create")
        rows = {r["message_id"]: r for r in
                self.api.db.query("SELECT id, uid, message_id, state FROM messages WHERE folder_id=?", (trash["id"],))}
        # survivors keep their database rows (no duplicates), disappeared messages are marked, new one imported
        self.assertEqual(rows["<msg-5001@test.example>"]["id"], before["<msg-5001@test.example>"][0])
        self.assertEqual(rows["<msg-5001@test.example>"]["state"], "accepted")
        self.assertEqual(rows["<msg-5002@test.example>"]["id"], before["<msg-5002@test.example>"][0])
        self.assertEqual(rows["<msg-5000@test.example>"]["state"], "expunged")
        self.assertEqual(rows["<msg-5003@test.example>"]["state"], "accepted")
        self.assertGreaterEqual(result["new"], 1)
        uids = [r["uid"] for r in rows.values() if r["uid"] is not None]
        self.assertEqual(len(uids), len(set(uids)))

    def test_new_only_after_uidvalidity_change_does_not_import_old_server_mail(self):
        acc = self.make_account("new_only", dispatcher=False)
        self.sync(acc)
        trash = self.folder_named(acc, "Trash")
        self.admin.delete_folder("Trash")
        self.admin.create_folder("Trash")
        # old message (older than connection time) re-appears with a new UIDVALIDITY
        self.admin.append("Trash", raw_message(6001), msg_time=BASE_TS)
        self.sync(acc)
        self.assertEqual(self.local_count(acc, trash["id"], "accepted"), 0)

    def test_folder_roles_for_the_test_server(self):
        acc = self.make_account("new_only", dispatcher=False)
        self.sync(acc)
        types = sorted(f["type"] for a in self.rpc("get_folders")["accounts"] for f in a["folders"])
        self.assertEqual(types.count("inbox"), 1)
        self.assertNotIn("sent", types)             # pymap sends no special-use attributes: names are NOT used
        self.assertNotIn("trash", types)

    def test_manual_role_override_assigns_sent_and_trash(self):
        acc = self.make_account("new_only", dispatcher=False)
        self.sync(acc)
        folders = {f["name"]: f["id"] for a in self.rpc("get_folders")["accounts"] for f in a["folders"]}
        self.rpc("account_set_policy", {"account_id": acc, "folder_roles": {str(folders["Sent"]): "sent",
                                                                         str(folders["Trash"]): "trash"}})
        types = {f["name"]: f["type"] for a in self.rpc("get_folders")["accounts"] for f in a["folders"]}
        self.assertEqual(types["Sent"], "sent")
        self.assertEqual(types["Trash"], "trash")

    def test_wrong_password_sets_auth_error_state(self):
        acc = self.make_account("new_only", password="wrong-password")
        with self.assertRaises(WorkerError) as ctx:
            self.sync(acc)
        self.assertEqual(ctx.exception.code, "auth_error")
        row = self.api.db.one("SELECT state, last_error FROM accounts WHERE id=?", (acc,))
        self.assertEqual(row["state"], "auth_error")
        self.assertNotIn("wrong-password", row["last_error"])
        self.assertTrue(any(e == ("account_state", {"account_id": acc, "state": "auth_error",
                                                    "error": row["last_error"]}) for e in self.events))

    def test_unreachable_server_is_a_network_error(self):
        acc = self.make_account("new_only")
        self.api.db.run("UPDATE accounts SET imap_port=1 WHERE id=?", (acc,))
        with self.assertRaises(WorkerError) as ctx:
            self.sync(acc)
        self.assertEqual(ctx.exception.code, "network_error")
        self.assertEqual(self.api.db.one("SELECT state FROM accounts WHERE id=?", (acc,))["state"], "offline")

    def test_test_connection(self):
        s = self.server.settings()
        ok = self.rpc("test_connection", {**s, "password": self.server.password, "protocol": "imap"})
        self.assertIn("successful", ok["message"])
        with self.assertRaises(WorkerError) as ctx:
            self.rpc("test_connection", {**s, "password": "nope", "protocol": "imap"})
        self.assertEqual(ctx.exception.code, "auth_error")

    def test_events_are_emitted_and_account_ends_in_ok_state(self):
        acc = self.make_account("new_only", dispatcher=False)
        self.sync(acc)
        self.assertEqual(self.api.db.one("SELECT state FROM accounts WHERE id=?", (acc,))["state"], "ok")
        names = [e[0] for e in self.events]
        self.assertIn("account_state", names)
        self.assertIn("mail_changed", names)

    def test_second_concurrent_sync_reports_busy(self):
        acc = self.make_account("new_only")
        runner = self.api.runners[acc]
        self.assertTrue(runner._busy.acquire(blocking=False))
        try:
            with self.assertRaises(WorkerError) as ctx:
                self.sync(acc)
            self.assertEqual(ctx.exception.code, "account_busy")
        finally:
            runner._busy.release()


if __name__ == "__main__":
    unittest.main()
