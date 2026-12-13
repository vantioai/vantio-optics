"""VAN-594: the Python writer reads TRACEPARENT the same way as Node.

Only the trace and span ids of a valid W3C traceparent are kept. An invalid
one is ignored and the run gets a random trace id. The Node rules are in
packages/vantio-cli/bin/optics-trace-context.cjs; the end-to-end check against
a local OTLP collector is packages/vantio-cli/test/otlp-trace-context.test.js.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from vantio import _http_observe as obs

APP_TRACE = "4bf92f3577b34da6a3ce929d0e0e4736"
APP_PARENT = "00f067aa0ba902b7"
HEX32 = re.compile(r"^[0-9a-f]{32}$")
HEX16 = re.compile(r"^[0-9a-f]{16}$")


class TraceparentTests(unittest.TestCase):
    def test_valid_traceparent_gives_its_ids(self) -> None:
        want = {"trace_id": APP_TRACE, "span_id": APP_PARENT}
        self.assertEqual(obs._parse_traceparent(f"00-{APP_TRACE}-{APP_PARENT}-01"), want)
        self.assertEqual(obs._parse_traceparent(f"00-{APP_TRACE}-{APP_PARENT}-00"), want)
        self.assertEqual(obs._parse_traceparent(f"01-{APP_TRACE}-{APP_PARENT}-01-extra"), want)

    def test_invalid_traceparent_is_ignored(self) -> None:
        for bad in [
            None,
            42,
            "",
            "garbage",
            f"00-{'0' * 32}-{APP_PARENT}-01",
            f"00-{APP_TRACE}-{'0' * 16}-01",
            f"ff-{APP_TRACE}-{APP_PARENT}-01",
            f"00-{APP_TRACE.upper()}-{APP_PARENT}-01",
            f"00-{APP_TRACE[1:]}-{APP_PARENT}-01",
            f"00-{APP_TRACE}-{APP_PARENT}-01-extra",
            f"00-{APP_TRACE}-{APP_PARENT}",
            f"0-{APP_TRACE}-{APP_PARENT}-01",
            "x" * 600,
        ]:
            self.assertIsNone(obs._parse_traceparent(bad), repr(bad)[:80])

    def test_run_ids_follow_traceparent(self) -> None:
        run = obs._new_run_otel(f"00-{APP_TRACE}-{APP_PARENT}-01")
        self.assertEqual(run["trace_id"], APP_TRACE)
        self.assertEqual(run["parent_span_id"], APP_PARENT)
        self.assertRegex(run["span_id"], HEX16)
        bad = obs._new_run_otel(f"00-{'0' * 32}-{APP_PARENT}-01")
        self.assertRegex(bad["trace_id"], HEX32)
        self.assertNotEqual(bad["trace_id"], "0" * 32)
        self.assertIsNone(bad["parent_span_id"])

    def test_install_reads_traceparent_and_each_call_gets_a_span_id(self) -> None:
        with mock.patch.dict(os.environ, {"TRACEPARENT": f"00-{APP_TRACE}-{APP_PARENT}-01"}):
            obs.install("van594py")
            try:
                otel = dict(obs._run_otel)
                with mock.patch.object(obs, "_note_live"), mock.patch.object(obs, "_note_running"), \
                        mock.patch.object(obs._terminal, "live_line"):
                    first = obs._record("api.openai.com", "OBSERVED", "python_urllib")
                    second = obs._record("api.openai.com", "OBSERVED", "python_urllib")
            finally:
                with mock.patch.object(obs, "_finish_run_log"):
                    obs.uninstall()
        self.assertEqual(otel["trace_id"], APP_TRACE)
        self.assertEqual(otel["parent_span_id"], APP_PARENT)
        self.assertRegex(first["span_id"], HEX16)
        self.assertRegex(second["span_id"], HEX16)
        self.assertNotEqual(first["span_id"], second["span_id"])


class SessionOtelTests(unittest.TestCase):
    """VAN-594 + VAN-387: concurrent shield() sessions write their own record.

    Each record carries its own root span. Under one TRACEPARENT they share the
    trace id, never the root span id.
    """

    def _run(self, env: dict[str, str]) -> dict[str, dict]:
        home = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, home, True)

        async def agent(name: str) -> None:
            token = obs.install(name)
            try:
                await asyncio.sleep(0.05)
                obs._record("api.openai.com", "OBSERVED", "python_urllib")
                await asyncio.sleep(0.05)
            finally:
                obs.uninstall(token)

        async def main() -> None:
            await asyncio.gather(agent("van594sessA"), agent("van594sessB"))

        full = dict(env, VANTIO_HOME=home, VANTIO_TELEMETRY_DISABLED="1")
        with mock.patch.dict(os.environ, full), mock.patch.object(obs, "_note_live"), \
                mock.patch.object(obs, "_note_running"), mock.patch.object(obs._terminal, "live_line"):
            asyncio.run(main())
        self.assertEqual(obs._depth, 0)
        return {p.stem: json.loads(p.read_text(encoding="utf-8")) for p in Path(home, "runs").glob("*.json")}

    def test_each_concurrent_session_has_its_own_root_span(self) -> None:
        runs = self._run({"TRACEPARENT": f"00-{APP_TRACE}-{APP_PARENT}-01"})
        self.assertEqual(sorted(runs), ["van594sessA", "van594sessB"])
        a, b = runs["van594sessA"]["otel"], runs["van594sessB"]["otel"]
        self.assertEqual([a["trace_id"], b["trace_id"]], [APP_TRACE, APP_TRACE])
        self.assertEqual([a["parent_span_id"], b["parent_span_id"]], [APP_PARENT, APP_PARENT])
        self.assertRegex(a["span_id"], HEX16)
        self.assertRegex(b["span_id"], HEX16)
        self.assertNotEqual(a["span_id"], b["span_id"])
        for name in runs:
            self.assertEqual(len(runs[name]["calls"]), 1)
            self.assertRegex(runs[name]["calls"][0]["span_id"], HEX16)

    def test_negative_without_traceparent_the_sessions_get_different_random_traces(self) -> None:
        env = {k: v for k, v in os.environ.items() if k != "TRACEPARENT"}
        with mock.patch.dict(os.environ, env, clear=True):
            runs = self._run({})
        a, b = runs["van594sessA"]["otel"], runs["van594sessB"]["otel"]
        self.assertNotEqual(a["trace_id"], b["trace_id"])
        self.assertIsNone(a["parent_span_id"])
        self.assertIsNone(b["parent_span_id"])


if __name__ == "__main__":
    unittest.main()
