"""VAN-641: the VANTIO_API_KEY stderr line states only the check it performs."""
from __future__ import annotations

import contextlib
import io
import os
import unittest
from unittest import mock

from vantio import _http_observe


def _stderr_for(env: dict[str, str]) -> str:
    buf = io.StringIO()
    with mock.patch.dict(os.environ, env, clear=False), contextlib.redirect_stderr(buf):
        if "VANTIO_API_KEY" not in env:
            os.environ.pop("VANTIO_API_KEY", None)
        _http_observe._load_policy()
    return buf.getvalue()


class ApiKeyLineTest(unittest.TestCase):
    def test_key_set_states_only_the_check(self) -> None:
        err = _stderr_for({"VANTIO_API_KEY": "vk_test_dummy"})
        self.assertEqual(err, "[ ∅ VANTIO ] VANTIO_API_KEY is set in this environment.\n")
        self.assertNotIn("not blocked", err)
        self.assertNotIn("Phantom Engine", err)
        self.assertNotIn("vk_test_dummy", err)

    def test_negative_unset_prints_nothing(self) -> None:
        self.assertEqual(_stderr_for({}), "")

    def test_negative_blank_prints_nothing(self) -> None:
        self.assertEqual(_stderr_for({"VANTIO_API_KEY": "   "}), "")


if __name__ == "__main__":
    unittest.main()
