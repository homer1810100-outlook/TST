#!/usr/bin/env python3
"""Sherpa-ONNX engine for the speech prototype.

The engine is optional: if the `sherpa-onnx` PyPI package is not installed
the server still runs and reports `available=False` (the browser engines in
the UI remain usable as a fallback). Language packs are *not* bundled —
the user installs them on demand from the catalog below (GitHub releases of
k2-fsa/sherpa-onnx), exactly like the future agent will do into data_dir.

Model families:
  tts-vits                Piper VITS voices (OfflineTtsVitsModelConfig)
  tts-kokoro              Kokoro multilingual (OfflineTtsKokoroModelConfig)
  stt-offline-whisper     Whisper tiny/base (OfflineRecognizer.from_whisper)
  stt-offline-transducer  GigaAM v3 RU (OfflineRecognizer.from_transducer)
  stt-streaming-transducer ZIPformer streaming RU/EN (OnlineRecognizer)
"""

import io
import os
import shutil
import subprocess
import tarfile
import threading
import urllib.request
import wave
from array import array
from pathlib import Path

ROOT = Path(__file__).resolve().parent
MODELS_DIR = ROOT / "models"
_RELEASES = "https://github.com/k2-fsa/sherpa-onnx/releases/download"


def _rel(tag, filename):
    return f"{_RELEASES}/{tag}/{filename}"


# ---------------------------------------------------------------------------
# Catalog of downloadable language packs (user installs them himself)
# ---------------------------------------------------------------------------

CATALOG = [
    # --- TTS: Piper VITS -------------------------------------------------
    {
        "id": "tts-ru-irina-medium", "kind": "tts-vits",
        "label": "Piper RU · Ирина (среднее качество)",
        "lang": "ru-RU", "size_mb": 64,
        "url": _rel("tts-models", "vits-piper-ru_RU-irina-medium.tar.bz2"),
        "desc": "Русский женский голос Piper, полный размер (не int8).",
    },
    {
        "id": "tts-ru-dmitri-medium", "kind": "tts-vits",
        "label": "Piper RU · Дмитрий (среднее качество)",
        "lang": "ru-RU", "size_mb": 64,
        "url": _rel("tts-models", "vits-piper-ru_RU-dmitri-medium.tar.bz2"),
        "desc": "Русский мужской голос Piper, полный размер.",
    },
    {
        "id": "tts-en-kristin-int8", "kind": "tts-vits",
        "label": "Piper EN · Kristin (int8, компактно)",
        "lang": "en-US", "size_mb": 19,
        "url": _rel("tts-models", "vits-piper-en_US-kristin-medium-int8.tar.bz2"),
        "extra_files": [
            {"name": "lexicon-en-us.txt", "url": _rel("tts-models", "lexicon-en-us.txt")},
        ],
        "desc": "Английский женский голос Piper (US), int8 — почти то же качество, втрое легче.",
    },
    {
        "id": "tts-en-amy-low-int8", "kind": "tts-vits",
        "label": "Piper EN · Amy low (int8, компактно)",
        "lang": "en-US", "size_mb": 20,
        "url": _rel("tts-models", "vits-piper-en_US-amy-low-int8.tar.bz2"),
        "extra_files": [
            {"name": "lexicon-en-us.txt", "url": _rel("tts-models", "lexicon-en-us.txt")},
        ],
        "desc": "Английский женский голос Piper (US), low-размер, int8.",
    },
    {
        "id": "tts-kokoro-multi-int8", "kind": "tts-kokoro",
        "label": "Kokoro multi-lang int8 (экспериментально)",
        "lang": "multi", "size_mb": 140,
        "url": _rel("tts-models", "kokoro-int8-multi-lang-v1_1.tar.bz2"),
        "desc": "Многоязычный Kokoro: десятки голосов, speaker id выбирает язык и голос. Качество выше Piper, интеграция сложнее — помечен экспериментальным.",
    },
    # --- STT offline ------------------------------------------------------
    {
        "id": "stt-whisper-tiny", "kind": "stt-offline-whisper",
        "label": "Whisper tiny (мультиязычный, быстрый)",
        "lang": "multi", "size_mb": 110,
        "url": _rel("asr-models", "sherpa-onnx-whisper-tiny.tar.bz2"),
        "desc": "Файлы и финальный проход диктовки. Быстрый, точность средняя; языки RU/EN и десятки других.",
    },
    {
        "id": "stt-whisper-base", "kind": "stt-offline-whisper",
        "label": "Whisper base (мультиязычный, точнее)",
        "lang": "multi", "size_mb": 197,
        "url": _rel("asr-models", "sherpa-onnx-whisper-base.tar.bz2"),
        "desc": "Файлы и финальный проход диктовки. Точнее tiny, заметно тяжелее (CPU).",
    },
    {
        "id": "stt-gigaam-v3-ru", "kind": "stt-offline-transducer",
        "label": "GigaAM v3 (RU, офлайн)",
        "lang": "ru-RU", "size_mb": 159,
        "url": _rel("asr-models", "sherpa-onnx-nemo-transducer-giga-am-v3-russian-2025-12-16.tar.bz2"),
        "desc": "Русская офлайн-модель Сбербанка под sherpa-onnx: высокая точность на русском, без стриминга.",
    },
    # --- STT streaming (realtime) -----------------------------------------
    {
        "id": "stt-zipformer-ru-stream-int8", "kind": "stt-streaming-transducer",
        "label": "ZIPformer small RU int8 (стриминг)",
        "lang": "ru-RU", "size_mb": 22,
        "url": _rel("asr-models", "sherpa-onnx-streaming-zipformer-small-ru-vosk-int8-2025-08-16.tar.bz2"),
        "desc": "Компактная русская стриминговая модель: промежуточный текст по мере речи, 22 МБ.",
    },
    {
        "id": "stt-zipformer-en-20m-stream", "kind": "stt-streaming-transducer",
        "label": "ZIPformer EN 20M (стриминг)",
        "lang": "en-US", "size_mb": 121,
        "url": _rel("asr-models", "sherpa-onnx-streaming-zipformer-en-20M-2023-02-17.tar.bz2"),
        "desc": "Английская стриминговая модель ZIPformer (20M параметров).",
    },
]

CATALOG_BY_ID = {p["id"]: p for p in CATALOG}

try:
    import sherpa_onnx  # noqa: F401

    SHERPA_AVAILABLE = True
    SHERPA_VERSION = getattr(sherpa_onnx, "__version__", "?")
    SHERPA_IMPORT_ERROR = ""
except Exception as exc:  # noqa: BLE001 - engine is optional by design
    sherpa_onnx = None
    SHERPA_AVAILABLE = False
    SHERPA_VERSION = ""
    SHERPA_IMPORT_ERROR = str(exc)


def ffmpeg_exe():
    env = os.environ.get("FFMPEG")
    if env and Path(env).is_file():
        return env
    found = shutil.which("ffmpeg")
    if found:
        return found
    try:
        import imageio_ffmpeg  # optional wheel with a static ffmpeg binary

        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:  # noqa: BLE001
        return None


# ---------------------------------------------------------------------------
# File discovery inside an extracted pack
# ---------------------------------------------------------------------------

def _find(pack_dir: Path, patterns):
    for pattern in patterns:
        hits = sorted(pack_dir.rglob(pattern))
        hits = [h for h in hits if h.is_file() and h.stat().st_size > 0]
        if hits:
            # Prefer the shallowest hit (the pack's own folder, not fixtures).
            return min(hits, key=lambda p: (len(p.parts), str(p)))
    return None


def _expected_files(pack):
    kind = pack["kind"]
    if kind == "tts-vits":
        return ["*.onnx", "tokens.txt"]
    if kind == "tts-kokoro":
        return ["*.onnx", "voices.bin", "tokens.txt"]
    if kind == "stt-offline-whisper":
        return ["*encoder*.onnx", "*decoder*.onnx", "*tokens.txt"]
    return ["*encoder*.onnx", "*decoder*.onnx", "*joiner*.onnx", "tokens.txt"]


def pack_dir(pack_id) -> Path:
    return MODELS_DIR / pack_id


def pack_installed(pack) -> bool:
    base = pack_dir(pack["id"])
    if not base.is_dir():
        return False
    return all(_find(base, [pat]) is not None for pat in _expected_files(pack))


def _infer_kind(base: Path):
    """Classify a manually dropped model folder by the files inside it."""
    if _find(base, ["*encoder*.onnx"]) and _find(base, ["*decoder*.onnx"]):
        if _find(base, ["*joiner*.onnx"]):
            if "stream" in base.name.lower():
                return "stt-streaming-transducer"
            return "stt-offline-transducer"
        return "stt-offline-whisper"
    if _find(base, ["voices.bin"]) and _find(base, ["*.onnx"]):
        return "tts-kokoro"
    if _find(base, ["*.onnx"]) and (_find(base, ["tokens.txt"]) or _find(base, ["*.onnx.json"])):
        return "tts-vits"
    return None


def _dir_size_mb(base: Path):
    total = 0
    for root, _dirs, files in os.walk(base):
        for name in files:
            try:
                total += os.path.getsize(os.path.join(root, name))
            except OSError:
                pass
    return round(total / 1048576, 1)


def discover_custom_packs():
    """User-dropped packs in models/ that are not part of the catalog.

    Anything a user puts into models/<folder>/ with a recognizable layout
    (extracted sherpa tarball, or a Hugging Face Piper voice .onnx +
    .onnx.json) shows up as an installable-by-hand pack in the UI.
    """
    out = []
    if not MODELS_DIR.is_dir():
        return out
    for child in sorted(MODELS_DIR.iterdir()):
        if not child.is_dir() or child.name in CATALOG_BY_ID or child.name.startswith("."):
            continue
        kind = _infer_kind(child)
        if not kind:
            continue
        out.append({
            "id": child.name, "kind": kind,
            "label": f"Свой пакет: {child.name}",
            "lang": "custom", "size_mb": _dir_size_mb(child),
            "desc": f"Вручную положенная модель (models/{child.name}/). "
                    "tokens.txt при отсутствии генерируется из .onnx.json; "
                    "espeak-ng-data берётся из соседнего Piper-пакета или piper-tts.",
            "custom": True, "installed": True, "loaded": child.name in _ENGINES,
        })
    return out


def catalog_status():
    out = []
    for pack in CATALOG:
        item = {k: pack[k] for k in ("id", "kind", "label", "lang", "size_mb", "desc")}
        item["custom"] = False
        item["installed"] = pack_installed(pack)
        item["loaded"] = pack["id"] in _ENGINES
        out.append(item)
    out.extend(discover_custom_packs())
    return out


# ---------------------------------------------------------------------------
# Download / install (background, with progress state)
# ---------------------------------------------------------------------------

_install_lock = threading.Lock()
_install_state = {}  # id -> {status, received, total, error}


def install_status(pack_id=None):
    with _install_lock:
        if pack_id:
            return dict(_install_state.get(pack_id, {"status": "idle"}))
        return {k: dict(v) for k, v in _install_state.items()}


def _download(url, dest: Path, pack_id):
    req = urllib.request.Request(url, headers={"User-Agent": "livepages-speech-proto"})
    received = 0
    with urllib.request.urlopen(req, timeout=120) as resp, open(dest, "wb") as fh:
        total = int(resp.headers.get("Content-Length") or 0)
        with _install_lock:
            _install_state[pack_id].update({"total": total, "received": 0})
        while True:
            chunk = resp.read(1024 * 256)
            if not chunk:
                break
            fh.write(chunk)
            received += len(chunk)
            with _install_lock:
                _install_state[pack_id]["received"] = received


def _safe_extract(tar_path: Path, dest: Path):
    dest.mkdir(parents=True, exist_ok=True)
    root = dest.resolve()
    with tarfile.open(tar_path, "r:*") as tar:
        for member in tar.getmembers():
            target = (dest / member.name).resolve()
            if root not in target.parents and target != root:
                raise ValueError(f"unsafe path in archive: {member.name}")
        tar.extractall(dest)


def install_pack_async(pack_id):
    pack = CATALOG_BY_ID.get(pack_id)
    if not pack:
        raise ValueError("unknown pack")
    with _install_lock:
        current = _install_state.get(pack_id, {})
        if current.get("status") in ("downloading", "extracting"):
            return "already-running"
        _install_state[pack_id] = {"status": "downloading", "received": 0, "total": 0, "error": ""}

    def run():
        tmp_tar = MODELS_DIR / f".{pack_id}.tar.bz2.part"
        try:
            MODELS_DIR.mkdir(parents=True, exist_ok=True)
            _download(pack["url"], tmp_tar, pack_id)
            with _install_lock:
                _install_state[pack_id]["status"] = "extracting"
            dest = pack_dir(pack_id)
            if dest.exists():
                shutil.rmtree(dest)
            _safe_extract(tmp_tar, dest)
            for extra in pack.get("extra_files", []):
                _download(extra["url"], dest / extra["name"], pack_id)
            if not pack_installed(pack):
                raise ValueError(
                    "package extracted, but expected model files were not found; "
                    "check the archive layout for the installed sherpa-onnx version")
            with _install_lock:
                _install_state[pack_id]["status"] = "done"
        except Exception as exc:  # noqa: BLE001 - reported to the UI
            with _install_lock:
                _install_state[pack_id].update({"status": "error", "error": str(exc)})
        finally:
            try:
                tmp_tar.unlink(missing_ok=True)
            except OSError:
                pass

    threading.Thread(target=run, daemon=True, name=f"install-{pack_id}").start()
    return "started"


# ---------------------------------------------------------------------------
# Engine loading (lazy, cached per pack)
# ---------------------------------------------------------------------------

_ENGINES = {}
_ENGINES_LOCK = threading.Lock()
_GENERATE_LOCK = threading.Lock()


def _require_engine(pack):
    if not SHERPA_AVAILABLE:
        raise RuntimeError(
            f"sherpa-onnx is not installed ({SHERPA_IMPORT_ERROR}). "
            "Install it with: pip install sherpa-onnx")
    if pack.get("custom"):
        return  # discovery already validated the layout
    if not pack_installed(pack):
        raise RuntimeError(f"language pack '{pack['id']}' is not installed")


def _sherpa_major():
    try:
        return int(str(SHERPA_VERSION).split(".")[0])
    except Exception:  # noqa: BLE001
        return 0


def _find_espeak_data_dir(base: Path, prefer_in=None):
    """Locate the espeak-ng-data directory for a pack.

    sherpa-onnx 1.x expects `data_dir` to point *directly* at the
    espeak-ng-data folder itself (it validates data_dir/phontab etc.).
    Archive layouts vary (folder inside the model dir or at pack root),
    so search recursively, preferring hits near the model file. Hand-made
    Piper voice folders (Hugging Face .onnx/.onnx.json) have no espeak
    data of their own: fall back to any other installed pack under
    models/, then to the espeak-ng-data bundled with the piper-tts wheel.
    """
    hits = [p for p in base.rglob("espeak-ng-data") if p.is_dir()]
    if not hits and MODELS_DIR.is_dir():
        hits = [p for p in MODELS_DIR.rglob("espeak-ng-data") if p.is_dir()]
    if hits:
        if prefer_in is not None:
            near = [p for p in hits if prefer_in in p.parents or p.parent == prefer_in]
            if near:
                hits = near

        def _score(p):
            # Prefer full Piper-pack data (all espeak voices) over trimmed
            # ones (e.g. Kokoro ships a reduced espeak-ng-data). Judge by
            # the whole path: a pack id like "tts-kokoro-..." must not win
            # just for containing "tts-", and the nested
            # "vits-piper-..." folder inside a pack is the strong signal.
            joined = "/".join(str(part).lower() for part in p.parts)
            if "kokoro" in joined:
                rank = 100
            elif "piper" in joined or "vits" in joined:
                rank = 0
            elif "dmitri" in joined or "irina" in joined or "tts-ru" in joined:
                rank = 1
            elif "tts" in joined:
                rank = 2
            else:
                rank = 3
            return (rank, len(p.parts), str(p))

        return min(hits, key=_score)
    try:
        import piper_tts

        bundled = Path(piper_tts.__file__).resolve().parent / "espeak-ng-data"
        if (bundled / "phontab").is_file():
            return bundled
    except Exception:  # noqa: BLE001 - piper-tts is an optional fallback
        pass
    return None


def _generate_tokens_from_piper_json(model: Path):
    """Hugging Face Piper voices ship .onnx + .onnx.json (phoneme_id_map)
    but no tokens.txt. Generate the sherpa tokens.txt next to the model:
    one `<symbol> <id>` line per single-codepoint symbol; the space symbol
    is written as a bare id line (that is how sherpa's reader encodes it).
    Multi-codepoint symbols are skipped — sherpa's reader rejects them.
    Returns the tokens.txt path or None.
    """
    config_path = model.with_name(model.name + ".json")
    if not config_path.is_file():
        return None
    try:
        import json as _json

        data = _json.loads(config_path.read_text(encoding="utf-8"))
        id_map = data.get("phoneme_id_map") or {}
    except Exception:  # noqa: BLE001
        return None
    entries = []
    for symbol, ids in id_map.items():
        if not ids:
            continue
        token_id = int(ids[0])
        if symbol == " ":
            entries.append((token_id, f"{token_id}"))
        elif len(symbol) == 1:
            entries.append((token_id, f"{symbol} {token_id}"))
        # multi-codepoint symbols: skipped (sherpa token reader is 1 char wide)
    if not entries:
        return None
    entries.sort()
    out = model.parent / "tokens.txt"
    try:
        out.write_text("\n".join(line for _id, line in entries) + "\n", encoding="utf-8")
    except OSError:
        return None
    return out


def _read_varint(data: bytes, pos: int):
    result = 0
    shift = 0
    while pos < len(data):
        byte = data[pos]
        pos += 1
        result |= (byte & 0x7F) << shift
        if not byte & 0x80:
            return result, pos
        shift += 7
    raise ValueError("truncated varint")


def _encode_varint(value: int) -> bytes:
    out = bytearray()
    while True:
        byte = value & 0x7F
        value >>= 7
        if value:
            out.append(byte | 0x80)
        else:
            out.append(byte)
            return bytes(out)


def _parse_string_string_entry(chunk: bytes):
    """Strictly parse a StringStringEntryProto chunk {key=1, value=2}.
    Returns (key, value) or (None, None) if the chunk does not tile
    exactly as a well-formed entry."""
    key = value = ""
    inner = 0
    while inner < len(chunk):
        try:
            itag, inner = _read_varint(chunk, inner)
        except ValueError:
            return None, None
        ifield, iwire = itag >> 3, itag & 7
        if iwire != 2 or ifield not in (1, 2):
            return None, None
        try:
            ilen, inner = _read_varint(chunk, inner)
        except ValueError:
            return None, None
        if inner + ilen > len(chunk):
            return None, None
        text = chunk[inner:inner + ilen].decode("utf-8", errors="replace")
        inner += ilen
        if ifield == 1:
            key = text
        else:
            value = text
    if inner != len(chunk) or not key:
        return None, None
    return key, value


def _scan_model_fields(data: bytes):
    """Walk the top-level fields of a ModelProto.

    Returns (segments, props): segments is a list of
    (field, start, end, key, value) byte spans tiling the whole message
    (key/value set only for strictly parsed field-14 metadata entries),
    props is the metadata dict with last-entry-wins semantics (the same
    way ONNX Runtime builds its custom metadata map). Raises ValueError
    if the message does not tile cleanly.
    """
    segments = []
    props = {}
    pos = 0
    size = len(data)
    while pos < size:
        start = pos
        tag, pos = _read_varint(data, pos)
        field, wire = tag >> 3, tag & 7
        if wire == 0:
            _v, pos = _read_varint(data, pos)
            segments.append((field, start, pos, None, None))
            continue
        if wire == 1:
            pos += 8
            if pos > size:
                raise ValueError("fixed64 field overruns model")
            segments.append((field, start, pos, None, None))
            continue
        if wire == 5:
            pos += 4
            if pos > size:
                raise ValueError("fixed32 field overruns model")
            segments.append((field, start, pos, None, None))
            continue
        if wire != 2:
            raise ValueError(f"unsupported wire type {wire}")
        length, pos = _read_varint(data, pos)
        end = pos + length
        if end > size:
            raise ValueError("length-delimited field overruns model")
        key = value = None
        if field == 14:
            key, value = _parse_string_string_entry(data[pos:end])
        segments.append((field, start, end, key, value))
        if key:
            props[key] = value or ""
        pos = end
    if pos != size:
        raise ValueError("trailing bytes after last field")
    return segments, props


def _read_metadata_props(data: bytes):
    """Lenient parse of ModelProto.metadata_props (field 14) from raw
    protobuf bytes. Pure wire-format walk — no onnx library needed."""
    props = {}
    pos = 0
    while pos < len(data):
        try:
            tag, pos = _read_varint(data, pos)
        except ValueError:
            break
        field, wire = tag >> 3, tag & 7
        if wire == 0:
            try:
                _v, pos = _read_varint(data, pos)
            except ValueError:
                break
            continue
        if wire == 1:
            pos += 8
            continue
        if wire == 5:
            pos += 4
            continue
        if wire != 2:
            break
        try:
            length, pos = _read_varint(data, pos)
        except ValueError:
            break
        chunk = data[pos:pos + length]
        pos += length
        if field != 14:
            continue
        key, value = _parse_string_string_entry(chunk)
        if key:
            props[key] = value or ""
    return props


def _encode_metadata_entry(key: str, value: str) -> bytes:
    entry = b""
    for sub_field, text in ((1, key), (2, value)):
        raw = text.encode("utf-8")
        entry += _encode_varint((sub_field << 3) | 2) + _encode_varint(len(raw)) + raw
    return _encode_varint((14 << 3) | 2) + _encode_varint(len(entry)) + entry


def _append_metadata_props(data: bytes, additions) -> bytes:
    """Append metadata_props entries. Repeated fields may appear anywhere
    in a protobuf message, so appending at EOF is valid and leaves the
    graph/IR/opset bytes completely untouched."""
    out = bytearray(data)
    for key, value in additions.items():
        if value:
            out += _encode_metadata_entry(key, value)
    return bytes(out)


def _wanted_vits_metadata(piper_cfg, existing):
    """Metadata sherpa needs, taken from a Piper .onnx.json config.

    Real Piper configs nest the values: sample_rate lives under
    "audio" ({"audio": {"sample_rate": 22050, ...}}) and the espeak
    voice under "espeak" ({"espeak": {"voice": "ru"}}) — reading only a
    top-level "sample_rate" (which real configs do not have) silently
    produced an empty value and sherpa died with
    "'sample_rate' does not exist in the metadata". Flat keys are still
    accepted for older/other configs.
    """
    def _int_str(value):
        try:
            return str(int(value))
        except (TypeError, ValueError):
            try:
                return str(int(float(value)))
            except (TypeError, ValueError):
                return str(value).strip()

    audio = piper_cfg.get("audio") if isinstance(piper_cfg.get("audio"), dict) else {}
    espeak = piper_cfg.get("espeak") if isinstance(piper_cfg.get("espeak"), dict) else {}

    sample_rate = piper_cfg.get("sample_rate") or audio.get("sample_rate")
    voice_cfg = str(espeak.get("voice") or "").strip()

    language_raw = piper_cfg.get("language") or ""
    if isinstance(language_raw, dict):
        language = str(language_raw.get("code") or language_raw.get("family") or "")
    else:
        language = str(language_raw)
    if not language and voice_cfg:
        language = voice_cfg.replace("_", "-").split("-")[0]

    speakers = (piper_cfg.get("speakers") or piper_cfg.get("speaker_id_map") or {})
    wanted = {}
    if sample_rate:
        wanted["sample_rate"] = _int_str(sample_rate)
    wanted["n_speakers"] = _int_str(
        piper_cfg.get("num_speakers") or len(speakers) or 1)
    if language:
        wanted["language"] = language
    wanted["comment"] = "piper"
    if voice_cfg:
        # espeak voice for phonemization comes from this metadata key.
        wanted["voice"] = voice_cfg
    elif not existing.get("voice") and language:
        wanted["voice"] = language.replace("_", "-").lower()
    return wanted


def _ensure_sherpa_vits_metadata(model: Path):
    """Raw Hugging Face Piper .onnx files lack (or carry broken/empty
    values for) the custom metadata keys sherpa-onnx requires at load
    (sample_rate, n_speakers, language, comment containing 'piper',
    plus 'voice' selecting the espeak-ng voice) — missing keys make
    sherpa exit the process. Catalog sherpa archives have these
    injected by their converter; for hand-dropped voices, write a
    patched sibling copy (`<name>.sherpa.onnx`) carrying the values
    from the Piper .onnx.json config.

    The graph itself is never re-serialized: existing entries for the
    wanted keys are dropped at the protobuf-field level and the correct
    entries are appended, so IR/opset/graph bytes stay as shipped and
    stale/empty/duplicate entries in the original cannot shadow the
    values sherpa needs. The original file is left untouched.
    Returns the path sherpa should load (patched copy or original).
    """
    patched = model.with_name(model.stem + ".sherpa.onnx")
    config_path = model.with_name(model.name + ".json")
    if not config_path.is_file():
        return model
    try:
        import json as _json

        piper_cfg = _json.loads(config_path.read_text(encoding="utf-8"))
        raw = model.read_bytes()
    except Exception:  # noqa: BLE001 - let sherpa report the real problem
        return model

    try:
        segments, existing = _scan_model_fields(raw)
    except Exception:  # noqa: BLE001 - fall back to append-only patching
        segments, existing = None, _read_metadata_props(raw)

    wanted = _wanted_vits_metadata(piper_cfg, existing)
    relevant = {k: existing[k] for k in
                ("sample_rate", "n_speakers", "language", "comment", "voice")
                if k in existing}
    print(f"[sherpa] VITS metadata for {model.name}: "
          f"existing={relevant} wanted={wanted}", flush=True)
    if "sample_rate" not in wanted and not existing.get("sample_rate"):
        print(f"[sherpa] WARNING: no sample_rate found in {config_path.name} "
              f"(top-level keys: {sorted(piper_cfg)}); sherpa will fail to "
              "load this voice", flush=True)
        return model

    # Reuse an up-to-date patched copy instead of rewriting 60+ MB.
    try:
        if (patched.is_file()
                and patched.stat().st_mtime >= model.stat().st_mtime):
            _segs, patched_props = _scan_model_fields(patched.read_bytes())
            if all(patched_props.get(k) == v for k, v in wanted.items()):
                return patched
    except Exception:  # noqa: BLE001 - regenerate below
        pass

    try:
        if segments is not None:
            kept = b"".join(
                raw[start:end]
                for _field, start, end, key, _value in segments
                if key not in wanted
            )
            out = kept + b"".join(
                _encode_metadata_entry(k, v) for k, v in wanted.items())
        else:
            out = _append_metadata_props(raw, wanted)
        patched.write_bytes(out)
    except OSError:
        return model
    print(f"[sherpa] patched VITS metadata for {model.name} -> {patched.name} "
          f"(wrote: {', '.join(wanted)})", flush=True)
    return patched


def _tts_vits_paths(base: Path):
    # Always start from the original model file: _ensure_... decides
    # whether the existing patched sibling is still valid or must be
    # regenerated (a stale patch from an older buggy build must not win).
    originals = [p for p in base.rglob("*.onnx")
                 if p.is_file() and not p.name.endswith(".sherpa.onnx")]
    model = min(originals, key=lambda p: (len(p.parts), str(p))) if originals else None
    tokens = _find(base, ["tokens.txt"])
    if tokens is None and model is not None:
        tokens = _generate_tokens_from_piper_json(model)
    if model is not None:
        model = _ensure_sherpa_vits_metadata(model)
    lexicon = _find(base, ["lexicon*.txt"])
    espeak_dir = _find_espeak_data_dir(base, prefer_in=model.parent if model else None)
    return {
        "model": model,
        "tokens": tokens,
        "lexicon": lexicon,
        "data_dir": str(espeak_dir) if espeak_dir else "",
    }


def _load_tts(pack):
    base = pack_dir(pack["id"])
    if pack["kind"] == "tts-vits":
        paths = _tts_vits_paths(base)
        if _sherpa_major() >= 2 and not paths["lexicon"]:
            # sherpa-onnx 2.x removed the espeak-ng frontend (data_dir is
            # ignored there): Piper packs then need phoneme_codepoints from
            # the caller or a lexicon. The 1.x line uses the espeak-ng-data
            # shipped inside the piper archives, which is what we support.
            raise RuntimeError(
                "sherpa-onnx 2.x cannot use this Piper pack: it removed the "
                "espeak-ng frontend, so there is no lexicon/phonemizer for "
                "raw text. Downgrade the engine with: "
                'pip install "sherpa-onnx==1.13.8" '
                "(then restart the server; downloaded packs stay in place)")
        print(f"[sherpa] TTS {pack['id']}: model={paths['model']} "
              f"tokens={paths['tokens']} lexicon={paths['lexicon'] or '-'} "
              f"data_dir={paths['data_dir'] or '-'}", flush=True)
        cfg = sherpa_onnx.OfflineTtsConfig(
            model=sherpa_onnx.OfflineTtsModelConfig(
                vits=sherpa_onnx.OfflineTtsVitsModelConfig(
                    model=str(paths["model"]),
                    lexicon=str(paths["lexicon"]) if paths["lexicon"] else "",
                    tokens=str(paths["tokens"] or ""),
                    data_dir=paths["data_dir"],
                ),
                num_threads=2, provider="cpu", debug=False,
            ),
            max_num_sentences=1,
        )
    elif pack["kind"] == "tts-kokoro":
        model = _find(base, ["model.onnx", "*.onnx"])
        voices = _find(base, ["voices.bin"])
        tokens = _find(base, ["tokens.txt"]) or ""
        lexicons = sorted(base.rglob("lexicon*.txt"))
        espeak_dir = _find_espeak_data_dir(base, prefer_in=model.parent if model else None)
        cfg = sherpa_onnx.OfflineTtsConfig(
            model=sherpa_onnx.OfflineTtsModelConfig(
                kokoro=sherpa_onnx.OfflineTtsKokoroModelConfig(
                    model=str(model),
                    voices=str(voices),
                    tokens=str(tokens),
                    lexicon=",".join(str(p) for p in lexicons),
                    data_dir=str(espeak_dir) if espeak_dir else "",
                ),
                num_threads=2, provider="cpu", debug=False,
            ),
            max_num_sentences=1,
        )
    else:
        raise RuntimeError(f"pack {pack['id']} is not a TTS pack")
    if not cfg.validate():
        raise RuntimeError(f"sherpa-onnx rejected the TTS config for {pack['id']}")
    return sherpa_onnx.OfflineTts(cfg)


def _load_offline_recognizer(pack, language=""):
    base = pack_dir(pack["id"])
    encoder = _find(base, ["*encoder*.onnx"])
    decoder = _find(base, ["*decoder*.onnx"])
    tokens = _find(base, ["*tokens.txt"])
    if pack["kind"] == "stt-offline-whisper":
        lang = (language or "").split("-")[0].lower()  # ru-RU -> ru, en-US -> en
        if ".en" in encoder.name.lower():
            lang = "en"
        return sherpa_onnx.OfflineRecognizer.from_whisper(
            encoder=str(encoder), decoder=str(decoder), tokens=str(tokens),
            language=lang, task="transcribe", num_threads=2, debug=False,
        )
    joiner = _find(base, ["*joiner*.onnx"])
    return sherpa_onnx.OfflineRecognizer.from_transducer(
        encoder=str(encoder), decoder=str(decoder), joiner=str(joiner),
        tokens=str(tokens), num_threads=2, sample_rate=16000, feature_dim=80,
        debug=False,
    )


def _load_online_recognizer(pack):
    base = pack_dir(pack["id"])
    encoder = _find(base, ["*encoder*.onnx"])
    decoder = _find(base, ["*decoder*.onnx"])
    joiner = _find(base, ["*joiner*.onnx"])
    tokens = _find(base, ["tokens.txt", "*tokens.txt"])
    return sherpa_onnx.OnlineRecognizer.from_transducer(
        tokens=str(tokens), encoder=str(encoder), decoder=str(decoder),
        joiner=str(joiner), num_threads=2, sample_rate=16000, feature_dim=80,
        enable_endpoint_detection=True, debug=False,
    )


def _cached_engine(pack, loader):
    key = pack["id"]
    with _ENGINES_LOCK:
        if key not in _ENGINES:
            _ENGINES[key] = loader()
        return _ENGINES[key]


def get_engine(pack_id, language=""):
    pack = CATALOG_BY_ID.get(pack_id)
    if not pack:
        for custom in discover_custom_packs():
            if custom["id"] == pack_id:
                pack = custom
                break
    if not pack:
        raise ValueError("unknown pack")
    _require_engine(pack)
    kind = pack["kind"]
    if kind.startswith("tts-"):
        return pack, _cached_engine(pack, lambda: _load_tts(pack))
    if kind == "stt-streaming-transducer":
        return pack, _cached_engine(pack, lambda: _load_online_recognizer(pack))
    return pack, _cached_engine(pack, lambda: _load_offline_recognizer(pack, language))


# ---------------------------------------------------------------------------
# Synthesis helpers
# ---------------------------------------------------------------------------

def synthesize(pack_id, text, sid=0, speed=1.0):
    """Synthesize one chunk. Returns (samples list[float] in [-1,1], sample_rate)."""
    pack, tts = get_engine(pack_id)
    gen = sherpa_onnx.GenerationConfig()
    gen.sid = int(sid or 0)
    gen.speed = float(speed or 1.0)
    gen.silence_scale = 0.2
    with _GENERATE_LOCK:
        audio = tts.generate(text, gen)
    samples = audio.samples
    if hasattr(samples, "tolist"):
        samples = samples.tolist()
    return [float(s) for s in samples], int(audio.sample_rate)


def samples_to_wav_bytes(samples, sample_rate):
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        frames = array("h", (max(-32767, min(32767, int(s * 32767))) for s in samples))
        if frames.itemsize != 2:  # pragma: no cover - 'h' is 2 bytes on all targets
            raise RuntimeError("unexpected int16 size")
        wf.writeframes(frames.tobytes())
    return buf.getvalue()


def concat_wav_bytes(parts):
    """parts: list of (samples, sample_rate) -> single wav, gaps of silence."""
    if not parts:
        raise ValueError("no audio parts")
    rate = parts[0][1]
    gap = [0.0] * int(rate * 0.15)
    merged = []
    for i, (samples, sr) in enumerate(parts):
        if sr != rate:
            raise ValueError("sample rate mismatch between chunks")
        if i:
            merged.extend(gap)
        merged.extend(samples)
    return samples_to_wav_bytes(merged, rate)


# ---------------------------------------------------------------------------
# Audio file decoding (for uploaded recordings)
# ---------------------------------------------------------------------------

def decode_audio_file(raw: bytes, filename: str):
    """Decode any ffmpeg-readable audio to (float samples, 16000)."""
    exe = ffmpeg_exe()
    if not exe:
        raise RuntimeError(
            "ffmpeg is required to decode uploaded audio; install ffmpeg "
            "or the imageio-ffmpeg wheel (pip install imageio-ffmpeg)")
    suffix = Path(filename or "audio.wav").suffix.lower()
    if suffix not in {".wav", ".mp3", ".ogg", ".webm", ".m4a", ".opus", ".flac"}:
        suffix = ".wav"
    tmp = MODELS_DIR / f".upload{suffix}"
    MODELS_DIR.mkdir(parents=True, exist_ok=True)
    tmp.write_bytes(raw)
    try:
        proc = subprocess.run(
            [exe, "-v", "error", "-i", str(tmp), "-f", "f32le",
             "-ac", "1", "-ar", "16000", "-"],
            capture_output=True, timeout=600, check=False,
        )
    finally:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
    if proc.returncode != 0 or not proc.stdout:
        raise RuntimeError(f"ffmpeg could not decode the audio: {proc.stderr.decode(errors='replace')[:300]}")
    samples = array("f")
    samples.frombytes(proc.stdout[: len(proc.stdout) - (len(proc.stdout) % 4)])
    if samples.itemsize != 4:  # pragma: no cover
        raise RuntimeError("unexpected float size")
    return list(samples), 16000


def transcribe_samples(pack_id, samples, sample_rate=16000, language=""):
    pack, recognizer = get_engine(pack_id, language=language)
    if pack["kind"] == "stt-streaming-transducer":
        raise RuntimeError("streaming pack used for offline transcription; pick an offline pack")
    stream = recognizer.create_stream()
    stream.accept_waveform(int(sample_rate), samples)
    recognizer.decode_stream(stream)
    return (stream.result.text or "").strip()


# ---------------------------------------------------------------------------
# Realtime sessions (browser PCM16 chunks -> sherpa)
# ---------------------------------------------------------------------------

class SttSession:
    def __init__(self, pack_id, language=""):
        self.pack_id = pack_id
        self.pack, self.recognizer = get_engine(pack_id, language=language)
        self.stream = None
        self.buffer = []  # float samples, offline fallback accumulation
        if self.pack["kind"] == "stt-streaming-transducer":
            self.stream = self.recognizer.create_stream()

    def feed(self, pcm16: bytes):
        """Accept int16le mono 16kHz PCM. Returns (text, endpoint_reached)."""
        ints = array("h")
        ints.frombytes(pcm16[: len(pcm16) - (len(pcm16) % 2)])
        floats = [v / 32768.0 for v in ints]
        if self.stream is not None:
            self.stream.accept_waveform(16000, floats)
            self.buffer.extend(floats)
            while self.recognizer.is_ready(self.stream):
                self.recognizer.decode_stream(self.stream)
            text = (self.recognizer.get_result(self.stream) or "").strip()
            endpoint = False
            try:
                endpoint = bool(self.recognizer.is_endpoint(self.stream))
            except Exception:  # noqa: BLE001
                endpoint = False
            if endpoint:
                self.recognizer.reset(self.stream)
                self.buffer = []
            return text, endpoint
        # Offline recognizer: decode the accumulated audio each chunk.
        self.buffer.extend(floats)
        if len(self.buffer) < 1600:  # <0.1s, wait for more
            return "", False
        return transcribe_samples(self.pack_id, list(self.buffer), 16000), False

    def finish(self):
        if self.stream is not None:
            # Tail padding lets the transducer flush final tokens.
            self.stream.accept_waveform(16000, [0.0] * 8000)
            self.stream.input_finished()
            while self.recognizer.is_ready(self.stream):
                self.recognizer.decode_stream(self.stream)
            text = (self.recognizer.get_result(self.stream) or "").strip()
            self.stream = None
            return text
        if self.buffer:
            return transcribe_samples(self.pack_id, list(self.buffer), 16000)
        return ""


def engine_status():
    warning = ""
    if SHERPA_AVAILABLE and _sherpa_major() >= 2:
        warning = (
            "sherpa-onnx 2.x установлен: в нём удалён espeak-фронтенд, поэтому "
            "Piper-пакетам без лексикона нужен движок 1.13.x. Выполните "
            'pip install "sherpa-onnx==1.13.8" и перезапустите сервер '
            "(скачанные пакеты на месте, заново скачивать не надо).")
    return {
        "sherpa_available": SHERPA_AVAILABLE,
        "sherpa_version": SHERPA_VERSION,
        "sherpa_import_error": SHERPA_IMPORT_ERROR,
        "sherpa_warning": warning,
        "ffmpeg_available": ffmpeg_exe() is not None,
        "models": catalog_status(),
        "installs": install_status(),
    }
