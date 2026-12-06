"""VAN-410 / VAN-388: no shipped message says Phantom Engine enforces today."""
import contextlib
import io
import os
import unittest
from pathlib import Path

from vantio import fetch_policy, redact_pii

OLD = "Enforcement is provided by Phantom Engine"
NEW = "Optics observes only and does not enforce. Phantom Engine enforcement is Roadmap."
PKG = Path(__file__).resolve().parent.parent / "vantio"


class RuntimeMessageTests(unittest.TestCase):
    def _stderr_of(self, fn) -> str:
        buf = io.StringIO()
        with contextlib.redirect_stderr(buf):
            fn()
        return buf.getvalue()

    def test_fetch_policy_warns_with_observe_only_text(self) -> None:
        out = self._stderr_of(lambda: fetch_policy("vk_test_dummy", ingest_url="http://127.0.0.1:9"))
        self.assertIn(NEW, out)
        self.assertNotIn(OLD, out)
        self.assertEqual(out.count("\n"), 1)

    def test_redact_pii_warns_with_observe_only_text(self) -> None:
        out = self._stderr_of(lambda: redact_pii("a@b.com"))
        self.assertIn(NEW, out)
        self.assertNotIn(OLD, out)
        self.assertEqual(out.count("\n"), 1)

    def test_no_package_file_has_the_old_claim(self) -> None:
        files = sorted(PKG.rglob("*.py"))
        self.assertGreater(len(files), 3)
        hits = [str(p) for p in files if OLD in p.read_text(encoding="utf-8")]
        self.assertEqual(hits, [])


if __name__ == "__main__":
    unittest.main()
