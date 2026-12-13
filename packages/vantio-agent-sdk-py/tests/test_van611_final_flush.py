"""VAN-611 follow-up: the final record the Python hook finished writing says
`final_flush: true`, as the Node hook's does. A running record never has it,
and a final write merged into a record that still says running keeps none.
"""

from __future__ import annotations

import json
import os
import shutil
import tempfile
import threading
import unittest
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from vantio import _http_observe as obs


class _Handler(BaseHTTPRequestHandler):
    def do_POST(self) -> None:  # noqa: N802
        length = int(self.headers.get("Content-Length") or 0)
        if length:
            self.rfile.read(length)
        self.send_response(200)
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"ok")

    def log_message(self, *_args: object) -> None:
        return


class FinalFlushTests(unittest.TestCase):
    KEYS = ("VANTIO_HOME", "VANTIO_EXTRA_LLM_HOSTS", "VANTIO_RUN_RECORD_INTERVAL_MS", "VANTIO_RUN_RECORD_OWNER_PID", "VANTIO_RUN_ID")

    def setUp(self) -> None:
        self.home = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.home, True)
        self._saved = {k: os.environ.get(k) for k in self.KEYS}
        os.environ["VANTIO_HOME"] = self.home
        os.environ["VANTIO_EXTRA_LLM_HOSTS"] = "127.0.0.1"
        os.environ["VANTIO_RUN_RECORD_INTERVAL_MS"] = "off"
        for key in ("VANTIO_RUN_RECORD_OWNER_PID", "VANTIO_RUN_ID"):
            os.environ.pop(key, None)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}"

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

    def _record(self, trace: str):
        path = Path(self.home) / "runs" / f"{trace}.json"
        if not path.exists():
            return None
        return json.loads(path.read_text(encoding="utf-8"))

    def _call(self) -> None:
        urllib.request.urlopen(urllib.request.Request(self.base + "/v1/x", data=b"{}"), timeout=3).read()

    def test_the_final_record_says_final_flush(self) -> None:
        obs.install("van611-flush")
        obs.start_running_record()
        self._call()
        obs.uninstall()
        rec = self._record("van611-flush")
        self.assertIs(rec.get("final_flush"), True)
        self.assertNotIn("run_state", rec)

    def test_negative_a_running_record_has_no_final_flush(self) -> None:
        obs.install("van611-running")
        obs.start_running_record()
        try:
            self._call()
            obs._write_run_log(running=True)
            rec = self._record("van611-running")
            self.assertEqual(rec.get("run_state"), "running")
            self.assertNotIn("final_flush", rec)
        finally:
            obs.uninstall()

    def test_negative_a_final_write_into_a_running_record_sets_no_final_flush(self) -> None:
        os.environ["VANTIO_RUN_ID"] = "run-611"
        trace = "van611-merge"
        runs = Path(self.home) / "runs"
        runs.mkdir(parents=True, exist_ok=True)
        # The owner's running record, as another process wrote it.
        owner = {
            "vantio_run_log": "1",
            "trace_id": trace,
            "run_id": "run-611",
            "run_state": "running",
            "started_at": "2026-12-09T00:00:00+00:00",
            "calls": [],
            "summary": {"total_calls": 0, "calls_without_host": 0, "hosts": []},
        }
        (runs / f"{trace}.json").write_text(json.dumps(owner), encoding="utf-8")
        obs.install(trace)
        self._call()
        obs.uninstall()
        rec = self._record(trace)
        self.assertEqual(len(rec["calls"]), 1, "the call was added to the owner's record")
        self.assertEqual(rec.get("run_state"), "running", "the other process's record still runs")
        self.assertNotIn("final_flush", rec)


if __name__ == "__main__":
    unittest.main()
