"""Minimal threaded POP3 server for tests: USER PASS STAT LIST UIDL TOP RETR DELE RSET NOOP QUIT CAPA.

Like a real server it applies DELE only when the client says QUIT; a dropped connection rolls them back.
`drop_after_retr_bytes` makes RETR cut the connection in the middle of a message.
"""

from __future__ import annotations

import socket
import socketserver
import threading


class _Handler(socketserver.StreamRequestHandler):
    def handle(self):
        srv: "FakePop3Server" = self.server.owner          # type: ignore[attr-defined]
        w = lambda line: self.wfile.write(line.encode() + b"\r\n")  # noqa: E731
        w("+OK fake pop3 ready")
        authed_user, authed = None, False
        marked: set[int] = set()
        while True:
            line = self.rfile.readline()
            if not line:
                return
            parts = line.decode("utf-8", "replace").strip().split(" ")
            cmd = parts[0].upper()
            if cmd == "USER":
                authed_user = parts[1] if len(parts) > 1 else ""
                w("+OK")
            elif cmd == "PASS":
                if authed_user == srv.user and (parts[1] if len(parts) > 1 else "") == srv.password:
                    authed = True
                    w("+OK logged in")
                else:
                    w("-ERR invalid credentials")
            elif cmd == "CAPA":
                w("+OK")
                for c in ("TOP", "UIDL", "USER"):
                    w(c)
                w(".")
            elif not authed:
                w("-ERR not authenticated")
            elif cmd == "STAT":
                msgs = srv.snapshot()
                w(f"+OK {len(msgs)} {sum(len(m[1]) for m in msgs)}")
            elif cmd == "LIST":
                msgs = srv.snapshot()
                w("+OK")
                for i, (_, raw) in enumerate(msgs, 1):
                    w(f"{i} {len(raw)}")
                w(".")
            elif cmd == "UIDL":
                msgs = srv.snapshot()
                w("+OK")
                for i, (uidl, _) in enumerate(msgs, 1):
                    w(f"{i} {uidl}")
                w(".")
            elif cmd in ("TOP", "RETR"):
                msgs = srv.snapshot()
                n = int(parts[1])
                if not 1 <= n <= len(msgs) or n in marked:
                    w("-ERR no such message")
                    continue
                raw = msgs[n - 1][1]
                if cmd == "TOP":
                    raw = raw.split(b"\r\n\r\n", 1)[0] + b"\r\n\r\n"
                elif srv.drop_after_retr_bytes is not None:
                    self.wfile.write(b"+OK\r\n" + raw[: srv.drop_after_retr_bytes])
                    self.wfile.flush()
                    self.connection.shutdown(socket.SHUT_RDWR)
                    return
                body = raw.replace(b"\r\n.", b"\r\n..")
                if body.startswith(b"."):
                    body = b"." + body
                self.wfile.write(b"+OK\r\n" + body + (b"" if body.endswith(b"\r\n") else b"\r\n") + b".\r\n")
            elif cmd == "DELE":
                marked.add(int(parts[1]))
                w("+OK marked")
            elif cmd == "RSET":
                marked.clear()
                w("+OK")
            elif cmd == "NOOP":
                w("+OK")
            elif cmd == "QUIT":
                srv.delete_numbers(marked)
                w("+OK bye")
                return
            else:
                w("-ERR unknown command")


class FakePop3Server:
    def __init__(self, user: str = "pop", password: str = "secret") -> None:
        self.user, self.password = user, password
        self.drop_after_retr_bytes: int | None = None
        self._messages: list[tuple[str, bytes]] = []
        self._lock = threading.Lock()
        self._server = socketserver.ThreadingTCPServer(("127.0.0.1", 0), _Handler)
        self._server.daemon_threads = True
        self._server.owner = self                           # type: ignore[attr-defined]
        self.port = self._server.server_address[1]
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        self._server.shutdown()
        self._server.server_close()

    def add(self, uidl: str, raw: bytes) -> None:
        with self._lock:
            self._messages.append((uidl, raw))

    def uidls(self) -> list[str]:
        return [u for u, _ in self.snapshot()]

    def snapshot(self) -> list[tuple[str, bytes]]:
        with self._lock:
            return list(self._messages)

    def delete_numbers(self, numbers: set[int]) -> None:
        with self._lock:
            self._messages = [m for i, m in enumerate(self._messages, 1) if i not in numbers]

    def settings(self, **extra) -> dict:
        data = {"imap_host": "127.0.0.1", "imap_port": self.port, "imap_encryption": "none",
                "username": self.user, "allow_invalid_cert": False}
        data.update(extra)
        return data
