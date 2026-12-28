"""Starts a real IMAP server (pymap, in-memory backend) for integration tests.

pymap's own entry point registers POSIX signal handlers, which asyncio does not support on Windows,
so it is launched through a tiny wrapper that disables them.
"""

from __future__ import annotations

import os
import socket
import subprocess
import sys
import tempfile
import time

_RUNNER = """
import sys, asyncio
asyncio.AbstractEventLoop.add_signal_handler = lambda self, *a, **k: None
from pymap.main import main
port = sys.argv[1]
sys.argv = ['pymap', '--host', '127.0.0.1', '--port', port, '--no-tls', 'dict', '--demo-data']
sys.exit(main())
"""


def pymap_available() -> bool:
    try:
        import pymap  # noqa: F401
        return True
    except Exception:
        return False


class PymapServer:
    user = "demouser"
    password = "demopass"

    def __init__(self) -> None:
        self.port = 0
        self._proc: subprocess.Popen | None = None
        self._dir = tempfile.TemporaryDirectory()

    def start(self) -> None:
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            self.port = s.getsockname()[1]
        runner = os.path.join(self._dir.name, "run_pymap.py")
        with open(runner, "w", encoding="utf-8") as fh:
            fh.write(_RUNNER)
        self._proc = subprocess.Popen(
            [sys.executable, runner, str(self.port)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
        )
        deadline = time.time() + 20
        while time.time() < deadline:
            try:
                with socket.create_connection(("127.0.0.1", self.port), timeout=0.5):
                    return
            except OSError:
                if self._proc.poll() is not None:
                    raise RuntimeError("pymap exited during start")
                time.sleep(0.2)
        raise RuntimeError("pymap did not start in time")

    def stop(self) -> None:
        if self._proc is not None:
            self._proc.kill()
            self._proc.wait(timeout=10)
        self._dir.cleanup()

    def settings(self, **extra) -> dict:
        data = {
            "imap_host": "127.0.0.1", "imap_port": self.port, "imap_encryption": "none",
            "username": self.user, "allow_invalid_cert": False,
        }
        data.update(extra)
        return data
