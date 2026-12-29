#!/usr/bin/env python3
"""Speech prototype server (no Rust shell).

Serves the single-page UI and does the text work that does not depend on the
speech engine: decoding uploaded .txt/.md files (utf-8 / windows-1251),
stripping Markdown so the text reads naturally aloud, detecting the language
by script, and cutting long text into sentence-sized chunks for TTS.

Endpoints:
  GET  /                 -> index.html
  GET  /app.js, /styles.css
  GET  /api/health       -> {"ok": true, ...}
  GET  /api/languages    -> language packs the user can pick (code + label)
  POST /api/parse        -> {filename, content_b64} -> {title, text, lang, chunks, stats}
  POST /api/chunk        -> {text} -> {chunks, stats}

The actual voices / recognition run in the browser for this prototype; the
agent build will swap them for locally installed models behind the same API.
"""

import base64
import json
import os
import re
import threading
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

try:  # Optional engine: the server must still run without sherpa-onnx.
    import sherpa_engine
except Exception:  # noqa: BLE001
    sherpa_engine = None

ROOT = Path(__file__).resolve().parent
MAX_BODY_BYTES = 8 * 1024 * 1024
MAX_AUDIO_BODY_BYTES = 48 * 1024 * 1024
MAX_CHUNK_CHARS = 200

# Live STT sessions for the sherpa engine: session_id -> SttSession.
_STT_SESSIONS = {}
_STT_SESSIONS_LOCK = threading.Lock()

LANGUAGES = [
    ("ru-RU", "Русский"),
    ("en-US", "English (US)"),
    ("en-GB", "English (UK)"),
    ("uk-UA", "Українська"),
    ("be-BY", "Беларуская"),
    ("kk-KZ", "Қазақша"),
    ("de-DE", "Deutsch"),
    ("fr-FR", "Français"),
    ("es-ES", "Español"),
    ("it-IT", "Italiano"),
    ("pt-BR", "Português (BR)"),
    ("pt-PT", "Português (PT)"),
    ("pl-PL", "Polski"),
    ("cs-CZ", "Čeština"),
    ("sv-SE", "Svenska"),
    ("nl-NL", "Nederlands"),
    ("tr-TR", "Türkçe"),
    ("ja-JP", "日本語"),
    ("ko-KR", "한국어"),
    ("zh-CN", "中文 (简体)"),
    ("ar-SA", "العربية"),
    ("hi-IN", "हिन्दी"),
    ("he-IL", "עברית"),
    ("vi-VN", "Tiếng Việt"),
]


# ---------------------------------------------------------------------------
# Text helpers
# ---------------------------------------------------------------------------

def decode_bytes(raw: bytes) -> str:
    """Decode a text file: utf-8 (with BOM) first, then windows-1251."""
    for enc in ("utf-8-sig", "utf-8", "windows-1251"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def strip_markdown(text: str) -> str:
    """Turn Markdown into plain text that reads sensibly when spoken aloud."""
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    # Fenced code blocks: keep the code lines, drop the fence markers.
    text = re.sub(r"^```[^\n]*\n", "", text, flags=re.M)
    text = re.sub(r"^~~~[^\n]*\n", "", text, flags=re.M)
    # Images -> alt text, links -> link text.
    text = re.sub(r"!\[([^\]]*)\]\([^)]*\)", r"\1", text)
    text = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", text)
    # Tables: drop the separator row, join cells with commas.
    lines = []
    for line in text.split("\n"):
        stripped = line.strip()
        if re.fullmatch(r"\|?[\s:|-]+\|?", stripped) and "-" in stripped:
            continue
        if stripped.startswith("|") and stripped.endswith("|") and len(stripped) > 2:
            cells = [c.strip() for c in stripped.strip("|").split("|")]
            lines.append(", ".join(c for c in cells if c))
            continue
        # Headings, blockquotes, list markers.
        line = re.sub(r"^\s{0,3}#{1,6}\s+", "", line)
        line = re.sub(r"^\s{0,3}>\s?", "", line)
        line = re.sub(r"^\s*[-*+]\s+", "", line)
        line = re.sub(r"^\s*\d+[.)]\s+", "", line)
        lines.append(line)
    text = "\n".join(lines)
    # HTML tags, horizontal rules, inline markup.
    text = re.sub(r"<[^>]+>", " ", text)
    text = re.sub(r"^\s*([-*_=~]\s*){3,}\s*$", "", text, flags=re.M)
    text = re.sub(r"`{1,3}", "", text)
    text = re.sub(r"\*\*([^*]+)\*\*", r"\1", text)
    text = re.sub(r"__([^_]+)__", r"\1", text)
    text = re.sub(r"(?<![\w*])\*([^*\n]+)\*(?![\w*])", r"\1", text)
    text = re.sub(r"(?<![\w_])_([^_\n]+)_(?![\w_])", r"\1", text)
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def detect_language(text: str) -> str:
    """Guess the language pack by script (first pass; user can override)."""
    sample = text[:8000]

    def ratio(pattern: str) -> float:
        letters = re.findall(r"[^\W\d_]", sample, flags=re.UNICODE)
        if not letters:
            return 0.0
        hits = sum(1 for ch in letters if re.match(pattern, ch))
        return hits / len(letters)

    checks = [
        (r"[\u0400-\u04FF]", "ru-RU"),   # Cyrillic
        (r"[\u3040-\u30FF]", "ja-JP"),   # Kana
        (r"[\u4E00-\u9FFF]", "zh-CN"),   # Han
        (r"[\uAC00-\uD7AF]", "ko-KR"),   # Hangul
        (r"[\u0600-\u06FF]", "ar-SA"),   # Arabic
        (r"[\u0590-\u05FF]", "he-IL"),   # Hebrew
        (r"[\u0900-\u097F]", "hi-IN"),   # Devanagari
    ]
    for pattern, code in checks:
        if ratio(pattern) > 0.25:
            return code
    return "en-US"


_SENTENCE_END = re.compile(r"[.!?…'”\")\]]+")
_hard_breaks = ",;:—-"


def _split_sentences(paragraph: str):
    sentences = []
    start = 0
    text = paragraph.strip()
    i = 0
    while i < len(text):
        ch = text[i]
        if ch in ".!?…" and (i + 1 >= len(text) or text[i + 1].isspace()):
            # Include closing quotes/brackets after the punctuation.
            j = i + 1
            while j < len(text) and text[j] in "”\")]}":
                j += 1
            sentence = text[start:j].strip()
            if sentence:
                sentences.append(sentence)
            start = j
            i = j
            continue
        i += 1
    tail = text[start:].strip()
    if tail:
        sentences.append(tail)
    return sentences


def _hard_split(sentence: str, max_chars: int):
    parts = []
    rest = sentence.strip()
    while len(rest) > max_chars:
        window = rest[:max_chars]
        cut = max(window.rfind(c) for c in _hard_breaks)
        if cut < max_chars // 3:
            cut = window.rfind(" ")
        if cut < 1:
            cut = max_chars
        parts.append(rest[:cut + 1].strip())
        rest = rest[cut + 1:].strip()
    if rest:
        parts.append(rest)
    return parts


def chunk_text(text: str, max_chars: int = MAX_CHUNK_CHARS):
    """Cut text into speakable chunks: by paragraph, then sentence, packed
    up to max_chars so long files stream sentence-by-sentence."""
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    chunks = []
    for paragraph in re.split(r"\n\s*\n", text):
        paragraph = " ".join(p.strip() for p in paragraph.splitlines() if p.strip())
        if not paragraph:
            continue
        current = ""
        for sentence in _split_sentences(" ".join(paragraph.split())):
            for piece in _hard_split(sentence, max_chars):
                if not current:
                    current = piece
                elif len(current) + 1 + len(piece) <= max_chars:
                    current += " " + piece
                else:
                    chunks.append(current)
                    current = piece
        if current:
            chunks.append(current)
    return [{"id": i, "text": c} for i, c in enumerate(chunks) if c.strip()]


def stats_for(text: str, chunks):
    words = len(re.findall(r"\S+", text))
    return {
        "chars": len(text),
        "words": words,
        "chunks": len(chunks),
        # ~150 wpm speaking estimate at 1.0x.
        "est_minutes": round(words / 150, 1) if words else 0,
    }


# ---------------------------------------------------------------------------
# HTTP server
# ---------------------------------------------------------------------------

class Handler(BaseHTTPRequestHandler):
    server_version = "SpeechProto/0.1"

    def log_message(self, fmt, *args):  # keep the log readable
        print(f"{self.command} {self.path} -> {fmt % args if args else fmt}")

    # -- helpers ---------------------------------------------------------
    def _send(self, status, body: bytes, content_type="application/json; charset=utf-8"):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        # Explicitly permit microphone for this origin when the page is
        # opened top-level. (Inside the Arena preview iframe the parent
        # frame still has to delegate it via allow="microphone"; the UI
        # detects that case and offers opening in a separate tab.)
        self.send_header("Permissions-Policy", "microphone=(self), camera=()")
        self.end_headers()
        self.wfile.write(body)

    def _send_json(self, status, payload):
        self._send(status, json.dumps(payload, ensure_ascii=False).encode("utf-8"))

    def _read_json(self, max_bytes=MAX_BODY_BYTES):
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > max_bytes:
            raise ValueError("bad body size")
        return json.loads(self.rfile.read(length).decode("utf-8"))

    def _static(self, name, content_type):
        path = ROOT / name
        if not path.is_file():
            self._send_json(404, {"error": "not found"})
            return
        self._send(200, path.read_bytes(), content_type)

    # -- routes ----------------------------------------------------------
    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path in ("/", "/index.html"):
            self._static("index.html", "text/html; charset=utf-8")
        elif path == "/app.js":
            self._static("app.js", "application/javascript; charset=utf-8")
        elif path == "/styles.css":
            self._static("styles.css", "text/css; charset=utf-8")
        elif path == "/api/health":
            self._send_json(200, {
                "ok": True, "service": "speech-proto",
                "sherpa_available": bool(sherpa_engine and sherpa_engine.SHERPA_AVAILABLE),
            })
        elif path == "/api/engine":
            if sherpa_engine is None:
                self._send_json(503, {"error": "sherpa_engine module failed to load", "sherpa_available": False})
            else:
                self._send_json(200, sherpa_engine.engine_status())
        elif path == "/api/models/install-status":
            if sherpa_engine is None:
                self._send_json(503, {"error": "sherpa_engine module failed to load"})
            else:
                from urllib.parse import urlparse, parse_qs
                pack_id = (parse_qs(urlparse(self.path).query).get("id") or [""])[0]
                self._send_json(200, sherpa_engine.install_status(pack_id or None))
        elif path == "/api/languages":
            self._send_json(200, [{"code": c, "label": l} for c, l in LANGUAGES])
        else:
            self._send_json(404, {"error": "not found"})

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        try:
            if path == "/api/models/install":
                if sherpa_engine is None:
                    self._send_json(503, {"error": "sherpa_engine module failed to load"})
                    return
                data = self._read_json()
                try:
                    state = sherpa_engine.install_pack_async(str(data.get("id") or ""))
                except ValueError as exc:
                    self._send_json(400, {"error": str(exc)})
                    return
                self._send_json(200, {"state": state})
            elif path == "/api/tts":
                if sherpa_engine is None:
                    self._send_json(503, {"error": "sherpa_engine module failed to load"})
                    return
                data = self._read_json()
                text = str(data.get("text") or "").strip()
                if not text:
                    raise ValueError("empty text")
                samples, rate = sherpa_engine.synthesize(
                    str(data.get("model_id") or ""), text,
                    sid=data.get("sid") or 0, speed=data.get("speed") or 1.0)
                if not samples:
                    raise RuntimeError("sherpa-onnx produced no audio")
                self._send(200, sherpa_engine.samples_to_wav_bytes(samples, rate), "audio/wav")
            elif path == "/api/tts-full":
                if sherpa_engine is None:
                    self._send_json(503, {"error": "sherpa_engine module failed to load"})
                    return
                data = self._read_json()
                texts = [str(t).strip() for t in (data.get("chunks") or []) if str(t).strip()]
                if not texts:
                    raise ValueError("no chunks")
                if len(texts) > 500:
                    raise ValueError("too many chunks")
                parts = [
                    sherpa_engine.synthesize(
                        str(data.get("model_id") or ""), t,
                        sid=data.get("sid") or 0, speed=data.get("speed") or 1.0)
                    for t in texts
                ]
                self._send(200, sherpa_engine.concat_wav_bytes(parts), "audio/wav")
            elif path == "/api/transcribe":
                if sherpa_engine is None:
                    self._send_json(503, {"error": "sherpa_engine module failed to load"})
                    return
                data = self._read_json(MAX_AUDIO_BODY_BYTES)
                raw = base64.b64decode(str(data.get("audio_b64") or ""), validate=False)
                if not raw:
                    raise ValueError("empty audio")
                samples, rate = sherpa_engine.decode_audio_file(
                    raw, str(data.get("filename") or "audio.wav"))
                text = sherpa_engine.transcribe_samples(
                    str(data.get("model_id") or ""), samples, rate,
                    language=str(data.get("language") or ""))
                self._send_json(200, {"text": text, "model_id": data.get("model_id")})
            elif path == "/api/stt-session/start":
                if sherpa_engine is None:
                    self._send_json(503, {"error": "sherpa_engine module failed to load"})
                    return
                data = self._read_json()
                session = sherpa_engine.SttSession(
                    str(data.get("model_id") or ""), language=str(data.get("language") or ""))
                session_id = uuid.uuid4().hex
                with _STT_SESSIONS_LOCK:
                    _STT_SESSIONS[session_id] = session
                self._send_json(200, {"session_id": session_id})
            elif path == "/api/stt-session/chunk":
                if sherpa_engine is None:
                    self._send_json(503, {"error": "sherpa_engine module failed to load"})
                    return
                data = self._read_json()
                with _STT_SESSIONS_LOCK:
                    session = _STT_SESSIONS.get(str(data.get("session_id") or ""))
                if session is None:
                    self._send_json(404, {"error": "unknown session"})
                    return
                pcm = base64.b64decode(str(data.get("pcm_b64") or ""), validate=False)
                text, endpoint = session.feed(pcm)
                self._send_json(200, {"text": text, "endpoint": endpoint})
            elif path == "/api/stt-session/stop":
                if sherpa_engine is None:
                    self._send_json(503, {"error": "sherpa_engine module failed to load"})
                    return
                data = self._read_json()
                with _STT_SESSIONS_LOCK:
                    session = _STT_SESSIONS.pop(str(data.get("session_id") or ""), None)
                if session is None:
                    self._send_json(404, {"error": "unknown session"})
                    return
                self._send_json(200, {"text": session.finish()})
            elif path == "/api/parse":
                data = self._read_json()
                filename = str(data.get("filename") or "document.txt")
                raw = base64.b64decode(str(data.get("content_b64") or ""), validate=False)
                if not raw:
                    raise ValueError("empty file")
                text = decode_bytes(raw)
                is_markdown = filename.lower().endswith((".md", ".markdown"))
                if is_markdown:
                    text = strip_markdown(text)
                chunks = chunk_text(text)
                self._send_json(200, {
                    "title": filename,
                    "text": text,
                    "lang": detect_language(text),
                    "chunks": chunks,
                    "stats": stats_for(text, chunks),
                })
            elif path == "/api/chunk":
                data = self._read_json()
                text = " ".join(str(data.get("text") or "").split())
                chunks = chunk_text(text)
                self._send_json(200, {
                    "text": text, "chunks": chunks, "stats": stats_for(text, chunks),
                })
            else:
                self._send_json(404, {"error": "not found"})
        except ValueError as exc:
            self._send_json(400, {"error": str(exc)})
        except RuntimeError as exc:  # engine not installed / model missing
            self._send_json(503, {"error": str(exc)})
        except Exception as exc:  # noqa: BLE001 - prototype: report, don't crash
            self._send_json(500, {"error": str(exc)})


def main():
    port = int(os.environ.get("PORT", "8088"))
    server = ThreadingHTTPServer(("0.0.0.0", port), Handler)
    print(f"speech-proto listening on 0.0.0.0:{port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        server.shutdown()


if __name__ == "__main__":
    main()
