from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock

from smtp_client import PartialDeliveryError, build_message, send_email


def sample_params() -> dict:
    return {
        "smtp_host": "smtp.example.test",
        "smtp_port": 587,
        "smtp_enc": "tls",
        "username": "sender@example.test",
        "password": "not-a-real-password",
        "from_email": "sender@example.test",
        "from_name": "Sender",
        "to": [{"email": "to@example.test", "name": "Recipient"}],
        "cc": [{"email": "copy@example.test", "name": ""}],
        "subject": "Email subject",
        "body_html": "<p>First line</p><p>Second &amp; line</p>",
        "reply_to_message_id": "<previous@example.test>",
    }


class FakeSMTP:
    def __init__(self, refused: dict | None = None) -> None:
        self.calls: list[str] = []
        self.refused = refused or {}
        self.sent_message = None
        self.recipients = None

    def ehlo(self) -> None:
        self.calls.append("ehlo")

    def starttls(self, *, context) -> None:
        self.calls.append("starttls")
        self.tls_context = context

    def login(self, username: str, password: str) -> None:
        self.calls.append("login")
        self.login_data = (username, password)

    def send_message(self, message, *, from_addr: str, to_addrs: list[str]) -> dict:
        self.calls.append("send_message")
        self.sent_message = message
        self.recipients = to_addrs
        return self.refused

    def quit(self) -> None:
        self.calls.append("quit")

    def close(self) -> None:
        self.calls.append("close")


class SmtpClientTests(unittest.TestCase):
    def test_builds_utf8_html_message_with_attachment_and_private_bcc(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            attachment_path = Path(temp_dir) / "report.txt"
            attachment_path.write_text("attachment text", encoding="utf-8")
            params = sample_params()
            params["bcc"] = [{"email": "hidden@example.test", "name": "Hidden"}]
            params["attachments"] = [
                {
                    "local_path": str(attachment_path),
                    "filename": "report.txt",
                    "mime": "text/plain",
                }
            ]

            message, envelope = build_message(params)

        self.assertEqual(message["Subject"], "Email subject")
        self.assertEqual(message["In-Reply-To"], "<previous@example.test>")
        self.assertNotIn("Bcc", message)
        self.assertEqual(
            envelope,
            ["to@example.test", "copy@example.test", "hidden@example.test"],
        )
        self.assertIn("First line", message.get_body(preferencelist=("plain",)).get_content())
        self.assertEqual(len(list(message.iter_attachments())), 1)
        self.assertEqual(
            list(message.iter_attachments())[0].get_filename(),
            "report.txt",
        )

    def test_uses_starttls_and_returns_message_id(self) -> None:
        fake = FakeSMTP()
        factory = Mock(return_value=fake)

        message_id = send_email(sample_params(), smtp_factory=factory)

        self.assertTrue(message_id.startswith("<"))
        self.assertTrue(message_id.endswith(">"))
        self.assertEqual(
            fake.calls,
            ["ehlo", "starttls", "ehlo", "login", "send_message", "quit"],
        )
        self.assertEqual(fake.login_data, ("sender@example.test", "not-a-real-password"))

    def test_uses_implicit_tls_for_ssl_mode(self) -> None:
        fake = FakeSMTP()
        factory = Mock(return_value=fake)
        params = sample_params()
        params["smtp_enc"] = "ssl"

        send_email(params, smtp_ssl_factory=factory)

        factory.assert_called_once()
        self.assertIn("context", factory.call_args.kwargs)
        self.assertEqual(fake.calls, ["login", "send_message", "quit"])

    def test_plain_smtp_does_not_attempt_starttls(self) -> None:
        fake = FakeSMTP()
        factory = Mock(return_value=fake)
        params = sample_params()
        params["smtp_enc"] = "none"

        send_email(params, smtp_factory=factory)

        self.assertEqual(fake.calls, ["ehlo", "login", "send_message", "quit"])

    def test_reports_partial_delivery_without_retrying_silently(self) -> None:
        fake = FakeSMTP({"rejected@example.test": (550, b"mailbox unavailable")})
        params = sample_params()

        with self.assertRaises(PartialDeliveryError) as raised:
            send_email(params, smtp_factory=lambda *args, **kwargs: fake)

        self.assertEqual(raised.exception.refused_recipients, ["rejected@example.test"])
        self.assertIn("may have already completed", str(raised.exception))

    def test_rejects_header_injection_and_missing_recipients(self) -> None:
        params = sample_params()
        params["subject"] = "hello\r\nBcc: victim@example.test"
        with self.assertRaisesRegex(ValueError, "line breaks"):
            build_message(params)

        params = sample_params()
        params["to"] = []
        with self.assertRaisesRegex(ValueError, "recipient"):
            build_message(params)


if __name__ == "__main__":
    unittest.main()
