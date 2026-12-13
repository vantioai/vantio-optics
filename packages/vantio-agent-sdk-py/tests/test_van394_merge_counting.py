"""VAN-394 with VAN-387: the session writer and the cross-process merge count
through _counted_calls. A call with no known host is kept in `calls` and is
never counted in the totals, the hosts or the bytes.

Every command is a stand-in on PATH that exits 0. No call leaves the machine.
"""

from __future__ import annotations

import json
import os
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

from vantio import _http_observe

SDK_ROOT = Path(__file__).resolve().parents[1]
WATCHED = "llm.example.test"
NO_HOST_ARGV = ["-K", "/dev/null", "-d", "abc"]
KNOWN_ARGV = ["-d", "abcde", f"https://{WATCHED}/v1/x"]

AGENT = (
    "import json, subprocess, sys\n"
    "from vantio._process_wrap import install_process_wrap\n"
    "install_process_wrap()\n"
    "plan = json.loads(sys.argv[1])\n"
    "subprocess.run(['curl', *plan[0]], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)\n"
    "if len(plan) > 1:\n"
    "    subprocess.run([sys.executable, '-c', sys.argv[2], json.dumps(plan[1:]), sys.argv[2]], check=True)\n"
)


class _Home(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.home = self._tmp.name
        self._saved = {k: os.environ.get(k) for k in ("VANTIO_HOME", "VANTIO_RUN_ID")}
        os.environ["VANTIO_HOME"] = self.home

    def tearDown(self) -> None:
        for key, value in self._saved.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        self._tmp.cleanup()

    def log(self, trace: str) -> dict:
        return json.loads((Path(self.home) / "runs" / f"{trace}.json").read_text(encoding="utf-8"))

    def check(self, log: dict, known: int, no_host: int, what: str) -> None:
        summary = log["summary"]
        self.assertEqual(len(log["calls"]), known + no_host, f"{what}: every call is kept")
        self.assertEqual(summary["total_calls"], known, f"{what}: total_calls")
        self.assertEqual(summary["calls_without_host"], no_host, f"{what}: calls_without_host")
        self.assertEqual(summary["hosts"], [WATCHED] if known else [], f"{what}: hosts")
        self.assertNotIn("unknown", summary["hosts"])
        status = "SUCCESS" if known else "NOT_OBSERVED"
        self.assertEqual(summary["opticsStatus"], status, f"{what}: status")
        self.assertEqual(summary["opticsLabel"], "Successful" if known else "Not observed")
        for call in log["calls"]:
            self.assertEqual(call.get("opticsStatus", "SUCCESS" if call.get("hostname") else "NOT_OBSERVED"),
                             "SUCCESS" if call.get("hostname") else "NOT_OBSERVED", f"{what}: row status")


def _call(hostname: object, size: int = 0, **extra: object) -> dict:
    call = {"hostname": hostname, "mediation": "python_subprocess_curl", "status": None, "ok": True, **extra}
    if size:
        call["bytes"] = size
    return call


class SessionWriterTests(_Home):
    """One process: the writer every session uses."""

    def test_no_host_only_known_only_and_mixed(self) -> None:
        for name, calls, known, no_host in (
            ("nohost", [_call(None)], 0, 1),
            ("known", [_call(WATCHED)], 1, 0),
            ("mixed", [_call(None), _call(WATCHED), _call("")], 1, 2),
        ):
            os.environ.pop("VANTIO_RUN_ID", None)
            _http_observe._write_run_log(f"s-{name}", calls, time.time())
            self.check(self.log(f"s-{name}"), known, no_host, name)


class MergeWriterTests(_Home):
    """Two writes of one run: the second merges into the first."""

    def _two(self, trace: str, first: list, second: list) -> dict:
        os.environ["VANTIO_RUN_ID"] = f"run-{trace}"
        _http_observe._write_run_log(trace, first, time.time())
        _http_observe._write_run_log(trace, second, time.time())
        return self.log(trace)

    def test_no_host_only(self) -> None:
        self.check(self._two("m-nohost", [_call(None)], [_call(None)]), 0, 2, "nohost")

    def test_known_only(self) -> None:
        self.check(self._two("m-known", [_call(WATCHED)], [_call(WATCHED)]), 2, 0, "known")

    def test_mixed_in_either_order(self) -> None:
        self.check(self._two("m-mixed-a", [_call(WATCHED)], [_call(None)]), 1, 1, "known then no-host")
        self.check(self._two("m-mixed-b", [_call(None)], [_call(WATCHED)]), 1, 1, "no-host then known")

    def test_a_no_host_call_adds_nothing_to_the_fields_node_writes(self) -> None:
        folder = Path(self.home) / "runs"
        folder.mkdir(parents=True, exist_ok=True)
        node_log = {
            "vantio_run_log": "1",
            "trace_id": "m-node",
            "run_id": "run-m-node",
            "pid": 1,
            "started_at": "2000-01-01T00:00:00+00:00",
            "calls": [
                {"hostname": WATCHED, "provider": "other", "bytes": 5, "ok": True},
                {"hostname": None, "provider": "unknown", "bytes": 7, "ok": True},
            ],
            "summary": {
                "total_calls": 1, "calls_without_host": 1, "total_bytes": 5, "errors": 0,
                "hosts": [WATCHED], "providers": ["other"],
                "by_host": {WATCHED: {"calls": 1, "bytes": 5, "errors": 0}},
                "by_provider": {"other": {"calls": 1, "bytes": 5}},
            },
        }
        (folder / "m-node.json").write_text(json.dumps(node_log), encoding="utf-8")
        os.environ["VANTIO_RUN_ID"] = "run-m-node"
        mine = [_call(None, 11, provider="other", ok=False, error="network_error"), _call(WATCHED, 2, provider="other")]
        _http_observe._write_run_log("m-node", mine, time.time())
        log = self.log("m-node")
        self.check(log, 2, 2, "node log then python")
        summary = log["summary"]
        self.assertEqual(summary["total_bytes"], 7, "no-host bytes (7 and 11) are not counted")
        self.assertEqual(summary["errors"], 0, "an error on a no-host call is not counted")
        self.assertEqual(summary["providers"], ["other"])
        self.assertEqual(summary["by_host"], {WATCHED: {"calls": 2, "bytes": 7, "errors": 0}})
        self.assertEqual(summary["by_provider"], {"other": {"calls": 2, "bytes": 7}})


@unittest.skipIf(os.name == "nt", "POSIX stand-ins")
class TwoProcessTests(_Home):
    """A parent and a child process of one run, each running a stand-in curl."""

    def setUp(self) -> None:
        super().setUp()
        self.bin = Path(self.home) / "bin"
        self.bin.mkdir()
        tool = self.bin / "curl"
        tool.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
        tool.chmod(tool.stat().st_mode | stat.S_IXUSR)

    def _run(self, trace: str, plan: list) -> dict:
        env = {
            "PATH": f"{self.bin}{os.pathsep}{os.environ.get('PATH', '')}",
            "HOME": self.home,
            "VANTIO_HOME": self.home,
            "VANTIO_TRACE_ID": trace,
            "VANTIO_RUN_ID": f"run-{trace}",
            "VANTIO_EXTRA_LLM_HOSTS": WATCHED,
            "VANTIO_TELEMETRY_DISABLED": "1",
            "PYTHONPATH": str(SDK_ROOT),
            "NO_PROXY": "*",
        }
        result = subprocess.run([sys.executable, "-c", AGENT, json.dumps(plan), AGENT], env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stderr)
        return self.log(trace)

    def test_no_host_only(self) -> None:
        self.check(self._run("p-nohost", [NO_HOST_ARGV, NO_HOST_ARGV]), 0, 2, "nohost")

    def test_known_only(self) -> None:
        self.check(self._run("p-known", [KNOWN_ARGV, KNOWN_ARGV]), 2, 0, "known")

    def test_mixed_in_either_order(self) -> None:
        self.check(self._run("p-mixed-a", [KNOWN_ARGV, NO_HOST_ARGV]), 1, 1, "parent known, child no-host")
        self.check(self._run("p-mixed-b", [NO_HOST_ARGV, KNOWN_ARGV]), 1, 1, "parent no-host, child known")


if __name__ == "__main__":
    unittest.main()
