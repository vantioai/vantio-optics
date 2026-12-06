"""VAN-387 items 1, 4 and 5 for the Python SDK.

1. Processes of one `vantio run` merge into the same run log instead of
   replacing each other's calls.
4. Concurrent top-level shield() calls each write their own run log.
5. A call from another asyncio task is recorded while one task awaits httpx.
"""
from __future__ import annotations

import asyncio
import contextvars
import http.client
import json
import os
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from vantio import _http_observe, shield

try:
    import httpx
except ImportError:  # pragma: no cover - CI installs httpx
    httpx = None  # type: ignore[assignment]

SDK_ROOT = Path(__file__).resolve().parents[1]


class _Handler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:  # noqa: N802
        if self.path.startswith("/slow"):
            time.sleep(0.5)
        self.send_response(200)
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"{}")

    def log_message(self, *_args: object) -> None:
        return


class _Env(unittest.TestCase):
    def setUp(self) -> None:
        self.home = tempfile.mkdtemp()
        self._saved = {k: os.environ.get(k) for k in ("VANTIO_HOME", "VANTIO_EXTRA_LLM_HOSTS", "VANTIO_RUN_ID", "VANTIO_TELEMETRY_DISABLED")}
        os.environ["VANTIO_HOME"] = self.home
        os.environ["VANTIO_EXTRA_LLM_HOSTS"] = "127.0.0.1"
        os.environ["VANTIO_TELEMETRY_DISABLED"] = "1"
        os.environ.pop("VANTIO_RUN_ID", None)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.port = self.server.server_address[1]
        self.url = f"http://127.0.0.1:{self.port}"

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        for k, v in self._saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    def runs(self) -> dict[str, dict]:
        out = {}
        folder = Path(self.home) / "runs"
        if not folder.is_dir():
            return out
        for path in folder.glob("*.json"):
            out[path.stem] = json.loads(path.read_text(encoding="utf-8"))
        return out


@unittest.skipIf(httpx is None, "httpx not installed")
class ConcurrentShieldTests(_Env):
    def test_gather_of_two_shields_writes_two_run_logs(self) -> None:
        async def agent(name: str, path: str) -> None:
            async with shield(trace_id=name):
                async with httpx.AsyncClient() as client:
                    await client.get(self.url + path)

        async def main() -> None:
            await asyncio.gather(agent("agentA", "/slow"), agent("agentB", "/fast"))

        asyncio.run(main())
        runs = self.runs()
        self.assertEqual(sorted(runs), ["agentA", "agentB"])
        self.assertEqual([c["path"] for c in runs["agentA"]["calls"]], ["/slow"])
        self.assertEqual([c["path"] for c in runs["agentB"]["calls"]], ["/fast"])
        self.assertEqual(runs["agentB"]["summary"]["total_calls"], 1)
        journal = Path(self.home) / "live.jsonl"
        if journal.is_file():
            traces = {json.loads(line).get("trace_id") for line in journal.read_text(encoding="utf-8").splitlines() if line.strip()}
            self.assertNotIn("agentA", traces - {"agentA", "agentB"})
            self.assertTrue(traces <= {"agentA", "agentB"}, traces)

    def test_a_nested_shield_still_joins_the_outer_run_log(self) -> None:
        async def main() -> None:
            async with shield(trace_id="outer"):
                async with shield(trace_id="inner"):
                    async with httpx.AsyncClient() as client:
                        await client.get(self.url + "/fast")

        asyncio.run(main())
        runs = self.runs()
        self.assertEqual(sorted(runs), ["outer"])
        self.assertEqual(len(runs["outer"]["calls"]), 1)

    def test_decorated_shields_in_gather_each_get_their_trace(self) -> None:
        @shield(trace_id="decoA")
        async def first() -> None:
            async with httpx.AsyncClient() as client:
                await client.get(self.url + "/slow")

        @shield(trace_id="decoB")
        async def second() -> None:
            async with httpx.AsyncClient() as client:
                await client.get(self.url + "/fast")

        async def main() -> None:
            await asyncio.gather(first(), second())

        asyncio.run(main())
        self.assertEqual(sorted(self.runs()), ["decoA", "decoB"])
        self.assertEqual(_http_observe._depth, 0)
        self.assertEqual(_http_observe._sessions, {})


@unittest.skipIf(httpx is None, "httpx not installed")
class AcrossAwaitTests(_Env):
    def test_other_task_calls_are_recorded_while_httpx_awaits(self) -> None:
        async def slow() -> None:
            async with httpx.AsyncClient() as client:
                await client.get(self.url + "/slow")

        async def other() -> None:
            await asyncio.sleep(0.15)
            conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
            conn.request("GET", "/fast")
            conn.getresponse().read()
            conn.close()
            _reader, writer = await asyncio.open_connection("127.0.0.1", self.port)
            writer.close()

        async def main() -> None:
            async with shield(trace_id="await-gap"):
                await asyncio.gather(slow(), other())

        asyncio.run(main())
        calls = self.runs()["await-gap"]["calls"]
        mediations = sorted(c["mediation"] for c in calls)
        self.assertEqual(mediations, ["python_http_client", "python_httpx", "python_socket"])

    def test_httpx_own_connect_is_still_not_recorded_twice(self) -> None:
        async def main() -> None:
            async with shield(trace_id="no-double"):
                async with httpx.AsyncClient() as client:
                    await client.get(self.url + "/fast")

        asyncio.run(main())
        calls = self.runs()["no-double"]["calls"]
        self.assertEqual([c["mediation"] for c in calls], ["python_httpx"])


class RunLogMergeTests(_Env):
    def _write(self, trace: str, path: str, run_id: str | None) -> None:
        if run_id is None:
            os.environ.pop("VANTIO_RUN_ID", None)
        else:
            os.environ["VANTIO_RUN_ID"] = run_id
        call = {"hostname": "127.0.0.1", "path": path, "mediation": "python_urllib", "status": 200, "ok": True}
        _http_observe._write_run_log(trace, [call], time.time())

    def test_same_run_id_merges_calls(self) -> None:
        self._write("t1", "/child", "run-1")
        self._write("t1", "/parent", "run-1")
        log = self.runs()["t1"]
        self.assertEqual([c["path"] for c in log["calls"]], ["/child", "/parent"])
        self.assertEqual(log["summary"]["total_calls"], 2)
        self.assertEqual(log["run_id"], "run-1")

    def test_other_or_missing_run_id_replaces(self) -> None:
        self._write("t2", "/old", "run-1")
        self._write("t2", "/new", "run-2")
        self.assertEqual([c["path"] for c in self.runs()["t2"]["calls"]], ["/new"])
        self._write("t3", "/old", None)
        self._write("t3", "/new", None)
        log = self.runs()["t3"]
        self.assertEqual([c["path"] for c in log["calls"]], ["/new"])
        self.assertNotIn("run_id", log)

    def test_merge_keeps_node_summary_fields_true(self) -> None:
        folder = Path(self.home) / "runs"
        folder.mkdir(parents=True, exist_ok=True)
        node_log = {
            "vantio_run_log": "1",
            "trace_id": "t4",
            "run_id": "run-4",
            "pid": 1,
            "started_at": "2000-01-01T00:00:00+00:00",
            "calls": [{"hostname": "api.openai.com", "bytes": 5, "ok": False, "error": "x"}],
            "summary": {"total_calls": 1, "total_bytes": 5, "errors": 1, "hosts": ["api.openai.com"], "by_host": {"api.openai.com": {"calls": 1, "bytes": 5, "errors": 1}}},
        }
        (folder / "t4.json").write_text(json.dumps(node_log), encoding="utf-8")
        self._write("t4", "/py", "run-4")
        log = self.runs()["t4"]
        self.assertEqual(log["pid"], 1, "the process that started first keeps the identity")
        self.assertEqual(log["summary"]["total_calls"], 2)
        self.assertEqual(log["summary"]["errors"], 1)
        self.assertEqual(log["summary"]["total_bytes"], 5)
        self.assertEqual(log["summary"]["hosts"], ["127.0.0.1", "api.openai.com"])
        self.assertEqual(log["summary"]["by_host"]["127.0.0.1"], {"calls": 1, "bytes": 0, "errors": 0})
        self.assertEqual(log["summary"]["by_host"]["api.openai.com"]["calls"], 1)

    @unittest.skipIf(os.name == "nt", "POSIX file modes and FIFOs")
    def test_file_is_owner_only_and_a_fifo_is_not_waited_on(self) -> None:
        self._write("t5", "/a", "run-5")
        path = Path(self.home) / "runs" / "t5.json"
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        path.unlink()
        os.mkfifo(path)
        started = time.monotonic()
        self._write("t5", "/b", "run-5")
        self.assertLess(time.monotonic() - started, 5)
        self.assertTrue(path.is_file(), "the FIFO is replaced by the run log")
        self.assertEqual([c["path"] for c in self.runs()["t5"]["calls"]], ["/b"])
        self.assertFalse(any(p.name.endswith((".lock", ".tmp")) for p in path.parent.iterdir()))

    def _write_in_thread(self, trace: str, path: str, run_id: str) -> float:
        """Write in a thread, so a spinning lock wait fails the test instead of hanging it."""
        started = time.monotonic()
        worker = threading.Thread(target=self._write, args=(trace, path, run_id), daemon=True)
        worker.start()
        worker.join(timeout=8)
        self.assertFalse(worker.is_alive(), "the run log write did not finish: the lock wait spun")
        return time.monotonic() - started

    @unittest.skipIf(os.name == "nt", "POSIX symlinks")
    def test_a_dangling_symlink_at_the_lock_path_is_not_spun_on(self) -> None:
        folder = Path(self.home) / "runs"
        folder.mkdir(parents=True, exist_ok=True)
        lock = folder / "t6.json.lock"
        os.symlink(folder / "nowhere", lock)
        # A fresh one: the wait stops at the deadline and the write goes on.
        self.assertLess(self._write_in_thread("t6", "/a", "run-6"), 6)
        self.assertEqual([c["path"] for c in self.runs()["t6"]["calls"]], ["/a"])
        # A stale one is taken over at once and removed with the lock.
        old = time.time() - 60
        os.utime(lock, (old, old), follow_symlinks=False)
        self.assertLess(self._write_in_thread("t6", "/b", "run-6"), 1.5)
        self.assertEqual([c["path"] for c in self.runs()["t6"]["calls"]], ["/a", "/b"])
        self.assertFalse(os.path.lexists(lock))

    def test_a_directory_at_the_lock_path_is_waited_on_only_until_the_deadline(self) -> None:
        folder = Path(self.home) / "runs"
        folder.mkdir(parents=True, exist_ok=True)
        lock = folder / "t7.json.lock"
        lock.mkdir()
        # Stale by age, but unlink() cannot remove a directory.
        old = time.time() - 60
        os.utime(lock, (old, old))
        self.assertLess(self._write_in_thread("t7", "/a", "run-7"), 6)
        self.assertEqual([c["path"] for c in self.runs()["t7"]["calls"]], ["/a"])
        self.assertTrue(lock.is_dir(), "the directory is left alone")

    def test_negative_a_free_lock_path_is_taken_at_once(self) -> None:
        self.assertLess(self._write_in_thread("t8", "/a", "run-8"), 1.5)
        self.assertFalse(os.path.lexists(Path(self.home) / "runs" / "t8.json.lock"))

    def test_parent_and_child_processes_of_one_run_keep_both_calls(self) -> None:
        os.environ["VANTIO_RUN_ID"] = "run-proc"
        child = (
            "import urllib.request, sys; from vantio._process_wrap import install_process_wrap; "
            "install_process_wrap(); urllib.request.urlopen(sys.argv[1]).read()"
        )
        parent = (
            "import subprocess, sys, urllib.request; from vantio._process_wrap import install_process_wrap; "
            "install_process_wrap(); urllib.request.urlopen(sys.argv[1] + '/parent').read(); "
            "subprocess.run([sys.executable, '-c', sys.argv[2], sys.argv[1] + '/child'], check=True)"
        )
        env = dict(os.environ, VANTIO_TRACE_ID="proc-trace", PYTHONPATH=str(SDK_ROOT))
        result = subprocess.run([sys.executable, "-c", parent, self.url, child], env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stderr)
        paths = sorted(c["path"] for c in self.runs()["proc-trace"]["calls"])
        self.assertEqual(paths, ["/child", "/parent"])

    @unittest.skipUnless(hasattr(os, "fork"), "needs os.fork")
    def test_forked_child_adds_only_its_own_calls(self) -> None:
        # A forked child starts with a copy of the parent's calls. It must add
        # only the calls it makes after fork(), so the parent's call is not
        # in the record twice.
        os.environ["VANTIO_RUN_ID"] = "run-fork"
        script = (
            "import os, sys, urllib.request; from vantio._process_wrap import install_process_wrap; "
            "install_process_wrap(); urllib.request.urlopen(sys.argv[1] + '/parent').read()\n"
            "pid = os.fork()\n"
            "if pid == 0:\n"
            "    urllib.request.urlopen(sys.argv[1] + '/child').read()\n"
            "    sys.exit(0)\n"
            "_, status = os.waitpid(pid, 0)\n"
            "sys.exit(1 if status else 0)\n"
        )
        env = dict(os.environ, VANTIO_TRACE_ID="fork-trace", PYTHONPATH=str(SDK_ROOT))
        result = subprocess.run([sys.executable, "-c", script, self.url], env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stderr)
        paths = sorted(c["path"] for c in self.runs()["fork-trace"]["calls"])
        self.assertEqual(paths, ["/child", "/parent"])

    def test_negative_without_a_run_id_a_child_adds_nothing(self) -> None:
        # Without VANTIO_RUN_ID the owner's record is never merged into
        # (VAN-458): the child's call is not added.
        child = (
            "import urllib.request, sys; from vantio._process_wrap import install_process_wrap; "
            "install_process_wrap(); urllib.request.urlopen(sys.argv[1]).read()"
        )
        parent = (
            "import subprocess, sys, urllib.request; from vantio._process_wrap import install_process_wrap; "
            "install_process_wrap(); urllib.request.urlopen(sys.argv[1] + '/parent').read(); "
            "subprocess.run([sys.executable, '-c', sys.argv[2], sys.argv[1] + '/child'], check=True)"
        )
        env = dict(os.environ, VANTIO_TRACE_ID="no-run-id", PYTHONPATH=str(SDK_ROOT))
        env.pop("VANTIO_RUN_ID", None)
        result = subprocess.run([sys.executable, "-c", parent, self.url, child], env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stderr)
        paths = sorted(c["path"] for c in self.runs()["no-run-id"]["calls"])
        self.assertEqual(paths, ["/parent"])


class StaleTokenTests(_Env):
    def tearDown(self) -> None:
        # Leave no session behind for the next test, even after a failure.
        while _http_observe._depth > 0:
            _http_observe.uninstall()
        super().tearDown()

    def _install_in_own_context(self, trace: str):
        return contextvars.copy_context().run(_http_observe.install, trace)

    def _post(self, path: str, trace: str) -> None:
        def call() -> None:
            _http_observe._active_trace.set(trace)
            urllib.request.urlopen(self.url + path).read()
        contextvars.copy_context().run(call)

    def test_a_second_uninstall_of_the_first_token_does_not_end_the_other_session(self) -> None:
        first = self._install_in_own_context("liveA")
        second = self._install_in_own_context("liveB")
        self.assertEqual(sorted(_http_observe._sessions), ["liveA", "liveB"])
        _http_observe.uninstall(first)
        _http_observe.uninstall(first)
        self.assertEqual(sorted(_http_observe._sessions), ["liveB"], "liveB must still be live")
        self.assertEqual(_http_observe._depth, 1)
        self.assertIs(urllib.request.urlopen, _http_observe._observe_urlopen, "the hooks stay installed")
        self._post("/fast", "liveB")
        _http_observe.uninstall(second)
        self.assertEqual(_http_observe._depth, 0)
        self.assertEqual([c["path"] for c in self.runs()["liveB"]["calls"]], ["/fast"])

    def test_a_token_whose_session_is_gone_ends_nothing(self) -> None:
        first = self._install_in_own_context("goneA")
        second = self._install_in_own_context("goneB")
        _http_observe.uninstall(first)
        # The session is gone; a copy of the token that was never used is still stale.
        stale = _http_observe._InstallToken("goneA", first.context_token)
        _http_observe.uninstall(stale)
        self.assertEqual(sorted(_http_observe._sessions), ["goneB"])
        self.assertEqual(_http_observe._depth, 1)
        _http_observe.uninstall(second)
        self.assertEqual(_http_observe._depth, 0)

    def test_negative_each_token_ends_its_own_session(self) -> None:
        first = self._install_in_own_context("ownA")
        second = self._install_in_own_context("ownB")
        _http_observe.uninstall(second)
        self.assertEqual(sorted(_http_observe._sessions), ["ownA"])
        _http_observe.uninstall(first)
        self.assertEqual(_http_observe._sessions, {})
        self.assertEqual(_http_observe._depth, 0)


if __name__ == "__main__":
    unittest.main()
