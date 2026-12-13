"""VAN-600: the packaged wheel sends no telemetry by default.

Builds the wheel locally (no upload, no network: `python -m build --wheel
--no-isolation`, so hatchling must already be importable), unpacks it into a
temp directory, and imports `vantio` from there in a child process with a
clean environment. The child replaces the telemetry sender and the urlopen
call with a local stub that only counts, and refuses any socket to a
non-loopback address. With no VANTIO_* variable set, the stub must see zero
sends. The positive control (VANTIO_TELEMETRY=1) shows the stub does see a
send, so a zero is not a broken stub.
"""
from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

_CHILD = r"""
import asyncio, json, socket, sys, threading, urllib.request
site = sys.argv[1]
sys.path.insert(0, site)
import vantio
import vantio._telemetry as tel
from vantio import shield

sends = []

def stub_post(url, body):
    sends.append({"via": "post", "url": url})

tel._post = stub_post
_orig_urlopen = urllib.request.urlopen

def stub_urlopen(req, *args, **kwargs):
    url = getattr(req, "full_url", str(req))
    if "/api/v1/telemetry" in url:
        sends.append({"via": "urlopen", "url": url})
        raise OSError("telemetry stub")
    return _orig_urlopen(req, *args, **kwargs)

urllib.request.urlopen = stub_urlopen
_orig_connect = socket.socket.connect

def guard(self, address):
    host = address[0] if isinstance(address, tuple) else str(address)
    if host not in ("127.0.0.1", "::1", "localhost"):
        sends.append({"via": "socket", "host": host})
        raise OSError("non-loopback connect refused by the test")
    return _orig_connect(self, address)

socket.socket.connect = guard

async def body():
    async with shield(trace_id="van600-wheel"):
        pass

asyncio.run(body())
tel.send_run_telemetry_once(sdk_version=vantio.__version__)
tel.send_telemetry(event="summary", hosts=["api.openai.com"], call_count=1)
for thread in threading.enumerate():
    if thread is not threading.main_thread():
        thread.join(2)
print(json.dumps({
    "file": vantio.__file__,
    "version": vantio.__version__,
    "disabled": tel.is_telemetry_disabled(),
    "sends": sends,
}))
"""


def _project_version() -> str:
    for line in (ROOT / "pyproject.toml").read_text(encoding="utf-8").splitlines():
        if line.startswith("version = "):
            return line.split("=", 1)[1].strip().strip('"').strip("'")
    raise AssertionError("pyproject.toml has no version")


@unittest.skipIf(
    importlib.util.find_spec("build") is None or importlib.util.find_spec("hatchling") is None,
    "build and hatchling must be importable for an offline --no-isolation wheel build",
)
class WheelTelemetryDefaultOffTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls._tmp = tempfile.TemporaryDirectory()
        out = Path(cls._tmp.name) / "dist"
        subprocess.run(
            [sys.executable, "-m", "build", "--wheel", "--no-isolation", "--outdir", str(out), str(ROOT)],
            check=True,
            capture_output=True,
            text=True,
        )
        wheels = list(out.glob("*.whl"))
        assert len(wheels) == 1, wheels
        cls.wheel = wheels[0]
        cls.site = Path(cls._tmp.name) / "site"
        with zipfile.ZipFile(cls.wheel) as archive:
            archive.extractall(cls.site)

    @classmethod
    def tearDownClass(cls) -> None:
        cls._tmp.cleanup()

    def _run(self, extra: dict) -> dict:
        home = tempfile.mkdtemp(dir=self._tmp.name)
        env = {k: v for k, v in os.environ.items()
               if not k.startswith("VANTIO_") and k not in ("DO_NOT_TRACK", "PYTHONPATH")}
        env.update({"HOME": home, "VANTIO_HOME": home, "VANTIO_RUN_RECORD_INTERVAL_MS": "off"})
        env.update(extra)
        # -I: no PYTHONPATH, no user site, no current directory on sys.path.
        out = subprocess.run(
            [sys.executable, "-I", "-c", _CHILD, str(self.site)],
            env=env, capture_output=True, text=True, timeout=60, check=True,
        )
        return json.loads(out.stdout.strip().splitlines()[-1])

    def test_the_wheel_is_this_version_and_is_what_the_child_imports(self) -> None:
        self.assertIn(_project_version(), self.wheel.name)
        self.assertTrue(_project_version().startswith("3.1."), "this test covers the opt-in 3.1.x line")
        result = self._run({})
        self.assertTrue(result["file"].startswith(str(self.site)), result["file"])
        self.assertEqual(result["version"], _project_version())

    def test_no_env_sends_nothing(self) -> None:
        result = self._run({})
        self.assertTrue(result["disabled"])
        self.assertEqual(result["sends"], [])

    def test_positive_control_opt_in_reaches_the_stub(self) -> None:
        result = self._run({"VANTIO_TELEMETRY": "1"})
        self.assertFalse(result["disabled"])
        self.assertGreaterEqual(len(result["sends"]), 1, "the stub must see a send when opted in")
        self.assertTrue(all(s["via"] == "post" for s in result["sends"]), result["sends"])

    def test_negative_overrides_beat_the_opt_in(self) -> None:
        for key in ("VANTIO_TELEMETRY_DISABLED", "DO_NOT_TRACK"):
            with self.subTest(key=key):
                result = self._run({"VANTIO_TELEMETRY": "1", key: "1"})
                self.assertEqual(result["sends"], [])

    def test_negative_a_value_other_than_1_is_not_an_opt_in(self) -> None:
        for value in ("true", "yes", "0", ""):
            with self.subTest(value=value):
                self.assertEqual(self._run({"VANTIO_TELEMETRY": value})["sends"], [])


if __name__ == "__main__":
    unittest.main()
