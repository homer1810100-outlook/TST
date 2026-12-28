"""JSON-lines process entry point for the LivePages email worker."""

from __future__ import annotations

import base64
import json
import logging
import sys
from typing import Any

from smtp_client import PartialDeliveryError, send_email


logger = logging.getLogger("email_worker")


def handle_request(request: Any) -> dict[str, Any]:
    if not isinstance(request, dict):
        return {"id": None, "success": False, "error": "request must be a JSON object"}

    request_id = request.get("id")
    if isinstance(request_id, bool) or not isinstance(request_id, (str, int)):
        request_id = None
    if request_id is None or request_id == "":
        return {"id": request_id, "success": False, "error": "request id is required"}

    if request.get("type") != "email_send":
        return {
            "id": request_id,
            "success": False,
            "error": f"unsupported command: {request.get('type')}",
        }

    params = request.get("params")
    if not isinstance(params, dict):
        return {"id": request_id, "success": False, "error": "params must be an object"}

    try:
        raw_sink: list[bytes] | None = [] if params.get("return_raw") else None
        message_id = send_email(params, raw_sink=raw_sink)
        logger.info("email_send completed")
        response = {"id": request_id, "success": True, "message_id": message_id}
        if raw_sink:
            response["raw_b64"] = base64.b64encode(raw_sink[0]).decode("ascii")
        return response
    except PartialDeliveryError as exc:
        logger.warning(
            "email_send partially delivered; refused recipients=%d",
            len(exc.refused_recipients),
        )
        return {
            "id": request_id,
            "success": False,
            "message_id": exc.message_id,
            "partial_delivery": True,
            "refused_recipients": exc.refused_recipients,
            "error": str(exc),
        }
    except Exception as exc:
        # Keep credentials and message contents out of worker stderr logs.
        logger.warning("email_send failed (%s)", type(exc).__name__)
        return {
            "id": request_id,
            "success": False,
            "error": f"{type(exc).__name__}: {exc}",
        }


def _write_response(response: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(response, ensure_ascii=False, separators=(",", ":")))
    sys.stdout.write("\n")
    sys.stdout.flush()


def main() -> int:
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")

    logging.basicConfig(
        level=logging.INFO,
        stream=sys.stderr,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )

    for line in sys.stdin:
        if not line.strip():
            continue
        try:
            request = json.loads(line)
        except json.JSONDecodeError:
            _write_response({"id": None, "success": False, "error": "invalid JSON"})
            continue
        _write_response(handle_request(request))

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
