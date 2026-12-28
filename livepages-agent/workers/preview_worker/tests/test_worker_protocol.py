from __future__ import annotations

import json
import sys
import unittest
from io import StringIO
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import preview_worker


class WorkerProtocolTests(unittest.TestCase):
    def test_returns_correlated_success_response(self) -> None:
        handler = lambda params: {"cache_path": "/tmp/x.jpg", "content_type": "image/jpeg"}
        with patch.dict(preview_worker._HANDLERS, {"preview_pdf": handler}):
            response = preview_worker.handle_request(
                {"id": "req-1", "type": "preview_pdf", "params": {"path": "/tmp/a.pdf"}}
            )

        self.assertEqual(
            response,
            {
                "id": "req-1",
                "success": True,
                "cache_path": "/tmp/x.jpg",
                "content_type": "image/jpeg",
            },
        )

    def test_rejects_unknown_command_and_invalid_params(self) -> None:
        unknown = preview_worker.handle_request({"id": "req-2", "type": "preview_doc"})
        invalid = preview_worker.handle_request(
            {"id": "req-3", "type": "preview_pdf", "params": []}
        )

        self.assertFalse(unknown["success"])
        self.assertIn("unsupported command", unknown["error"])
        self.assertFalse(invalid["success"])
        self.assertIn("params", invalid["error"])

    def test_reports_handler_failure_to_caller(self) -> None:
        def boom(params):
            raise ValueError("no pages")

        with patch.dict(preview_worker._HANDLERS, {"preview_pdf": boom}):
            with self.assertLogs(preview_worker.logger, level="WARNING"):
                response = preview_worker.handle_request(
                    {"id": "req-4", "type": "preview_pdf", "params": {"path": "/tmp/a.pdf"}}
                )

        self.assertFalse(response["success"])
        self.assertEqual(response["error"], "ValueError: no pages")

    def test_writes_one_utf8_json_line(self) -> None:
        output = StringIO()
        with patch.object(preview_worker.sys, "stdout", output):
            preview_worker._write_response(
                {"id": "req-5", "success": True, "path": "/tmp/Витрина.svg"}
            )

        self.assertEqual(
            json.loads(output.getvalue()),
            {"id": "req-5", "success": True, "path": "/tmp/Витрина.svg"},
        )
        self.assertTrue(output.getvalue().endswith("\n"))


if __name__ == "__main__":
    unittest.main()
