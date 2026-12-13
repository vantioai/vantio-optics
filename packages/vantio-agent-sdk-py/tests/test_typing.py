"""pyright accepts the documented shield() forms and rejects @shield on sync code.

Skipped when pyright is not on PATH.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FIXTURE = Path(__file__).resolve().parent / "typing_shield_usage.py"


def _pyright(path: Path) -> list[dict]:
    exe = shutil.which("pyright")
    if exe is None:
        raise unittest.SkipTest("pyright is not on PATH")
    env = dict(os.environ, PYTHONPATH=str(ROOT))
    proc = subprocess.run([exe, "--outputjson", str(path)], capture_output=True, text=True, env=env, cwd=str(ROOT), timeout=300)
    report = json.loads(proc.stdout)
    return [d for d in report.get("generalDiagnostics", []) if d.get("severity") == "error"]


class ShieldTypingTests(unittest.TestCase):
    def test_documented_usage_has_no_pyright_errors(self) -> None:
        errors = _pyright(FIXTURE)
        self.assertEqual(errors, [], [e.get("message") for e in errors])

    def test_shield_on_a_sync_function_is_a_pyright_error(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bad = Path(tmp) / "bad.py"
            bad.write_text(
                "from vantio import shield\n\n@shield\ndef sync_agent() -> int:\n    return 1\n",
                encoding="utf-8",
            )
            errors = _pyright(bad)
        self.assertTrue(errors, "pyright accepted @shield on a sync function")


if __name__ == "__main__":
    unittest.main()
