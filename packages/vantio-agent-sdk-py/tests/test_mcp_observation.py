"""VAN-642: a path on an MCP observation record passes the VAN-592 mask.

The case list mcp_observation_paths.json is shared with the Node test
(packages/vantio-cli/test/mcp-observation-schema.test.js, which checks the two
copies are byte-identical), so mask_mcp_record and maskMcpRecord keep one rule.
"""

from __future__ import annotations

import json
import os
import unittest
from pathlib import Path
from unittest import mock

from vantio import _mask

_HERE = Path(__file__).resolve().parent
_DOC = json.loads((_HERE / "mcp_observation_paths.json").read_text(encoding="utf-8"))
_BASE = {
    "schema": "vantio.mcp_observation.v1",
    "transport": "http",
    "server_id": "127.0.0.1",
    "findings": [],
    "decision": {"action": "OBSERVE", "reason": "observed"},
    "retention": {"payload": False, "values": False},
}


class McpObservationPathTests(unittest.TestCase):
    def setUp(self) -> None:
        patcher = mock.patch.dict(os.environ, {}, clear=False)
        patcher.start()
        self.addCleanup(patcher.stop)
        os.environ.pop("VANTIO_UNMASK", None)

    def test_cases(self) -> None:
        for case in _DOC["paths"]:
            with self.subTest(case["name"]):
                out = _mask.mask_mcp_record({**_BASE, "path": "".join(case["input"])})
                if case["expected"] is None:
                    self.assertNotIn("path", out)
                else:
                    self.assertEqual(out["path"], case["expected"])
                if case["raw"]:
                    self.assertNotIn("".join(case["raw"]), json.dumps(out))

    def test_negative_cases_present(self) -> None:
        names = [c["name"] for c in _DOC["paths"]]
        self.assertGreaterEqual(sum(n.startswith("negative:") for n in names), 3)

    def test_negative_record_without_path_gains_none(self) -> None:
        out = _mask.mask_mcp_record({**_BASE, "pid": 7, "trace_id": "0xabc"})
        self.assertNotIn("path", out)
        self.assertEqual(out["pid"], 7)
        self.assertEqual(out["trace_id"], "0xabc")

    def test_non_string_path_is_left_out(self) -> None:
        self.assertNotIn("path", _mask.mask_mcp_record({**_BASE, "path": 12345}))
        self.assertNotIn("path", _mask.mask_mcp_record({**_BASE, "path": None}))


if __name__ == "__main__":
    unittest.main()
