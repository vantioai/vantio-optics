"""VAN-641: the VANTIO_API_KEY notice states only the check it performs."""

import contextlib
import io
import os
import unittest

from vantio import _http_observe, fetch_policy

NOTICE = "[ ∅ VANTIO ] VANTIO_API_KEY is set in this environment.\n"
FORBIDDEN = ("Enforcement", "Phantom Engine", "blocked")


class ApiKeyNoticeTests(unittest.TestCase):
    def setUp(self) -> None:
        self._saved = os.environ.get("VANTIO_API_KEY")

    def tearDown(self) -> None:
        if self._saved is None:
            os.environ.pop("VANTIO_API_KEY", None)
        else:
            os.environ["VANTIO_API_KEY"] = self._saved

    def _load_policy_stderr(self) -> str:
        buf = io.StringIO()
        with contextlib.redirect_stderr(buf):
            _http_observe._load_policy()
        return buf.getvalue()

    def test_notice_is_exact_when_key_is_set(self) -> None:
        os.environ["VANTIO_API_KEY"] = "vk_test_dummy"
        err = self._load_policy_stderr()
        self.assertEqual(err, NOTICE)
        for word in FORBIDDEN:
            self.assertNotIn(word.lower(), err.lower())

    def test_no_notice_without_key(self) -> None:
        os.environ.pop("VANTIO_API_KEY", None)
        self.assertEqual(self._load_policy_stderr(), "")

    def test_fetch_policy_line_has_no_enforcement_claim(self) -> None:
        buf = io.StringIO()
        with contextlib.redirect_stderr(buf):
            fetch_policy("vk_test_dummy", ingest_url="http://127.0.0.1:9")
        err = buf.getvalue()
        self.assertEqual(
            err,
            "[ ∅ VANTIO ] fetch_policy does not load a policy and does not send VANTIO_API_KEY. "
            "Phantom Engine is in development (Roadmap). Optics stays observational.\n",
        )
        self.assertNotIn("enforcement", err.lower())
        self.assertNotIn("blocked", err.lower())


if __name__ == "__main__":
    unittest.main()
