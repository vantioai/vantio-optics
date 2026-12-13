"""VAN-584: a destination this process has already recorded takes no seen lock
and does not rewrite seen-destinations.json; a busy lock never makes a caller
(or an asyncio event loop) sleep; writers never lose each other's pairs."""

from __future__ import annotations

import asyncio
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

from vantio import _http_observe as obs

_PKG = str(Path(__file__).resolve().parents[1])


def _wait_for(predicate, timeout: float = 5.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.01)
    return predicate()


class LiveSeenCacheTest(unittest.TestCase):
    def setUp(self) -> None:
        self.home = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.home, True)
        self._previous = os.environ.get("VANTIO_HOME")
        os.environ["VANTIO_HOME"] = self.home
        self.addCleanup(self._restore)
        self.seen = Path(self.home, "seen-destinations.json")

    def _restore(self) -> None:
        if self._previous is None:
            os.environ.pop("VANTIO_HOME", None)
        else:
            os.environ["VANTIO_HOME"] = self._previous

    def _rec(self, host: str) -> dict:
        return {"hostname": host, "method": "POST", "path": "/v1", "bytes": 1, "ts": "2026-12-08T10:00:00+00:00"}

    def test_vantio_home_with_surrounding_spaces_resolves_to_the_trimmed_path(self) -> None:
        os.environ["VANTIO_HOME"] = f"  {self.home} \t"
        self.assertEqual(obs._vantio_home(), self.home)
        with mock.patch("sys.stderr", new=io.StringIO()):
            obs._note_live(self._rec("trim.example.test"))
        self.assertIn("trim.example.test", self.seen.read_text(encoding="utf-8"))
        # Negative case: a blank value is unset, so the default home is used.
        os.environ["VANTIO_HOME"] = "   "
        self.assertEqual(obs._vantio_home(), os.path.join(os.path.expanduser("~"), ".vantio"))

    def test_a_known_destination_takes_no_lock_and_does_not_rewrite_the_seen_file(self) -> None:
        with mock.patch("sys.stderr", new=io.StringIO()):
            obs._note_live(self._rec("known.example.test"))
        before = os.stat(self.seen)
        real_mkdir, real_replace = os.mkdir, os.replace
        calls: list[str] = []

        def spy_mkdir(path, *args, **kwargs):
            calls.append(f"mkdir {path}")
            return real_mkdir(path, *args, **kwargs)

        def spy_replace(src, dst, *args, **kwargs):
            calls.append(f"replace {dst}")
            return real_replace(src, dst, *args, **kwargs)

        with mock.patch.object(obs.os, "mkdir", spy_mkdir), mock.patch.object(obs.os, "replace", spy_replace):
            for _ in range(50):
                obs._note_live(self._rec("known.example.test"))
            self.assertEqual(calls, [], "the known path took the lock or wrote the seen file")
            after = os.stat(self.seen)
            self.assertEqual((before.st_mtime_ns, before.st_ino), (after.st_mtime_ns, after.st_ino))
            # Negative case: a new destination takes the lock and writes.
            with mock.patch("sys.stderr", new=io.StringIO()) as err:
                obs._note_live(self._rec("new.example.test"))
            self.assertIn(f"mkdir {os.path.join(self.home, 'seen.lock')}", calls)
            self.assertIn(f"replace {self.seen}", calls)
            self.assertIn("New destination", err.getvalue())
        obs._flush_journal()
        lines = [json.loads(line) for line in Path(self.home, "live.jsonl").read_text(encoding="utf-8").splitlines()]
        self.assertEqual(len(lines), 52)
        self.assertEqual([e["flag"] for e in lines].count("new_destination"), 2)
        self.assertEqual([p for p in os.listdir(self.home) if p.endswith(".tmp")], [])

    def test_a_busy_lock_never_sleeps_on_the_event_loop_thread(self) -> None:
        lock = Path(self.home, "seen.lock")
        lock.mkdir()
        slept_on: list[str] = []
        real_sleep = time.sleep

        def spy_sleep(seconds: float) -> None:
            slept_on.append(threading.current_thread().name)
            real_sleep(seconds)

        err = io.StringIO()

        async def caller() -> float:
            t0 = time.perf_counter()
            obs._note_live(self._rec("busy.example.test"))
            obs._note_live(self._rec("busy.example.test"))
            return time.perf_counter() - t0

        with mock.patch.object(obs.time, "sleep", spy_sleep), mock.patch("sys.stderr", new=err):
            elapsed = asyncio.run(caller())
            loop_thread = threading.current_thread().name
            self.assertLess(elapsed, 0.05, f"two calls on a busy lock took {elapsed:.3f}s")
            self.assertNotIn(loop_thread, slept_on)
            self.assertFalse(self.seen.exists())
            lock.rmdir()
            self.assertTrue(_wait_for(lambda: self.seen.exists() and "busy.example.test" in self.seen.read_text(encoding="utf-8")))
            self.assertTrue(_wait_for(lambda: len(Path(self.home, "live.jsonl").read_text(encoding="utf-8").splitlines()) == 2))
        self.assertEqual(err.getvalue().count("New destination"), 1, err.getvalue())
        flags = [json.loads(line)["flag"] for line in Path(self.home, "live.jsonl").read_text(encoding="utf-8").splitlines()]
        self.assertEqual(flags, ["new_destination", None])
        # The drain writes the journal before it releases the seen lock (VAN-584 + VAN-590).
        self.assertTrue(_wait_for(lambda: not lock.exists()))

    def test_two_processes_recording_new_destinations_lose_no_pair(self) -> None:
        script = (
            "import sys, io\n"
            f"sys.path.insert(0, {_PKG!r})\n"
            "from vantio import _http_observe as obs\n"
            "sys.stderr = io.StringIO()\n"
            "tag = sys.argv[1]\n"
            "for i in range(150):\n"
            "    obs._note_live({'hostname': f'{tag}{i}.example.test', 'ts': '2026-12-08T10:00:00+00:00'})\n"
            "obs._flush_live_at_exit()\n"
            "sys.__stdout__.write(str(sys.stderr.getvalue().count('could not record')) + '\\n')\n"
        )
        env = dict(os.environ, VANTIO_HOME=self.home)
        procs = [subprocess.Popen([sys.executable, "-c", script, tag], env=env, stdout=subprocess.PIPE, text=True) for tag in ("a", "b")]
        outs = [p.communicate(timeout=60)[0].strip() for p in procs]
        self.assertEqual([p.returncode for p in procs], [0, 0])
        self.assertEqual(outs, ["0", "0"])
        hosts = {p["destination"] for p in json.loads(self.seen.read_text(encoding="utf-8"))["pairs"]}
        missing = [f"{t}{i}" for t in ("a", "b") for i in range(150) if f"{t}{i}.example.test" not in hosts]
        self.assertEqual(missing, [])
        self.assertEqual([p for p in os.listdir(self.home) if p.endswith(".tmp")], [])


class LiveJournalBatchTest(unittest.TestCase):
    """Journal lines for known destinations are buffered and written by a
    background thread every 0.25 s, at 64 lines, and at exit (VAN-584)."""

    def setUp(self) -> None:
        self.home = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.home, True)
        self.journal = Path(self.home, "live.jsonl")

    def _lines(self) -> list[dict]:
        try:
            return [json.loads(line) for line in self.journal.read_text(encoding="utf-8").splitlines()]
        except FileNotFoundError:
            return []

    def test_known_lines_are_written_off_the_caller_thread_within_one_interval(self) -> None:
        previous = os.environ.get("VANTIO_HOME")
        os.environ["VANTIO_HOME"] = self.home
        try:
            writers: list[str] = []
            real = obs._write_journal

            def spy(home: str, text: str) -> None:
                writers.append(threading.current_thread().name)
                real(home, text)

            with mock.patch.object(obs, "_write_journal", spy), mock.patch("sys.stderr", new=io.StringIO()):
                obs._note_live({"hostname": "batch.example.test", "path": "/0", "ts": "2026-12-08T10:00:00+00:00"})
                writers.clear()
                caller = threading.current_thread().name
                for i in range(1, 21):
                    obs._note_live({"hostname": "batch.example.test", "path": f"/{i}", "ts": "2026-12-08T10:00:00+00:00"})
                self.assertEqual(writers, [], "a known call wrote the journal in the caller's thread")
                t0 = time.monotonic()
                self.assertTrue(_wait_for(lambda: len(self._lines()) == 21, timeout=3.0))
                elapsed = time.monotonic() - t0
            self.assertLess(elapsed, 0.75, f"the journal took {elapsed:.3f}s")
            self.assertNotIn(caller, writers)
            self.assertEqual([e["path"] for e in self._lines()], [f"/{i}" for i in range(21)])
        finally:
            if previous is None:
                os.environ.pop("VANTIO_HOME", None)
            else:
                os.environ["VANTIO_HOME"] = previous

    def test_8_processes_lose_no_line_and_keep_each_order(self) -> None:
        script = (
            "import io, random, sys, time\n"
            f"sys.path.insert(0, {_PKG!r})\n"
            "from vantio import _http_observe as obs\n"
            "sys.stderr = io.StringIO()\n"
            "tag = sys.argv[1]\n"
            "i = 0\n"
            "while i < 200:\n"
            "    for _ in range(random.randint(1, 90)):\n"
            "        if i >= 200:\n"
            "            break\n"
            "        obs._note_live({'hostname': 'lines.example.test', 'path': f'/{tag}/{i}', 'ts': '2026-12-08T10:00:00+00:00'})\n"
            "        i += 1\n"
            "    time.sleep(random.random() * 0.3)\n"
        )
        env = dict(os.environ, VANTIO_HOME=self.home)
        procs = [subprocess.Popen([sys.executable, "-c", script, f"p{n}"], env=env) for n in range(8)]
        for p in procs:
            p.wait(timeout=60)
        self.assertEqual([p.returncode for p in procs], [0] * 8)
        lines = self._lines()
        self.assertEqual(len(lines), 8 * 200)
        for n in range(8):
            mine = [int(e["path"].split("/")[2]) for e in lines if e["path"].startswith(f"/p{n}/")]
            self.assertEqual(mine, list(range(200)), f"process p{n} order")


_BENCH_CHILD = """
import io, json, os, random, sys, time
sys.path.insert(0, sys.argv[1])
from vantio import _http_observe as obs
sys.stderr = io.StringIO()
rec = lambda: {"hostname": "api.openai.com", "method": "POST", "path": "/v1/chat/completions", "bytes": 120, "ts": "2026-12-08T10:00:00+00:00"}
obs._note_live(rec())
time.sleep(max(0.0, float(sys.argv[2]) - time.time()))
total = 0.0
for _ in range(200):
    t0 = time.perf_counter()
    obs._note_live(rec())
    total += time.perf_counter() - t0
    time.sleep(0.001 + random.random() * 0.001)
sys.__stdout__.write(json.dumps({"mean_us": total * 1e6 / 200}) + "\\n")
"""


@unittest.skipIf(os.environ.get("VANTIO_SKIP_BENCH") == "1", "VANTIO_SKIP_BENCH=1")
class LiveSeenBenchTest(unittest.TestCase):
    """8 processes sharing one VANTIO_HOME against 1 process, per call to the
    hook every in-scope call runs. The 1-process reference has a floor of
    250 µs: lock waits cost milliseconds, and below that the ratio measures
    CPU sharing on a small host, not the shared home."""

    def _bench(self, processes: int) -> float:
        home = tempfile.mkdtemp()
        try:
            start = time.time() + 2.0
            env = dict(os.environ, VANTIO_HOME=home)
            procs = [
                subprocess.Popen([sys.executable, "-c", _BENCH_CHILD, _PKG, str(start)], env=env, stdout=subprocess.PIPE, text=True)
                for _ in range(processes)
            ]
            means = []
            for p in procs:
                out = p.communicate(timeout=120)[0]
                self.assertEqual(p.returncode, 0)
                means.append(json.loads(out.strip().splitlines()[-1])["mean_us"])
            return sum(means) / len(means)
        finally:
            shutil.rmtree(home, True)

    def test_8_processes_sharing_one_home_stay_within_2x_of_1(self) -> None:
        # Also an absolute ceiling of 1 ms per call with 8 processes. On a host
        # where each lock release is slow (the old code measured 2.7 ms alone
        # and 3.1 ms with 8), the ratio alone does not show the lock's cost.
        ratio = float("inf")
        one = eight = 0.0
        for _ in range(2):
            if ratio <= 2:
                break
            one = self._bench(1)
            eight = self._bench(8)
            ratio = eight / max(one, 250.0)
            sys.stderr.write(f"\nVAN-584 py bench: 1 process {one:.1f} us/call, 8 processes {eight:.1f} us/call, ratio {ratio:.2f} (cpus {os.cpu_count()})\n")
        self.assertLessEqual(ratio, 2.0, f"8 processes {eight:.1f} us/call, 1 process {one:.1f} us/call")
        self.assertLess(eight, 1000.0, f"8 processes {eight:.1f} us/call")


if __name__ == "__main__":
    unittest.main()
