"""A program started with os.exec*() never replaces the run's record.

Under `vantio run python ...` the first process owns the run record. A
program it starts with os.exec*() keeps the pid, the trace id and the owner
mark. Before this fix that program took the record over and replaced the
parent's calls with its own.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import unittest
import urllib.request
from unittest import mock

from vantio import _http_observe as obs

from tests import test_run_record as rr

_WRAP, _CHILD = rr._WRAP, rr._CHILD

_EXEC_PARENT = _WRAP + """
call("/parent-first")
os.execv(sys.executable, [sys.executable, sys.argv[2], sys.argv[1]])
"""
_LONE_PARENT = _WRAP + """
call("/parent-first")
call("/parent-second")
"""


class ExecRunRecordTests(unittest.TestCase):
    # Same set-up as the VAN-458 run record tests, without running those twice.
    KEYS = rr.RunRecordTests.KEYS
    setUp = rr.RunRecordTests.setUp
    tearDown = rr.RunRecordTests.tearDown
    _post = rr.RunRecordTests._post
    _record = rr.RunRecordTests._record
    _script = rr.RunRecordTests._script
    _wrap_env = rr.RunRecordTests._wrap_env

    def _run(self, trace: str, body: str, *extra: str) -> dict:
        done = subprocess.run(
            [sys.executable, self._script(f"{trace}.py", body), self.base, *extra],
            env=self._wrap_env(trace, "1000"), capture_output=True, timeout=30,
        )
        self.assertEqual(done.returncode, 0, done.stderr[-300:])
        names = sorted(p.name for p in self.runs.iterdir())
        self.assertEqual(names, [f"{trace}.json"], "one record file, no temp files left")
        return json.loads((self.runs / f"{trace}.json").read_text(encoding="utf-8"))

    def test_exec_image_does_not_replace_the_owners_record(self) -> None:
        child = self._script("child.py", _CHILD)
        rec = self._run("ex-1", _EXEC_PARENT, child)
        self.assertEqual([c.get("path") for c in rec["calls"]], ["/parent-first"])

    def test_negative_lone_parent_still_writes_its_final_record(self) -> None:
        rec = self._run("ex-2", _LONE_PARENT)
        self.assertNotIn("run_state", rec)
        self.assertEqual([c.get("path") for c in rec["calls"]], ["/parent-first", "/parent-second"])

    def test_inherited_mark_with_this_pid_is_not_ownership(self) -> None:
        # What an exec'd image sees: the mark names its own pid, set by the
        # image before it.
        os.environ["VANTIO_RUN_RECORD_OWNER_PID"] = str(os.getpid())
        with mock.patch.object(obs, "_run_owner_mark_set_here", False, create=True):
            obs.install("ex-3")
            obs.start_running_record()
            urllib.request.urlopen(urllib.request.Request(self.base + "/v1/a", data=b"{}"), timeout=3).read()
            obs.uninstall()
        self.assertIsNone(self._record("ex-3"))

    def test_negative_same_interpreter_starting_again_stays_owner(self) -> None:
        obs.install("ex-4a")
        obs.start_running_record()
        obs.uninstall()
        self.assertEqual(os.environ["VANTIO_RUN_RECORD_OWNER_PID"], str(os.getpid()))
        obs.install("ex-4b")
        obs.start_running_record()
        self._post("/v1/b")
        obs.uninstall()
        self.assertEqual([c.get("path") for c in self._record("ex-4b")["calls"]], ["/v1/b"])
