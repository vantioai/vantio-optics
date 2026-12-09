"""VAN-584: library hooks attach when the program imports the library.

The SDK used to import aiohttp, httpx, requests and asyncio at startup to hook
them: about 0.1-0.2 s of CPU per process, also in programs that never use
them. Now a library the program already imported is hooked at install(), and
one it imports later is hooked right after its import finishes.

Each case runs in a fresh interpreter, so nothing is imported beforehand.
A local server on 127.0.0.1 is the only network peer.
"""

from __future__ import annotations

import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import textwrap
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

SDK_ROOT = str(Path(__file__).resolve().parents[1])
HAS_REQUESTS = importlib.util.find_spec("requests") is not None
HAS_HTTPX = importlib.util.find_spec("httpx") is not None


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


class LazyHookTests(unittest.TestCase):
    def setUp(self) -> None:
        self.home = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.home, True)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}/v1/chat/completions"

    def _run(self, body: str, pre: str = "") -> dict:
        env = {
            "PATH": os.environ.get("PATH", ""),
            "HOME": self.home,
            "VANTIO_HOME": self.home,
            "VANTIO_EXTRA_LLM_HOSTS": "127.0.0.1",
            "VANTIO_TELEMETRY_DISABLED": "1",
            "PYTHONPATH": SDK_ROOT,
            "URL": self.url,
        }
        code = textwrap.dedent(
            """
            import json, os, sys
            from vantio import _http_observe as obs
            {pre}
            LIBS = ("aiohttp", "httpx", "requests", "urllib3", "asyncio")
            out = {"before": sorted(n for n in LIBS if n in sys.modules)}
            obs.install("van584-lazy")
            out["after_install"] = sorted(n for n in LIBS if n in sys.modules)
            """
        ).replace("{pre}", pre) + textwrap.dedent(body) + textwrap.dedent(
            """
            obs.uninstall()
            print("RESULT " + json.dumps(out))
            """
        )
        proc = subprocess.run([sys.executable, "-c", code], env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stderr[-2000:])
        line = [x for x in proc.stdout.splitlines() if x.startswith("RESULT ")][-1]
        return json.loads(line[len("RESULT "):])

    def _record(self) -> dict:
        return json.loads((Path(self.home) / "runs" / "van584-lazy.json").read_text(encoding="utf-8"))

    def test_unused_libraries_are_never_imported(self) -> None:
        out = self._run(
            """
            import urllib.request
            urllib.request.urlopen(urllib.request.Request(os.environ["URL"], data=b"{}"), timeout=5).read()
            out["at_exit"] = sorted(n for n in LIBS if n in sys.modules)
            """
        )
        self.assertEqual(out["before"], [])
        self.assertEqual(out["after_install"], [])
        self.assertEqual(out["at_exit"], [])
        rec = self._record()
        self.assertEqual(len(rec["calls"]), 1)
        # The record still lists every hook the wrap provides.
        self.assertIn("aiohttp", rec["scope"]["hooks"])

    @unittest.skipUnless(HAS_REQUESTS, "requests is not installed")
    def test_a_library_imported_after_install_is_recorded_once_per_call(self) -> None:
        out = self._run(
            """
            import requests
            s = requests.Session()
            for _ in range(3):
                s.post(os.environ["URL"], data=b"{}").content
            out["hooked"] = obs._orig_requests_send is not None
            out["urllib3_hooked"] = obs._orig_urllib3_request is not None
            """
        )
        self.assertEqual(out["after_install"], [])
        self.assertTrue(out["hooked"])
        self.assertTrue(out["urllib3_hooked"])
        rec = self._record()
        self.assertEqual([c.get("mediation") for c in rec["calls"]], ["python_requests"] * 3)

    @unittest.skipUnless(HAS_HTTPX, "httpx is not installed")
    def test_a_library_imported_before_install_is_hooked_at_install(self) -> None:
        out = self._run(
            """
            out["hooked"] = obs._orig_httpx_sync_send is not None
            import httpx
            httpx.post(os.environ["URL"], content=b"{}").read()
            """,
            pre="import httpx",
        )
        self.assertIn("httpx", out["before"])
        self.assertTrue(out["hooked"])
        rec = self._record()
        self.assertEqual([c.get("mediation") for c in rec["calls"]], ["python_httpx"])

    @unittest.skipUnless(HAS_HTTPX, "httpx is not installed")
    def test_negative_a_library_imported_after_uninstall_is_not_hooked(self) -> None:
        out = self._run(
            """
            obs.uninstall()
            import httpx
            out["hooked"] = obs._orig_httpx_sync_send is not None
            out["meta_path_clean"] = not any(type(f).__name__ == "_LibImportHook" for f in sys.meta_path)
            obs.install("van584-lazy")
            out["hooked_on_reinstall"] = obs._orig_httpx_sync_send is not None
            """
        )
        self.assertFalse(out["hooked"])
        self.assertTrue(out["meta_path_clean"])
        self.assertTrue(out["hooked_on_reinstall"])


if __name__ == "__main__":
    unittest.main()
