"""VAN-589: `vantio run python` prints Node's live block and Run Summary, and
its run record carries bytes, cli_version and duration_ms."""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

try:
    import httpx  # noqa: F401
    HAVE_HTTPX = True
except ImportError:
    HAVE_HTTPX = False

SDK_ROOT = str(Path(__file__).resolve().parent.parent)

# What sitecustomize does under `vantio run python ...`.
_WRAPPED = """
import sys, urllib.request
from vantio._process_wrap import install_process_wrap
install_process_wrap()
for path in sys.argv[2:]:
    urllib.request.urlopen(urllib.request.Request(sys.argv[1] + path, data=b"{}"), timeout=5).read()
"""

# shield()-style use: the observer without the process-wide wrap.
_UNWRAPPED = """
import sys, urllib.request
from vantio import _http_observe as obs
obs.install("0xshield589")
urllib.request.urlopen(urllib.request.Request(sys.argv[1] + "/v1/one", data=b"{}"), timeout=5).read()
obs.uninstall()
"""

_ASYNC_HTTPX = """
import asyncio, sys, httpx
from vantio._process_wrap import install_process_wrap
install_process_wrap()
async def main():
    async with httpx.AsyncClient() as client:
        await asyncio.gather(
            client.post(sys.argv[1] + "/slow-short", content=b"a"),
            client.post(sys.argv[1] + "/fast-long", content=b"bbbbbbb"),
        )
asyncio.run(main())
"""


class _Handler(BaseHTTPRequestHandler):
    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        if length:
            self.rfile.read(length)
        if self.path == "/chunked":
            # HTTP/1.0 with no Content-Length: the size is not known up front.
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"no-length")
            return
        if self.path == "/slow-short":
            threading.Event().wait(0.3)
            body = b"ab"
        elif self.path == "/fast-long":
            body = b"0123456789"
        else:
            body = b"ok"
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_args: object) -> None:
        return


class Van589Tests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.url = f"http://127.0.0.1:{cls.server.server_address[1]}"

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()
        cls.server.server_close()

    def setUp(self) -> None:
        self.home = tempfile.mkdtemp(prefix="vantio-van589-")
        self.addCleanup(shutil.rmtree, self.home, True)

    def _run(self, script: str, *args: str, in_scope: bool = True, **env_extra: str):
        env = {
            k: v for k, v in os.environ.items()
            if not k.startswith("VANTIO_") and k != "PYTHONPATH"
        }
        env.update({
            "PYTHONPATH": SDK_ROOT,
            "VANTIO_HOME": os.path.join(self.home, ".vantio"),
            "HOME": self.home,
            "VANTIO_TRACE_ID": "0xvan589test",
            "VANTIO_TELEMETRY_DISABLED": "1",
            "VANTIO_RUN_RECORD_INTERVAL_MS": "0",
        })
        if in_scope:
            env["VANTIO_EXTRA_LLM_HOSTS"] = "127.0.0.1"
        env.update(env_extra)
        res = subprocess.run(
            [sys.executable, "-c", script, self.url, *args],
            env=env, capture_output=True, text=True, timeout=60,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        return res

    def _record(self) -> dict:
        path = os.path.join(self.home, ".vantio", "runs", "0xvan589test.json")
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)

    # ── live block and summary ────────────────────────────────────────────

    def test_live_block_and_summary_match_node_format(self) -> None:
        res = self._run(_WRAPPED, "/v1/one")
        err = res.stderr
        self.assertIn("[ ∅ VANTIO ] Optics status: Successful", err)
        self.assertIn("  Application outcome: Successful", err)
        self.assertIn("  http_status: 200", err)
        self.assertIn("  host:     127.0.0.1", err)
        self.assertIn("  method:   POST /v1/one", err)
        self.assertIn("  bytes:    2", err)
        self.assertIn("  Next: vantio tail", err)
        self.assertIn("[ ∅ VANTIO ] Run Summary", err)
        self.assertIn("  LLM calls:    1", err)
        self.assertIn("  Hosts:        127.0.0.1", err)
        self.assertIn("  Total bytes:  2", err)
        self.assertRegex(err, r"  Duration:     \d+\.\ds")
        self.assertIn("Run `vantio prove`", err)
        # stderr is not a TTY here: no color codes, as in Node.
        self.assertNotIn("\x1b[", err)
        # Feedback stays on stderr. The program's stdout is untouched.
        self.assertEqual(res.stdout, "")

    def test_json_mode_prints_json_events_only(self) -> None:
        res = self._run(_WRAPPED, "/v1/one", VANTIO_JSON="1")
        events = [json.loads(line) for line in res.stderr.splitlines() if line.startswith("{")]
        kinds = [e["event"] for e in events]
        self.assertEqual(kinds, ["observation", "run_summary"])
        obs_event, summary = events
        self.assertEqual(obs_event["httpStatus"], 200)
        self.assertEqual(obs_event["bytes"], 2)
        self.assertEqual(obs_event["schema_status"], "unstable-pre-1.0")
        self.assertEqual(summary["calls"], 1)
        self.assertEqual(summary["total_bytes"], 2)
        self.assertEqual(summary["hosts"], ["127.0.0.1"])
        self.assertNotIn("Run Summary", res.stderr)
        self.assertNotIn("Optics status:", res.stderr)

    def test_no_recorded_call_prints_no_summary(self) -> None:
        # Negative: the host is out of scope, so nothing is recorded.
        res = self._run(_WRAPPED, "/v1/one", in_scope=False, VANTIO_SUMMARY="1")
        self.assertNotIn("Run Summary", res.stderr)
        self.assertNotIn("Optics status:", res.stderr)

    def test_shield_without_process_wrap_stays_silent(self) -> None:
        # Negative: only `vantio run python` turns terminal feedback on.
        res = self._run(_UNWRAPPED)
        self.assertNotIn("Optics status:", res.stderr)
        self.assertNotIn("Run Summary", res.stderr)

    # ── run record fields ─────────────────────────────────────────────────

    def test_record_has_bytes_cli_version_and_duration(self) -> None:
        self._run(_WRAPPED, "/v1/one", "/v1/two", VANTIO_CLI_VERSION="9.8.7")
        rec = self._record()
        self.assertEqual(rec["cli_version"], "9.8.7")
        self.assertIsInstance(rec["duration_ms"], int)
        self.assertGreaterEqual(rec["duration_ms"], 0)
        self.assertEqual([c["bytes"] for c in rec["calls"]], [2, 2])
        self.assertEqual([c["request_bytes"] for c in rec["calls"]], [2, 2])
        self.assertEqual(rec["summary"]["total_bytes"], 4)

    def test_record_without_cli_env_and_unknown_size_is_null(self) -> None:
        # Negative: no VANTIO_CLI_VERSION, and a response with no Content-Length.
        self._run(_WRAPPED, "/v1/one", "/chunked")
        rec = self._record()
        self.assertIsNone(rec["cli_version"])
        self.assertEqual(rec["calls"][0]["bytes"], 2)
        self.assertIsNone(rec["calls"][1]["bytes"])
        # One unknown size makes the total unknown, not a smaller number.
        self.assertIsNone(rec["summary"]["total_bytes"])

    @unittest.skipUnless(HAVE_HTTPX, "httpx not installed")
    def test_concurrent_async_calls_keep_their_own_sizes(self) -> None:
        self._run(_ASYNC_HTTPX)
        rec = self._record()
        by_path = {c["path"]: c for c in rec["calls"]}
        self.assertEqual(by_path["/slow-short"]["bytes"], 2)
        self.assertEqual(by_path["/slow-short"]["request_bytes"], 1)
        self.assertEqual(by_path["/fast-long"]["bytes"], 10)
        self.assertEqual(by_path["/fast-long"]["request_bytes"], 7)


if __name__ == "__main__":
    unittest.main()
