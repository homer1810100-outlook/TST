"""P1c: dispatcher (accept / accept_delete / delete) for IMAP and POP3, including interrupted downloads,
and attachment auto-saving by the matched rule (P10-M2b)."""

import base64
import os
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

import attstore  # noqa: E402
import dispatcher  # noqa: E402
import mime_parse  # noqa: E402
import pop3_account  # noqa: E402
import rawstore  # noqa: E402
from api import Api  # noqa: E402
from errors import WorkerError  # noqa: E402
from fake_pop3_server import FakePop3Server  # noqa: E402
from mail_worker import handle_request  # noqa: E402
from pymap_server import PymapServer, pymap_available  # noqa: E402
from runner import AccountRunner, Pop3Runner  # noqa: E402
from test_imap_sync import BASE_TS  # noqa: E402
from test_watcher import wait_for  # noqa: E402


def mail(n: int, frm: str | None = None, subject: str | None = None, pad: int = 0) -> bytes:
    frm = frm or f"sender{n}@example.com"
    return (
        f"From: {frm}\r\nTo: me@example.com\r\nSubject: {subject or f'Subject {n}'}\r\n"
        f"Message-ID: <d-{n}@test.example>\r\nDate: Tue, 01 Dec 2026 10:00:00 +0000\r\n"
        f"Content-Type: text/plain; charset=utf-8\r\n\r\nBody {n} {'x' * pad}\r\n"
    ).encode()


PDF = b"%PDF-1.4\n" + b"p" * 3000
PNG = b"\x89PNG\r\n\x1a\n" + b"i" * 300


def _b64(data: bytes) -> bytes:
    return base64.encodebytes(data).replace(b"\n", b"\r\n")


def multipart_mail(n: int, pdf: bytes | None = None, png: bytes | None = None) -> bytes:
    """A message with an alternative body, a pdf attachment (part "2") and an inline image (part "3") referenced
    by cid: in the html — the two attachment parts the auto-save tests expect."""
    pdf = PDF if pdf is None else pdf
    png = PNG if png is None else png
    head = (
        f"From: sender{n}@example.com\r\nTo: me@example.com\r\nSubject: Subject {n}\r\n"
        f"Message-ID: <d-{n}@test.example>\r\nDate: Tue, 01 Dec 2026 10:00:00 +0000\r\n"
        "MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=\"MIX\"\r\n\r\n"
    ).encode()
    body = (
        b"--MIX\r\nContent-Type: multipart/alternative; boundary=\"ALT\"\r\n\r\n"
        b"--ALT\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n"
        + f"Body {n}\r\n".encode()
        + b"--ALT\r\nContent-Type: text/html; charset=utf-8\r\n\r\n"
        + f"<html><body>Body {n} <img src=\"cid:logo@test\"></body></html>\r\n".encode()
        + b"--ALT--\r\n"
        + b"--MIX\r\nContent-Type: application/pdf; name=\"report.pdf\"\r\n"
        + b"Content-Disposition: attachment; filename=\"report.pdf\"\r\n"
        + b"Content-Transfer-Encoding: base64\r\n\r\n" + _b64(pdf) + b"\r\n"
        + b"--MIX\r\nContent-Type: image/png; name=\"logo.png\"\r\n"
        + b"Content-ID: <logo@test>\r\nContent-Disposition: inline; filename=\"logo.png\"\r\n"
        + b"Content-Transfer-Encoding: base64\r\n\r\n" + _b64(png) + b"\r\n"
        + b"--MIX--\r\n"
    )
    return head + body


class Base(unittest.TestCase):
    counter = 20000

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.events = []
        self.api = Api(lambda name, data: self.events.append((name, data)))
        self.rpc("init", {"data_dir": self.tmp.name})

    def tearDown(self):
        try:
            self.api.handle("shutdown", {})
        except Exception:
            pass
        self.api.db.close_thread_connection()
        try:
            self.tmp.cleanup()
        except OSError:
            pass

    def rpc(self, rtype, params=None):
        r = handle_request(self.api, {"id": "t", "type": rtype, "params": params or {}})
        if not r["success"]:
            raise WorkerError(r["code"], r["error"])
        return r

    @classmethod
    def number(cls):
        cls.counter += 1
        return cls.counter

    def row(self, acc, n):
        return self.api.db.one("SELECT * FROM messages WHERE account_id=? AND message_id=?",
                               (acc, f"<d-{n}@test.example>"))

    def raw_file(self, row):
        return os.path.join(self.tmp.name, *row["raw_path"].split("/")) if row["raw_path"] else None

    def state(self, acc):
        return self.api.db.one("SELECT state FROM accounts WHERE id=?", (acc,))["state"]

    def apply(self, acc, action, **kw):
        r = self.rpc("dispatcher_apply", {"account_id": acc, "action": action, **kw})
        job = r["job_id"]
        if job:
            wait_for(lambda: any(e == "dispatcher_progress" and d["job_id"] == job and d.get("finished")
                                 for e, d in self.events), message="dispatcher job finished")
        return r, [d for e, d in self.events if e == "dispatcher_progress" and d["job_id"] == job and d.get("finished")]


# ---------------------------------------------------------------------------------------------------------------
@unittest.skipUnless(pymap_available(), "pymap is not installed")
class ImapDispatcherTests(Base):
    server: PymapServer

    @classmethod
    def setUpClass(cls):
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

    def open(self, dispatcher_on=True):
        acc = self.rpc("save_account", {
            "email": f"d{self.number()}@example.com", "display_name": "D", "protocol": "imap",
            "initial_import": "new_only", "dispatcher": dispatcher_on, "smtp_host": "smtp.example.com",
            **self.server.settings()})["account_id"]
        self.rpc("account_open", {"account_id": acc, "password": self.server.password})
        wait_for(lambda: self.state(acc) == "ok", message="account ok")
        return acc

    def put(self, n=None, **kw):
        n = n or self.number()
        self.admin.append("INBOX", mail(n, **kw), msg_time=BASE_TS + timedelta(minutes=n % 1000))
        return n

    def on_server(self, n):
        self.admin.select_folder("INBOX")
        return bool(self.admin.search(["HEADER", "Message-ID", f"<d-{n}@test.example>"]))

    def wait_pending(self, acc, ns):
        for n in ns:
            wait_for(lambda n=n: (r := self.row(acc, n)) and r["state"] == "pending", message=f"pending {n}")

    def test_listing_filters_and_grouping(self):
        acc = self.open()
        a1, a2 = self.put(frm="alice@a.example", subject="Invoice 1"), self.put(frm="alice@a.example", subject="Invoice 2")
        b1 = self.put(frm="bob@b.example", subject="Hello")
        self.wait_pending(acc, [a1, a2, b1])
        everything = self.rpc("dispatcher_list", {"account_id": acc})
        self.assertEqual(everything["total"], 3)
        self.assertEqual(self.rpc("dispatcher_list", {"account_id": acc, "filter": {"from": "alice@a.example"}})["total"], 2)
        self.assertEqual(self.rpc("dispatcher_list", {"account_id": acc, "filter": {"subject": "Hello"}})["total"], 1)
        groups = self.rpc("dispatcher_list", {"account_id": acc, "group_by": "sender"})["groups"]
        self.assertEqual([(g["from_email"], g["count"]) for g in groups],
                         [("alice@a.example", 2), ("bob@b.example", 1)])
        self.assertEqual(self.rpc("dispatcher_list", {"account_id": acc, "filter": {"after": "2999-01-01"}})["total"], 0)
        # nothing is visible in the folder until it is accepted
        inbox = self.api.db.one("SELECT id FROM folders WHERE account_id=? AND role='inbox'", (acc,))["id"]
        self.assertEqual(self.rpc("get_messages", {"account_id": acc, "folder_id": inbox})["total"], 0)

    def test_accept_downloads_and_keeps_the_server_copy(self):
        acc = self.open()
        n = self.put()
        self.wait_pending(acc, [n])
        _, finished = self.apply(acc, "accept", ids=[self.row(acc, n)["id"]])
        self.assertEqual(finished[0]["done"], 1)
        row = self.row(acc, n)
        self.assertEqual(row["state"], "accepted")
        with open(self.raw_file(row), "rb") as fh:
            self.assertIn(f"Message-ID: <d-{n}@test.example>".encode(), fh.read())
        self.assertTrue(self.on_server(n))
        inbox = row["folder_id"]
        self.assertEqual(self.rpc("get_messages", {"account_id": acc, "folder_id": inbox})["total"], 1)

    def test_accept_and_delete_removes_the_server_copy_but_keeps_the_local_one(self):
        acc = self.open()
        ns = [self.put() for _ in range(3)]
        self.wait_pending(acc, ns)
        self.apply(acc, "accept_delete", filter={"subject": "Subject"})
        for n in ns:
            wait_for(lambda n=n: not self.on_server(n), message="removed on the server")
            row = self.row(acc, n)
            self.assertEqual(row["state"], "accepted")
            self.assertIsNone(row["uid"])                 # no server copy any more
            self.assertTrue(os.path.getsize(self.raw_file(row)) > 0)
        self.rpc("sync_now", {"account_id": acc})          # a full pass must not hide the local copies
        for n in ns:
            self.assertEqual(self.row(acc, n)["state"], "accepted")
        self.assertEqual(self.api.db.one("SELECT COUNT(*) n FROM pending_ops")["n"], 0)

    def test_delete_without_downloading(self):
        acc = self.open()
        n = self.put()
        self.wait_pending(acc, [n])
        self.apply(acc, "delete", ids=[self.row(acc, n)["id"]])
        wait_for(lambda: not self.on_server(n), message="removed on the server")
        row = self.row(acc, n)
        # "rejected" until the next full pass notices the message is gone on the server ("expunged"); both are hidden
        self.assertIn(row["state"], ("rejected", "expunged"))
        self.assertIsNone(row["raw_path"])
        self.assertFalse(os.path.exists(os.path.join(self.tmp.name, "mail", str(acc), "raw")))

    def test_an_interrupted_download_never_loses_mail(self):
        acc = self.open()
        ns = [self.put() for _ in range(6)]
        self.wait_pending(acc, ns)
        ids = [self.row(acc, n)["id"] for n in ns]

        real = dispatcher.ImapBackend.fetch_raw
        calls = {"n": 0}

        def flaky(self_, row):
            calls["n"] += 1
            if calls["n"] == 4:
                raise ConnectionResetError("connection dropped while downloading")
            return real(self_, row)

        with mock.patch.object(dispatcher.ImapBackend, "fetch_raw", flaky):
            _, finished = self.apply(acc, "accept_delete", ids=ids)
        self.assertIn("error", finished[0])
        wait_for(lambda: self.state(acc) == "ok", message="reconnected")

        # invariant: a message that disappeared from the server has a verified local copy
        def settled():
            gone = [n for n in ns if not self.on_server(n)]
            return len(gone) == 3 and gone
        gone = wait_for(settled, message="the three saved messages were removed, the rest stayed")
        for n in ns:
            row = self.row(acc, n)
            if n in gone:
                self.assertEqual(row["state"], "accepted")
                self.assertTrue(os.path.getsize(self.raw_file(row)) > 0)
            else:
                self.assertEqual(row["state"], "pending")
                self.assertTrue(self.on_server(n))

        self.apply(acc, "accept_delete", filter={"subject": "Subject"})       # the rest, now without the failure
        for n in ns:
            wait_for(lambda n=n: not self.on_server(n), message="all removed in the end")
            self.assertEqual(self.row(acc, n)["state"], "accepted")
            self.assertTrue(os.path.getsize(self.raw_file(self.row(acc, n))) > 0)

    def test_a_truncated_download_is_not_saved_and_not_deleted(self):
        acc = self.open()
        n = self.put(pad=4000)
        self.wait_pending(acc, [n])
        real = dispatcher.ImapBackend.fetch_raw
        with mock.patch.object(dispatcher.ImapBackend, "fetch_raw", lambda s, row: real(s, row)[:100]):
            _, finished = self.apply(acc, "accept_delete", ids=[self.row(acc, n)["id"]])
        self.assertEqual(finished[0]["failed"], 1)
        row = self.row(acc, n)
        self.assertEqual(row["state"], "pending")
        self.assertIsNone(row["raw_path"])
        self.assertTrue(self.on_server(n))
        self.assertEqual(self.api.db.one("SELECT COUNT(*) n FROM pending_ops")["n"], 0)   # nothing queued for removal

    def test_without_the_dispatcher_mail_is_accepted_automatically(self):
        acc = self.open(dispatcher_on=False)
        n = self.put()
        wait_for(lambda: (r := self.row(acc, n)) and r["state"] == "accepted", message="auto accepted")
        self.assertIsNone(self.row(acc, n)["raw_path"])           # IMAP: the body stays on the server until opened

    def test_attachments_of_an_accepted_message_are_saved_by_its_rule(self):
        acc = self.open()
        n = self.number()
        self.admin.append("INBOX", multipart_mail(n), msg_time=BASE_TS + timedelta(minutes=n % 1000))
        self.wait_pending(acc, [n])
        rule_id = self.rpc("rules_list", {"account_id": acc})["rules"][0]["id"]
        self.rpc("rules_save", {"account_id": acc, "rule_id": rule_id, "save_attachments": 1})
        self.apply(acc, "accept", ids=[self.row(acc, n)["id"]])
        row = self.row(acc, n)
        self.assertEqual(row["state"], "accepted")
        rows = {r["part_num"]: r for r in self.api.db.query(
            "SELECT * FROM attachments WHERE message_pk=?", (row["id"],))}
        self.assertEqual(set(rows), {"2", "3"})
        for part, payload in (("2", PDF), ("3", PNG)):
            self.assertTrue(os.path.exists(rows[part]["local_path"]))
            with open(rows[part]["local_path"], "rb") as fh:
                self.assertEqual(fh.read(), payload)

    def test_accept_fixes_the_matching_rule_on_the_message(self):
        acc = self.open()
        rule_id = self.rpc("rules_save", {
            "account_id": acc, "name": "Invoices",
            "conds": [{"f": "subj", "op": "has", "v": "invoice"}]})["rule_id"]
        default_id = [r["id"] for r in self.rpc("rules_list", {"account_id": acc})["rules"] if r["is_default"]][0]
        matching = self.put(subject="Invoice 4711")
        plain = self.put(subject="Hello there")
        self.wait_pending(acc, [matching, plain])
        self.apply(acc, "accept", ids=[self.row(acc, n)["id"] for n in (matching, plain)])

        self.assertEqual(self.row(acc, matching)["rule_id"], rule_id)
        self.assertEqual(self.row(acc, plain)["rule_id"], default_id)
        # the smart folder lists exactly the mail that landed in it
        listed = self.rpc("get_messages", {"account_id": acc, "rule_id": rule_id})
        self.assertEqual([m["subject"] for m in listed["messages"]], ["Invoice 4711"])


# ---------------------------------------------------------------------------------------------------------------
class Pop3DispatcherTests(Base):
    def setUp(self):
        super().setUp()
        self.server = FakePop3Server()
        self.server.start()

    def tearDown(self):
        super().tearDown()
        self.server.stop()

    def open(self, initial_import="new_only", dispatcher_on=True, poll=1.0):
        acc = self.rpc("save_account", {
            "email": f"p{self.number()}@example.com", "display_name": "P", "protocol": "pop3",
            "initial_import": initial_import, "dispatcher": dispatcher_on, "smtp_host": "smtp.example.com",
            **self.server.settings()})["account_id"]
        runner = Pop3Runner(self.api, acc, self.server.password, poll_interval=poll)
        self.api.runners[acc] = runner
        runner.start()
        wait_for(lambda: self.state(acc) == "ok", message="pop3 account ok")
        return acc

    def put(self, n=None, **kw):
        n = n or self.number()
        self.server.add(f"uidl-{n}", mail(n, **kw))
        return n

    def test_pop3_box_exposes_the_local_system_folders(self):
        acc = self.open()
        types = {a["id"]: {f["type"] for f in a["folders"]} for a in self.rpc("get_folders")["accounts"]}
        self.assertEqual(types[acc], {"inbox", "sent", "drafts", "trash", "spam"})

    def test_new_only_ignores_existing_mail_and_new_mail_waits_in_the_dispatcher(self):
        old = self.put()
        acc = self.open("new_only")
        self.assertIsNone(self.row(acc, old))
        fresh = self.put()
        wait_for(lambda: (r := self.row(acc, fresh)) and r["state"] == "pending", message="new mail is pending")
        self.assertIsNone(self.row(acc, old))
        self.assertEqual(self.rpc("dispatcher_list", {"account_id": acc})["total"], 1)
        self.assertTrue(any(e == "dispatcher_pending" for e, _ in self.events))

    def test_the_first_sync_accepts_the_backlog_and_later_mail_waits_in_the_dispatcher(self):
        ns = [self.put() for _ in range(5)]
        acc = self.open("all")
        for n in ns:                                                  # the first sync takes the backlog itself (ADR-08 5.4)
            self.assertEqual(self.row(acc, n)["state"], "accepted")
        self.assertEqual(self.rpc("dispatcher_list", {"account_id": acc})["total"], 0)
        self.assertEqual(self.server.uidls().__len__(), 5)            # nothing was deleted: the server keeps its copy
        fresh = self.put()                                            # mail arriving after the first sync is the dispatcher's
        wait_for(lambda: (r := self.row(acc, fresh)) and r["state"] == "pending", message="later mail is pending")
        self.assertEqual(self.rpc("dispatcher_list", {"account_id": acc})["total"], 1)

    def test_reimport_offers_the_whole_mailbox_to_the_dispatcher_again(self):
        ns = [self.put() for _ in range(3)]
        acc = self.open("new_only")
        for n in ns:                                                  # the first POP3 pass swallowed the mailbox
            self.assertIsNone(self.row(acc, n))
        self.assertEqual(self.rpc("dispatcher_list", {"account_id": acc})["total"], 0)

        self.rpc("mailbox_reimport", {"account_id": acc})
        for n in ns:
            wait_for(lambda n=n: (r := self.row(acc, n)) and r["state"] == "pending", message=f"pending {n}")
        self.assertEqual(self.rpc("dispatcher_list", {"account_id": acc})["total"], 3)
        self.assertEqual(len(self.server.uidls()), 3)                # mail stays on the server until it is accepted

    def test_reimport_adopts_the_local_copy_of_a_message_instead_of_duplicating_it(self):
        n = self.put()
        acc = self.open("all")
        row = self.row(acc, n)
        self.assertEqual(row["state"], "accepted")                    # the first sync took the backlog
        # As after a protocol switch: the message is stored, but its UIDL is unknown to the seen-list.
        self.api.db.run("UPDATE messages SET pop3_uidl=NULL WHERE id=?", (row["id"],))

        self.rpc("mailbox_reimport", {"account_id": acc})
        wait_for(lambda: self.row(acc, n)["pop3_uidl"] == f"uidl-{n}", message="the UIDL is re-attached")
        self.assertEqual(self.api.db.one("SELECT COUNT(*) n FROM messages WHERE account_id=?", (acc,))["n"], 1)

    def test_without_the_dispatcher_the_whole_message_is_downloaded_at_once(self):
        n = self.put(pad=3000)
        acc = self.open("all", dispatcher_on=False)
        row = self.row(acc, n)
        self.assertEqual(row["state"], "accepted")
        default_id = self.rpc("rules_list", {"account_id": acc})["rules"][0]["id"]
        self.assertEqual(row["rule_id"], default_id)          # the default (INBOX) rule is fixed at accept time
        with open(self.raw_file(row), "rb") as fh:
            self.assertIn(b"Body " + str(n).encode(), fh.read())
        self.assertEqual(len(self.server.uidls()), 1)                 # leave on server

    def test_accept_keeps_mail_on_the_server_and_accept_delete_removes_it_after_quit(self):
        acc = self.open("all")                                        # the first sync takes the (empty) backlog
        a, b = self.put(), self.put()                                 # mail arriving later waits in the dispatcher
        for n in (a, b):
            wait_for(lambda n=n: (r := self.row(acc, n)) and r["state"] == "pending", message=f"pending {n}")
        self.apply(acc, "accept", ids=[self.row(acc, a)["id"]])
        self.assertEqual(self.row(acc, a)["state"], "accepted")
        self.assertEqual(len(self.server.uidls()), 2)
        self.apply(acc, "accept_delete", ids=[self.row(acc, b)["id"]])
        wait_for(lambda: self.server.uidls() == [f"uidl-{a}"], message="deleted on the server at QUIT")
        self.assertEqual(self.row(acc, b)["state"], "accepted")
        self.assertTrue(os.path.getsize(self.raw_file(self.row(acc, b))) > 0)

    def test_delete_without_downloading(self):
        acc = self.open("all")
        n = self.put()
        wait_for(lambda: (r := self.row(acc, n)) and r["state"] == "pending", message=f"pending {n}")
        self.apply(acc, "delete", ids=[self.row(acc, n)["id"]])
        wait_for(lambda: self.server.uidls() == [], message="deleted on the server")
        self.assertEqual(self.row(acc, n)["state"], "rejected")
        self.assertIsNone(self.row(acc, n)["raw_path"])

    def test_accept_fixes_the_matching_rule_on_the_message(self):
        acc = self.open("all")
        matching = self.put(subject="Invoice 4711")
        plain = self.put(subject="Hello there")
        for n in (matching, plain):
            wait_for(lambda n=n: (r := self.row(acc, n)) and r["state"] == "pending", message=f"pending {n}")
        rule_id = self.rpc("rules_save", {
            "account_id": acc, "name": "Invoices",
            "conds": [{"f": "subj", "op": "has", "v": "invoice"}]})["rule_id"]
        default_id = [r["id"] for r in self.rpc("rules_list", {"account_id": acc})["rules"] if r["is_default"]][0]

        self.apply(acc, "accept", ids=[self.row(acc, n)["id"] for n in (matching, plain)])
        self.assertEqual(self.row(acc, matching)["rule_id"], rule_id)
        self.assertEqual(self.row(acc, plain)["rule_id"], default_id)
        listed = self.rpc("get_messages", {"account_id": acc, "rule_id": rule_id})
        self.assertEqual([m["subject"] for m in listed["messages"]], ["Invoice 4711"])

    def test_a_connection_cut_during_the_download_keeps_everything_on_the_server(self):
        acc = self.open("all")
        ns = [self.put(pad=2000) for _ in range(3)]                   # later mail waits in the dispatcher
        for n in ns:
            wait_for(lambda n=n: (r := self.row(acc, n)) and r["state"] == "pending", message=f"pending {n}")
        self.server.drop_after_retr_bytes = 50
        _, finished = self.apply(acc, "accept_delete", filter={"subject": "Subject"})
        self.assertIn("error", finished[0])
        self.assertEqual(len(self.server.uidls()), 3)                  # nothing was removed
        for n in ns:
            self.assertEqual(self.row(acc, n)["state"], "pending")
            self.assertIsNone(self.row(acc, n)["raw_path"])
        self.server.drop_after_retr_bytes = None
        wait_for(lambda: self.state(acc) == "ok", message="reconnected")
        self.apply(acc, "accept_delete", filter={"subject": "Subject"})
        wait_for(lambda: self.server.uidls() == [], message="removed once everything is saved")
        for n in ns:
            self.assertEqual(self.row(acc, n)["state"], "accepted")
            self.assertTrue(os.path.getsize(self.raw_file(self.row(acc, n))) > 0)

    def test_a_deletion_is_not_lost_when_the_connection_dies_before_quit(self):
        acc = self.open("all")
        n = self.put()
        wait_for(lambda: (r := self.row(acc, n)) and r["state"] == "pending", message=f"pending {n}")
        real_finish = pop3_account.finish_session
        calls = {"n": 0}

        def broken(db, conn, committed):
            calls["n"] += 1
            if calls["n"] == 1:
                raise ConnectionResetError("dropped before QUIT")
            return real_finish(db, conn, committed)

        with mock.patch.object(pop3_account, "finish_session", broken):
            self.apply(acc, "accept_delete", ids=[self.row(acc, n)["id"]])
            wait_for(lambda: calls["n"] >= 2 and self.server.uidls() == [], message="deletion applied after reconnect")
        self.assertEqual(self.row(acc, n)["state"], "accepted")
        self.assertEqual(self.api.db.one("SELECT COUNT(*) n FROM pending_ops")["n"], 0)

    def test_next_poll_has_no_duplicates_and_the_local_copy_outlives_the_server_copy(self):
        n = self.put()
        acc = self.open("all", dispatcher_on=False)
        self.assertEqual(self.api.db.one("SELECT COUNT(*) n FROM messages WHERE account_id=?", (acc,))["n"], 1)
        self.server.delete_numbers({1})                                # deleted elsewhere
        self.rpc("sync_now", {"account_id": acc})
        self.assertEqual(self.api.db.one("SELECT COUNT(*) n FROM messages WHERE account_id=?", (acc,))["n"], 1)
        self.assertEqual(self.row(acc, n)["state"], "accepted")

    def test_connection_test_and_wrong_password(self):
        self.put()
        ok = self.rpc("test_connection", {**self.server.settings(), "password": self.server.password, "protocol": "pop3"})
        self.assertIn("1 messages", ok["message"])
        with self.assertRaises(WorkerError) as ctx:
            self.rpc("test_connection", {**self.server.settings(), "password": "wrong", "protocol": "pop3"})
        self.assertEqual(ctx.exception.code, "auth_error")

    def test_a_rule_saves_attachments_on_the_pop3_auto_accept_path(self):
        n = 1
        self.server.add(f"uidl-{n}", multipart_mail(n))
        acc = self.rpc("save_account", {
            "email": f"p{self.number()}@example.com", "display_name": "P", "protocol": "pop3",
            "initial_import": "all", "dispatcher": False, "smtp_host": "smtp.example.com",
            **self.server.settings()})["account_id"]
        rule_id = self.rpc("rules_list", {"account_id": acc})["rules"][0]["id"]
        self.rpc("rules_save", {"account_id": acc, "rule_id": rule_id, "save_attachments": 1})
        runner = Pop3Runner(self.api, acc, self.server.password, poll_interval=1.0)
        self.api.runners[acc] = runner
        runner.start()
        try:
            wait_for(lambda: (r := self.row(acc, n)) and r["state"] == "accepted", message="auto accepted")
            self.assertEqual(self.row(acc, n)["rule_id"], rule_id)      # the POP3 auto-accept path fixes the rule too

            def saved():                     # the row turns "accepted" before the attachments are written: wait for them
                rows = {r["part_num"]: dict(r) for r in self.api.db.query(
                    "SELECT * FROM attachments WHERE message_pk=?", (self.row(acc, n)["id"],))}
                return rows if set(rows) == {"2", "3"} and all(r["local_path"] for r in rows.values()) else None

            rows = wait_for(saved, message="attachments saved")
            for part, payload in (("2", PDF), ("3", PNG)):
                self.assertTrue(os.path.exists(rows[part]["local_path"]))
                with open(rows[part]["local_path"], "rb") as fh:
                    self.assertEqual(fh.read(), payload)
        finally:
            runner.stop()


class SaveAttachmentsTests(Base):
    """P10-M2b: ``dispatcher.save_attachments`` (called by the IMAP dispatcher and the POP3 auto-accept) writes one
    file per attachment up to the rule's threshold, inline images included, and records it in the row."""

    def setUp(self):
        super().setUp()
        self.acc = self.rpc("save_account", {
            "email": f"s{self.number()}@example.com", "display_name": "S", "protocol": "imap",
            "imap_host": "imap.example.com", "imap_port": 993, "username": "user@example.com",
            "smtp_host": "smtp.example.com", "initial_import": "new_only"})["account_id"]
        self.folder = self.api.db.run(
            "INSERT INTO folders (account_id, name, display_name, role, sort) VALUES (?, 'INBOX', 'INBOX', 'inbox', 1)",
            (self.acc,)).lastrowid

    def store(self, raw, n=1):
        return self.api.db.run(
            "INSERT INTO messages (account_id, folder_id, message_id, subject, from_email, date_ts, size, state)"
            " VALUES (?,?,?,?,?,?,?, 'accepted')",
            (self.acc, self.folder, f"<d-{n}@test.example>", f"Subject {n}", "sender@example.com", 0,
             len(raw))).lastrowid

    def rule(self, **kw):
        base = {"save_attachments": 1, "attachments_max_bytes": 0}
        base.update(kw)
        return base

    def attachments(self, pk):
        return {r["part_num"]: dict(r) for r in self.api.db.query(
            "SELECT * FROM attachments WHERE message_pk=? ORDER BY id", (pk,))}

    def test_every_attachment_is_written_including_inline_images(self):
        raw = multipart_mail(1)
        pk = self.store(raw)
        self.assertEqual(dispatcher.save_attachments(self.api.db, self.acc, pk, raw,
                                                     mime_parse.parse_message(raw), self.rule()), 2)
        rows = self.attachments(pk)
        self.assertEqual(set(rows), {"2", "3"})
        self.assertFalse(rows["2"]["is_inline"])
        self.assertTrue(rows["3"]["is_inline"])
        for part, payload in (("2", PDF), ("3", PNG)):
            row = rows[part]
            self.assertTrue(os.path.exists(row["local_path"]))
            self.assertEqual(os.path.dirname(row["local_path"]), attstore.att_dir(self.tmp.name, self.acc, pk))
            self.assertIsNotNone(row["downloaded_at"])
            with open(row["local_path"], "rb") as fh:
                self.assertEqual(fh.read(), payload)

    def test_the_threshold_is_applied_to_each_attachment(self):
        raw = multipart_mail(1)
        pk = self.store(raw)
        limit = len(PNG) + 16                     # the pdf is over it, the small inline image is not
        self.assertEqual(dispatcher.save_attachments(self.api.db, self.acc, pk, raw, mime_parse.parse_message(raw),
                                                     self.rule(attachments_max_bytes=limit)), 1)
        rows = self.attachments(pk)
        self.assertEqual(set(rows), {"2", "3"})               # both are recorded, only the small one is on disk
        self.assertIsNone(rows["2"]["local_path"])
        self.assertIsNone(rows["2"]["downloaded_at"])
        self.assertIsNotNone(rows["3"]["local_path"])
        self.assertTrue(os.path.exists(rows["3"]["local_path"]))

    def test_zero_threshold_means_no_limit(self):
        raw = multipart_mail(1)
        pk = self.store(raw)
        self.assertEqual(dispatcher.save_attachments(self.api.db, self.acc, pk, raw, mime_parse.parse_message(raw),
                                                     self.rule(attachments_max_bytes=0)), 2)
        self.assertTrue(all(r["local_path"] for r in self.attachments(pk).values()))


class RawStoreTests(unittest.TestCase):
    def test_verify_detects_short_and_mismatching_messages(self):
        with tempfile.TemporaryDirectory() as tmp:
            raw = mail(1, pad=3000)
            rel = rawstore.store_raw(tmp, 1, 7, raw)
            rawstore.verify_raw(tmp, rel, raw, len(raw), "<d-1@test.example>")                     # ok
            with self.assertRaises(rawstore.Incomplete):
                rawstore.verify_raw(tmp, rel, raw, len(raw) * 3, "<d-1@test.example>")             # announced far more
            with self.assertRaises(rawstore.Incomplete):
                rawstore.verify_raw(tmp, rel, raw, len(raw), "<other@test.example>")               # wrong message
            with self.assertRaises(rawstore.Incomplete):
                rawstore.verify_raw(tmp, rel, b"", 0, None)                                        # empty
            with open(rawstore.absolute(tmp, rel), "ab") as fh:
                fh.write(b"corruption")
            with self.assertRaises(rawstore.Incomplete):
                rawstore.verify_raw(tmp, rel, raw, len(raw), None)                                 # file differs

    def test_store_is_atomic_and_removable(self):
        with tempfile.TemporaryDirectory() as tmp:
            rel = rawstore.store_raw(tmp, 2, 12345, b"x")
            self.assertTrue(rel.endswith("12/12345.eml") or rel.endswith("12345.eml"))
            self.assertFalse(os.path.exists(rawstore.absolute(tmp, rel) + ".part"))
            rawstore.remove_raw(tmp, rel)
            self.assertFalse(os.path.exists(rawstore.absolute(tmp, rel)))
            rawstore.remove_raw(tmp, rel)                    # idempotent


if __name__ == "__main__":
    unittest.main()
