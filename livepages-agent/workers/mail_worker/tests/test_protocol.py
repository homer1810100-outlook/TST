import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)

from api import Api, normalize_host  # noqa: E402
from db import SCHEMA_VERSION  # noqa: E402
from mail_worker import handle_request  # noqa: E402

ACCOUNT = {
    "email": "User@Example.com", "display_name": "User", "protocol": "imap", "imap_host": "imap.example.com",
    "imap_port": 993, "imap_encryption": "ssl", "smtp_host": "smtp.example.com", "smtp_port": 465,
    "smtp_encryption": "ssl", "username": "user@example.com", "initial_import": "new_only",
}


def req(api, rtype, params=None, rid="1"):
    return handle_request(api, {"id": rid, "type": rtype, "params": params or {}})


class _FakeRunner:
    """Stand-in for a running observer, so a protocol switch can be checked without a network."""

    def __init__(self, password):
        self.password = password
        self.stopped = False
        self.started = False

    def stop(self):
        self.stopped = True

    def start(self):
        self.started = True


class ProtocolTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.events = []
        self.api = Api(lambda name, data: self.events.append((name, data)))
        self.assertTrue(req(self.api, "init", {"data_dir": self.tmp.name})["success"])

    def tearDown(self):
        self.api.db.close_thread_connection()
        self.tmp.cleanup()

    def test_envelope_validation(self):
        self.assertEqual(handle_request(self.api, [])["code"], "invalid_params")
        self.assertEqual(handle_request(self.api, {"type": "ping"})["code"], "invalid_params")
        self.assertEqual(handle_request(self.api, {"id": "", "type": "ping"})["code"], "invalid_params")
        self.assertEqual(handle_request(self.api, {"id": True, "type": "ping"})["code"], "invalid_params")
        self.assertEqual(handle_request(self.api, {"id": "1", "type": 5})["code"], "invalid_params")

    def test_unknown_method_and_every_error_has_a_code(self):
        r = req(self.api, "no_such_method")
        self.assertFalse(r["success"])
        self.assertEqual(r["code"], "invalid_params")
        self.assertEqual(req(self.api, "__class__")["code"], "invalid_params")

    def test_ping_and_init_report_protocol_version(self):
        self.assertTrue(req(self.api, "ping")["success"])
        fresh = Api(lambda *a: None)
        r = req(fresh, "init", {"data_dir": self.tmp.name})
        self.assertEqual(r["protocol"], 3)

    def test_methods_before_init_fail_cleanly(self):
        fresh = Api(lambda *a: None)
        r = req(fresh, "get_accounts")
        self.assertFalse(r["success"])
        self.assertEqual(r["code"], "internal")

    def test_account_create_requires_explicit_initial_import(self):
        params = dict(ACCOUNT)
        del params["initial_import"]
        r = req(self.api, "save_account", params)
        self.assertEqual(r["code"], "invalid_params")
        self.assertIn("initial_import", r["error"])

    def test_password_is_never_accepted_by_the_worker(self):
        r = req(self.api, "save_account", {**ACCOUNT, "password": "secret"})
        self.assertEqual(r["code"], "invalid_params")
        self.assertNotIn("secret", json.dumps(r))

    def test_create_list_and_no_password_in_output(self):
        r = req(self.api, "save_account", ACCOUNT)
        self.assertTrue(r["success"])
        accounts = req(self.api, "get_accounts")["accounts"]
        self.assertEqual(len(accounts), 1)
        self.assertEqual(accounts[0]["email"], "user@example.com")
        self.assertNotIn("password", json.dumps(accounts).lower())

    def test_duplicate_email_is_a_conflict(self):
        self.assertTrue(req(self.api, "save_account", ACCOUNT)["success"])
        r = req(self.api, "save_account", ACCOUNT)
        self.assertEqual(r["code"], "conflict")

    def test_changing_server_wipes_local_mail(self):
        account_id = req(self.api, "save_account", ACCOUNT)["account_id"]
        db = self.api.db
        db.run("INSERT INTO folders (account_id, name, role) VALUES (?, 'INBOX', 'inbox')", (account_id,))
        folder_id = db.one("SELECT id FROM folders WHERE account_id=?", (account_id,))["id"]
        db.run("INSERT INTO messages (account_id, folder_id, uid, date_ts, state) VALUES (?,?,1,1,'accepted')",
               (account_id, folder_id))

        same = req(self.api, "save_account", {**ACCOUNT, "id": account_id, "display_name": "Renamed"})
        self.assertFalse(same["reset"])
        self.assertEqual(db.one("SELECT COUNT(*) n FROM messages")["n"], 1)

        moved = req(self.api, "save_account", {**ACCOUNT, "id": account_id, "imap_host": "imap.other.com"})
        self.assertTrue(moved["reset"])
        self.assertEqual(db.one("SELECT COUNT(*) n FROM messages")["n"], 0)
        self.assertEqual(db.one("SELECT COUNT(*) n FROM folders")["n"], 0)

    def test_changing_protocol_keeps_local_mail(self):
        account_id = req(self.api, "save_account", ACCOUNT)["account_id"]
        db = self.api.db
        db.run("INSERT INTO folders (account_id, name, role, uidvalidity, last_uid, initial_done)"
               " VALUES (?, 'INBOX', 'inbox', 5, 42, 1)", (account_id,))
        folder_id = db.one("SELECT id FROM folders WHERE account_id=?", (account_id,))["id"]
        db.run("INSERT INTO messages (account_id, folder_id, uid, date_ts, state) VALUES (?,?,1,1,'accepted')",
               (account_id, folder_id))
        db.run("INSERT INTO pending_ops (account_id, folder_id, uid, kind, payload, created_at)"
               " VALUES (?,?,1,'seen','{}',1)", (account_id, folder_id))
        db.run("INSERT INTO pop3_seen (account_id, uidl) VALUES (?, 'stale-uidl')", (account_id,))

        # Only the protocol and its default port change: it is the same mailbox (ADR-08 section 4).
        switched = req(self.api, "save_account", {**ACCOUNT, "id": account_id, "protocol": "pop3",
                                                  "imap_port": 995})

        self.assertFalse(switched["reset"])                     # no wipe, so no "Local mail will be removed" prompt
        self.assertEqual(db.one("SELECT COUNT(*) n FROM messages")["n"], 1)
        self.assertEqual(db.one("SELECT COUNT(*) n FROM folders")["n"], 1)
        folder = db.one("SELECT * FROM folders WHERE id=?", (folder_id,))
        self.assertIsNone(folder["uidvalidity"])                # the stale per-protocol state is dropped
        self.assertEqual((folder["last_uid"], folder["initial_done"]), (0, 0))
        self.assertEqual(db.one("SELECT state FROM accounts WHERE id=?", (account_id,))["state"], "disabled")
        self.assertEqual(db.one("SELECT COUNT(*) n FROM pending_ops WHERE kind='seen'")["n"], 0)
        # D2: the import bookkeeping is forgotten too, so the whole mailbox is re-imported under the new
        # protocol instead of being silently swallowed on its first POP3 pass (which used to mark every UIDL seen).
        self.assertEqual(db.one("SELECT COUNT(*) n FROM pop3_seen")["n"], 0)
        self.assertEqual(db.one("SELECT initial_import FROM accounts WHERE id=?", (account_id,))["initial_import"], "all")

    def test_mailbox_reimport_forgets_the_import_bookkeeping(self):
        account_id = req(self.api, "save_account", {**ACCOUNT, "protocol": "pop3",
                                                   "initial_import": "new_only"})["account_id"]
        db = self.api.db
        db.run("INSERT INTO folders (account_id, name, role, uidvalidity, last_uid, initial_done)"
               " VALUES (?, 'INBOX', 'inbox', 1, 7, 1)", (account_id,))
        db.run("INSERT INTO pop3_seen (account_id, uidl) VALUES (?, 'uidl-1'), (?, 'uidl-2')",
               (account_id, account_id))

        self.assertTrue(req(self.api, "mailbox_reimport", {"account_id": account_id})["success"])

        folder = db.one("SELECT * FROM folders WHERE account_id=?", (account_id,))
        self.assertIsNone(folder["uidvalidity"])                # the mailbox is offered to the dispatcher anew
        self.assertEqual((folder["last_uid"], folder["initial_done"]), (0, 0))
        self.assertEqual(db.one("SELECT COUNT(*) n FROM pop3_seen")["n"], 0)
        self.assertEqual(db.one("SELECT initial_import FROM accounts WHERE id=?", (account_id,))["initial_import"],
                         "all")                                 # so a 'new_only' box cannot swallow the mailbox
        self.assertEqual(db.one("SELECT state FROM accounts WHERE id=?", (account_id,))["state"], "disabled")

    def test_mailbox_reimport_rejects_an_unknown_account(self):
        self.assertEqual(req(self.api, "mailbox_reimport", {"account_id": 999})["code"], "not_found")

    def test_protocol_switch_with_provider_host_spelling_keeps_local_mail(self):
        # Gmail-style hosts: imap.gmail.com <-> pop.gmail.com is the same mailbox, so switching the protocol is
        # seamless even though the host field itself is rewritten (ADR-08 section 4).
        host = {**ACCOUNT, "imap_host": "imap.gmail.com", "username": "user@gmail.com"}
        account_id = req(self.api, "save_account", host)["account_id"]
        db = self.api.db
        db.run("INSERT INTO folders (account_id, name, role) VALUES (?, 'INBOX', 'inbox')", (account_id,))
        folder_id = db.one("SELECT id FROM folders WHERE account_id=?", (account_id,))["id"]
        db.run("INSERT INTO messages (account_id, folder_id, uid, date_ts, state) VALUES (?,?,1,1,'accepted')",
               (account_id, folder_id))

        switched = req(self.api, "save_account", {**host, "id": account_id, "protocol": "pop3",
                                                  "imap_host": "pop.gmail.com", "imap_port": 995})

        self.assertFalse(switched["reset"])                     # the protocol spelling of the host is not identity
        self.assertEqual(db.one("SELECT COUNT(*) n FROM messages")["n"], 1)
        self.assertEqual(db.one("SELECT imap_host FROM accounts WHERE id=?", (account_id,))["imap_host"],
                         "pop.gmail.com")

    def test_normalize_host_drops_only_the_protocol_label(self):
        self.assertEqual(normalize_host("imap.gmail.com"), "gmail.com")
        self.assertEqual(normalize_host("POP.Gmail.com"), "gmail.com")
        self.assertEqual(normalize_host("  mail.example.com "), "mail.example.com")

    def test_protocol_switch_restarts_an_open_mailbox(self):
        import api as api_module  # module attribute, so make_runner can be swapped for a stub

        account_id = req(self.api, "save_account", ACCOUNT)["account_id"]
        old = _FakeRunner("secret")
        self.api.runners[account_id] = old
        made = {}

        def factory(_api, account, password):
            made["protocol"], made["password"] = account["protocol"], password
            made["runner"] = _FakeRunner(password)
            return made["runner"]

        original = api_module.make_runner
        api_module.make_runner = factory
        try:
            switched = req(self.api, "save_account", {**ACCOUNT, "id": account_id, "protocol": "pop3",
                                                      "imap_port": 995})
        finally:
            api_module.make_runner = original

        self.assertFalse(switched["reset"])                            # no wipe
        self.assertTrue(old.stopped)                                   # the old observer is stopped
        self.assertIs(self.api.runners[account_id], made["runner"])    # ... and replaced
        self.assertEqual(made["protocol"], "pop3")                     # under the new protocol
        self.assertEqual(made["password"], "secret")                   # reusing the password it already held
        self.assertTrue(made["runner"].started)
        state = self.api.db.one("SELECT state FROM accounts WHERE id=?", (account_id,))["state"]
        self.assertEqual(state, "syncing")                             # the mailbox stays open, not disabled

    def test_initial_import_cannot_change_after_first_sync(self):
        account_id = req(self.api, "save_account", ACCOUNT)["account_id"]
        self.assertTrue(req(self.api, "account_set_policy", {"account_id": account_id, "initial_import": "all"})["success"])
        self.api.db.run("UPDATE accounts SET connected_at=5 WHERE id=?", (account_id,))
        r = req(self.api, "account_set_policy", {"account_id": account_id, "initial_import": "new_only"})
        self.assertEqual(r["code"], "conflict")

    def test_delete_account_cascades(self):
        account_id = req(self.api, "save_account", ACCOUNT)["account_id"]
        self.api.db.run("INSERT INTO folders (account_id, name, role) VALUES (?, 'INBOX', 'inbox')", (account_id,))
        self.assertTrue(req(self.api, "delete_account", {"account_id": account_id})["success"])
        self.assertEqual(self.api.db.one("SELECT COUNT(*) n FROM folders")["n"], 0)
        self.assertEqual(req(self.api, "delete_account", {"account_id": account_id})["code"], "not_found")

    def test_sync_now_requires_open_account(self):
        account_id = req(self.api, "save_account", ACCOUNT)["account_id"]
        self.assertEqual(req(self.api, "sync_now", {"account_id": account_id})["code"], "account_not_open")

    def test_pop3_accounts_can_be_created(self):
        r = req(self.api, "save_account", {**ACCOUNT, "protocol": "pop3", "email": "p@example.com", "imap_port": 995})
        self.assertTrue(r["success"])
        self.assertEqual(req(self.api, "get_accounts")["accounts"][0]["protocol"], "pop3")

    def test_accounts_table_is_migrated_to_the_current_schema(self):
        self.assertEqual(self.api.db.one("PRAGMA user_version")[0], SCHEMA_VERSION)
        columns = {row["name"] for row in self.api.db.query("PRAGMA table_info(accounts)")}
        self.assertIn("show_inline_images", columns)
        self.assertIn("poll_interval", columns)

    def test_show_inline_images_flag_roundtrips(self):
        # ADR-08 mail model section 6: per-mailbox opt-out. Off by default, so the privacy bar shows.
        account_id = req(self.api, "save_account", ACCOUNT)["account_id"]
        self.assertIs(req(self.api, "get_accounts")["accounts"][0]["show_inline_images"], False)

        req(self.api, "account_set_policy", {"account_id": account_id, "show_inline_images": 1})
        self.assertIs(req(self.api, "get_accounts")["accounts"][0]["show_inline_images"], True)
        self.assertIs(req(self.api, "get_folders")["accounts"][0]["show_inline_images"], True)
        self.assertEqual(self.api.db.one("SELECT show_inline_images v FROM accounts WHERE id=?",
                                         (account_id,))["v"], 1)

        req(self.api, "account_set_policy", {"account_id": account_id, "show_inline_images": 0})
        self.assertIs(req(self.api, "get_accounts")["accounts"][0]["show_inline_images"], False)

    def test_show_inline_images_is_saved_with_the_account(self):
        account_id = req(self.api, "save_account", {**ACCOUNT, "show_inline_images": 1})["account_id"]
        self.assertIs(req(self.api, "get_accounts")["accounts"][0]["show_inline_images"], True)
        req(self.api, "save_account", {**ACCOUNT, "id": account_id, "show_inline_images": 0})
        self.assertIs(req(self.api, "get_accounts")["accounts"][0]["show_inline_images"], False)

    def test_poll_interval_roundtrips(self):
        # ADR-08 mail model section 10.8: per-mailbox poll frequency in seconds, 0 = auto.
        account_id = req(self.api, "save_account", ACCOUNT)["account_id"]
        self.assertEqual(req(self.api, "get_accounts")["accounts"][0]["poll_interval"], 0)

        req(self.api, "account_set_policy", {"account_id": account_id, "poll_interval": 600})
        self.assertEqual(req(self.api, "get_accounts")["accounts"][0]["poll_interval"], 600)
        self.assertEqual(req(self.api, "get_folders")["accounts"][0]["poll_interval"], 600)
        self.assertEqual(self.api.db.one("SELECT poll_interval v FROM accounts WHERE id=?",
                                         (account_id,))["v"], 600)

        req(self.api, "account_set_policy", {"account_id": account_id, "poll_interval": 0})   # back to auto
        self.assertEqual(req(self.api, "get_accounts")["accounts"][0]["poll_interval"], 0)

    def test_poll_interval_is_saved_with_the_account(self):
        account_id = req(self.api, "save_account", {**ACCOUNT, "poll_interval": 900})["account_id"]
        self.assertEqual(req(self.api, "get_accounts")["accounts"][0]["poll_interval"], 900)
        req(self.api, "save_account", {**ACCOUNT, "id": account_id, "poll_interval": 0})
        self.assertEqual(req(self.api, "get_accounts")["accounts"][0]["poll_interval"], 0)

    def test_poll_interval_validation(self):
        account_id = req(self.api, "save_account", ACCOUNT)["account_id"]
        for bad in (5, 100000, "abc"):
            self.assertEqual(req(self.api, "account_set_policy",
                                 {"account_id": account_id, "poll_interval": bad})["code"], "invalid_params", bad)
        # "" and 0 mean "auto" and stay accepted
        self.assertTrue(req(self.api, "account_set_policy",
                            {"account_id": account_id, "poll_interval": ""})["success"])

    def test_poll_interval_change_restarts_an_open_mailbox(self):
        import api as api_module  # module attribute, so make_runner can be swapped for a stub

        account_id = req(self.api, "save_account", ACCOUNT)["account_id"]
        old = _FakeRunner("secret")
        self.api.runners[account_id] = old
        made = {}

        def factory(_api, account, password):
            made["interval"] = account["poll_interval"]
            made["runner"] = _FakeRunner(password)
            return made["runner"]

        original = api_module.make_runner
        api_module.make_runner = factory
        try:
            req(self.api, "account_set_policy", {"account_id": account_id, "poll_interval": 60})
        finally:
            api_module.make_runner = original

        self.assertTrue(old.stopped)                                   # the old observer is stopped
        self.assertIs(self.api.runners[account_id], made["runner"])    # ... and replaced
        self.assertEqual(made["interval"], 60)                         # under the new frequency
        self.assertTrue(made["runner"].started)

    def test_dispatcher_requires_an_open_account_and_valid_action(self):
        account_id = req(self.api, "save_account", ACCOUNT)["account_id"]
        self.assertEqual(req(self.api, "dispatcher_apply", {"account_id": account_id, "action": "nope",
                                                            "ids": [1]})["code"], "invalid_params")
        self.assertEqual(req(self.api, "dispatcher_apply", {"account_id": account_id, "action": "accept",
                                                            "ids": [1]})["code"], "account_not_open")
        self.assertEqual(req(self.api, "dispatcher_apply", {"account_id": account_id,
                                                            "action": "accept"})["code"], "invalid_params")
        listed = req(self.api, "dispatcher_list", {"account_id": account_id})
        self.assertEqual((listed["items"], listed["total"]), ([], 0))

    def test_get_accounts_reports_the_dispatcher_queue_size(self):
        # P10: the dispatcher badge reads the queue size from get_accounts, so a client that has just
        # connected shows the count without waiting for a later dispatcher_pending event.
        account_id = req(self.api, "save_account", ACCOUNT)["account_id"]
        self.assertEqual(req(self.api, "get_accounts")["accounts"][0]["pending"], 0)

        folder_id = self.api.db.run(
            "INSERT INTO folders (account_id, name, role) VALUES (?, 'INBOX', 'inbox')",
            (account_id,)).lastrowid
        for uid in (1, 2):
            self.api.db.run(
                "INSERT INTO messages (account_id, folder_id, uid, date_ts, state) VALUES (?,?,?,?, 'pending')",
                (account_id, folder_id, uid, 1))
        self.assertEqual(req(self.api, "get_accounts")["accounts"][0]["pending"], 2)

        # An accepted message leaves the queue.
        self.api.db.run("UPDATE messages SET state='accepted' WHERE uid=1")
        self.assertEqual(req(self.api, "get_accounts")["accounts"][0]["pending"], 1)

    def test_migration_drops_an_empty_archive_folder_and_keeps_a_used_one(self):
        # P10: `archive` is an optional role the worker no longer creates; an empty leftover folder is
        # dropped by v10, but a folder that still holds mail is kept (nothing is removed silently).
        account_id = req(self.api, "save_account", ACCOUNT)["account_id"]
        empty_id = self.api.db.run(
            "INSERT INTO folders (account_id, name, role) VALUES (?, 'Archive', 'archive')",
            (account_id,)).lastrowid
        used_id = self.api.db.run(
            "INSERT INTO folders (account_id, name, role) VALUES (?, 'Archive 2024', 'archive')",
            (account_id,)).lastrowid
        self.api.db.run(
            "INSERT INTO messages (account_id, folder_id, uid, date_ts, state) VALUES (?,?,?,?, 'accepted')",
            (account_id, used_id, 1, 1))

        # Replay the schema upgrade from the version right before v10.
        self.api.db.run("PRAGMA user_version=9")
        self.api.db._migrate()

        remaining = {row["id"] for row in self.api.db.query("SELECT id FROM folders WHERE role='archive'")}
        self.assertNotIn(empty_id, remaining)
        self.assertIn(used_id, remaining)
        self.assertEqual(self.api.db.one("PRAGMA user_version")[0], SCHEMA_VERSION)


class SubprocessTests(unittest.TestCase):
    def test_json_lines_roundtrip_over_stdio(self):
        with tempfile.TemporaryDirectory() as tmp:
            lines = [
                json.dumps({"id": "a", "type": "ping"}),
                json.dumps({"id": "b", "type": "init", "params": {"data_dir": tmp}}),
                "not json",
                json.dumps({"id": "c", "type": "get_accounts"}),
            ]
            proc = subprocess.run(
                [sys.executable, os.path.join(ROOT, "mail_worker.py")],
                input="\n".join(lines) + "\n", capture_output=True, text=True, encoding="utf-8", timeout=30,
            )
            out = [json.loads(l) for l in proc.stdout.splitlines() if l.strip()]
            by_id = {o.get("id"): o for o in out}
            self.assertTrue(by_id["a"]["success"])
            self.assertEqual(by_id["b"]["protocol"], 3)
            self.assertEqual(by_id["c"]["accounts"], [])
            self.assertTrue(any(o.get("code") == "invalid_params" and o.get("id") is None for o in out))


if __name__ == "__main__":
    unittest.main()
