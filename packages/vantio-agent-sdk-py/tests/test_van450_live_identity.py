"""VAN-450: Python live journal lines carry per-process writer identity and seq."""
from __future__ import annotations

import importlib
import json
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class LiveIdentityTests(unittest.TestCase):
    def test_live_event_stamps_writer_and_monotonic_seq(self) -> None:
        from vantio._http_observe import _live_event, _live_writer

        rec = {"ts": "2026-12-19T00:00:00.000Z", "method": "POST", "path": "/v1/chat"}
        first = _live_event(rec, "agent.py", "api.openai.com", True, "trace-van450")
        second = _live_event(rec, "agent.py", "api.openai.com", False, "trace-van450")
        self.assertEqual(first["live_writer"], _live_writer)
        self.assertEqual(second["live_writer"], _live_writer)
        self.assertEqual(len(first["live_writer"]), 16)
        self.assertIsInstance(first["live_seq"], int)
        self.assertIsInstance(second["live_seq"], int)
        self.assertLess(first["live_seq"], second["live_seq"])

    def test_two_processes_get_distinct_live_writer_ids(self) -> None:
        snippet = (
            "import importlib, vantio._http_observe as o; "
            "importlib.reload(o); "
            "print(json.dumps({'writer': o._live_writer}))"
        )
        env = {k: v for k, v in __import__("os").environ.items() if k != "PYTHONPATH"}
        runs = []
        for _ in range(2):
            out = subprocess.run(
                [sys.executable, "-c", f"import json; {snippet}"],
                cwd=ROOT,
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            runs.append(json.loads(out.stdout.strip()))
        self.assertNotEqual(runs[0]["writer"], runs[1]["writer"])


if __name__ == "__main__":
    unittest.main()