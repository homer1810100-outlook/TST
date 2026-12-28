"""P10-M2: smart-folder rules engine and its worker API (PROTOCOL.md 3.6)."""

import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)

import rules  # noqa: E402
from api import Api  # noqa: E402
from db import now  # noqa: E402
from mail_worker import handle_request  # noqa: E402

ACCOUNT = {
    "email": "user@example.com", "display_name": "User", "protocol": "imap", "imap_host": "imap.example.com",
    "imap_port": 993, "imap_encryption": "ssl", "smtp_host": "smtp.example.com", "smtp_port": 465,
    "smtp_encryption": "ssl", "username": "user@example.com", "initial_import": "new_only",
}


def req(api, rtype, params=None):
    return handle_request(api, {"id": "1", "type": rtype, "params": params or {}})


class RulesApiTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.events = []
        self.api = Api(lambda name, data: self.events.append((name, data)))
        req(self.api, "init", {"data_dir": self.tmp.name})
        self.account_id = req(self.api, "save_account", ACCOUNT)["account_id"]

    def tearDown(self):
        self.api.db.close_thread_connection()
        self.tmp.cleanup()

    def test_account_is_created_with_a_default_inbox_rule(self):
        listed = req(self.api, "rules_list", {"account_id": self.account_id})["rules"]
        self.assertEqual(len(listed), 1)
        rule = listed[0]
        self.assertEqual((rule["name"], rule["match"], rule["conds"]), ("Inbox", "all", []))
        self.assertTrue(rule["is_default"])
        self.assertEqual(rule["keep_offline"], "all")

    def test_get_folders_returns_real_smart_folders(self):
        accounts = req(self.api, "get_folders")["accounts"]
        self.assertEqual(len(accounts), 1)
        self.assertEqual([r["name"] for r in accounts[0]["smart_folders"]], ["Inbox"])

    def test_create_update_delete_a_rule(self):
        created = req(self.api, "rules_save", {
            "account_id": self.account_id, "name": "Invoices", "color": 3, "match": "any",
            "conds": [{"f": "subj", "op": "has", "v": "invoice"}], "keep_offline": "none",
            "save_attachments": 1, "attachments_max_bytes": 1048576,
        })
        self.assertTrue(created["success"])
        rule_id = created["rule_id"]

        rule = [r for r in req(self.api, "rules_list", {"account_id": self.account_id})["rules"]
                if r["id"] == rule_id][0]
        self.assertEqual(rule["name"], "Invoices")
        self.assertEqual(rule["conds"], [{"f": "subj", "op": "has", "v": "invoice"}])
        self.assertEqual(rule["keep_offline"], "none")
        self.assertTrue(rule["save_attachments"])
        self.assertFalse(rule["is_default"])

        updated = req(self.api, "rules_save", {"account_id": self.account_id, "rule_id": rule_id, "name": "Bills"})
        self.assertEqual(updated["rule_id"], rule_id)
        rule = [r for r in req(self.api, "rules_list", {"account_id": self.account_id})["rules"]
                if r["id"] == rule_id][0]
        self.assertEqual(rule["name"], "Bills")

        self.assertTrue(req(self.api, "rules_delete", {"account_id": self.account_id, "rule_id": rule_id})["success"])
        self.assertEqual(len(req(self.api, "rules_list", {"account_id": self.account_id})["rules"]), 1)

    def test_default_rule_filter_cannot_be_changed(self):
        rule_id = req(self.api, "rules_list", {"account_id": self.account_id})["rules"][0]["id"]
        for field, value in (("name", "Other"), ("match", "any"), ("conds", [{"f": "from", "op": "has", "v": "x"}])):
            r = req(self.api, "rules_save", {"account_id": self.account_id, "rule_id": rule_id, field: value})
            self.assertEqual(r["code"], "invalid_params", field)

    def test_default_rule_policy_is_editable(self):
        rule_id = req(self.api, "rules_list", {"account_id": self.account_id})["rules"][0]["id"]
        r = req(self.api, "rules_save", {"account_id": self.account_id, "rule_id": rule_id,
                                         "keep_offline": "none", "save_attachments": 1})
        self.assertTrue(r["success"])
        rule = req(self.api, "rules_list", {"account_id": self.account_id})["rules"][0]
        self.assertEqual(rule["keep_offline"], "none")
        self.assertTrue(rule["save_attachments"])

    def test_default_rule_cannot_be_deleted(self):
        rule_id = req(self.api, "rules_list", {"account_id": self.account_id})["rules"][0]["id"]
        self.assertEqual(req(self.api, "rules_delete", {"account_id": self.account_id,
                                                        "rule_id": rule_id})["code"], "invalid_params")

    def test_unknown_condition_field_or_operator_is_rejected(self):
        bad_field = req(self.api, "rules_save", {"account_id": self.account_id, "name": "X", "conds": [
            {"f": "bogus", "op": "has", "v": "x"}]})
        self.assertEqual(bad_field["code"], "invalid_params")
        bad_op = req(self.api, "rules_save", {"account_id": self.account_id, "name": "X", "conds": [
            {"f": "body", "op": "starts", "v": "x"}]})
        self.assertEqual(bad_op["code"], "invalid_params")

    def test_invalid_match_and_keep_offline_are_rejected(self):
        self.assertEqual(req(self.api, "rules_save", {"account_id": self.account_id, "name": "X",
                                                      "match": "some"})["code"], "invalid_params")
        self.assertEqual(req(self.api, "rules_save", {"account_id": self.account_id, "name": "X",
                                                      "keep_offline": "forever"})["code"], "invalid_params")

    def test_rule_of_another_account_is_not_found(self):
        other = req(self.api, "save_account", {**ACCOUNT, "email": "second@example.com"})["account_id"]
        foreign = req(self.api, "rules_list", {"account_id": other})["rules"][0]["id"]
        r = req(self.api, "rules_save", {"account_id": self.account_id, "rule_id": foreign, "name": "X"})
        self.assertEqual(r["code"], "not_found")

    # -- P10-M3: a smart folder shows the mail fixed to its rule at accept time -------------------------
    def _inbox_folder(self):
        return self.api.db.run(
            "INSERT INTO folders (account_id, name, display_name, role, sort)"
            " VALUES (?, 'INBOX', 'INBOX', 'inbox', 1)", (self.account_id,)).lastrowid

    def _store(self, folder_id, message_id, subject, date_ts, rule_id):
        return self.api.db.run(
            "INSERT INTO messages (account_id, folder_id, message_id, subject, date_ts, state, rule_id)"
            " VALUES (?,?,?,?,?, 'accepted', ?)",
            (self.account_id, folder_id, message_id, subject, date_ts, rule_id)).lastrowid

    def test_messages_carry_a_rule_id_column(self):
        columns = {r["name"] for r in self.api.db.query("PRAGMA table_info(messages)")}
        self.assertIn("rule_id", columns)

    def test_get_messages_by_rule_returns_the_mail_that_landed_in_it(self):
        default_id = req(self.api, "rules_list", {"account_id": self.account_id})["rules"][0]["id"]
        invoices = req(self.api, "rules_save", {
            "account_id": self.account_id, "name": "Invoices",
            "conds": [{"f": "subj", "op": "has", "v": "invoice"}]})["rule_id"]
        folder_id = self._inbox_folder()
        self._store(folder_id, "<a@x>", "Invoice 1", 100, invoices)
        self._store(folder_id, "<b@x>", "Hello", 200, default_id)

        listed = req(self.api, "get_messages", {"account_id": self.account_id, "rule_id": invoices})
        self.assertEqual([m["subject"] for m in listed["messages"]], ["Invoice 1"])
        self.assertEqual(listed["total"], 1)
        self.assertEqual(listed["messages"][0]["rule_id"], invoices)

        inbox = req(self.api, "get_messages", {"account_id": self.account_id, "folder_id": folder_id})
        self.assertEqual(inbox["total"], 2)                    # the folder view still lists every message

    def test_get_messages_by_an_unknown_rule_is_not_found(self):
        r = req(self.api, "get_messages", {"account_id": self.account_id, "rule_id": 999})
        self.assertEqual(r["code"], "not_found")

    def test_get_messages_by_a_rule_of_another_account_is_not_found(self):
        other = req(self.api, "save_account", {**ACCOUNT, "email": "second@example.com"})["account_id"]
        foreign = req(self.api, "rules_list", {"account_id": other})["rules"][0]["id"]
        r = req(self.api, "get_messages", {"account_id": self.account_id, "rule_id": foreign})
        self.assertEqual(r["code"], "not_found")

    def test_deleting_a_rule_detaches_its_messages(self):
        rule_id = req(self.api, "rules_save", {"account_id": self.account_id, "name": "X",
                                               "conds": [{"f": "subj", "op": "has", "v": "x"}]})["rule_id"]
        pk = self._store(self._inbox_folder(), "<a@x>", "X 1", 100, rule_id)
        req(self.api, "rules_delete", {"account_id": self.account_id, "rule_id": rule_id})
        self.assertIsNone(self.api.db.one("SELECT rule_id FROM messages WHERE id=?", (pk,))["rule_id"])

    def test_rules_rescan_reassigns_already_accepted_inbox_mail(self):
        # A rule created after the mail arrived is backfilled by rules_rescan (it re-marks messages.rule_id).
        folder_id = self._inbox_folder()
        pk = self._store(folder_id, "<a@x>", "Invoice 1", 100, None)
        req(self.api, "rules_save", {"account_id": self.account_id, "name": "Invoices",
                                     "conds": [{"f": "subj", "op": "has", "v": "invoice"}]})
        res = req(self.api, "rules_rescan", {"account_id": self.account_id})
        self.assertTrue(res["success"])
        self.assertEqual((res["scanned"], res["changed"]), (1, 1))
        self.assertIsNotNone(self.api.db.one("SELECT rule_id FROM messages WHERE id=?", (pk,))["rule_id"])


class RulesEngineTests(unittest.TestCase):
    def ctx(self, **kw):
        return rules.make_context(**kw)

    def test_match_rule_requires_a_non_empty_filter(self):
        self.assertFalse(rules.match_rule(self.ctx(subject="hi"), {"match": "all", "conds": []}))

    def test_all_and_any_modes(self):
        ctx = self.ctx(subject="Invoice 4711", from_email="billing@shop.com")
        conds = [{"f": "subj", "op": "has", "v": "invoice"}, {"f": "from", "op": "domain", "v": "shop.com"}]
        self.assertTrue(rules.match_rule(ctx, {"match": "all", "conds": conds}))
        self.assertTrue(rules.match_rule(ctx, {"match": "any", "conds": conds}))
        self.assertFalse(rules.match_rule(ctx, {"match": "all", "conds": [*conds, {"f": "subj", "op": "has",
                                                                                   "v": "nope"}]}))

    def test_attachments_condition(self):
        # Same semantics as NexusMail.js: ("есть"/"yes"/"") means "has attachments", anything else means "no attachments".
        self.assertTrue(rules.eval_cond(self.ctx(has_attachments=1), {"f": "att", "op": "is", "v": "есть"}))
        self.assertFalse(rules.eval_cond(self.ctx(has_attachments=0), {"f": "att", "op": "is", "v": "есть"}))
        self.assertTrue(rules.eval_cond(self.ctx(has_attachments=0), {"f": "att", "op": "is", "v": "нет"}))

    def test_pick_rule_prefers_a_user_rule_then_falls_back_to_default(self):
        default = {"id": 1, "is_default": True, "match": "all", "conds": []}
        user = {"id": 2, "is_default": False, "match": "all", "conds": [{"f": "subj", "op": "has", "v": "invoice"}]}
        self.assertEqual(rules.pick_rule(self.ctx(subject="Invoice"), [default, user])["id"], 2)
        self.assertEqual(rules.pick_rule(self.ctx(subject="Hello"), [default, user])["id"], 1)

    def test_pick_rule_uses_the_first_match_in_list_order(self):
        # list_rules orders by (sort, id): the earliest matching user rule wins, not the most specific one.
        first = {"id": 2, "is_default": False, "match": "all", "conds": [{"f": "subj", "op": "has", "v": "inv"}]}
        second = {"id": 3, "is_default": False, "match": "all", "conds": [{"f": "subj", "op": "has", "v": "invoice"}]}
        self.assertEqual(rules.pick_rule(self.ctx(subject="Invoice 1"), [first, second])["id"], 2)

    def test_needs_body(self):
        self.assertTrue(rules.needs_body([{"conds": [{"f": "body", "op": "has", "v": "x"}]}]))
        self.assertFalse(rules.needs_body([{"conds": [{"f": "subj", "op": "has", "v": "x"}]}]))

    def test_body_condition_is_gated_by_body_availability(self):
        # ADR-08 mail model sections 9, 10.11: with offline_mode OFF the body is never fetched, so a body
        # condition counts as not matching whatever the operator.
        cond = {"f": "body", "op": "has", "v": "invoice"}
        self.assertTrue(rules.eval_cond(self.ctx(body_text="Invoice 4711", body_available=True), cond))
        self.assertFalse(rules.eval_cond(self.ctx(body_text="Invoice 4711", body_available=False), cond))

    def test_keep_raw_honours_the_policy(self):
        ts = now()
        self.assertTrue(rules.keep_raw({"keep_offline": "all"}, ts))
        self.assertFalse(rules.keep_raw({"keep_offline": "none"}, ts))
        self.assertTrue(rules.keep_raw(None, ts))


if __name__ == "__main__":
    unittest.main()
