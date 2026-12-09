"""VAN-600: a run record says what it is, and a zero-call run says so.

- The Python writer writes `origin`, `scope` and `truncated`, as the Node
  writer does (see packages/vantio-cli/bin/interceptor.cjs).
- The process-wide wrap (`vantio run python`) writes a record with zero calls,
  as Node does. A short shield() block with no call still writes nothing.
- The zero-call sentence is the same in Python and Node.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import tempfile
import threading
import unittest
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from vantio import _http_observe as obs
from vantio import shield
from vantio._outcome import ZERO_CALLS_TEXT, empty_observation

REPO = Path(__file__).resolve().parents[3]
NODE_ORIGIN = REPO / "packages" / "vantio-cli" / "bin" / "optics-origin.cjs"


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


class Van600RecordTests(unittest.TestCase):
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
        os.environ["VANTIO_RUN_RECORD_INTERVAL_MS"] = "off"
        for key in ("VANTIO_RUN_RECORD_OWNER_PID", "VANTIO_API_KEY", "VANTIO_INGEST_URL"):
            os.environ.pop(key, None)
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

    def _record(self, trace: str):
        path = self.runs / f"{trace}.json"
        if not path.exists():
            return None
        return json.loads(path.read_text(encoding="utf-8"))

    def test_zero_call_wrap_writes_a_record_that_says_what_it_is(self) -> None:
        obs.install("van600-zero")
        obs.start_running_record()
        obs.uninstall()
        rec = self._record("van600-zero")
        self.assertIsNotNone(rec, "the process-wide wrap writes a record with zero calls, as Node does")
        self.assertEqual(rec["origin"], "real")
        self.assertEqual(rec["scope"]["runtimes"], ["python"])
        self.assertIn("urllib", rec["scope"]["hooks"])
        self.assertIs(rec["scope"]["proc_sampling"], False)
        self.assertIs(rec["truncated"], False)
        self.assertEqual(rec["calls"], [])
        self.assertEqual(rec["summary"]["total_calls"], 0)
        self.assertEqual(rec["summary"]["applicationStatus"], "NOT_OBSERVED")
        self.assertEqual(rec["summary"]["applicationLabel"], ZERO_CALLS_TEXT)

    def test_a_record_with_a_call_says_origin_real(self) -> None:
        obs.install("van600-one")
        obs.start_running_record()
        urllib.request.urlopen(urllib.request.Request(self.base + "/v1/x", data=b"{}"), timeout=3).read()
        obs.uninstall()
        rec = self._record("van600-one")
        self.assertEqual(rec["origin"], "real")
        self.assertEqual(len(rec["calls"]), 1)
        self.assertNotEqual(rec["summary"]["applicationLabel"], ZERO_CALLS_TEXT)
        # The live line for the same call says where it came from too.
        journal = Path(self.home) / "live.jsonl"
        self.assertTrue(journal.exists())
        lines = [json.loads(line) for line in journal.read_text(encoding="utf-8").splitlines() if line.strip()]
        mine = [line for line in lines if line.get("trace_id") == "van600-one"]
        self.assertTrue(mine)
        self.assertTrue(all(line.get("origin") == "real" for line in mine), mine)

    def test_negative_a_short_shield_block_with_no_call_writes_nothing(self) -> None:
        import asyncio

        async def body() -> None:
            async with shield(trace_id="van600-shield-empty"):
                pass

        asyncio.run(body())
        self.assertIsNone(self._record("van600-shield-empty"))

    def test_negative_a_child_of_the_run_writes_no_zero_call_record(self) -> None:
        os.environ["VANTIO_RUN_RECORD_OWNER_PID"] = str(os.getpid() + 1)
        obs.install("van600-child")
        obs.start_running_record()
        obs.uninstall()
        self.assertIsNone(self._record("van600-child"))


class Van600WordingTests(unittest.TestCase):
    def test_zero_call_sentence_matches_node(self) -> None:
        self.assertEqual(ZERO_CALLS_TEXT, "No supported calls were recorded.")
        if not NODE_ORIGIN.exists():
            self.skipTest("CLI source is not next to this package")
        text = NODE_ORIGIN.read_text(encoding="utf-8")
        found = re.search(r'const ZERO_CALLS_TEXT = "([^"]+)";', text)
        self.assertIsNotNone(found)
        self.assertEqual(found.group(1), ZERO_CALLS_TEXT)

    def test_empty_observation_does_not_say_nothing_happened(self) -> None:
        empty = empty_observation()
        self.assertEqual(empty["applicationLabel"], ZERO_CALLS_TEXT)
        joined = " ".join(str(v) for v in empty.values()).lower()
        for phrase in ("nothing happened", "blocked", " safe", "no calls were made"):
            self.assertNotIn(phrase, joined)


if __name__ == "__main__":
    unittest.main()
