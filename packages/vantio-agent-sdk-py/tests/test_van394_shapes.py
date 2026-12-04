"""VAN-394: the wrapper must find the same URL as main for every curl, wget,
httpie and aria2c command line, config file and list file that it can read.

The only changes from main are for a -K / -i file that is not a regular file
(FIFO, device, socket, /dev/stdin) or is over the size cap, and the VAN-459
changes: shapes listed in `van459_changed` and the `van459` group.

The fixture van394_shapes.json is shared with the Node test
(packages/vantio-cli/test/van394-shapes.test.js, which also says how
`expected_main` was generated from main). Each shape runs in a stand-in
command on PATH that exits 0. No network call is made.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest

_HERE = os.path.dirname(os.path.abspath(__file__))
_SDK_DIR = os.path.dirname(_HERE)
_FIXTURE = os.path.join(_HERE, "van394_shapes.json")
_RUNNER = os.path.join(_HERE, "van394_shapes_runner.py")


def _run(group: str) -> dict:
    with tempfile.TemporaryDirectory() as work:
        run = subprocess.run(
            [sys.executable, "-I", _RUNNER, _SDK_DIR, _FIXTURE, os.path.join(work, "run"), group],
            capture_output=True,
            text=True,
            timeout=240,
            env={"PATH": os.environ.get("PATH", "")},
        )
    if run.returncode != 0:
        raise AssertionError(f"the runner failed ({run.returncode}): {run.stderr[-2000:]}")
    return json.loads(run.stdout.strip().splitlines()[-1])


class ShapeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        with open(_FIXTURE, encoding="utf-8") as fh:
            cls.doc = json.load(fh)

    def want(self, side: str, shape_id: str) -> list:
        """Main's result, or the VAN-459 result for a shape that VAN-459 changed."""
        changed = self.doc.get("van459_changed", {})
        if shape_id in changed:
            return changed[shape_id]["hosts"]
        return self.doc["expected_main"][side][shape_id]

    def test_the_fixture_has_main_results(self) -> None:
        self.assertTrue(self.doc["expected_main"]["generated_from"])
        self.assertGreaterEqual(len(self.doc["shapes"]), 58)
        ids = [s["id"] for s in self.doc["shapes"]]
        self.assertEqual(list(self.doc["expected_main"]["python"]), ids)
        self.assertEqual(list(self.doc["expected_main"]["node"]), ids)

    def test_every_shape_with_a_readable_file_or_no_file_records_what_main_recorded(self) -> None:
        got = _run("shapes")
        wrong = [
            f"{s['id']} {s['tool']} {s['argv']}: got {got['hosts'][s['id']]}, "
            f"want {self.want('python', s['id'])}"
            for s in self.doc["shapes"]
            if got["hosts"][s["id"]] != self.want("python", s["id"])
        ]
        self.assertEqual(wrong, [])
        self.assertLess(got["max_spawn_ms"], 3000)
        for shape_id, change in self.doc["van459_changed"].items():
            main = self.doc["expected_main"]
            self.assertFalse(
                change["hosts"] == main["python"][shape_id] and change["hosts"] == main["node"][shape_id], shape_id
            )

    def test_van459_shapes(self) -> None:
        # No-scheme wget and httpie URLs, a cut or skipped file next to an
        # unwatched URL, -K - and -i - on DEVNULL, other spellings of /dev/stdin.
        got = _run("van459")
        wrong = [
            f"{s['id']} {s['tool']} {s['argv']}: got {got['hosts'][s['id']]}, expected {s['hosts']} ({s['why']})"
            for s in self.doc["van459"]
            if got["hosts"][s["id"]] != s.get("hosts_python", s["hosts"])
        ]
        self.assertEqual(wrong, [])
        self.assertLess(got["max_spawn_ms"], 3000)

    def test_special_files_do_not_hang_and_record_a_no_host_call_where_the_rule_says(self) -> None:
        got = _run("special")
        wrong = []
        for s in self.doc["special"]:
            want = s.get("hosts_python", s["hosts"])
            if got["hosts"][s["id"]] != want:
                wrong.append(f"{s['id']} {s['tool']} {s['argv']}: got {got['hosts'][s['id']]}, expected {want} ({s['why']})")
        self.assertEqual(wrong, [])
        self.assertLess(got["max_spawn_ms"], 3000)

    def test_van459_curl_shapes(self) -> None:
        # Abbreviated and unknown options, option values, clusters, config
        # lines, several URLs, globbing.
        got = _run("van459_curl")
        wrong = [
            f"{s['id']} {s['argv']}: got {got['hosts'][s['id']]}, expected {s['hosts']} ({s['why']})"
            for s in self.doc["van459_curl"]
            if got["hosts"][s["id"]] != s["hosts"]
        ]
        self.assertEqual(wrong, [])

    def test_curl_shapes_match_real_curl_except_where_listed(self) -> None:
        # curl_truth: the watched hosts real curl contacts (see the Node test
        # for how it is generated). curl_truth_differs: the shapes that differ
        # on purpose, each one call with no host.
        truth = self.doc["curl_truth"]["hosts"]
        differs = self.doc["curl_truth_differs"]
        got = {**_run("shapes")["hosts"], **_run("van459_curl")["hosts"]}
        wrong = []
        for shape_id, want in truth.items():
            if want is None:
                continue
            mine = got[shape_id]
            same = None not in mine and sorted(mine) == want
            if shape_id in differs:
                if same or mine != [None]:
                    wrong.append(f"{shape_id}: {mine}, curl {want}, listed as differing")
            elif not same:
                wrong.append(f"{shape_id}: got {mine}, curl {want}")
        self.assertEqual(wrong, [])

    @unittest.skipUnless(os.path.exists("/proc/self/environ"), "no /proc here")
    def test_a_regular_file_that_reports_size_zero_is_read_as_main_reads_it(self) -> None:
        # /proc/<pid>/environ of a sleeping child: a regular file, size 0, with content.
        got = _run("procfs")
        main = self.doc["expected_main"]["python_procfs"]
        self.assertEqual(list(main), [s["id"] for s in self.doc["procfs"]])
        for host in main.values():
            self.assertIn("api.openai.com", host)
        self.assertEqual(got["hosts"], main)

    def test_python_agrees_with_node_where_main_does(self) -> None:
        # Node's results are the Node side of expected_main and the `hosts` of
        # each special shape (checked by the Node test). Here: Python equals
        # them everywhere except where main's own Node and Python differ.
        mismatch = set(self.doc["known_main_mismatch"])
        py_main = self.doc["expected_main"]["python"]
        node_main = self.doc["expected_main"]["node"]
        self.assertEqual(
            sorted(i for i in py_main if py_main[i] != node_main[i]),
            sorted(mismatch),
        )
        got = _run("shapes")
        for s in self.doc["shapes"]:
            if s["id"] not in mismatch:
                self.assertEqual(got["hosts"][s["id"]], self.want("node", s["id"]), s["id"])


if __name__ == "__main__":
    unittest.main()
