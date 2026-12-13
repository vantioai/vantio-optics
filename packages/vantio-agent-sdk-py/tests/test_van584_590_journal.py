"""VAN-584 + VAN-590: batched journal lines and live.jsonl rotation share one
lock (journal.lock) with the Node CLI. A dropped line is counted, never silent.
The cross-language concurrency and kill -9 tests are in
packages/vantio-cli/test/van584-590-journal.test.js."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

_PKG = str(Path(__file__).resolve().parents[1])


def _run(script: str, home: str, **env: str) -> subprocess.CompletedProcess:
    full = dict(os.environ, VANTIO_HOME=home, **env)
    return subprocess.run([sys.executable, "-c", f"import sys\nsys.path.insert(0, {_PKG!r})\n" + script],
                          env=full, capture_output=True, text=True, timeout=120)


def _lines(path: Path) -> list[dict]:
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line]


class JournalDropCountTest(unittest.TestCase):
    def setUp(self) -> None:
        self.home = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.home, True)
        self.journal = Path(self.home, "live.jsonl")

    def test_a_full_queue_writes_a_gap_line_with_the_count(self) -> None:
        script = (
            "import os, time\n"
            "from vantio import _http_observe as obs\n"
            "rec = lambda i: {'hostname': 'full.example.test', 'path': '/%d' % i, 'ts': '2026-12-09T00:00:00+00:00'}\n"
            "obs._note_live(rec(0))\n"
            "obs._flush_journal()\n"
            "lock = os.path.join(os.environ['VANTIO_HOME'], 'journal.lock')\n"
            "os.mkdir(lock)\n"
            "open(os.path.join(lock, 'owner'), 'w').write(str(os.getpid()))\n"
            "for i in range(1, 10051):\n"
            "    obs._note_live(rec(i))\n"
            "obs._release_lock(lock)\n"
            "print(obs._journal_dropped['queue_full'])\n"
        )
        done = _run(script, self.home)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(done.stdout.strip().splitlines()[-1], "50")
        lines = _lines(self.journal)
        gaps = [e for e in lines if e.get("kind") == "journal_gap"]
        self.assertEqual([(g["reason"], g["lines_dropped"]) for g in gaps], [("queue_full", 50)])
        self.assertEqual(len(lines) - len(gaps) + gaps[0]["lines_dropped"], 10051)
        self.assertIn("live journal: 50 line(s) not written (queue_full=50)", done.stderr)

    def test_a_lock_held_through_exit_is_counted_and_reported(self) -> None:
        lock = Path(self.home, "journal.lock")
        lock.mkdir()
        (lock / "owner").write_text(str(os.getpid()))  # this test process: alive
        script = (
            "from vantio import _http_observe as obs\n"
            "for i in range(11):\n"
            "    obs._note_live({'hostname': 'exit.example.test', 'path': '/%d' % i, 'ts': '2026-12-09T00:00:00+00:00'})\n"
        )
        done = _run(script, self.home)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn("live journal: 11 line(s) not written (exit_timeout=11)", done.stderr)
        self.assertFalse(self.journal.exists())
        # Negative case: with the lock free, every line lands and nothing is reported.
        shutil.rmtree(lock)
        again = _run(script, self.home)
        self.assertEqual(again.returncode, 0, again.stderr)
        self.assertNotIn("not written", again.stderr)
        self.assertEqual(len(_lines(self.journal)), 11)

    def test_a_dead_holders_lock_is_taken_over_at_once(self) -> None:
        dead = subprocess.run([sys.executable, "-c", "import os; print(os.getpid())"], capture_output=True, text=True)
        lock = Path(self.home, "journal.lock")
        lock.mkdir()
        (lock / "owner").write_text(dead.stdout.strip())
        script = (
            "import os\n"
            "from vantio import _http_observe as obs\n"
            "obs._note_live({'hostname': 'dead.example.test', 'path': '/0', 'ts': '2026-12-09T00:00:00+00:00'})\n"
            "print(os.path.exists(os.path.join(os.environ['VANTIO_HOME'], 'live.jsonl')))\n"
        )
        done = _run(script, self.home)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(done.stdout.strip(), "True")
        self.assertFalse(lock.exists())

    def test_a_reader_behind_holds_the_rotation_then_the_forced_gap_is_counted(self) -> None:
        script = (
            "import json, os\n"
            "from vantio import _http_observe as obs\n"
            "home = os.environ['VANTIO_HOME']\n"
            "live = os.path.join(home, 'live.jsonl')\n"
            "n = [0]\n"
            "def call(count=1):\n"
            "    for _ in range(count):\n"
            "        obs._note_live({'hostname': 'hold.example.test', 'path': '/%d' % n[0], 'ts': '2026-12-09T00:00:00+00:00'})\n"
            "        n[0] += 1\n"
            "    obs._flush_journal()\n"
            "while not os.path.exists(live + '.1'):\n"
            "    call()\n"
            "first = str(os.stat(live + '.1').st_ino)\n"
            "os.makedirs(os.path.join(home, 'live.readers'), exist_ok=True)\n"
            "json.dump({'pid': os.getpid(), 'ino': first, 'offset': 0}, open(os.path.join(home, 'live.readers', '%d.json' % os.getpid()), 'w'))\n"
            "unread = len(open(live + '.1').read().splitlines())\n"
            "while os.stat(live).st_size < 3 * 1024 * 1024:\n"
            "    call(2000)\n"
            "held = str(os.stat(live + '.1').st_ino) == first\n"
            "while str(os.stat(live + '.1').st_ino) == first:\n"
            "    call(2000)\n"
            "gap = json.loads(open(live).readline())\n"
            "print(json.dumps({'held': held, 'unread': unread, 'gap': gap, 'size': os.stat(live + '.1').st_size}))\n"
        )
        done = _run(script, self.home, VANTIO_LIVE_JOURNAL_MAX_BYTES="4096")
        self.assertEqual(done.returncode, 0, done.stderr)
        out = json.loads(done.stdout.strip().splitlines()[-1])
        self.assertTrue(out["held"])
        self.assertEqual(out["gap"]["kind"], "journal_gap")
        self.assertEqual(out["gap"]["reason"], "rotation_forced")
        self.assertEqual(out["gap"]["lines_dropped"], out["unread"])
        self.assertGreaterEqual(out["size"], 4 * 1024 * 1024)


from tests.test_van590_limits import _Base  # noqa: E402  (shared local server and VANTIO_HOME)
from vantio import _http_observe as obs  # noqa: E402


class RunRecordCountsTest(_Base):
    """calls_deferred and journal_lines_dropped in the run record, 0 when none."""

    def _hold(self, name: str) -> Path:
        lock = Path(self.home, name)
        lock.mkdir()
        (lock / "owner").write_text(str(os.getpid()))  # this process: alive
        self.addCleanup(shutil.rmtree, lock, True)
        return lock

    def test_counts_are_zero_when_nothing_waited_or_dropped(self) -> None:
        before = obs._live_journal_counts()
        obs.install("van584590-zero")
        for i in range(3):
            self._post(f"/v1/{i}")
        obs.uninstall()
        rec = self._record("van584590-zero")
        self.assertEqual(rec["calls_deferred"], before["calls_deferred"])
        self.assertEqual(rec["journal_lines_dropped"], before["journal_lines_dropped"])

    def test_a_busy_seen_lock_counts_calls_deferred(self) -> None:
        self._hold("seen.lock")
        before = obs._live_journal_counts()
        obs.install("van584590-deferred")
        for i in range(3):
            self._post(f"/v1/{i}")
        obs.uninstall()
        rec = self._record("van584590-deferred")
        self.assertEqual(rec["calls_deferred"], before["calls_deferred"] + 3)

    def test_a_busy_journal_lock_counts_journal_lines_dropped(self) -> None:
        self._hold("journal.lock")
        before = obs._live_journal_counts()
        obs.install("van584590-dropped")
        for i in range(3):
            self._post(f"/v1/{i}")
        obs.uninstall()
        rec = self._record("van584590-dropped")
        self.assertEqual(rec["journal_lines_dropped"], before["journal_lines_dropped"] + 3)
        self.assertEqual(rec["calls_deferred"], before["calls_deferred"])


if __name__ == "__main__":
    unittest.main()
