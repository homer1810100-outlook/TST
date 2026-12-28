from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import email_worker
from smtp_client import PartialDeliveryError


class WorkerProtocolTests(unittest.TestCase):
    def test_returns_correlated_success_response(self) -> None:
        with patch("email_worker.send_email", return_value="<sent@example.test>"):
            response = email_worker.handle_request(
                {"id": "req-1", "type": "email_send", "params": {}}
            )

        self.assertEqual(
            response,
            {
                "id": "req-1",
                "success": True,
                "message_id": "<sent@example.test>",
            },
        )

    def test_rejects_unknown_command_and_invalid_params(self) -> None:
        unknown = email_worker.handle_request({"id": "req-2", "type": "email_delete"})
        invalid = email_worker.handle_request(
            {"id": "req-3", "type": "email_send", "params": []}
        )

        self.assertFalse(unknown["success"])
        self.assertIn("unsupported command", unknown["error"])
        self.assertFalse(invalid["success"])
        self.assertIn("params", invalid["error"])

    def test_reports_partial_delivery_to_caller(self) -> None:
        error = PartialDeliveryError(
            "<partial@example.test>",
            {"rejected@example.test": (550, b"rejected")},
        )
        with patch("email_worker.send_email", side_effect=error):
            with self.assertLogs(email_worker.logger, level="WARNING"):
                response = email_worker.handle_request(
                    {"id": "req-4", "type": "email_send", "params": {}}
                )

        self.assertFalse(response["success"])
        self.assertTrue(response["partial_delivery"])
        self.assertEqual(response["message_id"], "<partial@example.test>")

    def test_writes_one_utf8_json_line(self) -> None:
        from io import StringIO

        output = StringIO()
        with patch.object(email_worker.sys, "stdout", output):
            email_worker._write_response({"id": "req-5", "success": True, "text": "Done"})

        self.assertEqual(json.loads(output.getvalue()), {
            "id": "req-5",
            "success": True,
            "text": "Done",
        })
        self.assertTrue(output.getvalue().endswith("\n"))


if __name__ == "__main__":
    unittest.main()
