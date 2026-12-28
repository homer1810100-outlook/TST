"""P1d-2: reply detector — pure functions on sample messages (tests/fixtures/*.eml) and scanning of a real mailbox."""

import base64
import email
import email.policy
import json
import os
import sys
import unittest
from datetime import timedelta

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
sys.path.insert(0, HERE)

import mime_parse  # noqa: E402
import replies  # noqa: E402
from imapclient import IMAPClient  # noqa: E402

FIXTURES = os.path.join(HERE, "fixtures")
SENT_AT = 1_796_000_000          # a moment in the past of every fixture message (Nov 2026)


def raw(name: str) -> bytes:
    with open(os.path.join(FIXTURES, name), "rb") as fh:
        data = fh.read()
    return data.replace(b"\r\n", b"\n").replace(b"\n", b"\r\n")


def load(name: str):
    return email.message_from_bytes(raw(name), policy=email.policy.default)


def ref(delivery=11, outbox=22, doc=33, sent_at=SENT_AT):
    return {"delivery_id": delivery, "outbox_id": outbox, "doc_id": doc, "sent_at": sent_at}


ORIG = "<orig-1001@livepages.test>"


class IdentifierTests(unittest.TestCase):
    def test_norm_id_and_message_ids(self):
        self.assertEqual(replies.norm_id("<ABC@Host.Example>"), "<abc@host.example>")
        self.assertEqual(replies.norm_id("abc@host"), "<abc@host>")
        self.assertIsNone(replies.norm_id(""))
        self.assertIsNone(replies.norm_id(None))
        self.assertIsNone(replies.norm_id("two words"))
        self.assertEqual(replies.message_ids("<A@x> <b@y>", "<a@X>", None), ["<a@x>", "<b@y>"])

    def test_addresses(self):
        self.assertEqual(replies.addresses('"A B" <A@X.com>, c@y.org', "A@x.com", ""), ["a@x.com", "c@y.org"])


class AutoReplyTests(unittest.TestCase):
    def test_fixture_flags(self):
        self.assertTrue(replies.is_auto(load("autoreply_ooo.eml")))
        self.assertFalse(replies.is_auto(load("reply_plain.eml")))
        self.assertTrue(replies.is_auto(load("bounce_gmail.eml")))        # Auto-Submitted: auto-replied

    def test_header_variants(self):
        def msg(header):
            return email.message_from_string(f"From: a@x.com\n{header}\n\nbody")
        self.assertFalse(replies.is_auto(msg("Auto-Submitted: no")))
        self.assertTrue(replies.is_auto(msg("Auto-Submitted: auto-generated; type=vacation")))
        self.assertTrue(replies.is_auto(msg("X-Autoreply: yes")))
        self.assertTrue(replies.is_auto(msg("X-Autorespond: yes")))
        self.assertTrue(replies.is_auto(msg("Precedence: bulk")))
        self.assertTrue(replies.is_auto(msg("Precedence: Auto_Reply")))
        self.assertFalse(replies.is_auto(msg("Precedence: list")))
        self.assertFalse(replies.is_auto(msg("Subject: hi")))


class BounceParsingTests(unittest.TestCase):
    def test_gmail(self):
        msg = load("bounce_gmail.eml")
        self.assertTrue(replies.is_bounce(msg))
        b = replies.parse_bounce(msg)
        self.assertEqual((b["recipient"], b["status"], b["original_message_id"]),
                         ("nobody@gmail.example", "5.1.1", ORIG))
        self.assertTrue(b["diagnostic"].startswith("550-5.1.1 The email account"))
        self.assertNotIn("\n", b["diagnostic"])

    def test_exchange(self):
        msg = load("bounce_exchange.eml")
        self.assertTrue(replies.is_bounce(msg))
        b = replies.parse_bounce(msg)
        self.assertEqual((b["recipient"], b["status"], b["original_message_id"]),
                         ("lost@contoso.example", "5.1.10", "<orig-1002@livepages.test>"))
        self.assertIn("RecipientNotFound", b["diagnostic"])

    def test_postfix_original_from_rfc822_headers(self):
        msg = load("bounce_postfix.eml")
        self.assertTrue(replies.is_bounce(msg))
        b = replies.parse_bounce(msg)
        self.assertEqual((b["recipient"], b["status"], b["original_message_id"]),
                         ("ghost@example.net", "5.1.1", "<orig-1003@livepages.test>"))
        self.assertIn("User unknown", b["diagnostic"])

    def test_old_style_bounce_without_a_delivery_report(self):
        msg = load("bounce_legacy.eml")
        self.assertTrue(replies.is_bounce(msg))              # sender is MAILER-DAEMON
        b = replies.parse_bounce(msg)
        self.assertEqual((b["recipient"], b["status"], b["original_message_id"]),
                         ("gone@example.net", "5.2.1", "<orig-1004@livepages.test>"))
        self.assertIn("550", b["diagnostic"])

    def test_ordinary_mail_is_not_a_bounce(self):
        for name in ("reply_plain.eml", "autoreply_ooo.eml", "reply_with_attachment.eml"):
            self.assertFalse(replies.is_bounce(load(name)), name)

    def test_read_receipts_are_not_delivery_failures(self):
        msg = email.message_from_string(
            "From: a@x.com\nContent-Type: multipart/report; report-type=disposition-notification; boundary=B\n\n"
            "--B\nContent-Type: text/plain\n\nread\n--B--\n", policy=email.policy.default)
        self.assertFalse(replies.is_bounce(msg))

    def test_auto_generated_with_delivery_status_part_counts(self):
        msg = email.message_from_string(
            "From: noreply@x.com\nAuto-Submitted: auto-generated\nContent-Type: multipart/mixed; boundary=B\n\n"
            "--B\nContent-Type: text/plain\n\nfailed\n--B\nContent-Type: message/delivery-status\n\n"
            "Reporting-MTA: dns; x\n\nFinal-Recipient: rfc822; z@y.org\nAction: failed\nStatus: 4.4.1\n--B--\n",
            policy=email.policy.default)
        self.assertTrue(replies.is_bounce(msg))
        self.assertEqual(replies.parse_bounce(msg)["status"], "4.4.1")

    def test_garbage_gives_none(self):
        msg = email.message_from_string("From: MAILER-DAEMON@x.com\n\nHello, nothing useful here.\n",
                                        policy=email.policy.default)
        self.assertIsNone(replies.parse_bounce(msg))

    def test_header_level_candidates(self):
        self.assertTrue(replies.is_bounce_candidate("multipart/report", "x@y.com"))
        self.assertTrue(replies.is_bounce_candidate("text/plain", "Postmaster@y.com"))
        self.assertTrue(replies.is_bounce_candidate("text/plain", "MAILER-DAEMON@y.com"))
        self.assertFalse(replies.is_bounce_candidate("text/plain", "anna@client.example"))
        self.assertFalse(replies.is_bounce_candidate(None, None))


class ClassifyTests(unittest.TestCase):
    def classify(self, name, sent_refs=None, correspondents=None, bounce=False):
        msg = load(name)
        parsed = replies.parse_bounce(msg) if bounce else None
        return replies.classify(replies.info_from_message(msg), sent_refs or {}, correspondents or {}, parsed)

    def test_reply_by_in_reply_to(self):
        r = self.classify("reply_plain.eml", {ORIG: ref()})
        self.assertEqual(r, {"kind": "reply", "delivery_id": 11, "outbox_id": 22, "doc_id": 33})

    def test_reply_by_references_only(self):
        info = {"ids": ["<x@y>", ORIG], "addresses": [], "date_ts": SENT_AT + 5}
        self.assertEqual(replies.classify(info, {ORIG: ref()}, {})["kind"], "reply")

    def test_unrelated_mail_is_ignored(self):
        self.assertIsNone(self.classify("reply_plain.eml", {"<other@x>": ref()}))
        self.assertIsNone(self.classify("reply_plain.eml"))

    def test_recipient_writing_a_new_thread(self):
        info = replies.info_from_message(load("reply_no_headers.eml"))
        r = replies.classify(info, {}, {"ivan@firma.example": [ref(delivery=5, sent_at=info["date_ts"] - 600)]})
        self.assertEqual((r["kind"], r["delivery_id"]), ("recipient", 5))

    def test_recipient_mail_older_than_the_sending_does_not_count(self):
        info = replies.info_from_message(load("reply_no_headers.eml"))
        self.assertIsNone(replies.classify(info, {}, {"ivan@firma.example": [ref(sent_at=info["date_ts"] + 1)]}))

    def test_recipient_is_tied_to_the_latest_sending_before_the_mail(self):
        info = replies.info_from_message(load("reply_no_headers.eml"))
        t = info["date_ts"]
        entries = [ref(delivery=1, sent_at=t - 7200), ref(delivery=2, sent_at=t - 60), ref(delivery=3, sent_at=t + 500)]
        self.assertEqual(replies.classify(info, {}, {"ivan@firma.example": entries})["delivery_id"], 2)

    def test_recipient_by_reply_to_address(self):
        info = {"ids": [], "addresses": ["noreply@system.example", "real@person.example"], "date_ts": SENT_AT + 10}
        self.assertEqual(replies.classify(info, {}, {"real@person.example": [ref()]})["kind"], "recipient")

    def test_reply_beats_recipient(self):
        r = self.classify("reply_plain.eml", {ORIG: ref(delivery=1)},
                          {"anna@client.example": [ref(delivery=2, sent_at=SENT_AT)]})
        self.assertEqual((r["kind"], r["delivery_id"]), ("reply", 1))

    def test_bounce_beats_reply_and_recipient(self):
        r = self.classify("bounce_gmail.eml", {ORIG: ref(delivery=1)},
                          {"nobody@gmail.example": [ref(delivery=2)]}, bounce=True)
        self.assertEqual((r["kind"], r["delivery_id"]), ("bounce", 1))

    def test_bounce_without_our_message_id_is_tied_by_recipient(self):
        r = self.classify("bounce_exchange.eml", {}, {"lost@contoso.example": [ref(delivery=9)]}, bounce=True)
        self.assertEqual((r["kind"], r["delivery_id"]), ("bounce", 9))

    def test_bounce_of_someone_elses_mail_is_ignored(self):
        self.assertIsNone(self.classify("bounce_postfix.eml", {"<orig-9999@livepages.test>": ref()},
                                        {"nobody@else.example": [ref()]}, bounce=True))

    def test_postfix_bounce_through_sent_message_id(self):
        r = self.classify("bounce_postfix.eml", {"<orig-1003@livepages.test>": ref(delivery=4)}, bounce=True)
        self.assertEqual((r["kind"], r["delivery_id"]), ("bounce", 4))

    def test_missing_ids_stay_none(self):
        r = replies.classify({"ids": [ORIG], "addresses": [], "date_ts": None},
                             {ORIG: {"sent_at": SENT_AT}}, {})
        self.assertEqual(r, {"kind": "reply", "delivery_id": None, "outbox_id": None, "doc_id": None})


PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==")


class EmbedTests(unittest.TestCase):
    def img(self, cid, size=100, mime="image/png"):
        return {"content_id": cid, "mime": mime, "data": b"\x89" * size}

    def test_embeds_referenced_images_only(self):
        html, done = replies.embed_inline_images('<img src="cid:a@x"><img src=\'cid:b@x\'><img src="cid:zzz">',
                                                 [self.img("<a@x>"), self.img("b@x")])
        self.assertEqual(sorted(done), ["a@x", "b@x"])
        self.assertEqual(html.count("data:image/png;base64,"), 2)
        self.assertIn('cid:zzz', html)

    def test_content_ids_match_case_insensitively_and_url_encoded(self):
        html, done = replies.embed_inline_images('<img src="cid:Logo%40Host"> <td background="cid:LOGO@host">',
                                                 [self.img("logo@host")])
        self.assertEqual(done, ["logo@host"])
        self.assertNotIn("cid:", html)

    def test_limits(self):
        atts = [self.img(f"i{n}@x", size=400) for n in range(3)]
        html, done = replies.embed_inline_images("".join(f'<img src="cid:i{n}@x">' for n in range(3)), atts,
                                                 per_image=1000, total=900)
        self.assertEqual(len(done), 2)                      # the third would exceed the total
        self.assertEqual(html.count("cid:"), 1)
        html, done = replies.embed_inline_images('<img src="cid:i0@x">', [self.img("i0@x", 2000)], per_image=1000)
        self.assertEqual(done, [])
        self.assertIn("cid:i0@x", html)

    def test_only_images_with_data_are_embedded(self):
        html, done = replies.embed_inline_images('<a href="cid:f@x">', [self.img("f@x", mime="application/pdf")])
        self.assertEqual(done, [])
        html, done = replies.embed_inline_images('<img src="cid:e@x">', [{"content_id": "e@x", "mime": "image/png", "data": b""}])
        self.assertEqual(done, [])

    def test_same_picture_used_twice_counts_once(self):
        html, done = replies.embed_inline_images('<img src="cid:a@x"><img src="cid:a@x">', [self.img("a@x", 600)],
                                                 per_image=1000, total=700)
        self.assertEqual(html.count("data:image"), 2)
        self.assertEqual(done, ["a@x"])


class PayloadTests(unittest.TestCase):
    def row(self, **extra):
        base = {"id": 7, "message_id": "<reply-att-1@mail.client.example>", "is_auto": 0, "in_reply_to": ORIG,
                "from_name": "Anna Petrova", "from_email": "anna@client.example",
                "to_json": json.dumps([{"email": "sender@example.com", "name": ""}]),
                "cc_json": json.dumps([{"email": "boss@client.example", "name": ""}]),
                "subject": "Re: Offer for March (signed)", "date_ts": SENT_AT + 100}
        base.update(extra)
        return base

    def test_payload_from_a_message_with_inline_image_and_attachment(self):
        data = raw("reply_with_attachment.eml")
        parsed = mime_parse.parse_message(data)
        inline = [{"content_id": a["content_id"], "mime": a["mime"],
                   "data": mime_parse.extract_part(data, a["part_num"])["data"]}
                  for a in parsed["attachments"] if a["is_inline"]]
        p = replies.build_payload(row=self.row(), parsed=parsed, raw=data,
                                  target={"kind": "reply", "delivery_id": 1, "outbox_id": 2, "doc_id": 3},
                                  bounce=None, inline=inline)
        self.assertEqual((p["kind"], p["delivery_id"], p["outbox_id"], p["doc_id"]), ("reply", 1, 2, 3))
        self.assertIn("data:image/png;base64,", p["body_html"])
        self.assertIn("cid:missing@client", p["body_html"])
        self.assertIn("Signed copy", p["body_text"])
        self.assertEqual({(a["name"], a["is_inline"]) for a in p["attachments"]},
                         {("sig.png", True), ("contract.pdf", False)})
        self.assertEqual(p["cc"][0]["email"], "boss@client.example")
        self.assertEqual(p["from"], {"name": "Anna Petrova", "email": "anna@client.example"})
        self.assertEqual((p["bounce"], p["truncated"], p["size_bytes"]), (None, False, len(data)))
        self.assertRegex(p["received_at"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")
        json.dumps(p)                                       # serialisable

    def test_oversized_bodies_are_cut_and_flagged(self):
        parsed = {"body_html": "<p>" + "я" * (replies.HTML_LIMIT // 2 + 10) + "</p>", "body_text": "t" * 10,
                  "attachments": []}
        p = replies.build_payload(row=self.row(), parsed=parsed, raw=b"x", bounce=None, inline=[],
                                  target={"kind": "recipient", "delivery_id": None, "outbox_id": None, "doc_id": None})
        self.assertTrue(p["truncated"])
        self.assertLessEqual(len(p["body_html"].encode("utf-8")), replies.HTML_LIMIT)
        p["body_html"].encode("utf-8")                      # still valid text (cut on a character boundary)
        parsed = {"body_html": None, "body_text": "x" * (replies.TEXT_LIMIT + 5), "attachments": []}
        p = replies.build_payload(row=self.row(), parsed=parsed, raw=b"x", bounce=None, inline=[],
                                  target={"kind": "reply", "delivery_id": 1, "outbox_id": 1, "doc_id": 1})
        self.assertTrue(p["truncated"])
        self.assertEqual(len(p["body_text"]), replies.TEXT_LIMIT)

    def test_bounce_block_and_missing_message_id(self):
        b = {"recipient": "x@y.org", "status": "5.1.1", "diagnostic": "no such user", "original_message_id": ORIG}
        p = replies.build_payload(row=self.row(message_id=None), parsed={"body_html": None, "body_text": "t",
                                                                          "attachments": []},
                                  raw=b"x", bounce=b, inline=[],
                                  target={"kind": "bounce", "delivery_id": 1, "outbox_id": 1, "doc_id": 1})
        self.assertEqual(p["bounce"], {"recipient": "x@y.org", "status": "5.1.1", "diagnostic": "no such user"})
        self.assertEqual(p["message_id"], "<local-7@mail-worker.invalid>")


if __name__ == "__main__":
    unittest.main()
