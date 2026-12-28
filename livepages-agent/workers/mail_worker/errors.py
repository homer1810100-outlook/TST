"""Error type shared by the mail worker modules (codes are part of PROTOCOL.md)."""

from __future__ import annotations

CODES = frozenset({
    "invalid_params", "not_found", "account_not_open", "account_busy", "auth_error",
    "provider_requires_oauth", "tls_error", "network_error", "body_unavailable",
    "conflict", "internal",
})


class WorkerError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        assert code in CODES, code
        self.code = code
        self.message = message
