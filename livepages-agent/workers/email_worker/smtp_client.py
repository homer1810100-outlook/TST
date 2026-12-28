"""SMTP/MIME support for the LivePages email worker.

Only this module handles SMTP credentials and network connections. Never log
the command payload: it contains the mailbox password and message contents.
"""

from __future__ import annotations

import html.parser
import mimetypes
import smtplib
import ssl
from email.headerregistry import Address
from email.message import EmailMessage
from email.policy import SMTP
from email.utils import formatdate, make_msgid
from pathlib import Path
from typing import Any, Callable


class PartialDeliveryError(RuntimeError):
    """SMTP accepted part of a message's recipients and rejected the rest."""

    def __init__(self, message_id: str, refused: dict[str, Any]) -> None:
        self.message_id = message_id
        self.refused_recipients = sorted(refused)
        super().__init__(
            "SMTP rejected some recipients; delivery to the others may have "
            "already completed: " + ", ".join(self.refused_recipients)
        )


class _PlainTextExtractor(html.parser.HTMLParser):
    _BLOCK_TAGS = {
        "address", "article", "blockquote", "div", "footer", "h1", "h2", "h3",
        "h4", "h5", "h6", "header", "li", "ol", "p", "pre", "section", "ul",
    }

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag == "br" or tag in self._BLOCK_TAGS:
            self.parts.append("\n")

    def handle_endtag(self, tag: str) -> None:
        if tag in self._BLOCK_TAGS:
            self.parts.append("\n")

    def handle_data(self, data: str) -> None:
        self.parts.append(data)


def html_to_text(source: str) -> str:
    parser = _PlainTextExtractor()
    parser.feed(source)
    parser.close()
    lines = (" ".join(line.split()) for line in "".join(parser.parts).splitlines())
    return "\n".join(line for line in lines if line)


def _header_text(value: Any, field: str, *, required: bool = False) -> str:
    if value is None:
        value = ""
    if not isinstance(value, str):
        raise ValueError(f"{field} must be a string")
    value = value.strip()
    if "\r" in value or "\n" in value:
        raise ValueError(f"{field} must not contain line breaks")
    if required and not value:
        raise ValueError(f"{field} is required")
    return value


def _address(value: Any, field: str) -> Address:
    if isinstance(value, str):
        email = value.strip()
        name = ""
    elif isinstance(value, dict):
        email = _header_text(value.get("email"), f"{field}.email", required=True)
        name = _header_text(value.get("name"), f"{field}.name")
    else:
        raise ValueError(f"{field} must be an email string or object")

    if not email or "\r" in email or "\n" in email:
        raise ValueError(f"{field}.email is invalid")
    try:
        return Address(display_name=name, addr_spec=email)
    except ValueError as exc:
        raise ValueError(f"{field}.email is invalid") from exc


def _address_list(value: Any, field: str) -> list[Address]:
    if value is None:
        return []
    if not isinstance(value, list):
        raise ValueError(f"{field} must be a list")
    return [_address(item, f"{field}[{index}]") for index, item in enumerate(value)]


def _add_header_addresses(
    message: EmailMessage,
    field: str,
    addresses: list[Address],
) -> None:
    if addresses:
        message[field] = ", ".join(str(address) for address in addresses)


def _mime_type(attachment: dict[str, Any], path: Path) -> tuple[str, str]:
    supplied = attachment.get("mime")
    guessed = mimetypes.guess_type(path.name)[0] if not supplied else str(supplied)
    value = (guessed or "application/octet-stream").split(";", 1)[0].strip().lower()
    parts = value.split("/", 1)
    if len(parts) != 2 or not all(parts):
        return "application", "octet-stream"
    return parts[0], parts[1]


def build_message(params: dict[str, Any]) -> tuple[EmailMessage, list[str]]:
    sender_email = _header_text(params.get("from_email"), "from_email", required=True)
    sender_name = _header_text(params.get("from_name"), "from_name")
    sender = _address(
        {"email": sender_email, "name": sender_name or sender_email},
        "from",
    )
    to = _address_list(params.get("to"), "to")
    cc = _address_list(params.get("cc"), "cc")
    bcc = _address_list(params.get("bcc"), "bcc")
    if not to:
        raise ValueError("At least one recipient is required")

    subject = _header_text(params.get("subject"), "subject", required=True)
    body_html = params.get("body_html", "")
    if not isinstance(body_html, str):
        raise ValueError("body_html must be a string")

    message = EmailMessage(policy=SMTP)
    message["From"] = sender
    _add_header_addresses(message, "To", to)
    _add_header_addresses(message, "Cc", cc)
    message["Subject"] = subject
    message["Date"] = formatdate(localtime=True)
    message_id = make_msgid()
    message["Message-ID"] = message_id

    reply_to_message_id = _header_text(
        params.get("reply_to_message_id"),
        "reply_to_message_id",
    )
    if reply_to_message_id:
        message["In-Reply-To"] = reply_to_message_id
        message["References"] = reply_to_message_id

    message.set_content(html_to_text(body_html), charset="utf-8")
    message.add_alternative(body_html, subtype="html", charset="utf-8")

    attachments = params.get("attachments") or []
    if not isinstance(attachments, list):
        raise ValueError("attachments must be a list")

    for index, attachment in enumerate(attachments):
        if not isinstance(attachment, dict):
            raise ValueError(f"attachments[{index}] must be an object")
        local_path = _header_text(
            attachment.get("local_path"),
            f"attachments[{index}].local_path",
            required=True,
        )
        path = Path(local_path)
        if not path.is_file():
            raise ValueError(f"Attachment file not found: {path}")
        filename = _header_text(
            attachment.get("filename"),
            f"attachments[{index}].filename",
        )
        filename = filename.replace("\\", "/").rsplit("/", 1)[-1] or path.name
        maintype, subtype = _mime_type(attachment, path)
        message.add_attachment(
            path.read_bytes(),
            maintype=maintype,
            subtype=subtype,
            filename=filename,
        )

    envelope = [address.addr_spec for address in [*to, *cc, *bcc]]
    return message, envelope


def _smtp_settings(params: dict[str, Any]) -> tuple[str, int, str, str, str, float]:
    host = _header_text(params.get("smtp_host"), "smtp_host", required=True)
    username = _header_text(params.get("username"), "username", required=True)
    password = params.get("password")
    if not isinstance(password, str) or not password:
        raise ValueError("password is required")

    try:
        port = int(params.get("smtp_port"))
    except (TypeError, ValueError) as exc:
        raise ValueError("smtp_port must be an integer") from exc
    if not 1 <= port <= 65535:
        raise ValueError("smtp_port must be between 1 and 65535")

    encryption = str(
        params.get("smtp_enc", params.get("smtp_encryption", "ssl"))
    ).strip().lower()
    if encryption not in {"ssl", "tls", "none"}:
        raise ValueError("smtp_enc must be ssl, tls, or none")

    try:
        timeout = float(params.get("timeout_seconds", 30))
    except (TypeError, ValueError) as exc:
        raise ValueError("timeout_seconds must be a number") from exc
    if not 1 <= timeout <= 120:
        raise ValueError("timeout_seconds must be between 1 and 120")

    return host, port, encryption, username, password, timeout


def send_email(
    params: dict[str, Any],
    *,
    smtp_factory: Callable[..., smtplib.SMTP] | None = None,
    smtp_ssl_factory: Callable[..., smtplib.SMTP_SSL] | None = None,
    raw_sink: list[bytes] | None = None,
) -> str:
    """Sends the message and returns its Message-ID. With `raw_sink` the sent message (RFC 822 bytes, without Bcc)
    is appended to it once the server has accepted it, so the caller can store a copy in the Sent folder."""
    host, port, encryption, username, password, timeout = _smtp_settings(params)
    message, recipients = build_message(params)
    message_id = str(message["Message-ID"])
    sender = _address(
        {
            "email": params.get("from_email"),
            "name": params.get("from_name") or params.get("from_email"),
        },
        "from",
    ).addr_spec
    context = ssl.create_default_context()

    client: smtplib.SMTP | None = None
    try:
        if encryption == "ssl":
            factory = smtp_ssl_factory or smtplib.SMTP_SSL
            client = factory(host, port, timeout=timeout, context=context)
        else:
            factory = smtp_factory or smtplib.SMTP
            client = factory(host, port, timeout=timeout)
            client.ehlo()
            if encryption == "tls":
                client.starttls(context=context)
                client.ehlo()

        client.login(username, password)
        refused = client.send_message(
            message,
            from_addr=sender,
            to_addrs=recipients,
        )
        if refused:
            raise PartialDeliveryError(message_id, refused)
        if raw_sink is not None:
            raw_sink.append(message.as_bytes())
        return message_id
    finally:
        if client is not None:
            try:
                client.quit()
            except Exception:
                client.close()
