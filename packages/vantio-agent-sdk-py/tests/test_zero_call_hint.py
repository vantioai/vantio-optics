"""VAN-581: under `vantio run python`, a run that records 0 calls says so once on stderr."""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

SDK_ROOT = str(Path(__file__).resolve().parent.parent)
HINT = "0 calls recorded. Only known AI hosts are recorded by default. To add hosts, set VANTIO_EXTRA_LLM_HOSTS="

# What `vantio run python ...` loads, then one POST to the local server.
_AGENT = """
import sys, urllib.request
from vantio._process_wrap import install_process_wrap
install_process_wrap()
urllib.request.urlopen(urllib.request.Request(sys.argv[1], data=b"{}"), timeout=5).read()
"""


class _Handler(BaseHTTPRequestHandler):
    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        if length:
            self.rfile.read(length)
        self.send_response(200)
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"ok")

    def log_message(self, *_args: object) -> None:
        return


class ZeroCallHintTests(unittest.TestCase):
    def setUp(self) -> None:
        self.home = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.home, True)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}/v1/chat/completions"

    def _run(self, **extra: str) -> str:
        env = {
            "PATH": os.environ.get("PATH", ""),
            "HOME": self.home,
            "VANTIO_HOME": self.home,
            "PYTHONPATH": SDK_ROOT,
            "VANTIO_TELEMETRY_DISABLED": "1",
            "VANTIO_TRACE_ID": "0xvan581",
            "VANTIO_RUN_ISSUED_TRACE_ID": "0xvan581",
        }
        env.update(extra)
        env = {k: v for k, v in env.items() if v != ""}
        done = subprocess.run(
            [sys.executable, "-c", _AGENT, self.url],
            env=env, capture_output=True, text=True, timeout=30,
        )
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertNotIn(HINT, done.stdout)
        return done.stderr

    def test_zero_call_run_prints_the_hint_once(self) -> None:
        self.assertEqual(self._run().count(HINT), 1)

    def test_negative_run_with_a_call_prints_no_hint(self) -> None:
        self.assertEqual(self._run(VANTIO_EXTRA_LLM_HOSTS="127.0.0.1").count(HINT), 0)

    def test_negative_json_prints_no_hint(self) -> None:
        self.assertEqual(self._run(VANTIO_JSON="1").count(HINT), 0)

    def test_negative_outside_vantio_run_prints_no_hint(self) -> None:
        self.assertEqual(self._run(VANTIO_RUN_ISSUED_TRACE_ID="").count(HINT), 0)

    def test_negative_process_that_does_not_own_the_run_prints_no_hint(self) -> None:
        self.assertEqual(self._run(VANTIO_RUN_RECORD_OWNER_PID="1").count(HINT), 0)


if __name__ == "__main__":
    unittest.main()
