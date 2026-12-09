"""VAN-593: the Python run record is schema v3 (vantio/schemas/run-record.v3.json).

The CLI test van593-run-record-schema.test.js runs the same scripted calls
through Node and Python and checks both against the schema with the CLI's
validator. This test checks the Python side on its own: the schema file ships
inside the package, and a record written by shield()-style use, final or
running, carries schema_version 3 and every required field with an allowed type.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Optional

SDK_ROOT = Path(__file__).resolve().parent.parent
SCHEMA_PATH = SDK_ROOT / "vantio" / "schemas" / "run-record.v3.json"
CLI_SCHEMA_PATH = SDK_ROOT.parent / "vantio-cli" / "schemas" / "run-record.v3.json"

_AGENT = """
import sys, time, urllib.request
from vantio import _http_observe as obs
obs.install("0xpy593")
if len(sys.argv) > 2:
    obs.start_running_record()
urllib.request.urlopen(urllib.request.Request(sys.argv[1] + "/v1/chat/completions", data=b"{}"), timeout=5).read()
if len(sys.argv) > 2:
    time.sleep(0.6)
    import shutil
    shutil.copy(sys.argv[2] + "/0xpy593.json", sys.argv[2] + "/running.snapshot")
obs.uninstall()
"""


class _Handler(BaseHTTPRequestHandler):
    def do_POST(self) -> None:
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        self.send_response(200)
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"ok")

    def log_message(self, *_args: Any) -> None:
        return


_TYPES = {
    "string": lambda v: isinstance(v, str),
    "integer": lambda v: isinstance(v, int) and not isinstance(v, bool),
    "number": lambda v: isinstance(v, (int, float)) and not isinstance(v, bool),
    "boolean": lambda v: isinstance(v, bool),
    "null": lambda v: v is None,
    "array": lambda v: isinstance(v, list),
    "object": lambda v: isinstance(v, dict),
}


def _problem(schema: dict[str, Any], value: Any, path: str, root: dict[str, Any]) -> Optional[str]:
    """First mismatch for the keywords the schema uses (test helper only)."""
    if "$ref" in schema:
        return _problem(root["$defs"][schema["$ref"].split("/")[-1]], value, path, root)
    if "const" in schema and value != schema["const"]:
        return f"{path}: must be {schema['const']!r}"
    if "type" in schema:
        types = schema["type"] if isinstance(schema["type"], list) else [schema["type"]]
        if not any(_TYPES[t](value) for t in types):
            return f"{path}: must be {types}"
    if isinstance(value, (int, float)) and not isinstance(value, bool) and value < schema.get("minimum", value):
        return f"{path}: below minimum"
    if isinstance(value, list) and "items" in schema:
        for i, item in enumerate(value):
            found = _problem(schema["items"], item, f"{path}[{i}]", root)
            if found:
                return found
    if isinstance(value, dict):
        for key in schema.get("required", []):
            if key not in value:
                return f"{path}.{key}: missing"
        props = schema.get("properties", {})
        extra = schema.get("additionalProperties", True)
        for key, child in value.items():
            sub = props.get(key, extra)
            if sub is True:
                continue
            found = _problem(sub, child, f"{path}.{key}", root)
            if found:
                return found
    return None


class RunRecordSchemaTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.url = f"http://127.0.0.1:{cls.server.server_address[1]}"
        cls.schema = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()
        cls.server.server_close()

    def _run(self, running: bool) -> tuple[dict[str, Any], Optional[dict[str, Any]]]:
        home = tempfile.mkdtemp(prefix="van593-py-")
        runs = os.path.join(home, "runs")
        env = {
            "PATH": os.environ.get("PATH", ""),
            "HOME": home,
            "VANTIO_HOME": home,
            "PYTHONPATH": str(SDK_ROOT),
            "VANTIO_TELEMETRY_DISABLED": "1",
            "VANTIO_EXTRA_LLM_HOSTS": "127.0.0.1",
            "VANTIO_RUN_RECORD_INTERVAL_MS": "1000",
        }
        args = [sys.executable, "-c", _AGENT, self.url] + ([runs] if running else [])
        proc = subprocess.run(args, env=env, capture_output=True, text=True, timeout=30)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        final = json.loads(Path(runs, "0xpy593.json").read_text(encoding="utf-8"))
        snap = Path(runs, "running.snapshot")
        return final, (json.loads(snap.read_text(encoding="utf-8")) if snap.exists() else None)

    def test_schema_ships_in_the_package_and_matches_the_cli_copy(self) -> None:
        self.assertEqual(self.schema["$schema"], "https://json-schema.org/draft/2020-12/schema")
        self.assertEqual(self.schema["properties"]["schema_version"]["const"], 3)
        if CLI_SCHEMA_PATH.exists():
            self.assertEqual(SCHEMA_PATH.read_bytes(), CLI_SCHEMA_PATH.read_bytes())

    def test_final_record_is_schema_v3(self) -> None:
        record, _ = self._run(running=False)
        self.assertEqual(record["schema_version"], 3)
        self.assertIsNone(_problem(self.schema, record, "$", self.schema))
        # Outside `vantio run` there is no CLI version: null, as the schema allows.
        self.assertIsNone(record["cli_version"])
        self.assertNotIn("run_state", record)

    def test_running_record_is_schema_v3(self) -> None:
        _, running = self._run(running=True)
        self.assertIsNotNone(running)
        assert running is not None
        self.assertEqual(running["run_state"], "running")
        self.assertIsNone(_problem(self.schema, running, "$", self.schema))

    def test_helper_rejects_a_record_without_a_required_field(self) -> None:
        record, _ = self._run(running=False)
        del record["summary"]["calls_without_host"]
        self.assertEqual(_problem(self.schema, record, "$", self.schema), "$.summary.calls_without_host: missing")
        record, _ = self._run(running=False)
        record["schema_version"] = 2
        self.assertEqual(_problem(self.schema, record, "$", self.schema), "$.schema_version: must be 3")


if __name__ == "__main__":
    unittest.main()
