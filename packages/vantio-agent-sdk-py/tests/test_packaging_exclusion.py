"""The wheel and sdist as built carry no internal or customer docs (VAN-731).

Ported from vantio-open-core's `public-packages-exclude-internal-docs` and
`public-artifacts-exclude-pe-customer-docs` checks. open-core listed the files
the build could take; this builds the wheel and sdist in a temp directory and
reads their member names. The deny list is the repository's
scripts/docs-source/packaging-exclusion.json, which the npm side uses too.
Nothing is uploaded.
"""
from __future__ import annotations

import importlib.util
import json
import subprocess
import sys
import tarfile
import tempfile
import unittest
import zipfile
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
SPEC = ROOT.parents[1] / "scripts" / "docs-source" / "packaging-exclusion.json"


def _spec() -> dict:
    if not SPEC.is_file():
        raise AssertionError(f"{SPEC} is missing; run these tests from the repository checkout")
    return json.loads(SPEC.read_text(encoding="utf-8"))


def _python_entry(spec: dict) -> dict:
    entries = [p for p in spec["public_packages"] if p["kind"] == "python"]
    if len(entries) != 1:
        raise AssertionError("packaging-exclusion.json must list exactly one python package")
    return entries[0]


def denial_hits(names: list[str], denies: list[str]) -> list[str]:
    hits = []
    for name in names:
        if ".." in name.split("/") or name.startswith("/"):
            hits.append(f"{name} escapes the package")
        for deny in denies:
            if deny in name:
                hits.append(f"{name} matches {deny}")
    return hits


def wheel_top_level(names: list[str]) -> set[str]:
    return {name.split("/", 1)[0] for name in names if not name.split("/", 1)[0].endswith(".dist-info")}


def sdist_members(path: Path) -> list[str]:
    with tarfile.open(path, "r:gz") as archive:
        out = []
        for member in archive.getmembers():
            name = member.name.split("/", 1)[1] if "/" in member.name else ""
            if name:
                out.append(name)
        return out


class DenialHitsTests(unittest.TestCase):
    """The matcher itself, without a build."""

    def test_a_denied_path_is_reported(self) -> None:
        spec = _spec()
        denies = spec["path_denies"] + spec["customer_denies"]
        names = ["vantio/sdk.py", "docs/internal/notes.md", "PRIVATE-MANUAL.md", "../escape.py"]
        hits = denial_hits(names, denies)
        self.assertIn("docs/internal/notes.md matches docs/internal/", hits)
        self.assertIn("PRIVATE-MANUAL.md matches PRIVATE-MANUAL", hits)
        self.assertIn("../escape.py escapes the package", hits)
        self.assertFalse([h for h in hits if h.startswith("vantio/sdk.py")])

    def test_an_extra_top_level_package_in_the_wheel_is_seen(self) -> None:
        names = ["vantio/__init__.py", "tests/test_x.py", "vantio_agent_sdk-3.1.3.dist-info/METADATA"]
        self.assertEqual(wheel_top_level(names), {"vantio", "tests"})


class BuiltArtifactsTests(unittest.TestCase):
    def test_wheel_and_sdist_exclude_internal_and_customer_docs(self) -> None:
        if importlib.util.find_spec("build") is None:
            self.skipTest("build is not installed; CI installs it in the test-python job")
        spec = _spec()
        entry = _python_entry(spec)
        self.assertEqual(Path(entry["path"]).name, ROOT.name)
        denies = spec["path_denies"] + spec["customer_denies"]
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            subprocess.run(
                [sys.executable, "-m", "build", "--outdir", str(out), str(ROOT)],
                check=True,
                capture_output=True,
                text=True,
            )
            wheels = list(out.glob("*.whl"))
            sdists = list(out.glob("*.tar.gz"))
            self.assertEqual(len(wheels), 1)
            self.assertEqual(len(sdists), 1)
            with zipfile.ZipFile(wheels[0]) as archive:
                wheel_names = archive.namelist()
            sdist_names = sdist_members(sdists[0])
        self.assertTrue(wheel_names)
        self.assertTrue(sdist_names)
        self.assertEqual(wheel_top_level(wheel_names), set(entry["wheel_packages"]))
        self.assertEqual(denial_hits(wheel_names, denies), [])
        self.assertEqual(denial_hits(sdist_names, denies), [])


if __name__ == "__main__":
    unittest.main()
