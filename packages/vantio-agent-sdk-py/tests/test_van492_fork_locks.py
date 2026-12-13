"""VAN-492: a forked child never waits on a lock its parent's other thread held at fork().

A lock held by another thread when the process forks stays held in the child
for ever: that thread does not exist there. Before this fix the child of a
`vantio run python ...` program could hang on its next recorded call.
"""

from __future__ import annotations

import json
import os
import shutil
import signal
import tempfile
import threading
import time
import unittest
import urllib.request
import warnings
from http.server import ThreadingHTTPServer
from pathlib import Path

from vantio import _http_observe as obs

from tests.test_run_record import _Handler, _wait

_CHILD_TIMEOUT_S = 10.0


@unittest.skipUnless(hasattr(os, "fork") and hasattr(os, "register_at_fork"), "needs os.fork")
class ForkLockTests(unittest.TestCase):
    KEYS = (
        "VANTIO_HOME",
        "VANTIO_EXTRA_LLM_HOSTS",
        "VANTIO_RUN_RECORD_INTERVAL_MS",
        "VANTIO_RUN_RECORD_OWNER_PID",
        "VANTIO_API_KEY",
        "VANTIO_INGEST_URL",
    )

    def setUp(self) -> None:
        self.home = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.home, True)
        self._saved = {k: os.environ.get(k) for k in self.KEYS}
        os.environ["VANTIO_HOME"] = self.home
        os.environ["VANTIO_EXTRA_LLM_HOSTS"] = "127.0.0.1"
        os.environ["VANTIO_RUN_RECORD_INTERVAL_MS"] = "1000"
        os.environ.pop("VANTIO_RUN_RECORD_OWNER_PID", None)
        os.environ.pop("VANTIO_API_KEY", None)
        os.environ.pop("VANTIO_INGEST_URL", None)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.runs = Path(self.home) / "runs"

    def tearDown(self) -> None:
        while obs._depth > 0:
            obs.uninstall()
        self.server.shutdown()
        self.server.server_close()
        for key, value in self._saved.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value

    def _post(self, path: str) -> None:
        req = urllib.request.Request(self.base + path, data=b"{}")
        urllib.request.urlopen(req, timeout=3).read()

    def _record(self, trace: str):
        try:
            return json.loads((self.runs / f"{trace}.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None

    def _fork_while_held(self, lock_name: str) -> int:
        """Fork while another thread holds obs.<lock_name>. The child makes one call.

        Returns the child's exit status, or -1 when it was still blocked after
        _CHILD_TIMEOUT_S and had to be killed.
        """
        lock = getattr(obs, lock_name)
        held, release = threading.Event(), threading.Event()

        def holder() -> None:
            with lock:
                held.set()
                release.wait(_CHILD_TIMEOUT_S * 2)

        thread = threading.Thread(target=holder, daemon=True)
        thread.start()
        self.assertTrue(held.wait(5), f"{lock_name} was not taken")
        with warnings.catch_warnings():
            # Python 3.12+ warns about fork() in a process with threads. That is the case under test.
            warnings.simplefilter("ignore", DeprecationWarning)
            pid = os.fork()
        if pid == 0:
            code = 1
            try:
                self._post("/child")
                code = 0
            except BaseException:
                code = 2
            finally:
                os._exit(code)
        try:
            end = time.monotonic() + _CHILD_TIMEOUT_S
            while time.monotonic() < end:
                done, status = os.waitpid(pid, os.WNOHANG)
                if done:
                    return os.waitstatus_to_exitcode(status)
                time.sleep(0.02)
            os.kill(pid, signal.SIGKILL)
            os.waitpid(pid, 0)
            return -1
        finally:
            release.set()
            thread.join(5)

    def test_forked_child_of_the_wrap_never_hangs_on_a_held_lock(self) -> None:
        for lock_name in ("_lock", "_run_state_lock", "_run_write_lock"):
            with self.subTest(lock=lock_name):
                trace = f"fk-{lock_name.strip('_')}"
                obs.install(trace)
                obs.start_running_record()
                try:
                    code = self._fork_while_held(lock_name)
                    self.assertNotEqual(code, -1, f"the child blocked on {lock_name}")
                    self.assertEqual(code, 0)
                    # The parent owns the run's record (VAN-458). The child's
                    # call is not written by the child.
                    self.assertIsNone(self._record(trace), "the forked child wrote the record")
                    # The parent's own locks still work after the fork.
                    self._post("/parent")
                    seen = _wait(lambda: self._record(trace), "the parent's running record")
                    self.assertEqual(seen["run_state"], "running")
                    self.assertEqual([c["path"] for c in seen["calls"]], ["/parent"])
                finally:
                    obs.uninstall()
                final = self._record(trace)
                self.assertNotIn("run_state", final)
                self.assertEqual(len(final["calls"]), 1)

    def test_forked_child_starts_with_fresh_locks_and_none_of_the_parents_calls(self) -> None:
        obs.install("fk-state")
        obs.start_running_record()
        self._post("/before-fork")
        _wait(lambda: obs._calls, "the parent's call")
        before = (obs._lock, obs._run_write_lock, obs._run_state_lock)
        read, write = os.pipe()
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", DeprecationWarning)
            pid = os.fork()
        if pid == 0:
            try:
                os.close(read)
                after = (obs._lock, obs._run_write_lock, obs._run_state_lock)
                state = {
                    "fresh": [a is not b for a, b in zip(after, before)],
                    "unlocked": [not lock.locked() for lock in after],
                    # The parent reports its own calls; the child only the
                    # calls it makes after the fork (VAN-387, VAN-458).
                    "calls": len(obs._calls),
                    "thread": obs._run_thread is None,
                    "flush": obs._run_flush is None,
                }
                os.write(write, json.dumps(state).encode("utf-8"))
            finally:
                os._exit(0)
        os.close(write)
        try:
            raw = b""
            while True:
                chunk = os.read(read, 4096)
                if not chunk:
                    break
                raw += chunk
        finally:
            os.close(read)
            os.waitpid(pid, 0)
        state = json.loads(raw.decode("utf-8"))
        self.assertEqual(state["fresh"], [True, True, True])
        self.assertEqual(state["unlocked"], [True, True, True])
        self.assertEqual(state["calls"], 0, "a forked child of the wrap starts with none of the parent's calls")
        self.assertTrue(state["thread"])
        self.assertTrue(state["flush"])
        # Negative: the parent keeps its own lock objects and its running record.
        self.assertEqual((obs._lock, obs._run_write_lock, obs._run_state_lock), before)
        self.assertFalse(obs._run_closed)
        self.assertIsNotNone(obs._run_thread)
        self.assertEqual(len(obs._calls), 1)
        obs.uninstall()

    def test_negative_forked_child_of_a_shield_block_does_not_hang_either(self) -> None:
        # No process-wide wrap: no owner, no running record. The main lock is
        # still re-created in the child.
        obs.install("fk-shield")
        try:
            code = self._fork_while_held("_lock")
            self.assertNotEqual(code, -1, "the child blocked on _lock")
            self.assertEqual(code, 0)
            self.assertIsNone(self._record("fk-shield"))
        finally:
            obs.uninstall()


if __name__ == "__main__":
    unittest.main()
