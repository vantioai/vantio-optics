"""VAN-458: a running program keeps a run record, replaced by the final record at exit."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.request
from unittest import mock
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from vantio import _http_observe as obs

SDK_ROOT = str(Path(__file__).resolve().parent.parent)

# What `vantio run python ...` loads into every Python process of a run.
_WRAP = """
import os, subprocess, sys, time, urllib.request
try:
    from vantio._process_wrap import install_process_wrap
    install_process_wrap()
except Exception:
    pass
def call(path):
    try:
        urllib.request.urlopen(urllib.request.Request(sys.argv[1] + path, data=b"{}"), timeout=3).read()
    except Exception:
        pass
"""
_ONE_CALL = _WRAP + """
call("/v1/one")
"""
_PARENT = _WRAP + """
marker, child = sys.argv[2], sys.argv[3]
call("/parent-first")
for _ in range(3):
    subprocess.run([sys.executable, child, sys.argv[1]])
    end = time.monotonic() + 0.6
    while time.monotonic() < end:
        call("/parent-more")
        time.sleep(0.05)
open(marker, "w").close()
"""
_CHILD = _WRAP + """
call("/child")
"""

# fork() without exec: the child keeps the parent's memory.
_FORK = _WRAP + """
import shutil
record, mid = sys.argv[2], sys.argv[3]
call("/p1")
call("/p2")
time.sleep(0.4)  # past the 250 ms write gap, so the child's write is not held back
pid = os.fork()
if pid == 0:
    try:
        urllib.request.urlopen(urllib.request.Request(sys.argv[4] + "/child", data=b"{}"), timeout=3).read()
    except Exception:
        pass
    os._exit(0)
os.waitpid(pid, 0)
shutil.copyfile(record, mid)
call("/p3")
"""


class _Handler(BaseHTTPRequestHandler):
    def _reply(self) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        if length:
            self.rfile.read(length)
        self.send_response(200)
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"ok")

    do_GET = do_POST = _reply

    def log_message(self, *_args: object) -> None:
        return


def _wait(fn, what: str, timeout: float = 10.0):
    end = time.monotonic() + timeout
    while True:
        value = fn()
        if value:
            return value
        if time.monotonic() > end:
            raise AssertionError(f"timed out waiting for {what}")
        time.sleep(0.02)


class _TestClock:
    """Stands in for the time module inside obs. Only monotonic() is the test's."""

    def __init__(self) -> None:
        self._ms = 1_000_000

    def monotonic(self) -> float:
        return self._ms / 1000.0

    def advance(self, seconds: float) -> None:
        self._ms += round(seconds * 1000)

    def __getattr__(self, name: str):
        return getattr(time, name)


class _TestTimers:
    """Stands in for the threading module inside obs. A Timer runs only when fired."""

    def __init__(self, clock: _TestClock) -> None:
        self._clock = clock
        self.pending: list[tuple[float, object]] = []

    def Timer(self, interval: float, function):  # noqa: N802 - the threading name
        timers = self

        class _Held:
            daemon = True

            def start(self) -> None:
                timers.pending.append((timers._clock.monotonic() + interval, function))

            def cancel(self) -> None:
                timers.pending = [p for p in timers.pending if p[1] is not function]

        return _Held()

    def fire_due(self) -> None:
        """Run each held-back write whose time has come, as its timer thread would."""
        now = self._clock.monotonic()
        while True:
            due = [p for p in self.pending if p[0] <= now + 1e-9]
            if not due:
                return
            self.pending = [p for p in self.pending if p not in due]
            for _, function in due:
                function()

    def __getattr__(self, name: str):
        return getattr(threading, name)


class RunRecordTests(unittest.TestCase):
    KEYS = (
        "VANTIO_HOME",
        "VANTIO_EXTRA_LLM_HOSTS",
        "VANTIO_RUN_RECORD_INTERVAL_MS",
        "VANTIO_RUN_RECORD_OWNER_PID",
        "VANTIO_RUN_ID",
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
        os.environ.pop("VANTIO_RUN_ID", None)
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
        path = self.runs / f"{trace}.json"
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None

    def test_running_record_then_final_record(self) -> None:
        obs.install("rr-1")
        obs.start_running_record()
        self._post("/v1/a")
        # A new destination is written at once, well before the 1 s interval
        # could fire twice. The record is marked running.
        seen = _wait(lambda: (lambda r: r if r and r.get("calls") else None)(self._record("rr-1")), "a running record")
        self.assertEqual(seen["run_state"], "running")
        self.assertEqual(seen["update_interval_ms"], 1000)
        self.assertEqual(seen["calls"][0]["method"], "POST")
        self.assertEqual(seen["vantio_run_log"], "1")
        raw = (self.runs / "rr-1.json").read_text(encoding="utf-8")
        self.assertNotIn("authorization", raw.lower())
        # More calls show up on the next update while the program still runs.
        self._post("/v1/b")
        self._post("/v1/c")
        _wait(lambda: len((self._record("rr-1") or {}).get("calls", [])) >= 3, "the periodic update")
        self.assertEqual(self._record("rr-1")["run_state"], "running")
        obs.uninstall()
        final = self._record("rr-1")
        self.assertNotIn("run_state", final)
        self.assertNotIn("update_interval_ms", final)
        self.assertEqual(len(final["calls"]), 3)
        self.assertEqual([p.name for p in self.runs.iterdir()], ["rr-1.json"], "no temp file is left")

    def test_nothing_overwrites_the_final_record(self) -> None:
        obs.install("rr-2")
        obs.start_running_record()
        self._post("/v1/a")
        obs.uninstall()
        final = self._record("rr-2")
        self.assertNotIn("run_state", final)
        # A late timer or thread must not bring run_state back.
        obs._write_running()
        self.assertNotIn("run_state", self._record("rr-2"))

    def test_negative_interval_off_writes_only_the_final_record(self) -> None:
        os.environ["VANTIO_RUN_RECORD_INTERVAL_MS"] = "off"
        obs.install("rr-3")
        obs.start_running_record()
        self._post("/v1/a")
        self._post("/v1/b")
        self.assertIsNone(self._record("rr-3"), "no running record when the interval is off")
        obs.uninstall()
        self.assertNotIn("run_state", self._record("rr-3"))

    def test_negative_child_of_a_run_leaves_the_parents_record_alone(self) -> None:
        os.environ["VANTIO_RUN_RECORD_OWNER_PID"] = str(os.getpid() + 1)
        obs.install("rr-4")
        obs.start_running_record()
        self._post("/v1/a")
        self.assertIsNone(self._record("rr-4"))
        obs.uninstall()
        self.assertIsNone(self._record("rr-4"), "the final record belongs to the owner too")
        self.assertEqual(list(self.runs.glob("*")) if self.runs.exists() else [], [])

    def test_negative_child_does_not_replace_the_owners_record_at_exit(self) -> None:
        # The file a parent would have on disk while it runs.
        self.runs.mkdir(parents=True)
        parents = json.dumps({"vantio_run_log": "1", "run_state": "running", "pid": os.getpid() + 1, "calls": []})
        (self.runs / "rr-4b.json").write_text(parents, encoding="utf-8")
        for interval in ("1000", "off"):
            with self.subTest(interval=interval):
                os.environ["VANTIO_RUN_RECORD_INTERVAL_MS"] = interval
                os.environ["VANTIO_RUN_RECORD_OWNER_PID"] = str(os.getpid() + 1)
                obs.install("rr-4b")
                obs.start_running_record()
                self._post("/v1/a")
                obs.uninstall()
                self.assertEqual((self.runs / "rr-4b.json").read_text(encoding="utf-8"), parents)

    def test_owner_with_the_running_record_off_still_writes_the_final_record(self) -> None:
        os.environ["VANTIO_RUN_RECORD_INTERVAL_MS"] = "off"
        obs.install("rr-4c")
        obs.start_running_record()
        self.assertEqual(os.environ["VANTIO_RUN_RECORD_OWNER_PID"], str(os.getpid()), "the owner mark is set")
        self._post("/v1/a")
        obs.uninstall()
        self.assertEqual(len(self._record("rr-4c")["calls"]), 1)

    def _script(self, name: str, body: str) -> str:
        path = os.path.join(self.home, name)
        Path(path).write_text(body, encoding="utf-8")
        return path

    def _wrap_env(self, trace: str, interval: str) -> dict:
        env = {k: v for k, v in os.environ.items() if not k.startswith("VANTIO_")}
        env.update({
            "PYTHONPATH": SDK_ROOT,
            "NO_PROXY": "*",
            "VANTIO_HOME": self.home,
            "VANTIO_TRACE_ID": trace,
            "VANTIO_EXTRA_LLM_HOSTS": "127.0.0.1",
            "VANTIO_RUN_RECORD_INTERVAL_MS": interval,
        })
        return env

    def test_hooked_child_never_replaces_the_running_parents_record(self) -> None:
        marker = os.path.join(self.home, "parent-is-leaving")
        child = self._script("child.py", _CHILD)
        proc = subprocess.Popen(
            [sys.executable, self._script("parent.py", _PARENT), self.base, marker, child],
            env=self._wrap_env("rr-pc", "1000"), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        self.addCleanup(lambda: proc.poll() is None and proc.kill())
        reads = 0
        bad = []
        end = time.monotonic() + 30
        while proc.poll() is None:
            self.assertLess(time.monotonic(), end, "the parent did not exit in 30 s")
            rec = self._record("rr-pc")
            # The parent makes the marker file only when its work is over. A
            # read made before that must be the parent's running record.
            if rec is None or os.path.exists(marker):
                continue
            reads += 1
            if rec.get("run_state") != "running" or any(c.get("path") == "/child" for c in rec["calls"]):
                bad.append((rec.get("run_state"), sorted({c.get("path") for c in rec["calls"]})))
        self.assertEqual(proc.returncode, 0)
        self.assertEqual(bad[:3], [], f"{len(bad)} of {reads} reads were not the parent's running record")
        self.assertGreater(reads, 100)
        final = self._record("rr-pc")
        self.assertNotIn("run_state", final)
        paths = [c.get("path") for c in final["calls"]]
        self.assertEqual(sorted(set(paths)), ["/parent-first", "/parent-more"])
        self.assertGreater(len(paths), 10, "the parent's calls are in the final record")

    # VAN-732: the six tests below were only in open-core (660b855e, VAN-458;
    # 75dd2b26, VAN-394 option A). Ported onto current optics main.
    @unittest.skipUnless(hasattr(os, "fork"), "os.fork is not available on this platform")
    def test_fork_without_exec_adds_only_the_childs_own_calls(self) -> None:
        env = self._wrap_env("rr-fork", "3600000")
        env["VANTIO_RUN_ID"] = "run-fork"
        env["VANTIO_EXTRA_LLM_HOSTS"] = "127.0.0.1,localhost"
        record = str(self.runs / "rr-fork.json")
        mid = os.path.join(self.home, "after-child.json")
        done = subprocess.run(
            [sys.executable, self._script("fork.py", _FORK), self.base, record, mid,
             f"http://localhost:{self.server.server_address[1]}"],
            env=env, capture_output=True, timeout=30,
        )
        self.assertEqual(done.returncode, 0, done.stderr[-300:])
        # Right after the child left: the parent's record plus the child's call.
        after = json.loads(Path(mid).read_text(encoding="utf-8"))
        self.assertEqual(after["run_state"], "running", "the child does not change run_state")
        self.assertEqual([c.get("path") for c in after["calls"]], ["/p1", "/child"])
        final = self._record("rr-fork")
        self.assertNotIn("run_state", final)
        self.assertEqual([c.get("path") for c in final["calls"]], ["/p1", "/p2", "/p3", "/child"])

    def _fake_call(self, path: str) -> dict:
        rec = {"hostname": "127.0.0.1", "path": path, "action": "OBSERVED", "mediation": "python_urllib"}
        obs._calls.append(rec)
        return rec

    def _child_appends(self, trace: str, path: str) -> None:
        # What another process of the run does: add one call to the record.
        target = self.runs / f"{trace}.json"
        rec = json.loads(target.read_text(encoding="utf-8"))
        rec["calls"].append({"hostname": "child.invalid", "path": path})
        target.write_text(json.dumps(rec), encoding="utf-8")

    def _paths(self, trace: str) -> list:
        return [c.get("path") for c in self._record(trace)["calls"]]

    def _owner(self, trace: str) -> None:
        os.environ["VANTIO_RUN_ID"] = "run-" + trace
        os.environ["VANTIO_RUN_RECORD_INTERVAL_MS"] = "3600000"
        obs.install(trace)
        obs.start_running_record()

    def test_failed_owner_write_does_not_drop_a_childs_calls(self) -> None:
        self._owner("rr-fail")
        self._fake_call("/o1")
        obs._write_run_log(running=True)
        self._child_appends("rr-fail", "/c1")
        self._fake_call("/o2")
        with mock.patch.object(obs.os, "replace", side_effect=OSError("disk")):
            obs._write_run_log(running=True)
        self.assertEqual(self._paths("rr-fail"), ["/o1", "/c1"], "the failed write changed nothing")
        obs._write_run_log(running=True)
        self.assertEqual(self._paths("rr-fail"), ["/o1", "/o2", "/c1"])
        self.assertEqual([p.name for p in self.runs.iterdir()], ["rr-fail.json"], "no temp file is left")

    def test_owner_keeps_child_calls_across_more_writes(self) -> None:
        self._owner("rr-keep")
        self._fake_call("/o1")
        obs._write_run_log(running=True)
        self._child_appends("rr-keep", "/c1")
        self._fake_call("/o2")
        obs._write_run_log(running=True)
        self.assertEqual(self._paths("rr-keep"), ["/o1", "/o2", "/c1"])
        self._fake_call("/o3")
        obs._write_run_log(running=True)
        self._child_appends("rr-keep", "/c2")
        self._fake_call("/o4")
        obs._write_run_log(running=True)
        obs._write_run_log(running=True)
        self.assertEqual(self._paths("rr-keep"), ["/o1", "/o2", "/o3", "/o4", "/c1", "/c2"])
        self.assertEqual(self._record("rr-keep")["run_state"], "running")

    def _no_host_call(self, path: str) -> dict:
        rec = {"hostname": None, "path": path, "action": "OBSERVED", "mediation": "python_subprocess_curl"}
        obs._calls.append(rec)
        return rec

    def _check_option_a(self, record: dict, known: int, no_host: int, what: str) -> None:
        summary = record["summary"]
        self.assertEqual(len(record["calls"]), known + no_host, f"{what}: every call is kept")
        self.assertEqual(summary["total_calls"], known, f"{what}: total_calls")
        self.assertEqual(summary["calls_without_host"], no_host, f"{what}: calls_without_host")
        self.assertEqual(summary["hosts"], sorted({c["hostname"] for c in record["calls"] if c.get("hostname")}), what)
        self.assertNotIn("unknown", summary["hosts"])
        self.assertEqual(summary["opticsStatus"], "SUCCESS" if known else "NOT_OBSERVED", f"{what}: status")

    def test_running_and_final_records_leave_no_host_calls_out_of_the_counts(self) -> None:
        # VAN-394 (option A) with VAN-458: the running record and the final
        # record count by the same rule.
        self._owner("rr-nohost")
        # The final record is written from the session's calls, so each call
        # made here is put in both lists, as _append() does.
        session_calls = obs._sessions["rr-nohost"]["calls"]
        session_calls.append(self._no_host_call("/n1"))
        obs._write_run_log(running=True)
        first = self._record("rr-nohost")
        self.assertEqual(first["run_state"], "running")
        # Negative: a run with only a no-host call counts nothing.
        self._check_option_a(first, 0, 1, "running, no-host only")
        session_calls.append(self._fake_call("/o1"))
        obs._write_run_log(running=True)
        self._check_option_a(self._record("rr-nohost"), 1, 1, "running, mixed")
        # Another process of the run adds a no-host call and a known one. The
        # owner's next running write keeps both and counts only the known one.
        target = self.runs / "rr-nohost.json"
        rec = json.loads(target.read_text(encoding="utf-8"))
        rec["calls"].append({"hostname": None, "path": "/c-none"})
        rec["calls"].append({"hostname": "child.invalid", "path": "/c1"})
        target.write_text(json.dumps(rec), encoding="utf-8")
        session_calls.append(self._no_host_call("/n2"))
        obs._write_run_log(running=True)
        running = self._record("rr-nohost")
        self.assertEqual(running["run_state"], "running")
        self.assertEqual(self._paths("rr-nohost"), ["/n1", "/o1", "/n2", "/c-none", "/c1"])
        self._check_option_a(running, 2, 3, "running, with another process")
        obs.uninstall()
        final = self._record("rr-nohost")
        self.assertNotIn("run_state", final)
        self.assertNotIn("update_interval_ms", final)
        self.assertEqual(self._paths("rr-nohost"), ["/n1", "/o1", "/n2", "/c-none", "/c1"])
        self._check_option_a(final, 2, 3, "final")

    def test_the_first_no_host_call_is_written_at_once_and_only_the_first(self) -> None:
        # A child process of the run can add its calls only to a record the
        # owner has written, so the owner does not wait for the interval.
        self._owner("rr-nohost-note")
        rec = self._no_host_call("/n1")
        obs._note_running(rec)
        first = self._record("rr-nohost-note")
        self.assertEqual(first["run_state"], "running")
        self._check_option_a(first, 0, 1, "first no-host call")
        # Negative: a second no-host call is not a new destination. It waits
        # for the next update.
        obs._note_running(self._no_host_call("/n2"))
        self.assertEqual(self._paths("rr-nohost-note"), ["/n1"])
        obs._write_run_log(running=True)
        self._check_option_a(self._record("rr-nohost-note"), 0, 2, "next update")

    def test_non_owner_of_the_same_run_appends_and_keeps_run_state(self) -> None:
        os.environ["VANTIO_RUN_ID"] = "run-app"
        os.environ["VANTIO_RUN_RECORD_OWNER_PID"] = str(os.getpid() + 1)
        self.runs.mkdir(parents=True)
        target = self.runs / "rr-app.json"
        owners = {"vantio_run_log": "1", "trace_id": "rr-app", "run_id": "run-app", "run_state": "running",
                  "started_at": "2000-01-01T00:00:00+00:00", "calls": [{"hostname": "owner.invalid", "path": "/o"}]}
        target.write_text(json.dumps(owners), encoding="utf-8")
        obs.install("rr-app")
        obs.start_running_record()
        self._post("/v1/a")
        obs.uninstall()
        self.assertEqual(self._paths("rr-app"), ["/o", "/v1/a"])
        self.assertEqual(self._record("rr-app")["run_state"], "running")
        # Negative: the owner has finished. A late running write by a
        # non-owner adds its new call once and does not bring run_state back.
        del owners["run_state"]
        target.write_text(json.dumps(owners), encoding="utf-8")
        obs.install("rr-app")
        obs.start_running_record()
        self._fake_call("/late")
        obs._write_run_log(running=True)
        obs._write_run_log(running=True)
        self.assertEqual(self._paths("rr-app"), ["/o", "/late"])
        self.assertNotIn("run_state", self._record("rr-app"))
        self.assertNotIn("update_interval_ms", self._record("rr-app"))

    def test_odd_interval_values_never_lose_the_final_record(self) -> None:
        script = self._script("one.py", _ONE_CALL)
        for i, value in enumerate(["\u00b2", "", " 5000 ", "-1", "1e3", "0", "off", "9" * 5000]):
            with self.subTest(value=value[:8]):
                trace = f"rr-odd-{i}"
                done = subprocess.run(
                    [sys.executable, script, self.base], env=self._wrap_env(trace, value),
                    capture_output=True, timeout=30,
                )
                self.assertEqual(done.returncode, 0, done.stderr[-300:])
                final = self._record(trace)
                self.assertIsNotNone(final, "the final record is written")
                self.assertNotIn("run_state", final)
                self.assertEqual([c.get("path") for c in final["calls"]], ["/v1/one"])

    def _gap_harness(self, trace: str):
        """Run the running-record writer on a test clock (VAN-708).

        obs reads time.monotonic() and starts a threading.Timer for a
        held-back write. Both are replaced inside obs only: the clock moves
        when the test says so, and a held-back write runs when the test fires
        it. No result depends on how the OS schedules threads.
        """
        os.environ["VANTIO_RUN_RECORD_INTERVAL_MS"] = "3600000"
        obs.install(trace)
        obs.start_running_record()
        clock = _TestClock()
        timers = _TestTimers(clock)
        writes: list[tuple[float, list[str]]] = []
        record = str(self.runs / f"{trace}.json")
        real = os.replace

        def counted(src, dst, *args, **kwargs):
            done = real(src, dst, *args, **kwargs)
            if str(dst) == record:
                calls = (self._record(trace) or {}).get("calls", [])
                writes.append((clock.monotonic(), [c.get("hostname") for c in calls]))
            return done

        # A test timer that was never fired must not reach the next test.
        self.addCleanup(setattr, obs, "_run_flush", None)
        for patch in (
            mock.patch.object(obs, "time", clock),
            mock.patch.object(obs, "threading", timers),
            mock.patch.object(obs.os, "replace", counted),
        ):
            patch.start()
            self.addCleanup(patch.stop)

        def new_host(name: str) -> None:
            rec = {"hostname": name, "action": "OBSERVED", "mediation": "python_urllib"}
            obs._calls.append(rec)
            obs._note_running(rec)

        return clock, timers, writes, new_host

    def _assert_gap(self, writes) -> None:
        gaps = [b[0] - a[0] for a, b in zip(writes, writes[1:])]
        if gaps:
            self.assertGreaterEqual(min(gaps), obs._RUN_MIN_GAP_S - 1e-9,
                                    f"two writes {min(gaps) * 1000:.0f} ms apart")

    def test_new_hosts_inside_the_gap_share_one_write(self) -> None:
        clock, timers, writes, new_host = self._gap_harness("rr-7")
        # 40 new hosts, 25 ms apart. The held-back write's timer runs only
        # after the host of the same moment, as a late timer thread would.
        for i in range(40):
            if i:
                clock.advance(0.025)
            new_host(f"host-{i}.invalid")
            timers.fire_due()
        took = clock.monotonic() - writes[0][0]
        clock.advance(1.0)
        timers.fire_due()
        self.assertEqual(timers.pending, [], "no second held-back write")
        self._assert_gap(writes)
        self.assertGreaterEqual(len(writes), 3, "new hosts are still written while the program runs")
        self.assertLessEqual(len(writes), 4 * (int(took) + 1) + 1, f"{len(writes)} writes in {took:.2f} s")
        self.assertEqual(len(writes[-1][1]), 40, "the last write has every host")
        obs.uninstall()

    def test_a_late_held_back_write_keeps_the_gap(self) -> None:
        clock, timers, writes, new_host = self._gap_harness("rr-9")
        new_host("a.invalid")
        self.assertEqual(len(writes), 1, "the first new host is written at once")
        clock.advance(0.125)
        new_host("b.invalid")
        self.assertEqual(len(writes), 1, "a host inside the gap is held back")
        self.assertEqual(len(timers.pending), 1)
        # The gap is over, but the held-back write's timer has not run yet
        # (a busy machine). A new host comes now, then the timer runs.
        clock.advance(0.25)
        new_host("c.invalid")
        timers.fire_due()
        self._assert_gap(writes)
        self.assertEqual(len(writes), 2, "one write for b and c")
        self.assertEqual(writes[-1][1], ["a.invalid", "b.invalid", "c.invalid"])
        clock.advance(1.0)
        timers.fire_due()
        self._assert_gap(writes)
        self.assertLessEqual(len(writes), 3)
        self.assertEqual(timers.pending, [])
        obs.uninstall()

    def test_new_hosts_outside_the_gap_get_their_own_write(self) -> None:
        clock, timers, writes, new_host = self._gap_harness("rr-10")
        for i, name in enumerate(("a.invalid", "b.invalid", "c.invalid")):
            if i:
                clock.advance(0.25)
            new_host(name)
            self.assertEqual(len(writes), i + 1, f"{name} is written at once")
            self.assertEqual(timers.pending, [], "nothing is held back")
        self.assertEqual([w[1] for w in writes],
                         [["a.invalid"], ["a.invalid", "b.invalid"], ["a.invalid", "b.invalid", "c.invalid"]])
        # After a held-back write, a host 250 ms later is written at once too.
        clock.advance(0.125)
        new_host("d.invalid")
        self.assertEqual(len(writes), 3)
        clock.advance(0.125)
        timers.fire_due()
        self.assertEqual(len(writes), 4)
        clock.advance(0.25)
        new_host("e.invalid")
        self.assertEqual(len(writes), 5, "a host after the gap is not held back")
        self.assertEqual(writes[-1][1][-1], "e.invalid")
        self.assertEqual(timers.pending, [])
        self._assert_gap(writes)
        obs.uninstall()

    def test_shield_style_install_has_no_running_record(self) -> None:
        obs.install("rr-5")
        self._post("/v1/a")
        self.assertIsNone(self._record("rr-5"))
        obs.uninstall()

    def test_interval_rule(self) -> None:
        f = lambda v: obs._run_record_interval_ms("" if v is None else v)
        self.assertEqual(f(None), 5000)
        self.assertEqual(f(""), 5000)
        self.assertEqual(f("2500"), 2500)
        self.assertEqual(f("10"), 1000)
        self.assertEqual(f("0"), 0)
        self.assertEqual(f("off"), 0)
        self.assertEqual(f("OFF"), 0)
        self.assertEqual(f("fast"), 5000)
        self.assertEqual(f("-5"), 5000)
        self.assertEqual(f("99999999999"), 3600000)
        # Only ASCII digits are a number here. int() must never raise.
        self.assertEqual(f("\u00b2"), 5000)
        self.assertEqual(f("\u0665000"), 5000)
        self.assertEqual(f(" 5000 "), 5000)
        self.assertEqual(f(" 2500 "), 2500)
        self.assertEqual(f("-1"), 5000)
        self.assertEqual(f("1e3"), 5000)
        self.assertEqual(f("9" * 5000), 5000)

    def test_a_reader_never_sees_half_a_record(self) -> None:
        obs.install("rr-6")
        obs._calls.extend({"hostname": "127.0.0.1", "action": "OBSERVED", "mediation": "python_urllib",
                           "ts": "2026-01-01T00:00:00+00:00", "path": "/x" * 200} for _ in range(400))
        obs._run_interval_ms = 1000
        stop = threading.Event()

        def writer() -> None:
            while not stop.is_set():
                obs._write_run_log(running=True)

        thread = threading.Thread(target=writer)
        thread.start()
        try:
            _wait(lambda: self._record("rr-6"), "the first write")
            bad = reads = 0
            end = time.monotonic() + 1.5
            path = self.runs / "rr-6.json"
            while time.monotonic() < end:
                try:
                    json.loads(path.read_text(encoding="utf-8"))
                    reads += 1
                except ValueError:
                    bad += 1
            self.assertEqual(bad, 0, f"{bad} of {reads + bad} reads failed to parse")
            self.assertGreater(reads, 50)
        finally:
            stop.set()
            thread.join()
        obs.uninstall()


if __name__ == "__main__":
    unittest.main()
