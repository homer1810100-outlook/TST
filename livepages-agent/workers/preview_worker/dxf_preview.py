"""DXF → SVG rendering with the ezdxf SVG backend.

The SVG backend is a pure-Python renderer that ships with ezdxf and needs no
external packages. The page is auto-sized to the drawing content bounding box
(`Page(0, 0)`), so the vector image scales cleanly in the browser.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any


def render(params: dict[str, Any]) -> dict[str, Any]:
    """Renders the DXF modelspace to `params['cache_path']` as an SVG file."""
    path = require_str(params, "path")
    cache_path = require_str(params, "cache_path")

    import ezdxf
    from ezdxf.addons.drawing import Frontend, RenderContext
    from ezdxf.addons.drawing.layout import Page
    from ezdxf.addons.drawing.svg import SVGBackend

    document = ezdxf.readfile(path)
    modelspace = document.modelspace()

    backend = SVGBackend()
    Frontend(RenderContext(document), backend).draw_layout(modelspace, finalize=True)
    svg = backend.get_string(Page(0, 0))

    ensure_parent(cache_path)
    Path(cache_path).write_text(svg, encoding="utf-8")
    return {"cache_path": cache_path, "content_type": "image/svg+xml"}


def require_str(params: dict[str, Any], key: str) -> str:
    value = params.get(key)
    if not isinstance(value, str) or not value:
        raise ValueError(f"missing parameter '{key}'")
    return value


def ensure_parent(path: str) -> None:
    Path(path).parent.mkdir(parents=True, exist_ok=True)
