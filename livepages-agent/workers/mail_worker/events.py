"""Event output with coalescing: at most one mail_changed per (account, folder, kind) per 500 ms."""

from __future__ import annotations

import threading
import time
from typing import Callable

COALESCE_SEC = 0.5

Writer = Callable[[dict], None]


class Events:
    def __init__(self, writer: Writer) -> None:
        self._writer = writer
        self._lock = threading.Lock()
        self._last_sent: dict[tuple, float] = {}
        self._pending: dict[tuple, dict] = {}
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._flusher, name="events-flusher", daemon=True)
        self._thread.start()

    def emit(self, event: str, data: dict) -> None:
        if event != "mail_changed":
            self._writer({"event": event, "data": data})
            return
        key = (event, data.get("account_id"), data.get("folder_id"), data.get("kind"))
        now = time.monotonic()
        with self._lock:
            if now - self._last_sent.get(key, 0.0) >= COALESCE_SEC and key not in self._pending:
                self._last_sent[key] = now
                send = True
            else:
                self._pending[key] = data
                send = False
        if send:
            self._writer({"event": event, "data": data})

    def _flusher(self) -> None:
        while not self._stop.wait(COALESCE_SEC / 2):
            due: list[dict] = []
            now = time.monotonic()
            with self._lock:
                for key in list(self._pending):
                    if now - self._last_sent.get(key, 0.0) >= COALESCE_SEC:
                        self._last_sent[key] = now
                        due.append(self._pending.pop(key))
            for data in due:
                self._writer({"event": "mail_changed", "data": data})

    def close(self) -> None:
        self._stop.set()
        self._thread.join(timeout=1.0)
        with self._lock:
            leftovers = list(self._pending.values())
            self._pending.clear()
        for data in leftovers:
            self._writer({"event": "mail_changed", "data": data})
