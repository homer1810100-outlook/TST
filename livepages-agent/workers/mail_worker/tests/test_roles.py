import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import imap_sync  # noqa: E402
import pop3_account  # noqa: E402
from api import Api  # noqa: E402
from imap_sync import client_role, has_attachments_hint, parse_headers, role_from_flags  # noqa: E402
from mail_worker import handle_request  # noqa: E402


class FolderRoleTests(unittest.TestCase):
    def test_roles_come_from_special_use_attributes_not_names(self):
        # Names in any language: only the attributes matter (ADR-08 D14).
        self.assertEqual(role_from_flags([b"\\Sent"], "Отправленные"), "sent")
        self.assertEqual(role_from_flags([b"\\Sent"], "Gesendet"), "sent")
        self.assertEqual(role_from_flags([b"\\Drafts"], "Brouillons"), "drafts")
        self.assertEqual(role_from_flags([b"\\Trash"], "Корзина"), "trash")
        self.assertEqual(role_from_flags([b"\\Junk"], "Spam"), "junk")
        self.assertEqual(role_from_flags([b"\\Archive"], "Archive"), "archive")

    def test_folder_named_like_a_role_without_attribute_is_plain(self):
        self.assertIsNone(role_from_flags([], "Sent"))
        self.assertIsNone(role_from_flags([b"\\HasNoChildren"], "Trash"))
        self.assertIsNone(role_from_flags([], "Отправленные"))

    def test_inbox_is_recognised_by_its_standard_name(self):
        self.assertEqual(role_from_flags([], "INBOX"), "inbox")
        self.assertEqual(role_from_flags([], "Inbox"), "inbox")

    def test_virtual_gmail_folders_are_skipped(self):
        for attr in (b"\\All", b"\\Flagged", b"\\Important"):
            self.assertEqual(role_from_flags([attr], "[Gmail]/Whatever"), "skip")

    def test_unselectable_folders_are_ignored(self):
        self.assertEqual(role_from_flags([b"\\Noselect", b"\\HasChildren"], "[Gmail]"), "noselect")
        self.assertEqual(role_from_flags([b"\\NonExistent"], "x"), "noselect")

    def test_attribute_matching_is_case_insensitive_and_accepts_str(self):
        self.assertEqual(role_from_flags(["\\sent"], "x"), "sent")
        self.assertEqual(role_from_flags([b"\\SENT"], "x"), "sent")

    def test_junk_is_called_spam_for_the_client(self):
        self.assertEqual(client_role("junk"), "spam")
        self.assertEqual(client_role("inbox"), "inbox")

    def test_gmail_spam_attribute_is_the_junk_role(self):
        # RFC 6154 defines \Junk; Gmail answers \Spam and it must land in the same role or the folder
        # would stay "other" and never merge with the local junk folder (D1).
        self.assertEqual(role_from_flags([b"\\Spam"], "Spam"), "junk")
        self.assertEqual(role_from_flags(["\\spam"], "Spam"), "junk")


class HeaderParsingTests(unittest.TestCase):
    def test_parses_rfc2047_subject_and_addresses(self):
        raw = (
            b"From: =?UTF-8?B?0JjQstCw0L0=?= <ivan@example.com>\r\n"
            b"To: a@example.com, \"B, Bee\" <b@example.com>\r\n"
            b"Subject: =?UTF-8?Q?Caf=C3=A9?=\r\n"
            b"Message-ID: <m1@example.com>\r\n"
            b"Content-Type: multipart/mixed; boundary=x\r\n\r\n"
        )
        h = parse_headers(raw)
        self.assertEqual(h["subject"], "Caf\u00e9")
        self.assertEqual(h["from_email"], "ivan@example.com")
        self.assertEqual(h["from_name"], "\u0418\u0432\u0430\u043d")
        self.assertEqual([a["email"] for a in h["to"]], ["a@example.com", "b@example.com"])
        self.assertEqual(h["message_id"], "<m1@example.com>")
        self.assertEqual(h["content_type"], "multipart/mixed")

    def test_missing_headers_do_not_break_parsing(self):
        h = parse_headers(b"")
        self.assertEqual(h["subject"], "")
        self.assertEqual(h["from_email"], "")
        self.assertIsNone(h["message_id"])

    def test_auto_reply_detection(self):
        self.assertEqual(parse_headers(b"Auto-Submitted: auto-replied\r\n\r\n")["is_auto"], 1)
        self.assertEqual(parse_headers(b"Auto-Submitted: no\r\n\r\n")["is_auto"], 0)
        self.assertEqual(parse_headers(b"Precedence: bulk\r\n\r\n")["is_auto"], 1)

    def test_attachment_hint(self):
        self.assertEqual(has_attachments_hint("multipart/mixed"), 1)
        self.assertEqual(has_attachments_hint("application/pdf"), 1)
        self.assertEqual(has_attachments_hint("multipart/alternative"), 0)
        self.assertEqual(has_attachments_hint("text/plain"), 0)
        self.assertEqual(has_attachments_hint(None), 0)


class _ListClient:
    """Only list_folders() is needed: sync_folder_list never touches the server beyond the folder list."""

    def __init__(self, folders):
        self._folders = folders

    def list_folders(self):
        return self._folders


class FolderListMergeTests(unittest.TestCase):
    """POP3 -> IMAP: server folders are matched by role, local-only folders survive (ADR-08 section 4)."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.api = Api(lambda *a: None)
        params = {"email": "a@example.com", "display_name": "A", "protocol": "pop3",
                  "imap_host": "mail.example.com", "imap_port": 995, "imap_encryption": "ssl",
                  "smtp_host": "smtp.example.com", "smtp_port": 465, "smtp_encryption": "ssl",
                  "username": "a", "initial_import": "new_only"}
        self.assertTrue(handle_request(self.api, {"id": "1", "type": "init",
                                                  "params": {"data_dir": self.tmp.name}})["success"])
        self.account_id = handle_request(self.api, {"id": "1", "type": "save_account",
                                                    "params": params})["account_id"]
        self.account = self.api.db.one("SELECT * FROM accounts WHERE id=?", (self.account_id,))

    def tearDown(self):
        self.api.db.close_thread_connection()
        self.tmp.cleanup()

    def add_folder(self, name, role):
        self.api.db.run("INSERT INTO folders (account_id, name, display_name, role, sort) VALUES (?,?,?,?,?)",
                        (self.account_id, name, name, role, imap_sync.ROLE_SORT.get(role, 99)))

    def folder(self, name):
        return self.api.db.one("SELECT * FROM folders WHERE account_id=? AND name=?", (self.account_id, name))

    def test_server_folders_match_by_role_and_local_only_folders_survive(self):
        # What POP3 left locally: INBOX plus the local system folders, in plain spelling.
        for name, role in (("INBOX", "inbox"), ("Sent", "sent"), ("Drafts", "drafts"), ("Archive", "archive")):
            self.add_folder(name, role)
        sent_id = self.folder("Sent")["id"]
        self.api.db.run("INSERT INTO messages (account_id, folder_id, uid, message_id, date_ts, state)"
                        " VALUES (?,?,NULL,'<m1@x>',1,'accepted')", (self.account_id, sent_id))

        # The same mailbox answering as IMAP: translated names, special-use attributes carry the role.
        client = _ListClient([
            ([b"\\HasNoChildren"], b"/", "INBOX"),
            ([b"\\Sent"], b"/", "Sent Items"),
            ([b"\\HasNoChildren"], b"/", "Projects"),        # plain folder: role "other"
        ])
        folders = imap_sync.sync_folder_list(self.api.db, client, self.account)
        names = {f["name"] for f in folders}

        # The server Sent was merged into the local Sent: same row (and message), server spelling.
        self.assertEqual(self.folder("Sent Items")["id"], sent_id)
        self.assertIsNone(self.folder("Sent"))
        self.assertEqual(self.api.db.one("SELECT COUNT(*) n FROM messages WHERE folder_id=?", (sent_id,))["n"], 1)
        self.assertIn("Projects", names)                      # a brand new server folder is created
        self.assertIn("Archive", names)                       # no server counterpart: kept local
        self.assertIn("Drafts", names)
        self.assertEqual(len(names), 5)                       # no duplicate appeared next to a merged folder

    def test_pop3_system_folders_are_keyed_by_role_not_name(self):
        # The mailbox arrived over IMAP with translated names, then the protocol was switched to POP3 (D1).
        for name, role in (("INBOX", "inbox"), ("Отправленные", "sent"), ("Черновики", "drafts")):
            self.add_folder(name, role)
        sent_id = self.folder("Отправленные")["id"]
        self.api.db.run("INSERT INTO messages (account_id, folder_id, uid, message_id, date_ts, state)"
                        " VALUES (?,?,NULL,'<m1@x>',1,'accepted')", (self.account_id, sent_id))

        inbox = pop3_account.ensure_system_folders(self.api.db, self.account)
        folders = {f["name"]: f for f in self.api.db.query(
            "SELECT * FROM folders WHERE account_id=?", (self.account_id,))}

        # No English duplicate was created next to the server folder: the role is the key (ADR-08 section 2).
        self.assertNotIn("Sent", folders)
        self.assertNotIn("Drafts", folders)
        self.assertEqual(folders["Отправленные"]["role"], "sent")
        self.assertEqual(self.api.db.one("SELECT COUNT(*) n FROM messages WHERE folder_id=?",
                                         (sent_id,))["n"], 1)
        # A role the mailbox did not have yet is created with the plain English name.
        self.assertEqual(folders["Trash"]["role"], "trash")
        self.assertEqual(folders["Junk"]["role"], "junk")
        self.assertNotIn("Archive", folders)                # archive is optional: no empty folder is created
        self.assertEqual(inbox["role"], "inbox")

    def test_round_trip_through_pop3_leaves_one_folder_per_role(self):
        for name, role in (("INBOX", "inbox"), ("Gesendet", "sent"), ("Entwürfe", "drafts"),
                           ("Papierkorb", "trash")):
            self.add_folder(name, role)
        sent_id = self.folder("Gesendet")["id"]

        pop3_account.ensure_system_folders(self.api.db, self.account)      # -> POP3

        client = _ListClient([                                             # -> back to IMAP
            ([b"\\HasNoChildren"], b"/", "INBOX"),
            ([b"\\Sent"], b"/", "Gesendet"),
            ([b"\\Drafts"], b"/", "Entwürfe"),
            ([b"\\Trash"], b"/", "Papierkorb"),
            ([b"\\Spam"], b"/", "Spamverdacht"),                           # Gmail spelling of \Junk
        ])
        folders = imap_sync.sync_folder_list(self.api.db, client, self.account)

        self.assertEqual(sorted(f["role"] for f in folders),
                         ["drafts", "inbox", "junk", "sent", "trash"])
        self.assertEqual(len(folders), 5)
        self.assertEqual(self.folder("Gesendet")["id"], sent_id)           # same row, mail preserved
        self.assertEqual(self.folder("Spamverdacht")["role"], "junk")      # merged onto the local Junk
        self.assertIsNone(self.folder("Junk"))

    def test_accumulated_duplicates_are_folded_into_one_row(self):
        # A mailbox that already carries two rows of one role (the D1 defect) heals on the next pass.
        self.add_folder("Sent", "sent")
        self.add_folder("Sent Items", "sent")
        keep_id = self.folder("Sent")["id"]
        drop_id = self.folder("Sent Items")["id"]
        for folder_id in (keep_id, drop_id):
            self.api.db.run("INSERT INTO messages (account_id, folder_id, uid, message_id, date_ts, state)"
                            " VALUES (?,?,NULL,?,1,'accepted')",
                            (self.account_id, folder_id, f"<{folder_id}@x>"))

        pop3_account.ensure_system_folders(self.api.db, self.account)

        self.assertIsNone(self.folder("Sent Items"))
        self.assertEqual(self.api.db.one("SELECT COUNT(*) n FROM folders WHERE account_id=? AND role='sent'",
                                         (self.account_id,))["n"], 1)
        self.assertEqual(self.api.db.one("SELECT COUNT(*) n FROM messages WHERE folder_id=?",
                                         (keep_id,))["n"], 2)              # the dropped folder's mail was kept


if __name__ == "__main__":
    unittest.main()
