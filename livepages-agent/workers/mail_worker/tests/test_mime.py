"""P1d-1: body and attachments from raw messages (mime_parse) and the search query builder."""

import base64
import os
import sys
import unittest
from email.message import EmailMessage

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

import mime_parse  # noqa: E402
import search  # noqa: E402

PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==")


def base_msg() -> EmailMessage:
    m = EmailMessage()
    m["From"] = "A <a@example.com>"
    m["To"] = "b@example.com"
    m["Subject"] = "Test"
    m["Message-ID"] = "<m@test>"
    return m


class ParseTests(unittest.TestCase):
    def test_plain_text(self):
        m = base_msg()
        m.set_content("Hello world")
        p = mime_parse.parse_message(m.as_bytes())
        self.assertEqual(p["body_text"].strip(), "Hello world")
        self.assertIsNone(p["body_html"])
        self.assertEqual(p["attachments"], [])
        self.assertEqual(p["has_attachments"], 0)

    def test_alternative_gives_both_bodies(self):
        m = base_msg()
        m.set_content("plain version")
        m.add_alternative("<p>html <b>version</b></p>", subtype="html")
        p = mime_parse.parse_message(m.as_bytes())
        self.assertIn("plain version", p["body_text"])
        self.assertIn("<b>version</b>", p["body_html"])
        self.assertEqual(p["attachments"], [])

    def test_mixed_with_pdf_attachment(self):
        m = base_msg()
        m.set_content("see attached")
        m.add_attachment(b"%PDF-1.4 fake", maintype="application", subtype="pdf", filename="report.pdf")
        p = mime_parse.parse_message(m.as_bytes())
        self.assertEqual(len(p["attachments"]), 1)
        a = p["attachments"][0]
        self.assertEqual((a["part_num"], a["filename"], a["mime"], a["size"], a["is_inline"]),
                         ("2", "report.pdf", "application/pdf", 13, False))
        self.assertEqual(p["has_attachments"], 1)
        self.assertEqual(mime_parse.extract_part(m.as_bytes(), "2")["data"], b"%PDF-1.4 fake")

    def test_related_inline_image_is_inline_only_when_referenced(self):
        m = base_msg()
        m.set_content("fallback")
        m.add_alternative('<p>logo <img src="cid:logo123"></p>', subtype="html")
        html_part = m.get_payload()[1]
        html_part.add_related(PNG, "image", "png", cid="<logo123>", filename="logo.png")
        m.add_attachment(PNG, maintype="image", subtype="png", filename="photo.png", cid="<unused9>")
        p = mime_parse.parse_message(m.as_bytes())
        by_name = {a["filename"]: a for a in p["attachments"]}
        self.assertTrue(by_name["logo.png"]["is_inline"])
        self.assertEqual(by_name["logo.png"]["content_id"], "logo123")
        self.assertFalse(by_name["photo.png"]["is_inline"])       # has a Content-ID, but the body never uses it
        self.assertEqual(p["has_attachments"], 1)
        self.assertEqual(mime_parse.extract_part(m.as_bytes(), by_name["logo.png"]["part_num"])["data"], PNG)

    def test_imap_part_numbering_of_nested_multiparts(self):
        raw = (
            b"From: a@example.com\r\nSubject: n\r\nMIME-Version: 1.0\r\n"
            b"Content-Type: multipart/mixed; boundary=OUT\r\n\r\n"
            b"--OUT\r\nContent-Type: multipart/alternative; boundary=IN\r\n\r\n"
            b"--IN\r\nContent-Type: text/plain\r\n\r\nplain\r\n"
            b"--IN\r\nContent-Type: text/html\r\n\r\n<p>html</p>\r\n--IN--\r\n"
            b"--OUT\r\nContent-Type: application/zip; name=\"a.zip\"\r\nContent-Disposition: attachment; filename=\"a.zip\"\r\n"
            b"Content-Transfer-Encoding: base64\r\n\r\nUEsDBA==\r\n"
            b"--OUT--\r\n")
        p = mime_parse.parse_message(raw)
        self.assertEqual([(a["part_num"], a["filename"]) for a in p["attachments"]], [("2", "a.zip")])
        self.assertEqual(mime_parse.extract_part(raw, "2")["data"], b"PK\x03\x04")
        self.assertIsNone(mime_parse.extract_part(raw, "9"))

    def test_base64_and_quoted_printable_bodies(self):
        raw = (b"From: a@example.com\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n"
               + base64.b64encode("Привет, мир".encode()) + b"\r\n")
        self.assertIn("Привет, мир", mime_parse.parse_message(raw)["body_text"])
        raw = (b"From: a@example.com\r\nContent-Type: text/plain; charset=utf-8\r\n"
               b"Content-Transfer-Encoding: quoted-printable\r\n\r\n=D0=9F=D1=80=D0=B8=D0=B2=D0=B5=D1=82 =E2=80=94 ok\r\n")
        self.assertIn("Привет — ok", mime_parse.parse_message(raw)["body_text"])

    def test_legacy_russian_charsets(self):
        for charset in ("koi8-r", "windows-1251"):
            raw = (f"From: a@example.com\r\nContent-Type: text/plain; charset={charset}\r\n"
                   f"Content-Transfer-Encoding: 8bit\r\n\r\n").encode() + "Здравствуйте".encode(charset) + b"\r\n"
            self.assertIn("Здравствуйте", mime_parse.parse_message(raw)["body_text"], charset)

    def test_unknown_charset_does_not_break_parsing(self):
        raw = (b"From: a@example.com\r\nContent-Type: text/plain; charset=x-no-such-charset\r\n"
               b"Content-Transfer-Encoding: 8bit\r\n\r\ncaf\xc3\xa9 text\r\n")
        p = mime_parse.parse_message(raw)
        self.assertIn("text", p["body_text"])

    def test_forwarded_message_is_an_attachment_not_the_body(self):
        inner = base_msg()
        inner.set_content("inner body")
        outer = base_msg()
        outer.set_content("outer body")
        outer.add_attachment(inner)
        p = mime_parse.parse_message(outer.as_bytes())
        self.assertIn("outer body", p["body_text"])
        self.assertNotIn("inner body", p["body_text"])
        self.assertEqual([a["mime"] for a in p["attachments"]], ["message/rfc822"])
        self.assertIn(b"inner body", mime_parse.extract_part(outer.as_bytes(), "2")["data"])

    def test_rfc2231_and_encoded_word_filenames(self):
        raw = (b"From: a@example.com\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=B\r\n\r\n"
               b"--B\r\nContent-Type: text/plain\r\n\r\nbody\r\n"
               b"--B\r\nContent-Type: application/octet-stream\r\n"
               b"Content-Disposition: attachment; filename*=UTF-8''%D0%BE%D1%82%D1%87%D1%91%D1%82.txt\r\n\r\ndata\r\n"
               b"--B\r\nContent-Type: application/octet-stream\r\n"
               b"Content-Disposition: attachment; filename=\"=?UTF-8?B?0LTQvtC60YPQvNC10L3Rgi5kb2M=?=\"\r\n\r\ndata2\r\n"
               b"--B--\r\n")
        names = [a["filename"] for a in mime_parse.parse_message(raw)["attachments"]]
        self.assertEqual(names, ["отчёт.txt", "документ.doc"])

    def test_part_without_a_filename_gets_a_synthetic_one(self):
        raw = (b"From: a@example.com\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=B\r\n\r\n"
               b"--B\r\nContent-Type: text/plain\r\n\r\nbody\r\n"
               b"--B\r\nContent-Type: image/png\r\nContent-Transfer-Encoding: base64\r\n\r\n"
               + base64.b64encode(PNG) + b"\r\n--B--\r\n")
        a = mime_parse.parse_message(raw)["attachments"][0]
        self.assertEqual((a["part_num"], a["filename"]), ("2", "part-2.png"))

    def test_html_only_message_gets_searchable_text(self):
        raw = b"From: a@example.com\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<html><body><p>Invoice <b>4711</b></p></body></html>\r\n"
        p = mime_parse.parse_message(raw)
        self.assertIsNone(p["body_text"])
        self.assertIn("4711", mime_parse.searchable_text(p))
        self.assertNotIn("<b>", mime_parse.searchable_text(p))

    def test_safe_filename(self):
        self.assertNotIn("/", mime_parse.safe_filename("../../etc/passwd"))
        self.assertNotIn("\\", mime_parse.safe_filename("..\\..\\win.ini"))
        self.assertEqual(mime_parse.safe_filename(""), "file")
        self.assertEqual(mime_parse.safe_filename("отчёт 1.pdf"), "отчёт 1.pdf")
        self.assertLessEqual(len(mime_parse.safe_filename("x" * 500)), 150)


class QueryTests(unittest.TestCase):
    def test_match_query(self):
        self.assertEqual(search.match_query("inv 4711"), '"inv"* "4711"*')
        self.assertEqual(search.match_query("Счёт-фактура"), '"Счёт"* "фактура"*')
        self.assertEqual(search.match_query('a" OR "b'), '"a"* "OR"* "b"*')       # operators are plain words
        self.assertIsNone(search.match_query("!!! ---"))
        self.assertIsNone(search.match_query(""))


if __name__ == "__main__":
    unittest.main()
