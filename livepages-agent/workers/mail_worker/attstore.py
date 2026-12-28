"""Attachment files on disk: {data_dir}/mail/{account_id}/att/{message_pk}/{part}_{name}

A file is written on demand when an attachment is opened, or ahead of time when the matched rule auto-saves
attachments (ADR-08 mail model section 3). The row in ``attachments.local_path`` records the file.
"""

from __future__ import annotations

import os

import mime_parse


def att_dir(data_dir: str, account_id: int, message_pk: int) -> str:
    return os.path.join(data_dir, "mail", str(account_id), "att", str(message_pk))


def target_path(data_dir: str, account_id: int, message_pk: int, part_num: str, filename: str) -> str:
    return os.path.join(att_dir(data_dir, account_id, message_pk),
                        f"{part_num}_{mime_parse.safe_filename(filename or '')}")


def materialize(data_dir: str, account_id: int, message_pk: int, part_num: str, filename: str,
                data: bytes) -> str:
    path = target_path(data_dir, account_id, message_pk, part_num, filename)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".part"
    with open(tmp, "wb") as fh:
        fh.write(data)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp, path)
    return path


def store_rows(db, message_pk: int, parsed: dict) -> None:
    """Upsert one row per parsed attachment part and refresh the message's has_attachments flag."""
    keep = [a["part_num"] for a in parsed["attachments"]]
    with db.tx() as c:
        for a in parsed["attachments"]:
            found = c.execute("SELECT id FROM attachments WHERE message_pk=? AND part_num=?",
                              (message_pk, a["part_num"])).fetchone()
            if found:
                c.execute("UPDATE attachments SET filename=?, mime=?, size=?, content_id=?, is_inline=? WHERE id=?",
                          (a["filename"], a["mime"], a["size"], a["content_id"], a["is_inline"], found["id"]))
            else:
                c.execute("INSERT INTO attachments (message_pk, part_num, filename, mime, size, content_id,"
                          " is_inline) VALUES (?,?,?,?,?,?,?)",
                          (message_pk, a["part_num"], a["filename"], a["mime"], a["size"], a["content_id"],
                           a["is_inline"]))
        marks = ",".join("?" for _ in keep)
        c.execute(f"DELETE FROM attachments WHERE message_pk=?" + (f" AND part_num NOT IN ({marks})" if keep else ""),
                  [message_pk, *keep])
        c.execute("UPDATE messages SET has_attachments=?, att_count=? WHERE id=?",
                  (parsed["has_attachments"], len(parsed["attachments"]), message_pk))
