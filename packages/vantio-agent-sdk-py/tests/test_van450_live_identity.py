"""VAN-450: Python live journal lines carry per-process writer identity and seq."""
from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import unittest
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]


def _observation_span_id(event: dict[str, Any]) -> str:
    """Same seed rules as Node liveObservationOtelSpanSeed + otelHex (width 16)."""
    trace = event.get("trace_id") or f"{event['program']}\n{event['destination']}"
    kind = event.get("kind") or "observation"
    seq = event["live_seq"] if event.get("live_seq") is not None else (event.get("time") or "")
    writer = event.get("live_writer")
    if writer:
        seed = f"{trace}\n{kind}\n{writer}\n{seq}\n{event['destination']}"
    else:
        seed = f"{trace}\n{kind}\n{seq}\n{event['destination']}"
    hex_id = hashlib.sha256(seed.encode()).hexdigest()[:16]
    return f"1{'0' * 15}" if set(hex_id) == {"0"} else hex_id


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
            "import vantio._http_observe as o; "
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

    @unittest.skipUnless(hasattr(os, "fork"), "needs os.fork")
    def test_fork_gives_child_a_fresh_live_writer_and_distinct_span_id(self) -> None:
        from vantio._http_observe import _live_event, _live_writer as parent_writer

        rec = {"ts": "2026-12-19T00:00:00.000Z", "method": "POST", "path": "/v1"}
        trace = "van450-fork-trace"
        parent_event = _live_event(rec, "agent.py", "api.openai.com", False, trace)
        parent_span = _observation_span_id(parent_event)

        read_fd, write_fd = os.pipe()
        pid = os.fork()
        if pid == 0:
            try:
                import vantio._http_observe as observe

                child_event = observe._live_event(rec, "agent.py", "api.openai.com", False, trace)
                payload = json.dumps(
                    {
                        "writer": observe._live_writer,
                        "seq": child_event["live_seq"],
                        "span": _observation_span_id(child_event),
                    },
                ).encode()
                os.write(write_fd, payload)
            finally:
                os.close(write_fd)
                os._exit(0)
        else:
            os.close(write_fd)
            try:
                raw = os.read(read_fd, 4096)
            finally:
                os.close(read_fd)
            _, status = os.waitpid(pid, 0)
            self.assertEqual(os.waitstatus_to_exitcode(status), 0, raw.decode())
            child = json.loads(raw.decode())
            self.assertNotEqual(parent_writer, child["writer"])
            self.assertEqual(child["seq"], 1)
            self.assertNotEqual(parent_span, child["span"])


if __name__ == "__main__":
    unittest.main()