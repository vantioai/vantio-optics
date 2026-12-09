"""VAN-592: secret-looking path segments, emails and long random IDs are masked
before a run record or the live journal is written.

The case list mask_cases.json is shared with the Node test
(packages/vantio-cli/test/optics-mask.test.js, which checks the two copies are
byte-identical), so both runtimes keep one rule set.
"""

from __future__ import annotations

import http.client
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from vantio import _http_observe as obs
from vantio import _mask

_HERE = Path(__file__).resolve().parent
_SDK_ROOT = str(_HERE.parent)
_DOC = json.loads((_HERE / "mask_cases.json").read_text(encoding="utf-8"))
_WARNING = "VANTIO_UNMASK_PATHS=1: recorded paths are stored without masking"

# Fake values, assembled so this file holds no key prefix next to its body.
FAKE_KEY = "".join(["sk", "-", "FAKEfake0123456789abcdef"])
FAKE_EMAIL = "jane.doe@example.com"
FAKE_ID = "Zq3XbP9LmN2kR7tY1wVu5sHd"
P1 = f"/v1/keys/{FAKE_KEY}"
P2 = f"/users/{FAKE_EMAIL}/files/{FAKE_ID}"
P3 = f"/v1/threads/thread_{FAKE_ID}/runs"


def _joined(value):
    return "".join(value) if isinstance(value, list) else value


class SharedCaseTests(unittest.TestCase):
    def _check(self, group: str, fn) -> None:
        for case in _DOC[group]:
            with self.subTest(case["name"]):
                self.assertEqual(fn(_joined(case["input"])), case["expected"])

    def test_paths(self) -> None:
        self._check("paths", _mask.mask_path)

    def test_texts(self) -> None:
        self._check("texts", _mask.mask_text)

    def test_hosts(self) -> None:
        self._check("hosts", _mask.mask_host)

    def test_negative_cases_present(self) -> None:
        negatives = [c for c in _DOC["paths"] if c["name"].startswith("negative:")]
        self.assertGreaterEqual(len(negatives), 10)
        for case in negatives:
            self.assertEqual(_joined(case["input"]), case["expected"])

    def test_idempotent(self) -> None:
        for case in _DOC["paths"]:
            self.assertEqual(_mask.mask_path(_mask.mask_path(_joined(case["input"]))), case["expected"])


_UNMASK_SCRIPT = """
import json, sys
sys.path.insert(0, sys.argv[1])
from vantio import _mask
key, email = sys.argv[2], sys.argv[3]
print(json.dumps([
    _mask.mask_path("/v1/keys/" + key + "?q=1"),
    _mask.mask_path("/users/" + email),
    _mask.mask_text(email),
    _mask.mask_host("u:p@h.example"),
]))
"""


class OptOutTests(unittest.TestCase):
    def _run(self, value):
        env = {"PATH": os.environ.get("PATH", "")}
        if value is not None:
            env["VANTIO_UNMASK_PATHS"] = value
        return subprocess.run(
            [sys.executable, "-I", "-c", _UNMASK_SCRIPT, _SDK_ROOT, FAKE_KEY, FAKE_EMAIL],
            capture_output=True, text=True, env=env, timeout=30,
        )

    def test_unmask_keeps_values_and_warns_once(self) -> None:
        r = self._run("1")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout), [f"/v1/keys/{FAKE_KEY}", f"/users/{FAKE_EMAIL}", FAKE_EMAIL, "u:p@h.example"])
        self.assertEqual(r.stderr.count(_WARNING), 1, r.stderr)

    def test_negative_other_values_mask_without_warning(self) -> None:
        for value in (None, "0", "true"):
            with self.subTest(value=value):
                r = self._run(value)
                self.assertEqual(r.returncode, 0, r.stderr)
                self.assertEqual(json.loads(r.stdout), ["/v1/keys/{secret}", "/users/{email}", "{email}", "h.example"])
                self.assertEqual(r.stderr, "")


class _Handler(BaseHTTPRequestHandler):
    seen: list = []

    def _reply(self) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        if length:
            self.rfile.read(length)
        _Handler.seen.append(self.path)
        self.send_response(200)
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"ok")

    do_GET = do_POST = _reply

    def log_message(self, *_args: object) -> None:
        return


class WrittenRecordTests(unittest.TestCase):
    KEYS = ("VANTIO_HOME", "VANTIO_EXTRA_LLM_HOSTS", "VANTIO_RUN_RECORD_OWNER_PID", "VANTIO_API_KEY",
            "VANTIO_INGEST_URL", "VANTIO_UNMASK_PATHS")

    def setUp(self) -> None:
        self.home = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.home, True)
        self._saved = {k: os.environ.get(k) for k in self.KEYS}
        os.environ["VANTIO_HOME"] = self.home
        os.environ["VANTIO_EXTRA_LLM_HOSTS"] = "127.0.0.1"
        for key in ("VANTIO_RUN_RECORD_OWNER_PID", "VANTIO_API_KEY", "VANTIO_INGEST_URL", "VANTIO_UNMASK_PATHS"):
            os.environ.pop(key, None)
        _Handler.seen = []
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.port = self.server.server_address[1]
        self.base = f"http://127.0.0.1:{self.port}"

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

    def test_paths_are_masked_in_every_written_file(self) -> None:
        obs.install("mask-1")
        urllib.request.urlopen(urllib.request.Request(self.base + P1 + "?api_key=x", data=b"{}"), timeout=3).read()
        urllib.request.urlopen(self.base + P2, timeout=3).read()
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=3)
        conn.request("GET", P3)
        conn.getresponse().read()
        conn.close()
        obs.uninstall()

        # Observe only: the server got the real paths.
        self.assertIn(P1 + "?api_key=x", _Handler.seen)
        self.assertIn(P2, _Handler.seen)
        self.assertIn(P3, _Handler.seen)

        record = json.loads((Path(self.home) / "runs" / "mask-1.json").read_text(encoding="utf-8"))
        paths = sorted({c.get("path") for c in record["calls"] if c.get("hostname") == "127.0.0.1" and c.get("path")})
        self.assertEqual(paths, ["/users/{email}/files/{id}", "/v1/keys/{secret}", "/v1/threads/{id}/runs"])

        written = [p for p in Path(self.home).rglob("*") if p.is_file()]
        self.assertTrue(written)
        for path in written:
            text = path.read_text(encoding="utf-8", errors="replace")
            for raw in (FAKE_KEY, FAKE_EMAIL, FAKE_ID, "api_key"):
                self.assertNotIn(raw, text, f"{raw} in {path}")

    def test_negative_normal_paths_unchanged(self) -> None:
        obs.install("mask-2")
        for path in ("/v1/chat/completions", "/v1/models/gpt-4o-mini", "/repos/org/name"):
            urllib.request.urlopen(self.base + path, timeout=3).read()
        obs.uninstall()
        record = json.loads((Path(self.home) / "runs" / "mask-2.json").read_text(encoding="utf-8"))
        paths = [c.get("path") for c in record["calls"] if c.get("hostname") == "127.0.0.1" and c.get("path")]
        self.assertEqual(sorted(set(paths)), ["/repos/org/name", "/v1/chat/completions", "/v1/models/gpt-4o-mini"])


if __name__ == "__main__":
    unittest.main()
