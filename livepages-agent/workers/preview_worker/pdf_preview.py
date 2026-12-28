"""PDF → JPEG thumbnail rendering with PyMuPDF (fitz)."""

from __future__ import annotations

from pathlib import Path
from typing import Any

DEFAULT_SIZE = 160
MIN_SIZE = 16
MAX_SIZE = 2048
JPEG_QUALITY = 85


def render(params: dict[str, Any]) -> dict[str, Any]:
    """Renders the first PDF page to `params['cache_path']` as a JPEG."""
    path = require_str(params, "path")
    cache_path = require_str(params, "cache_path")
    size = clamp_size(params.get("size"))

    import fitz  # PyMuPDF
    from PIL import Image

    with fitz.open(path) as document:
        if document.page_count == 0:
            raise ValueError("PDF has no pages")
        page = document.load_page(0)
        zoom = render_zoom(page.rect.width, page.rect.height, size)
        pixmap = page.get_pixmap(matrix=fitz.Matrix(zoom, zoom), alpha=False)
        image = Image.frombytes("RGB", (pixmap.width, pixmap.height), pixmap.samples)

    image.thumbnail((size, size), Image.LANCZOS)
    ensure_parent(cache_path)
    image.save(cache_path, "JPEG", quality=JPEG_QUALITY)
    return {"cache_path": cache_path, "content_type": "image/jpeg"}


def render_zoom(width: float, height: float, size: int) -> float:
    """Zoom factor that renders the page at twice the target long edge.

    Rendering slightly larger than the final thumbnail keeps the downscale crisp.
    """
    longest = max(width, height)
    if longest <= 0:
        return 1.0
    return max(0.05, (size * 2) / longest)


def require_str(params: dict[str, Any], key: str) -> str:
    value = params.get(key)
    if not isinstance(value, str) or not value:
        raise ValueError(f"missing parameter '{key}'")
    return value


def clamp_size(value: Any) -> int:
    try:
        size = int(value)
    except (TypeError, ValueError):
        size = DEFAULT_SIZE
    return max(MIN_SIZE, min(MAX_SIZE, size))


def ensure_parent(path: str) -> None:
    Path(path).parent.mkdir(parents=True, exist_ok=True)
