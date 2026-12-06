"""VAN-237: a failed run-log write or chmod is reported once on stderr and never breaks the program."""

from __future__ import annotations

import io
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
from unittest import mock

from vantio import _http_observe as obs

SDK_ROOT = str(Path(__file__).resolve().parent.parent)

# What `vantio run python ...` loads into a Python process, then one call.
_PROGRAM = """
import sys, urllib.request
from vantio._process_wrap import install_process_wrap
install_process_wrap()
try:
    urllib.request.urlopen(urllib.request.Request(sys.argv[1] + "/v1/one", data=b"{}"), timeout=3).read()
except Exception:
    pass
print("program-done")
sys.exit(int(sys.argv[2]))
"""

WRITE_WARNING = "the run log was NOT written to"
CHMOD_WARNING = "mode 0600 not set"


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


class RunLogFailureTests(unittest.TestCase):
    KEYS = (
        "VANTIO_HOME",
        "VANTIO_EXTRA_LLM_HOSTS",
        "VANTIO_RUN_RECORD_INTERVAL_MS",
        "VANTIO_RUN_RECORD_OWNER_PID",
        "VANTIO_RUN_ID",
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
        for key in ("VANTIO_RUN_RECORD_OWNER_PID", "VANTIO_RUN_ID", "VANTIO_API_KEY", "VANTIO_INGEST_URL"):
            os.environ.pop(key, None)
        # Each test starts with no warning given yet in this process.
        warned = getattr(obs, "_run_log_warned", None)
        if warned is not None:
            warned.clear()
            self.addCleanup(warned.clear)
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
        urllib.request.urlopen(urllib.request.Request(self.base + path, data=b"{}"), timeout=3).read()

    def _one_run(self, trace: str) -> str:
        err = io.StringIO()
        with mock.patch.object(sys, "stderr", err):
            obs.install(trace)
            self._post("/v1/a")
            obs.uninstall()
        return err.getvalue()

    def _break_runs_folder(self) -> None:
        # The runs folder is a file, so mkdir and the write fail for any user.
        self.runs.write_text("not a folder", encoding="utf-8")

    def test_failed_write_warns_once_and_does_not_raise(self) -> None:
        self._break_runs_folder()
        first = self._one_run("van237-a")
        self.assertEqual(first.count(WRITE_WARNING), 1, first)
        lines = [line for line in first.splitlines() if WRITE_WARNING in line]
        self.assertEqual(len(lines), 1, first)
        # One line names the folder and says prove will not find the run.
        self.assertIn(str(self.runs), lines[0])
        self.assertIn("vantio prove", lines[0])
        # A second failed run in the same process does not repeat the warning.
        second = self._one_run("van237-b")
        self.assertNotIn(WRITE_WARNING, second)

    def test_failed_running_update_is_silent(self) -> None:
        self._break_runs_folder()
        obs.install("van237-r")
        self._post("/v1/a")
        err = io.StringIO()
        with mock.patch.object(sys, "stderr", err):
            obs._write_run_log(running=True)
        self.assertNotIn(WRITE_WARNING, err.getvalue(), "the next update retries; only the final record warns")

    def test_chmod_failure_is_reported_and_the_record_is_kept(self) -> None:
        if not hasattr(os, "fchmod"):
            self.skipTest("os.fchmod is not available on this platform")
        with mock.patch.object(obs.os, "fchmod", side_effect=PermissionError(1, "Operation not permitted")):
            out = self._one_run("van237-c")
        self.assertEqual(out.count(CHMOD_WARNING), 1, out)
        self.assertNotIn(WRITE_WARNING, out)
        record = json.loads((self.runs / "van237-c.json").read_text(encoding="utf-8"))
        self.assertEqual(len(record["calls"]), 1)

    def test_warning_has_no_control_characters(self) -> None:
        err = io.StringIO()
        with mock.patch.object(sys, "stderr", err):
            obs._warn_run_log_once("write", "bad\x1b[2Jpath\nsecond")
        self.assertEqual(err.getvalue(), "[ ∅ VANTIO ] Warning: bad?[2Jpath?second\n")

    def test_negative_good_write_prints_no_warning(self) -> None:
        out = self._one_run("van237-ok")
        self.assertNotIn(WRITE_WARNING, out)
        self.assertNotIn(CHMOD_WARNING, out)
        record = json.loads((self.runs / "van237-ok.json").read_text(encoding="utf-8"))
        self.assertEqual(len(record["calls"]), 1)
        mode = (self.runs / "van237-ok.json").stat().st_mode & 0o777
        if os.name == "posix":
            self.assertEqual(mode, 0o600)

    def _run_program(self, exit_code: int, broken: bool) -> subprocess.CompletedProcess:
        if broken:
            self._break_runs_folder()
        script = os.path.join(self.home, "program.py")
        Path(script).write_text(_PROGRAM, encoding="utf-8")
        env = {k: v for k, v in os.environ.items() if not k.startswith("VANTIO_")}
        env.update({
            "PYTHONPATH": SDK_ROOT,
            "NO_PROXY": "*",
            "VANTIO_HOME": self.home,
            "VANTIO_TRACE_ID": f"van237-p{exit_code}",
            "VANTIO_EXTRA_LLM_HOSTS": "127.0.0.1",
            "VANTIO_RUN_RECORD_INTERVAL_MS": "50",
        })
        return subprocess.run(
            [sys.executable, script, self.base, str(exit_code)],
            env=env, capture_output=True, text=True, timeout=60,
        )

    def test_program_keeps_its_exit_code_when_the_write_fails(self) -> None:
        for code in (0, 3):
            with self.subTest(code=code):
                done = self._run_program(code, broken=True)
                self.assertEqual(done.returncode, code, done.stderr[-500:])
                self.assertIn("program-done", done.stdout)
                self.assertEqual(done.stderr.count(WRITE_WARNING), 1, done.stderr[-500:])
                self.assertNotIn("Traceback", done.stderr)

    def test_negative_program_with_a_good_write_prints_no_warning(self) -> None:
        done = self._run_program(0, broken=False)
        self.assertEqual(done.returncode, 0, done.stderr[-500:])
        self.assertNotIn(WRITE_WARNING, done.stderr)
        self.assertTrue((self.runs / "van237-p0.json").is_file())


if __name__ == "__main__":
    unittest.main()
