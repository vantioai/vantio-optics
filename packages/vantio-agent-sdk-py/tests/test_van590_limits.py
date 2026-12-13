"""VAN-590: the Python run record and live journal stay bounded.

- The run record lists at most VANTIO_RUN_RECORD_MAX_CALLS calls. The summary
  keeps counting past the limit and the record says it is truncated.
- An unchanged running record is not rewritten on every tick.
- A failed run-record write is named once on stderr.
- live.jsonl becomes live.jsonl.1 at VANTIO_LIVE_JOURNAL_MAX_BYTES.

A local stand-in server on 127.0.0.1 is the only network peer.
"""

from __future__ import annotations

import io
import json
import os
import shutil
import tempfile
import threading
import time
import unittest
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

from vantio import _http_observe as obs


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


class _Base(unittest.TestCase):
    KEYS = (
        "VANTIO_HOME",
        "VANTIO_EXTRA_LLM_HOSTS",
        "VANTIO_RUN_RECORD_INTERVAL_MS",
        "VANTIO_RUN_RECORD_OWNER_PID",
        "VANTIO_RUN_RECORD_MAX_CALLS",
        "VANTIO_LIVE_JOURNAL_MAX_BYTES",
        "VANTIO_API_KEY",
        "VANTIO_INGEST_URL",
    )

    def setUp(self) -> None:
        self.home = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.home, True)
        self._saved = {k: os.environ.get(k) for k in self.KEYS}
        for key in self.KEYS:
            os.environ.pop(key, None)
        os.environ["VANTIO_HOME"] = self.home
        os.environ["VANTIO_EXTRA_LLM_HOSTS"] = "127.0.0.1"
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


class CallLimitTests(_Base):
    def test_record_lists_the_limit_and_counts_every_call(self) -> None:
        os.environ["VANTIO_RUN_RECORD_MAX_CALLS"] = "3"
        obs.install("van590-cap")
        for i in range(7):
            self._post(f"/v1/{i}")
        self.assertEqual(len(obs._calls), 3, "memory holds the limit only")
        obs.uninstall()
        rec = self._record("van590-cap")
        self.assertEqual(len(rec["calls"]), 3)
        self.assertIs(rec["truncated"], True)
        self.assertEqual(rec["calls_limit"], 3)
        self.assertEqual(rec["calls_dropped"], 4)
        self.assertEqual(rec["summary"]["total_calls"], 7)
        self.assertEqual(rec["summary"]["hosts"], ["127.0.0.1"])

    def test_negative_under_the_limit_is_not_truncated(self) -> None:
        os.environ["VANTIO_RUN_RECORD_MAX_CALLS"] = "10"
        obs.install("van590-under")
        for i in range(4):
            self._post(f"/v1/{i}")
        obs.uninstall()
        rec = self._record("van590-under")
        self.assertEqual(len(rec["calls"]), 4)
        self.assertIs(rec["truncated"], False)
        self.assertNotIn("calls_limit", rec)
        self.assertNotIn("calls_dropped", rec)
        self.assertEqual(rec["summary"]["total_calls"], 4)

    def test_limit_rule(self) -> None:
        rule = obs._run_record_max_calls
        self.assertEqual(rule(""), 100000)
        self.assertEqual(rule("250"), 250)
        self.assertEqual(rule(" 1 "), 1)
        # Negative cases: not a positive ASCII integer gives the default.
        for bad in ("0", "-5", "1e3", "abc", "١٢"):
            self.assertEqual(rule(bad), 100000, bad)


class UnchangedRecordTests(_Base):
    def test_unchanged_running_record_is_not_rewritten(self) -> None:
        os.environ["VANTIO_RUN_RECORD_INTERVAL_MS"] = "1000"
        obs.install("van590-idle")
        obs.start_running_record()
        self._post("/v1/a")
        # Wait for the call in the record and one more tick, then stay idle.
        deadline = time.monotonic() + 5
        while not (self._record("van590-idle") or {}).get("calls") and time.monotonic() < deadline:
            time.sleep(0.05)
        time.sleep(1.3)
        first = self._record("van590-idle")["generated_at"]
        time.sleep(2.6)
        idle = self._record("van590-idle")["generated_at"]
        self.assertEqual(first, idle, "no call changed, so the record was not rewritten")
        # Negative case: a new call is written on the next tick.
        self._post("/v1/b")
        deadline = time.monotonic() + 5
        while (self._record("van590-idle") or {}).get("generated_at") == idle and time.monotonic() < deadline:
            time.sleep(0.05)
        after = self._record("van590-idle")
        self.assertNotEqual(after["generated_at"], idle)
        self.assertEqual(len(after["calls"]), 2)

    def test_heartbeat_stays_inside_the_reader_grace(self) -> None:
        for interval in (1000, 5000, 60000):
            grace = max(15000, interval * 3) / 1000.0
            beat = obs._run_record_heartbeat_s(interval)
            self.assertLess(beat + interval / 1000.0, grace + 0.001, interval)


class WriteFailureTests(_Base):
    def test_failed_write_is_named_once(self) -> None:
        # runs/ is a file, so every write fails.
        Path(self.home, "runs").write_text("not a directory", encoding="utf-8")
        err = io.StringIO()
        with mock.patch.object(obs, "_run_write_warned", False, create=True), mock.patch("sys.stderr", err):
            obs.install("van590-fail")
            self._post("/v1/a")
            obs._write_run_log(running=True)
            obs._write_run_log(running=True)
            obs.uninstall()
        text = err.getvalue()
        self.assertEqual(text.count("could not write the run record"), 1, text)

    def test_negative_good_write_prints_nothing(self) -> None:
        err = io.StringIO()
        with mock.patch.object(obs, "_run_write_warned", False, create=True), mock.patch("sys.stderr", err):
            obs.install("van590-ok")
            self._post("/v1/a")
            obs.uninstall()
        self.assertNotIn("could not write the run record", err.getvalue())
        self.assertEqual(len(self._record("van590-ok")["calls"]), 1)


class LiveJournalRotationTests(_Base):
    def _note(self, n: int) -> None:
        obs._trace_id = "van590-live"
        for i in range(n):
            obs._note_live({"hostname": "api.openai.com", "method": "POST", "path": f"/v1/{i}",
                            "bytes": 1, "ts": "2026-12-08T00:00:00+00:00"})
        # Known destinations' lines are batched (VAN-584); write them out.
        obs._flush_journal()

    def test_full_journal_is_rotated(self) -> None:
        os.environ["VANTIO_LIVE_JOURNAL_MAX_BYTES"] = "4096"
        self._note(60)
        live = Path(self.home, "live.jsonl")
        older = Path(self.home, "live.jsonl.1")
        self.assertTrue(older.exists())
        self.assertGreaterEqual(older.stat().st_size, 4096)
        lines = older.read_text(encoding="utf-8").splitlines() + live.read_text(encoding="utf-8").splitlines()
        # The size is checked before each append, so a journal passes the limit
        # by at most one line.
        longest = max(len(line.encode("utf-8")) + 1 for line in lines)
        self.assertLess(live.stat().st_size, 4096 + longest)
        self.assertLess(older.stat().st_size, 4096 + longest)
        self.assertTrue(all(json.loads(line)["schema"] == "vantio.optics.live.v1" for line in lines))

    def test_negative_small_journal_is_not_rotated(self) -> None:
        self._note(5)
        self.assertFalse(Path(self.home, "live.jsonl.1").exists())
        self.assertEqual(len(Path(self.home, "live.jsonl").read_text(encoding="utf-8").splitlines()), 5)

    def test_limit_rule(self) -> None:
        rule = obs._live_journal_max_bytes
        self.assertEqual(rule(""), 64 * 1024 * 1024)
        self.assertEqual(rule("100"), 4096)
        self.assertEqual(rule("1048576"), 1048576)
        self.assertEqual(rule("big"), 64 * 1024 * 1024)


if __name__ == "__main__":
    unittest.main()
