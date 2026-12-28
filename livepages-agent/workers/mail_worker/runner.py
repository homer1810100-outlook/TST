"""Mailbox runners: one thread per open mailbox (ADR-08 section 5.5, 5.6).

AccountRunner (IMAP) session: connect -> apply queued local operations -> full synchronisation -> IDLE on INBOX.
IDLE is re-issued at least every 9 minutes; other folders are re-checked every 5 minutes; local actions wake the loop
within a second. Pop3Runner polls the mailbox (POP3 has no push). Both reconnect with exponential backoff.
"""

from __future__ import annotations

import logging
import random
import threading
import time
from typing import Any, Callable

import dispatcher
import imap_sync
import ops
import pop3_account
import replies
import rawstore
from db import now
from errors import WorkerError

log = logging.getLogger("mail_worker.runner")

_STATE_BY_CODE = {
    "auth_error": "auth_error", "provider_requires_oauth": "auth_error",
    "tls_error": "tls_error", "network_error": "offline",
}
_TERMINAL = ("auth_error", "provider_requires_oauth")     # retrying with the same password is pointless


class _SyncRequest:
    def __init__(self) -> None:
        self.done = threading.Event()
        self.result: dict | None = None
        self.error: WorkerError | None = None


class _RunnerBase:
    INITIAL_BACKOFF = 5.0
    MAX_BACKOFF = 300.0

    def __init__(self, api: Any, account_id: int, password: str, clock: Callable[[], float] = time.time) -> None:
        self.api = api
        self.account_id = account_id
        self.password = password
        self.clock = clock
        self.connections = 0                    # number of sessions opened (observable in tests)
        self._busy = threading.Lock()
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._requests: list[_SyncRequest] = []
        self._jobs: list[dict] = []
        self._req_lock = threading.Lock()
        self._backoff = self.INITIAL_BACKOFF
        self._client: Any = None
        self._job_seq = 0

    # -- public --------------------------------------------------------------
    def start(self) -> None:
        self._thread = threading.Thread(target=self._loop, name=f"mailbox-{self.account_id}", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()
        if self._thread is not None and self._thread is not threading.current_thread():
            self._thread.join(timeout=10)

    def wake(self) -> None:
        self._wake.set()

    @property
    def running(self) -> bool:
        return self._thread is not None and self._thread.is_alive()

    def sync_now(self, timeout: float = 180.0) -> dict:
        """Full pass. With a running watcher the pass is executed by it; otherwise on a short-lived connection."""
        if self.running:
            req = _SyncRequest()
            with self._req_lock:
                self._requests.append(req)
            self._wake.set()
            if not req.done.wait(timeout):
                raise WorkerError("network_error", "Synchronisation timed out")
            if req.error is not None:
                raise req.error
            return req.result or {}
        return self._standalone_pass()

    def submit_job(self, action: str, ids: list[int]) -> int:
        """Queue a dispatcher job; it runs on the mailbox thread (which owns the connection)."""
        if not self.running:
            raise WorkerError("account_not_open", "Account is not open")
        with self._req_lock:
            self._job_seq += 1
            job = {"id": self._job_seq, "action": action, "ids": ids}
            self._jobs.append(job)
        self._wake.set()
        return job["id"]

    # -- subclass hooks --------------------------------------------------------
    def _session(self) -> None:                   # pragma: no cover
        raise NotImplementedError

    def _standalone_pass(self) -> dict:           # pragma: no cover
        raise NotImplementedError

    def _map_error(self, exc: BaseException) -> WorkerError:
        return imap_sync.map_imap_error(exc)

    # -- loop --------------------------------------------------------------------
    def _loop(self) -> None:
        try:
            while not self._stop.is_set():
                try:
                    self._session()
                    return
                except Exception as exc:
                    err = self._map_error(exc)
                    if self._stop.is_set():
                        return
                    log.warning("mailbox %s: session ended (%s)", self.account_id, err.code)
                    self.api.set_state(self.account_id, _STATE_BY_CODE.get(err.code, "offline"), err.message)
                    self._fail_requests(err)
                    if err.code in _TERMINAL:
                        return
                    delay = self._backoff * (0.8 + 0.4 * random.random())
                    self._backoff = min(self._backoff * 2, self.MAX_BACKOFF)
                    if self._stop.wait(delay):
                        return
        finally:
            self.api.db.close_thread_connection()

    # -- shared helpers ----------------------------------------------------------
    def _account(self) -> Any:
        row = self.api.db.one("SELECT * FROM accounts WHERE id=?", (self.account_id,))
        if row is None:
            raise WorkerError("not_found", "Account not found")
        return row

    def _detect_replies(self) -> None:
        """Look at newly arrived INBOX mail for answers to our mailings. Never breaks the session."""
        try:
            replies.scan_account(self.api, self.account_id)
        except Exception as exc:
            log.warning("mailbox %s: reply detection failed (%s)", self.account_id, type(exc).__name__)

    def _has_requests(self) -> bool:
        with self._req_lock:
            return bool(self._requests)

    def _has_jobs(self) -> bool:
        with self._req_lock:
            return bool(self._jobs)

    def _take_jobs(self) -> list[dict]:
        with self._req_lock:
            jobs, self._jobs = self._jobs, []
        return jobs

    def _requeue_jobs(self, jobs: list[dict]) -> None:
        with self._req_lock:
            self._jobs = jobs + self._jobs

    def _run_jobs(self, make_backend: Callable[[], Any]) -> None:
        jobs = self._take_jobs()
        if not jobs:
            return
        account = self._account()
        backend = make_backend()
        for i, job in enumerate(jobs):
            try:
                dispatcher.run_job(self.api.db, backend, account, job, self.api.emit)
            except Exception as exc:
                self._requeue_jobs(jobs[i:])     # not started yet: they run after the reconnect
                if self._is_connection_error(exc):
                    raise self._map_error(exc) from exc
                log.warning("dispatcher job %s failed (%s)", job["id"], type(exc).__name__)

    def _is_connection_error(self, exc: BaseException) -> bool:
        return ops.is_connection_error(exc)

    def _complete_requests(self, result: dict) -> None:
        with self._req_lock:
            pending, self._requests = self._requests, []
        for req in pending:
            req.result = result
            req.done.set()

    def _fail_requests(self, err: WorkerError) -> None:
        with self._req_lock:
            pending, self._requests = self._requests, []
        for req in pending:
            req.error = err
            req.done.set()


class AccountRunner(_RunnerBase):
    """IMAP mailbox."""

    RECENT_WINDOW = 2000

    def __init__(self, api: Any, account_id: int, password: str, *, idle_slice: float = 1.0,
                 idle_reissue: float = 540.0, poll_interval: float = 300.0, light_poll: float = 30.0,
                 sleep_gap: float = 30.0, clock: Callable[[], float] = time.time) -> None:
        super().__init__(api, account_id, password, clock)
        self.idle_slice = idle_slice
        self.idle_reissue = idle_reissue
        self.poll_interval = poll_interval
        self.light_poll = light_poll
        self.sleep_gap = sleep_gap

    # -- standalone pass (no watcher thread) -----------------------------------
    def _standalone_pass(self) -> dict:
        if not self._busy.acquire(blocking=False):
            raise WorkerError("account_busy", "Synchronisation is already running")
        client = None
        try:
            self.api.set_state(self.account_id, "syncing")
            account = self._account()
            client = imap_sync.open_imap(dict(account), self.password)
            result = self._full_pass(client)
            self._run_jobs(lambda: dispatcher.ImapBackend(self.api.db, client, self._inbox()))
            ops.apply_pending_ops(self.api.db, client, self._account(), self.api.emit)
            self.api.set_state(self.account_id, "ok")
            self._detect_replies()
            return result
        except Exception as exc:
            err = imap_sync.map_imap_error(exc)
            self.api.set_state(self.account_id, _STATE_BY_CODE.get(err.code, "offline"), err.message)
            if err is exc:
                raise
            raise err from exc
        finally:
            self._logout(client)
            self._busy.release()

    def _session(self) -> None:
        account = self._account()
        client = imap_sync.open_imap(dict(account), self.password)
        self._client = client
        self.connections += 1
        try:
            self.api.set_state(self.account_id, "syncing")
            result = self._full_pass(client)
            self._run_jobs(lambda: dispatcher.ImapBackend(self.api.db, client, self._inbox()))
            ops.apply_pending_ops(self.api.db, client, self._account(), self.api.emit)
            self.api.set_state(self.account_id, "ok")
            self._backoff = self.INITIAL_BACKOFF
            self._detect_replies()
            self._complete_requests(result)
            self._idle_loop(client)
        finally:
            self._client = None
            self._logout(client)

    def _idle_loop(self, client: Any) -> None:
        last_poll = self.clock()           # last full pass (all folders)
        last_check = self.clock()          # last INBOX check of any kind
        while not self._stop.is_set():
            info = client.select_folder(self._inbox()["name"], readonly=False)
            inbox = self._inbox()
            account = self._account()
            # Mail that arrived while we were not idling is never announced by IDLE: look at UIDNEXT first.
            uidnext = info.get(b"UIDNEXT")
            if uidnext and int(uidnext) - 1 > int(inbox["last_uid"]):
                self._emit_summary(account, imap_sync.sync_folder(self.api.db, client, account, inbox,
                                                                  self.api.emit, full=False))
                client.select_folder(inbox["name"], readonly=False)

            client.idle()
            started = last_tick = self.clock()
            try:
                while not self._stop.is_set():
                    t0 = time.monotonic()
                    responses = client.idle_check(timeout=self.idle_slice)
                    waited = time.monotonic() - t0
                    tick = self.clock()
                    if tick - last_tick > self.sleep_gap:
                        raise WorkerError("network_error", "The computer was asleep; reconnecting")
                    last_tick = tick
                    if responses:
                        break
                    if waited < self.idle_slice * 0.5:
                        # imapclient reports a closed socket as "no responses, immediately": make the failure
                        # visible below (idle_done raises on a dead connection).
                        break
                    if self._wake.is_set() or self._has_requests() or self._has_jobs():
                        break
                    if (tick - started >= self.idle_reissue or tick - last_poll >= self.poll_interval
                            or tick - last_check >= self.light_poll):
                        break
            finally:
                try:
                    client.idle_done()
                except Exception:
                    if not self._stop.is_set():
                        raise
            if self._stop.is_set():
                return
            self._wake.clear()

            account = self._account()
            self._run_jobs(lambda: dispatcher.ImapBackend(self.api.db, client, self._inbox()))
            touched = ops.apply_pending_ops(self.api.db, client, account, self.api.emit)
            inbox = self._inbox()
            if self._has_requests() or self.clock() - last_poll >= self.poll_interval:
                result = self._full_pass(client)
                last_poll = self.clock()
                self._complete_requests(result)
            else:
                # Cheap check: new mail, plus flags/deletions of the 2000 newest messages. The complete
                # comparison of the whole folder runs with the periodic full pass.
                r = imap_sync.sync_folder(self.api.db, client, account, inbox, self.api.emit, full=True,
                                          recent=self.RECENT_WINDOW)
                self._after_sync(client, account, touched - {inbox["id"]})
                self._emit_summary(account, r)
            self._detect_replies()
            last_check = self.clock()
            last_tick = self.clock()          # a long pass is not a sleeping computer

    # -- one full pass -----------------------------------------------------------
    def _full_pass(self, client: Any) -> dict:
        account = self._account()
        first_sync = not account["connected_at"]        # snapshot before connected_at is stamped (ADR-08 section 5.4)
        if first_sync:
            self.api.db.run("UPDATE accounts SET connected_at=? WHERE id=?", (now(), self.account_id))
            account = self._account()
        ops.apply_pending_ops(self.api.db, client, account, self.api.emit)
        result = imap_sync.sync_account(self.api.db, client, account, self.api.emit, first_sync=first_sync)
        ops.attach_uids_for_appended_drafts(self.api.db, client, account)
        return result

    def _after_sync(self, client: Any, account: Any, folder_ids: set[int]) -> None:
        for folder_id in folder_ids:
            folder = self.api.db.one("SELECT * FROM folders WHERE id=?", (folder_id,))
            if folder is not None:
                self._emit_summary(account, imap_sync.sync_folder(self.api.db, client, account, folder,
                                                                  self.api.emit, full=True))
        if folder_ids:
            ops.attach_uids_for_appended_drafts(self.api.db, client, account)

    def _emit_summary(self, account: Any, result: dict) -> None:
        if result.get("new") or result.get("changed") or result.get("expunged"):
            self.api.emit("mail_changed", {"account_id": account["id"], "kind": "folders"})

    def _inbox(self) -> Any:
        for f in self.api.db.query("SELECT * FROM folders WHERE account_id=?", (self.account_id,)):
            if imap_sync.effective_role(f) == "inbox":
                return f
        raise WorkerError("network_error", "INBOX is not known yet")

    def fetch_raw_aux(self, folder_name: str, uid: int) -> bytes:
        """The whole message from the server on a short-lived second connection (the watcher's own connection
        belongs to its thread). Used when the user opens a message that has no local copy yet."""
        client = None
        try:
            client = imap_sync.open_imap(dict(self._account()), self.password, read_timeout=30.0)
            client.select_folder(folder_name, readonly=True)
            data = client.fetch([uid], ["BODY.PEEK[]"]).get(uid)
            raw = data.get(b"BODY[]") if data else None
            if raw is None:
                raise rawstore.MessageGone()
            return raw
        except (WorkerError, rawstore.MessageGone):
            raise
        except Exception as exc:
            raise imap_sync.map_imap_error(exc) from exc
        finally:
            self._logout(client)

    @staticmethod
    def _logout(client: Any) -> None:
        if client is None:
            return
        try:
            client.logout()
        except Exception:
            try:
                client.shutdown()
            except Exception:
                pass


class Pop3Runner(_RunnerBase):
    """POP3 mailbox: short sessions every `poll_interval` seconds (or at once when something is requested)."""

    def __init__(self, api: Any, account_id: int, password: str, *, poll_interval: float = 120.0,
                 clock: Callable[[], float] = time.time) -> None:
        super().__init__(api, account_id, password, clock)
        self.poll_interval = poll_interval

    def _map_error(self, exc: BaseException) -> WorkerError:
        return pop3_account.map_pop3_error(exc)

    def _is_connection_error(self, exc: BaseException) -> bool:
        return pop3_account.is_connection_error(exc)

    def _one_session(self) -> dict:
        """connect -> queued deletions -> import new mail -> dispatcher jobs -> QUIT (commits the deletions)."""
        account = self._account()
        conn = pop3_account.open_pop3(dict(account), self.password)
        self.connections += 1
        committed: list[int] = []
        try:
            folder = pop3_account.ensure_system_folders(self.api.db, account)
            first_sync = not account["connected_at"]    # snapshot before connected_at is stamped (ADR-08 section 5.4)
            if first_sync:
                self.api.db.run("UPDATE accounts SET connected_at=? WHERE id=?", (now(), self.account_id))
                account = self._account()
            listing = pop3_account.server_listing(conn)
            committed = pop3_account.apply_pop3_deletions(self.api.db, conn, account, listing)
            result = pop3_account.sync_pop3(self.api.db, conn, account, folder, self.api.emit, first_sync=first_sync)
            self._run_jobs(lambda: dispatcher.Pop3Backend(self.api.db, conn, pop3_account.uidl_map(listing)))
            committed += pop3_account.apply_pop3_deletions(self.api.db, conn, account, listing, skip_ids=committed)
            pop3_account.finish_session(self.api.db, conn, committed)
            conn = None
            self._detect_replies()
            return result
        finally:
            if conn is not None:
                try:
                    conn.close()          # no QUIT: the server rolls the deletions back, the queue keeps them
                except Exception:
                    pass

    def _standalone_pass(self) -> dict:
        if not self._busy.acquire(blocking=False):
            raise WorkerError("account_busy", "Synchronisation is already running")
        try:
            self.api.set_state(self.account_id, "syncing")
            result = self._one_session()
            self.api.set_state(self.account_id, "ok")
            return result
        except Exception as exc:
            err = pop3_account.map_pop3_error(exc)
            self.api.set_state(self.account_id, _STATE_BY_CODE.get(err.code, "offline"), err.message)
            if err is exc:
                raise
            raise err from exc
        finally:
            self._busy.release()

    def _session(self) -> None:
        # The local system folders exist regardless of connectivity, so the tree is ready as soon as the box opens.
        pop3_account.ensure_system_folders(self.api.db, self._account())
        while not self._stop.is_set():
            self.api.set_state(self.account_id, "syncing")
            result = self._one_session()
            self.api.set_state(self.account_id, "ok")
            self._backoff = self.INITIAL_BACKOFF
            self._complete_requests(result)
            deadline = self.clock() + self.poll_interval
            while not self._stop.is_set() and self.clock() < deadline:
                if self._wake.wait(0.5):
                    self._wake.clear()
                    break
                if self._has_requests() or self._has_jobs():
                    break


def make_runner(api: Any, account: Any, password: str) -> _RunnerBase:
    """Build the observer for a mailbox, honouring the per-account poll interval (ADR-08 section 10.8).

    `accounts.poll_interval` is in seconds; 0 = auto, i.e. the protocol defaults (IMAP full resync 300, light
    INBOX check 30, POP3 poll 120).
    """
    interval = int(account["poll_interval"] or 0)
    if account["protocol"] == "pop3":
        # POP3 has no push, so the setting is exactly the poll cycle.
        return Pop3Runner(api, account["id"], password, poll_interval=float(interval or 120))
    # IMAP is pushed by IDLE; the setting is the periodic full resync. The light INBOX check stays responsive
    # but never slower than the resync - min(30, interval) - so a short interval also tightens INBOX checks.
    return AccountRunner(api, account["id"], password, poll_interval=float(interval or 300),
                         light_poll=min(30.0, interval) if interval else 30.0)
