"""Full RFC 822 messages on disk: {data_dir}/mail/{account_id}/raw/{pk // 1000}/{pk}.eml

A message that was "accepted" owns such a file. It is the source for the body and for attachments (P1d) and it is the
copy that makes "Accept and delete" safe: the server copy is only removed after this file is written and verified.
"""

from __future__ import annotations

import email
import os


class Incomplete(Exception):
    """The downloaded message does not look complete or does not match the expected one."""


class MessageGone(Exception):
    """The message no longer exists on the server."""


def rel_path(account_id: int, message_pk: int) -> str:
    return f"mail/{account_id}/raw/{message_pk // 1000}/{message_pk}.eml"


def absolute(data_dir: str, rel: str) -> str:
    return os.path.join(data_dir, *rel.split("/"))


def store_raw(data_dir: str, account_id: int, message_pk: int, raw: bytes) -> str:
    rel = rel_path(account_id, message_pk)
    path = absolute(data_dir, rel)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".part"
    with open(tmp, "wb") as fh:
        fh.write(raw)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp, path)
    return rel


def verify_raw(data_dir: str, rel: str, raw: bytes, expected_size: int = 0, message_id: str | None = None) -> None:
    """Raise Incomplete unless the stored file is exactly what was downloaded and plausibly the right message."""
    path = absolute(data_dir, rel)
    if not raw:
        raise Incomplete("empty message")
    if not os.path.isfile(path) or os.path.getsize(path) != len(raw):
        raise Incomplete("file was not written completely")
    with open(path, "rb") as fh:
        if fh.read() != raw:
            raise Incomplete("file content differs from the download")
    # Servers report sizes with different line-ending conventions; only a clearly short message is incomplete.
    if expected_size and len(raw) < expected_size * 0.9 - 128:
        raise Incomplete(f"received {len(raw)} bytes, the server announced {expected_size}")
    parsed = email.message_from_bytes(raw)
    got = " ".join(str(parsed.get("message-id", "")).split())
    if message_id and got and got != message_id:
        raise Incomplete("Message-ID does not match the expected message")


def remove_raw(data_dir: str, rel: str | None) -> None:
    if not rel:
        return
    try:
        os.remove(absolute(data_dir, rel))
    except OSError:
        pass
