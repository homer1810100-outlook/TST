"""P1d-2: replies detected in a real mailbox (pymap / fake POP3) end up in reply_queue and are handed out by
replies_pending / replies_ack / replies_fail."""

import json
import os
import sys
import time
import unittest
from datetime import timedelta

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
from test_replies import ORIG, raw  # noqa: E402
from test_watcher import wait_for  # noqa: E402

SENT_AT = int(BASE_TS.timestamp()) - 3600
RECIPIENTS = ["anna@client.example", "ivan@firma.example", "nobody@gmail.example", "lost@contoso.example"]


class FlowBase(Base):
    server_account_id = 77

    def register(self, acc, server_id=77, message_id=ORIG, recipients=RECIPIENTS, **ids):
        if server_id:
            self.rpc("server_account_set", {"account_id": acc, "server_account_id": server_id})
        self.rpc("sent_ref_add", {"account_id": acc, "message_id": message_id, "outbox_id": 22, "delivery_id": 11,
                                  "doc_id": 33, "sent_at": SENT_AT, "recipients": recipients, **ids})

    def pending(self, limit=50):
        return self.rpc("replies_pending", {"limit": limit})["items"]

    def checked(self, acc, message_id):
        r = self.api.db.one("SELECT reply_checked FROM messages WHERE account_id=? AND message_id=?",
                            (acc, message_id))
        return bool(r and r["reply_checked"])


@unittest.skipUnless(pymap_available(), "pymap is not installed")
class ImapReplyTests(FlowBase):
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

    def open(self, dispatcher_on=False, register=True, **kw):
        acc = self.rpc("save_account", {
            "email": f"r{self.number()}@example.com", "display_name": "R", "protocol": "imap",
            "initial_import": "new_only", "dispatcher": dispatcher_on, "smtp_host": "smtp.example.com",
            **self.server.settings()})["account_id"]
        if register:
            self.register(acc, **kw)
        self.rpc("account_open", {"account_id": acc, "password": self.server.password})
        wait_for(lambda: self.state(acc) == "ok", message="account ok")
        return acc

    def deliver(self, name, minutes=5):
        self.admin.append("INBOX", raw(name), msg_time=BASE_TS + timedelta(minutes=minutes))

    def mid(self, name):
        import email
        return str(email.message_from_bytes(raw(name))["Message-ID"])

    def settle(self, acc, name):
        wait_for(lambda: self.checked(acc, self.mid(name)), message=f"{name} examined")

    # ----------------------------------------------------------------------------------------------------
    def test_reply_is_queued_with_the_ids_of_the_mailing_and_the_full_body(self):
        acc = self.open()
        self.deliver("reply_plain.eml")
        item = wait_for(lambda: self.pending(), message="reply queued")[0]
        self.assertEqual((item["account_id"], item["local_account_id"], item["attempts"]), (77, acc, 0))
        p = item["payload"]
        self.assertEqual((p["kind"], p["delivery_id"], p["outbox_id"], p["doc_id"]), ("reply", 11, 22, 33))
        self.assertEqual((p["account_id"], p["is_auto"]), (77, 0))
        self.assertEqual(p["message_id"], self.mid("reply_plain.eml"))
        self.assertIn("call me tomorrow", p["body_text"])
        self.assertEqual(p["from"]["email"], "anna@client.example")
        self.assertEqual(p["in_reply_to"], ORIG)
        self.assertTrue(any(e == "replies_ready" and d["count"] >= 1 for e, d in self.events))

    def test_bounce_carries_the_failure_details(self):
        self.open()
        self.deliver("bounce_gmail.eml")
        p = wait_for(lambda: self.pending(), message="bounce queued")[0]["payload"]
        self.assertEqual(p["kind"], "bounce")
        self.assertEqual((p["bounce"]["recipient"], p["bounce"]["status"]), ("nobody@gmail.example", "5.1.1"))
        self.assertEqual(p["delivery_id"], 11)

    def test_other_bounce_flavours_are_linked_through_the_recipient_when_needed(self):
        acc = self.open(register=False)
        self.register(acc, message_id="<sent-elsewhere@livepages.test>", recipients=["lost@contoso.example"])
        self.deliver("bounce_exchange.eml")      # carries <orig-1002>, unknown to us: tied by the recipient address
        p = wait_for(lambda: self.pending(), message="bounce queued")[0]["payload"]
        self.assertEqual((p["kind"], p["bounce"]["status"]), ("bounce", "5.1.10"))

    def test_autoreply_is_queued_and_marked(self):
        self.open()
        self.deliver("autoreply_ooo.eml")
        p = wait_for(lambda: self.pending(), message="auto reply queued")[0]["payload"]
        self.assertEqual((p["kind"], p["is_auto"]), ("reply", 1))

    def test_a_recipient_writing_a_new_thread(self):
        self.open()
        self.deliver("reply_no_headers.eml")
        p = wait_for(lambda: self.pending(), message="recipient mail queued")[0]["payload"]
        self.assertEqual((p["kind"], p["from"]["email"]), ("recipient", "ivan@firma.example"))

    def test_inline_picture_is_embedded_and_attachments_listed(self):
        self.open()
        self.deliver("reply_with_attachment.eml")
        p = wait_for(lambda: self.pending(), message="reply queued")[0]["payload"]
        self.assertIn("data:image/png;base64,", p["body_html"])
        self.assertEqual({a["name"] for a in p["attachments"]}, {"sig.png", "contract.pdf"})
        self.assertEqual(p["cc"][0]["email"], "boss@client.example")

    def test_unrelated_mail_is_examined_but_never_queued(self):
        acc = self.open()
        self.deliver("bounce_postfix.eml")                       # a report about somebody else's mail
        self.settle(acc, "bounce_postfix.eml")
        self.assertEqual(self.pending(), [])
        self.assertEqual(self.api.db.one("SELECT COUNT(*) n FROM reply_queue")["n"], 0)

    def test_mail_before_any_mailing_is_not_reported_retroactively(self):
        acc = self.open(register=False)
        self.deliver("reply_plain.eml")
        self.settle(acc, "reply_plain.eml")
        self.register(acc)
        self.rpc("sync_now", {"account_id": acc})
        time.sleep(0.5)
        self.assertEqual(self.pending(), [])

    def test_our_own_mailing_coming_back_is_not_a_reply(self):
        acc = self.open(recipients=["ivan@firma.example"], message_id="<fresh-thread-77@firma.example>")
        self.deliver("reply_no_headers.eml")                     # its Message-ID is the one we registered as sent
        self.settle(acc, "reply_no_headers.eml")
        self.assertEqual(self.pending(), [])

    def test_a_pending_message_is_examined_after_it_is_accepted(self):
        acc = self.open(dispatcher_on=True)
        self.deliver("reply_plain.eml")
        row = wait_for(lambda: self.api.db.one("SELECT * FROM messages WHERE account_id=? AND message_id=?",
                                               (acc, self.mid("reply_plain.eml"))), message="pending row")
        time.sleep(1.5)
        self.assertEqual((row["state"], self.pending()), ("pending", []))
        self.apply(acc, "accept", ids=[row["id"]])
        item = wait_for(lambda: self.pending(), message="queued after accept")[0]
        self.assertEqual(item["payload"]["kind"], "reply")

    def test_ack_removes_and_fail_postpones(self):
        self.open()
        self.deliver("reply_plain.eml")
        item = wait_for(lambda: self.pending(), message="queued")[0]
        self.rpc("replies_fail", {"account_id": 77, "message_id": item["message_id"], "retry_in_sec": 3600})
        self.assertEqual(self.pending(), [])
        row = self.api.db.one("SELECT attempts, next_try_at FROM reply_queue")
        self.assertEqual(row["attempts"], 1)
        self.assertGreater(row["next_try_at"], time.time() + 3000)
        self.api.db.run("UPDATE reply_queue SET next_try_at=0")
        again = self.pending()
        self.assertEqual((len(again), again[0]["attempts"]), (1, 1))
        self.rpc("replies_ack", {"account_id": 77, "message_id": item["message_id"]})
        self.assertEqual(self.pending(), [])
        self.assertEqual(self.api.db.one("SELECT COUNT(*) n FROM reply_queue")["n"], 0)
        with self.assertRaises(WorkerError) as ctx:
            self.rpc("replies_ack", {"account_id": 999, "message_id": "<x>"})
        self.assertEqual(ctx.exception.code, "not_found")

    def test_accounts_not_registered_on_the_server_hand_out_nothing(self):
        self.open(server_id=None)
        self.deliver("reply_plain.eml")
        wait_for(lambda: self.api.db.one("SELECT COUNT(*) n FROM reply_queue")["n"] == 1, message="queued locally")
        self.assertEqual(self.pending(), [])
        self.rpc("server_account_set", {"account_id": self.api.db.one("SELECT id FROM accounts")["id"],
                                        "server_account_id": 5})
        self.assertEqual(len(self.pending()), 1)

    def test_a_reply_survives_an_interrupted_pass_and_is_not_queued_twice(self):
        acc = self.open()
        self.deliver("reply_plain.eml")
        wait_for(lambda: self.pending(), message="queued")
        self.api.db.run("UPDATE messages SET reply_checked=0")      # examined again (for example after a crash)
        self.rpc("sync_now", {"account_id": acc})
        wait_for(lambda: self.checked(acc, self.mid("reply_plain.eml")), message="examined again")
        self.assertEqual(self.api.db.one("SELECT COUNT(*) n FROM reply_queue")["n"], 1)

    def test_parameters_are_validated(self):
        acc = self.open(register=False)
        for bad in ({"account_id": acc, "message_id": ""}, {"account_id": acc, "message_id": "<a@b>", "recipients": "x"}):
            with self.assertRaises(WorkerError) as ctx:
                self.rpc("sent_ref_add", bad)
            self.assertEqual(ctx.exception.code, "invalid_params")
        with self.assertRaises(WorkerError):
            self.rpc("sent_ref_add", {"account_id": 9999, "message_id": "<a@b>"})


class Pop3ReplyTests(FlowBase):
    def setUp(self):
        super().setUp()
        self.server = FakePop3Server()
        self.server.start()

    def tearDown(self):
        super().tearDown()
        self.server.stop()

    def test_pop3_reply_is_detected_from_the_downloaded_message(self):
        acc = self.rpc("save_account", {
            "email": f"pp{self.number()}@example.com", "display_name": "P", "protocol": "pop3",
            "initial_import": "all", "dispatcher": False, "smtp_host": "smtp.example.com",
            **self.server.settings()})["account_id"]
        self.register(acc)
        self.server.add("u1", raw("bounce_postfix.eml"))
        self.server.add("u2", raw("reply_plain.eml"))
        runner = Pop3Runner(self.api, acc, self.server.password, poll_interval=1.0)
        self.api.runners[acc] = runner
        runner.start()
        items = wait_for(lambda: self.pending(), message="reply queued")
        self.assertEqual([i["payload"]["kind"] for i in items], ["reply"])      # the postfix report is about another mail
        self.assertIn("call me tomorrow", items[0]["payload"]["body_text"])


if __name__ == "__main__":
    unittest.main()
