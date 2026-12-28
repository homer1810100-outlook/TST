"""PSD → JPEG thumbnail rendering with psd-tools."""

from __future__ import annotations

from pathlib import Path
from typing import Any

DEFAULT_SIZE = 160
MIN_SIZE = 16
MAX_SIZE = 2048
JPEG_QUALITY = 85


def render(params: dict[str, Any]) -> dict[str, Any]:
    """Renders the flattened PSD composite to `params['cache_path']` as a JPEG."""
    path = require_str(params, "path")
    cache_path = require_str(params, "cache_path")
    size = clamp_size(params.get("size"))

    from PIL import Image
    from psd_tools import PSDImage

    psd = PSDImage.open(path)
    image = psd.composite()
    if image is None:
        raise ValueError("PSD has no composite image")

    image = image.convert("RGB")
    image.thumbnail((size, size), Image.LANCZOS)
    ensure_parent(cache_path)
    image.save(cache_path, "JPEG", quality=JPEG_QUALITY)
    return {"cache_path": cache_path, "content_type": "image/jpeg"}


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
