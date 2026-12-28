"""P1b: IDLE watcher, reconnects, server-side changes, and local actions reaching the mail server."""

import os
import socket
import sys
import tempfile
import time
import unittest
from datetime import timedelta
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
sys.path.insert(0, HERE)

from imapclient import IMAPClient  # noqa: E402

import imap_sync  # noqa: E402
import ops  # noqa: E402
from api import Api  # noqa: E402
from errors import WorkerError  # noqa: E402
from mail_worker import handle_request  # noqa: E402
from pymap_server import PymapServer, pymap_available  # noqa: E402
from runner import AccountRunner  # noqa: E402
from test_imap_sync import BASE_TS, raw_message  # noqa: E402

WAIT = 20.0


def wait_for(fn, timeout=WAIT, step=0.1, message="condition"):
    deadline = time.time() + timeout
    while time.time() < deadline:
        value = fn()
        if value:
            return value
        time.sleep(step)
    raise AssertionError(f"timed out waiting for {message}")


@unittest.skipUnless(pymap_available(), "pymap is not installed (pip install -r requirements-dev.txt)")
class WatcherTests(unittest.TestCase):
    server: PymapServer
    counter = 10000

    @classmethod
    def setUpClass(cls):
        cls.server = PymapServer()
        cls.server.start()
        AccountRunner.INITIAL_BACKOFF = 0.2          # keep reconnect tests fast

    @classmethod
    def tearDownClass(cls):
        AccountRunner.INITIAL_BACKOFF = 5.0
        cls.server.stop()

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.events = []
        self.api = Api(lambda name, data: self.events.append((name, data)))
        self.rpc("init", {"data_dir": self.tmp.name})
        self._admin = None

    def tearDown(self):
        try:
            self.api.handle("shutdown", {})
        except Exception:
            pass
        try:
            if self._admin is not None:
                self._admin.logout()
        except Exception:
            pass
        self.api.db.close_thread_connection()
        self.tmp.cleanup()

    # -- helpers -----------------------------------------------------------------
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

    def rpc(self, rtype, params=None):
        r = handle_request(self.api, {"id": "t", "type": rtype, "params": params or {}})
        if not r["success"]:
            raise WorkerError(r["code"], r["error"])
        return r

    @classmethod
    def next_number(cls):
        cls.counter += 1
        return cls.counter

    def ensure_folder(self, name):
        # pymap's demo Trash is read-only, so tests use their own folder as the "trash" one
        try:
            self.admin.create_folder(name)
        except Exception:
            pass

    def add_account(self, initial_import="new_only", dispatcher=False):
        return self.rpc("save_account", {
            "email": f"t{self.next_number()}@example.com", "display_name": "T", "protocol": "imap",
            "initial_import": initial_import, "dispatcher": dispatcher, "smtp_host": "smtp.example.com",
            **self.server.settings()})["account_id"]

    def open_account(self, acc):
        self.rpc("account_open", {"account_id": acc, "password": self.server.password})
        wait_for(lambda: self.state(acc) == "ok", message="account state ok")

    def state(self, acc):
        return self.api.db.one("SELECT state FROM accounts WHERE id=?", (acc,))["state"]

    def folder(self, acc, name):
        return self.api.db.one("SELECT * FROM folders WHERE account_id=? AND name=?", (acc, name))

    def set_role(self, acc, name, role):
        self.rpc("account_set_policy", {"account_id": acc, "folder_roles": {str(self.folder(acc, name)["id"]): role}})

    def put(self, folder="INBOX", n=None, **kw):
        n = n or self.next_number()
        self.admin.append(folder, raw_message(n, **kw), msg_time=BASE_TS + timedelta(minutes=n % 1000))
        return n

    def mid(self, n):
        return f"<msg-{n}@test.example>"

    def local(self, acc, n):
        return self.api.db.one("SELECT * FROM messages WHERE account_id=? AND message_id=?", (acc, self.mid(n)))

    def server_flags(self, folder, n):
        self.admin.select_folder(folder)
        uids = self.admin.search(["HEADER", "Message-ID", self.mid(n)])
        if not uids:
            return None
        return {f.lower() for f in self.admin.get_flags(uids)[uids[0]]}

    # -- tests -------------------------------------------------------------------------
    def test_idle_delivers_new_mail_quickly(self):
        acc = self.add_account()
        self.open_account(acc)
        started = time.time()
        n = self.put()
        wait_for(lambda: self.local(acc, n), message="new mail via IDLE")
        self.assertLess(time.time() - started, 8.0)
        self.assertEqual(self.local(acc, n)["state"], "accepted")

    def test_server_side_flags_and_deletions_are_reconciled(self):
        acc = self.add_account()
        self.open_account(acc)
        a, b = self.put(), self.put()
        wait_for(lambda: self.local(acc, a) and self.local(acc, b), message="import")
        self.admin.select_folder("INBOX")
        ua = self.admin.search(["HEADER", "Message-ID", self.mid(a)])
        ub = self.admin.search(["HEADER", "Message-ID", self.mid(b)])
        self.admin.add_flags(ua, [b"\\Seen"])
        self.admin.add_flags(ub, [b"\\Flagged"])
        wait_for(lambda: self.local(acc, a)["flags"] & imap_sync.FLAG_SEEN, message="seen from server")
        wait_for(lambda: self.local(acc, b)["flags"] & imap_sync.FLAG_FLAGGED, message="flagged from server")
        self.admin.add_flags(ub, [b"\\Deleted"])
        self.admin.expunge()
        wait_for(lambda: self.local(acc, b)["state"] == "expunged", message="deletion from server")
        self.assertEqual(self.local(acc, a)["state"], "accepted")

    def test_actions_reach_the_server(self):
        acc = self.add_account()
        self.open_account(acc)
        n = self.put()
        row = wait_for(lambda: self.local(acc, n), message="import")
        self.assertNotIn(b"\\seen", self.server_flags("INBOX", n))

        r = self.rpc("mark_read", {"account_id": acc, "id": row["id"], "is_read": 1})
        self.assertIn("unread_count", r)
        wait_for(lambda: b"\\seen" in self.server_flags("INBOX", n), message="\\Seen on the server")
        self.rpc("toggle_star", {"account_id": acc, "id": row["id"]})
        wait_for(lambda: b"\\flagged" in self.server_flags("INBOX", n), message="\\Flagged on the server")
        self.rpc("mark_read", {"account_id": acc, "id": row["id"], "is_read": 0})
        wait_for(lambda: b"\\seen" not in self.server_flags("INBOX", n), message="\\Seen removed")
        self.assertEqual(self.api.db.one("SELECT COUNT(*) n FROM pending_ops")["n"], 0)

    def test_mark_all_read_is_applied_on_the_server(self):
        acc = self.add_account()
        self.open_account(acc)
        ns = [self.put() for _ in range(3)]
        for n in ns:
            wait_for(lambda n=n: self.local(acc, n), message="import")
        inbox = self.folder(acc, "INBOX")
        self.rpc("mark_all_read", {"account_id": acc, "folder_id": inbox["id"]})
        for n in ns:
            wait_for(lambda n=n: b"\\seen" in self.server_flags("INBOX", n), message="all seen on the server")
        self.assertEqual(self.api.db.one("SELECT unread FROM folders WHERE id=?", (inbox["id"],))["unread"], 0)

    def test_trash_restore_and_permanent_delete(self):
        self.ensure_folder("Bin")
        acc = self.add_account()
        self.open_account(acc)
        self.set_role(acc, "Bin", "trash")
        n = self.put()
        row = wait_for(lambda: self.local(acc, n), message="import")

        result = self.rpc("delete_message", {"account_id": acc, "id": row["id"]})
        self.assertFalse(result["permanent"])
        trash = self.folder(acc, "Bin")
        self.assertEqual(result["trash_folder_id"], trash["id"])
        # on the server it is in Trash and no longer in INBOX
        wait_for(lambda: self.server_flags("Bin", n) is not None, message="message in Bin on the server")
        self.assertIsNone(self.server_flags("INBOX", n))
        # the row follows and gets its NEW uid (not the old INBOX uid) by Message-ID, without duplicates
        moved = wait_for(lambda: (r := self.local(acc, n)) and r["uid"] is not None and r, message="uid in Bin")
        self.assertEqual(moved["folder_id"], trash["id"])
        self.admin.select_folder("Bin")
        self.assertEqual(moved["uid"], self.admin.search(["HEADER", "Message-ID", self.mid(n)])[0])
        self.assertEqual(self.api.db.one("SELECT COUNT(*) n FROM messages WHERE message_id=?", (self.mid(n),))["n"], 1)

        self.rpc("restore_message", {"account_id": acc, "id": row["id"]})
        wait_for(lambda: self.server_flags("INBOX", n) is not None, message="restored to INBOX on the server")
        self.assertIsNone(self.server_flags("Bin", n))
        wait_for(lambda: (r := self.local(acc, n)) and r["uid"] is not None
                 and r["folder_id"] == self.folder(acc, "INBOX")["id"], message="row back in INBOX")

        self.rpc("delete_message", {"account_id": acc, "id": row["id"], "permanent": 1})
        wait_for(lambda: self.server_flags("INBOX", n) is None, message="permanent delete on the server")
        self.assertIsNone(self.server_flags("Bin", n))
        self.assertEqual(self.local(acc, n)["state"], "expunged")

    def test_restore_is_refused_outside_trash(self):
        acc = self.add_account()
        self.open_account(acc)
        n = self.put()
        row = wait_for(lambda: self.local(acc, n), message="import")
        with self.assertRaises(WorkerError) as ctx:
            self.rpc("restore_message", {"account_id": acc, "id": row["id"]})
        self.assertEqual(ctx.exception.code, "invalid_params")

    def test_draft_lifecycle_keeps_exactly_one_server_copy(self):
        self.ensure_folder("Drafts")
        acc = self.add_account()
        self.open_account(acc)
        self.set_role(acc, "Drafts", "drafts")

        pk = self.rpc("save_draft", {"account_id": acc, "to": [{"email": "to@example.com", "name": "To"}],
                                     "subject": "Draft one", "body_html": "<p>first version</p>"})["draft_id"]

        def server_drafts():
            self.admin.select_folder("Drafts")
            found = self.admin.search(["HEADER", "Subject", f"Draft"])
            return found
        wait_for(lambda: len(server_drafts()) >= 1, message="draft appended")
        row = wait_for(lambda: (r := self.api.db.one("SELECT * FROM messages WHERE id=?", (pk,))) and r["uid"] and r,
                       message="draft got its uid by Message-ID")
        self.admin.select_folder("Drafts")
        self.assertEqual(row["uid"], self.admin.search(["HEADER", "Message-ID", row["message_id"]])[0])
        self.assertTrue(row["flags"] & 4)       # \Draft

        self.rpc("save_draft", {"id": pk, "account_id": acc, "to": [{"email": "to@example.com"}],
                                "subject": "Draft two", "body_html": "<p>second version</p>"})

        def only_second():
            self.admin.select_folder("Drafts")
            return (not self.admin.search(["HEADER", "Message-ID", row["message_id"]])
                    and len(self.admin.search(["SUBJECT", "Draft two"])) == 1)
        wait_for(only_second, message="old version replaced by the new one")
        self.assertEqual(self.api.db.one("SELECT COUNT(*) n FROM messages WHERE account_id=? AND state!='expunged'"
                                         " AND folder_id=?", (acc, self.folder(acc, "Drafts")["id"]))["n"], 1)

        self.rpc("delete_draft", {"account_id": acc, "id": pk})

        def none_left():
            self.admin.select_folder("Drafts")
            return not self.admin.search(["SUBJECT", "Draft two"])
        wait_for(none_left, message="draft deleted on the server")

    def test_draft_requires_a_drafts_folder(self):
        acc = self.add_account()
        self.open_account(acc)
        with self.assertRaises(WorkerError) as ctx:
            self.rpc("save_draft", {"account_id": acc, "subject": "x", "body_html": "x"})
        self.assertEqual(ctx.exception.code, "not_found")

    def test_queued_actions_survive_without_a_connection(self):
        acc = self.add_account()
        self.open_account(acc)
        n = self.put()
        row = wait_for(lambda: self.local(acc, n), message="import")
        self.rpc("account_close", {"account_id": acc})                  # no watcher, no connection
        self.rpc("mark_read", {"account_id": acc, "id": row["id"], "is_read": 1})
        self.assertEqual(self.api.db.one("SELECT COUNT(*) n FROM pending_ops")["n"], 1)
        self.assertNotIn(b"\\seen", self.server_flags("INBOX", n))
        self.open_account(acc)                                          # reconnect: the queue is applied first
        wait_for(lambda: b"\\seen" in self.server_flags("INBOX", n), message="queued action applied")
        wait_for(lambda: self.api.db.one("SELECT COUNT(*) n FROM pending_ops")["n"] == 0, message="queue empty")

    def test_reconnects_after_drops_without_loss_or_duplicates(self):
        acc = self.add_account()
        self.open_account(acc)
        runner = self.api.runners[acc]
        numbers = []
        for _ in range(15):
            wait_for(lambda: runner._client is not None and self.state(acc) == "ok", message="live session")
            client = runner._client
            try:
                client._imap.sock.shutdown(socket.SHUT_RDWR)            # the network drops
            except OSError:
                pass
            numbers.append(self.put())
        for n in numbers:
            wait_for(lambda n=n: self.local(acc, n), message=f"message {n} after reconnects")
        inbox = self.folder(acc, "INBOX")
        rows = self.api.db.query("SELECT uid, message_id FROM messages WHERE folder_id=?", (inbox["id"],))
        self.assertEqual(len(rows), 15)
        self.assertEqual(len({r["uid"] for r in rows}), 15)
        self.assertGreaterEqual(runner.connections, 2)

    def test_connection_drop_in_the_middle_of_an_import_loses_nothing(self):
        acc = self.add_account()
        runner = AccountRunner(self.api, acc, self.server.password)
        self.api.runners[acc] = runner
        runner.sync_now()                                   # baseline (new_only: nothing imported)
        real_fetch = imap_sync.fetch_headers
        total = 0
        with mock.patch.object(imap_sync, "CHUNK", 2):
            for round_no in range(30):
                for _ in range(5):
                    self.put()
                total += 5
                calls = {"n": 0}

                def flaky(client, uids):
                    calls["n"] += 1
                    if calls["n"] == 2:                     # the connection drops after the first chunk
                        client._imap.sock.shutdown(socket.SHUT_RDWR)
                    return real_fetch(client, uids)

                with mock.patch.object(imap_sync, "fetch_headers", flaky):
                    with self.assertRaises(WorkerError) as ctx:
                        runner.sync_now()
                self.assertEqual(ctx.exception.code, "network_error")
                runner.sync_now()                           # next attempt resumes: no gaps, no duplicates
        inbox = self.folder(acc, "INBOX")
        rows = self.api.db.query("SELECT uid FROM messages WHERE folder_id=? AND state!='expunged'", (inbox["id"],))
        self.assertEqual(len(rows), total)
        self.assertEqual(len({r["uid"] for r in rows}), total)

    def test_sleep_gap_forces_a_reconnect(self):
        acc = self.add_account()
        offset = [0.0]
        runner = AccountRunner(self.api, acc, self.server.password, sleep_gap=5.0,
                               clock=lambda: time.time() + offset[0])
        self.api.runners[acc] = runner
        runner.start()
        wait_for(lambda: self.state(acc) == "ok" and runner.connections == 1, message="first session")
        offset[0] += 120.0                                              # the computer slept for two minutes
        wait_for(lambda: runner.connections >= 2, message="reconnect after sleep")
        n = self.put()
        wait_for(lambda: self.local(acc, n), message="mail after the reconnect")

    def test_local_flag_intent_wins_over_server_flags_until_it_is_applied(self):
        acc = self.add_account()
        self.open_account(acc)
        n = self.put()
        row = wait_for(lambda: self.local(acc, n), message="import")
        self.rpc("account_close", {"account_id": acc})
        self.rpc("mark_read", {"account_id": acc, "id": row["id"], "is_read": 1})      # queued, server still unseen
        account = self.api.db.one("SELECT * FROM accounts WHERE id=?", (acc,))
        client = imap_sync.open_imap(dict(account), self.server.password)
        try:
            client.select_folder("INBOX", readonly=True)
            imap_sync.reconcile_folder(self.api.db, client, account, self.folder(acc, "INBOX"))
        finally:
            client.logout()
        self.assertTrue(self.local(acc, n)["flags"] & imap_sync.FLAG_SEEN)             # not reverted by the server

    def test_move_works_without_the_move_extension(self):
        self.ensure_folder("Bin")
        acc = self.add_account()
        self.open_account(acc)
        self.set_role(acc, "Bin", "trash")
        n = self.put()
        row = wait_for(lambda: self.local(acc, n), message="import")
        self.rpc("account_close", {"account_id": acc})
        original = IMAPClient.has_capability
        with mock.patch.object(IMAPClient, "has_capability",
                               lambda self, cap: False if cap.upper() == "MOVE" else original(self, cap)):
            self.rpc("delete_message", {"account_id": acc, "id": row["id"]})
            runner = AccountRunner(self.api, acc, self.server.password)
            self.api.runners[acc] = runner
            runner.sync_now()                                           # COPY + \Deleted + UID EXPUNGE
        self.assertIsNotNone(self.server_flags("Bin", n))
        self.assertIsNone(self.server_flags("INBOX", n))
        self.assertIsNotNone(self.local(acc, n)["uid"])

    def test_failed_operation_is_dropped_after_five_attempts(self):
        acc = self.add_account()
        self.open_account(acc)
        self.rpc("account_close", {"account_id": acc})
        inbox = self.folder(acc, "INBOX")
        ops.enqueue(self.api.db, acc, "seen", inbox["id"], 1, {"value": 1})
        account = self.api.db.one("SELECT * FROM accounts WHERE id=?", (acc,))
        client = imap_sync.open_imap(dict(account), self.server.password)
        try:
            with mock.patch.object(IMAPClient, "add_flags", side_effect=imap_sync.IMAPClientError("NO refused")):
                for _ in range(ops.MAX_ATTEMPTS):
                    ops.apply_pending_ops(self.api.db, client, account)
        finally:
            client.logout()
        self.assertEqual(self.api.db.one("SELECT COUNT(*) n FROM pending_ops")["n"], 0)
        self.assertIn("refused", self.api.db.one("SELECT last_error e FROM accounts WHERE id=?", (acc,))["e"])


if __name__ == "__main__":
    unittest.main()
