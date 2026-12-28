"""JSON-lines process entry point for the LivePages mail worker (see PROTOCOL.md)."""

from __future__ import annotations

import json
import logging
import os
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from typing import Any

from api import Api
from errors import WorkerError
from events import Events

logger = logging.getLogger("mail_worker")

_write_lock = threading.Lock()


def write_line(obj: dict) -> None:
    line = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    with _write_lock:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


def handle_request(api: Api, request: Any) -> dict:
    """Execute one request object and return the response object (never raises)."""
    if not isinstance(request, dict):
        return {"id": None, "success": False, "error": "request must be a JSON object", "code": "invalid_params"}
    request_id = request.get("id")
    if isinstance(request_id, bool) or not isinstance(request_id, (str, int)) or request_id == "":
        return {"id": None, "success": False, "error": "request id is required", "code": "invalid_params"}
    rtype = request.get("type")
    params = request.get("params", {})
    if not isinstance(rtype, str) or not isinstance(params, dict):
        return {"id": request_id, "success": False, "error": "type must be a string and params an object",
                "code": "invalid_params"}
    try:
        payload = api.handle(rtype, params)
        # The transport correlation `id` (PROTOCOL.md §1) and the envelope flag
        # must never be overwritten by the method payload. A method that used to
        # return its own `id` (save_account/save_draft) now uses `account_id` /
        # `draft_id`; assigning `id`/`success` last keeps the envelope intact.
        response = dict(payload)
        response["id"] = request_id
        response["success"] = True
        return response
    except WorkerError as exc:
        return {"id": request_id, "success": False, "error": exc.message, "code": exc.code}
    except Exception as exc:
        # Never leak credentials or message contents into logs or responses.
        logger.warning("%s failed (%s)", rtype, type(exc).__name__)
        return {"id": request_id, "success": False, "error": f"{type(exc).__name__}", "code": "internal"}
    finally:
        if api.db is not None:
            api.db.close_thread_connection()


def main() -> int:
    for stream in (sys.stdin, sys.stdout):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    logging.basicConfig(level=logging.INFO, stream=sys.stderr,
                        format="%(asctime)s %(levelname)s %(name)s: %(message)s")

    events = Events(write_line)
    api = Api(events.emit)

    def run(request: Any) -> None:
        response = handle_request(api, request)
        write_line(response)
        if isinstance(request, dict) and request.get("type") == "shutdown" and response.get("success"):
            events.close()
            os._exit(0)

    with ThreadPoolExecutor(max_workers=8, thread_name_prefix="req") as pool:
        for line in sys.stdin:
            if not line.strip():
                continue
            try:
                request = json.loads(line)
            except json.JSONDecodeError:
                write_line({"id": None, "success": False, "error": "invalid JSON", "code": "invalid_params"})
                continue
            if isinstance(request, dict) and request.get("type") == "init":
                run(request)        # synchronous: every later line must see an initialised worker
            else:
                pool.submit(run, request)
    events.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
