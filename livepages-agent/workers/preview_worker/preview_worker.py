"""JSON-lines process entry point for the LivePages preview worker.

Handles preview requests that the Rust agent cannot render itself
(ARCHITECTURE §4.4): PDF and PSD → JPEG, DXF → SVG. The rendered file is written
to the `cache_path` supplied by the caller; the response only reports success.

Protocol (one JSON object per line on stdin/stdout):

    {"id":"<uuid>","type":"preview_pdf","params":{"path":"...","size":160,"cache_path":"..."}}
    {"id":"<uuid>","success":true,"cache_path":"...","content_type":"image/jpeg"}

Heavy third-party libraries (PyMuPDF, ezdxf, psd-tools, Pillow) are imported
lazily inside the handlers so the protocol layer stays importable without them.
"""

from __future__ import annotations

import json
import logging
import sys
from typing import Any, Callable

logger = logging.getLogger("preview_worker")


def _handle_preview_pdf(params: dict[str, Any]) -> dict[str, Any]:
    import pdf_preview

    return pdf_preview.render(params)


def _handle_preview_dxf(params: dict[str, Any]) -> dict[str, Any]:
    import dxf_preview

    return dxf_preview.render(params)


def _handle_preview_psd(params: dict[str, Any]) -> dict[str, Any]:
    import psd_preview

    return psd_preview.render(params)


# Command type → handler. Kept as a module-level dict so the protocol layer is
# trivially testable with a patched handler.
_HANDLERS: dict[str, Callable[[dict[str, Any]], dict[str, Any]]] = {
    "preview_pdf": _handle_preview_pdf,
    "preview_dxf_svg": _handle_preview_dxf,
    "preview_psd": _handle_preview_psd,
}


def handle_request(request: Any) -> dict[str, Any]:
    if not isinstance(request, dict):
        return {"id": None, "success": False, "error": "request must be a JSON object"}

    request_id = request.get("id")
    if isinstance(request_id, bool) or not isinstance(request_id, (str, int)):
        request_id = None
    if request_id is None or request_id == "":
        return {"id": request_id, "success": False, "error": "request id is required"}

    command = request.get("type")
    handler = _HANDLERS.get(command) if isinstance(command, str) else None
    if handler is None:
        return {
            "id": request_id,
            "success": False,
            "error": f"unsupported command: {command}",
        }

    params = request.get("params")
    if not isinstance(params, dict):
        return {"id": request_id, "success": False, "error": "params must be an object"}

    try:
        result = handler(params)
        logger.info("%s completed", command)
        return {"id": request_id, "success": True, **result}
    except Exception as exc:
        # Keep file contents and library internals out of worker stdout.
        logger.warning("%s failed (%s)", command, type(exc).__name__)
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
