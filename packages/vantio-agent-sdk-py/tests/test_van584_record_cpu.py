"""VAN-584: CPU time to write a Python run record with many calls.

The record was written with json.dump(payload, fh, indent=2), which runs the
pure-Python encoder and writes every token separately: about 4x the time of
json.dumps(payload, indent=2) on a 3000-call record. The final record and
every running-record update pay this, so it grows with the run.

The budget is a ratio to json.dumps of the same record on the same host, so
it does not depend on the host's speed. VANTIO_SKIP_BENCH=1 skips the timing.
"""

from __future__ import annotations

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

from vantio import _http_observe as obs

CALLS = 3000
# Measured on a 2 vCPU host: old code 5.4-6.4x, head 1.5-2.1x (the rest
# builds the summary).
MAX_RATIO = 3.5


class _Handler(BaseHTTPRequestHandler):
    def do_POST(self) -> None:  # noqa: N802
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"{}")

    def log_message(self, *_args: object) -> None:
        return


class RecordWriteCpuTests(unittest.TestCase):
    KEYS = ("VANTIO_HOME", "VANTIO_EXTRA_LLM_HOSTS", "VANTIO_RUN_RECORD_OWNER_PID", "VANTIO_RUN_RECORD_MAX_CALLS")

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
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}/v1/chat/completions"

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

    def _fill(self, trace: str) -> Path:
        obs.install(trace)
        urllib.request.urlopen(urllib.request.Request(self.url, data=b"{}"), timeout=3).read()
        with obs._lock:
            self.assertEqual(len(obs._calls), 1)
            template = obs._calls[0]
            obs._calls.extend(dict(template, ts=f"{template['ts']}#{i}") for i in range(CALLS - 1))
        return Path(self.home) / "runs" / f"{trace}.json"

    def test_record_text_is_indented_json_with_every_call(self) -> None:
        path = self._fill("van584-text")
        obs._write_run_log()
        text = path.read_text(encoding="utf-8")
        record = json.loads(text)
        self.assertEqual(len(record["calls"]), CALLS)
        # Same layout as before: two-space indent and a final newline.
        self.assertEqual(text, json.dumps(record, indent=2) + "\n")
        # Negative case: no temp file is left next to the record.
        self.assertEqual([p.name for p in path.parent.iterdir() if p.name.endswith(".tmp")], [])

    @unittest.skipIf(os.environ.get("VANTIO_SKIP_BENCH") == "1", "VANTIO_SKIP_BENCH=1")
    def test_record_write_cpu_is_close_to_json_dumps(self) -> None:
        path = self._fill("van584-cpu")
        obs._write_run_log()
        record = json.loads(path.read_text(encoding="utf-8"))

        def cpu(fn) -> float:
            samples = []
            for _ in range(5):
                start = time.process_time()
                fn()
                samples.append(time.process_time() - start)
            return sorted(samples)[2]

        write = cpu(obs._write_run_log)
        dumps = cpu(lambda: json.dumps(record, indent=2))
        ratio = write / max(dumps, 1e-6)
        self.assertLessEqual(
            ratio, MAX_RATIO,
            f"record write {write * 1000:.1f} ms CPU is {ratio:.2f}x json.dumps ({dumps * 1000:.1f} ms) for {CALLS} calls",
        )


if __name__ == "__main__":
    unittest.main()
