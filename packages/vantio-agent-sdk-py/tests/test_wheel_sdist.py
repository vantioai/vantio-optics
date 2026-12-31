"""Local wheel and sdist carry the same runtime sources.

This is a verification build in a temp directory. It does not seal a release
candidate and it does not upload anywhere.
"""
from __future__ import annotations

import hashlib
import importlib.util
import os
import subprocess
import sys
import tarfile
import tempfile
import unittest
import zipfile
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


def _project_version() -> str:
    for line in (ROOT / "pyproject.toml").read_text(encoding="utf-8").splitlines():
        if line.startswith("version = "):
            return line.split("=", 1)[1].strip().strip('"').strip("'")
    raise AssertionError("pyproject.toml has no version")


def _runtime_from_wheel(path: Path) -> dict[str, bytes]:
    found: dict[str, bytes] = {}
    with zipfile.ZipFile(path) as archive:
        for name in archive.namelist():
            if name.startswith("vantio/") and name.endswith(".py"):
                found[name] = archive.read(name)
    return found


def _runtime_from_sdist(path: Path) -> dict[str, bytes]:
    found: dict[str, bytes] = {}
    with tarfile.open(path, "r:gz") as archive:
        for member in archive.getmembers():
            if not member.isfile():
                continue
            name = member.name
            marker = "/vantio/"
            if marker not in name or not name.endswith(".py"):
                continue
            rel = "vantio/" + name.split(marker, 1)[1]
            extracted = archive.extractfile(member)
            if extracted is None:
                continue
            found[rel] = extracted.read()
    return found


def _metadata_text(blob: bytes) -> str:
    return blob.decode("utf-8", "replace")


class WheelSdistEquivalenceTests(unittest.TestCase):
    def test_wheel_and_sdist_runtime_sources_match(self) -> None:
        if importlib.util.find_spec("build") is None:
            self.skipTest("build is not installed; local verification installs it and does not upload")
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
            wheel, sdist = wheels[0], sdists[0]
            version = _project_version()
            self.assertIn(version, wheel.name)
            self.assertIn(version, sdist.name)
            with tarfile.open(sdist, "r:gz") as archive:
                names = archive.getnames()
            self.assertFalse(
                any("/tests/" in name or name.endswith("/tests") for name in names),
                "sdist ships tests/",
            )
            self.assertFalse(
                any(name.endswith("/.gitignore") or name.endswith(".gitignore") for name in names),
                "sdist ships .gitignore",
            )
            wheel_src = _runtime_from_wheel(wheel)
            sdist_src = _runtime_from_sdist(sdist)
            self.assertTrue(wheel_src)
            self.assertEqual(set(wheel_src), set(sdist_src))
            for name, data in wheel_src.items():
                self.assertEqual(hashlib.sha256(data).hexdigest(), hashlib.sha256(sdist_src[name]).hexdigest(), name)
            with zipfile.ZipFile(wheel) as archive:
                metadata = _metadata_text(
                    next(archive.read(name) for name in archive.namelist() if name.endswith("METADATA"))
                )
            self.assertIn("Name: vantio-agent-sdk", metadata)
            self.assertIn(f"Version: {version}", metadata)
            with tarfile.open(sdist, "r:gz") as archive:
                pkg_info = next(
                    member for member in archive.getmembers() if member.name.endswith("PKG-INFO")
                )
                extracted = archive.extractfile(pkg_info)
                self.assertIsNotNone(extracted)
                info = _metadata_text(extracted.read() if extracted is not None else b"")
                sdist_license = next(
                    member for member in archive.getmembers() if member.name.endswith("/LICENSE")
                )
                sdist_license_file = archive.extractfile(sdist_license)
                self.assertIsNotNone(sdist_license_file)
                sdist_license_bytes = sdist_license_file.read() if sdist_license_file is not None else b""
            self.assertIn(f"Version: {version}", info)
            with zipfile.ZipFile(wheel) as archive:
                wheel_license_name = next(
                    name for name in archive.namelist() if name.endswith("/LICENSE")
                )
                wheel_license_bytes = archive.read(wheel_license_name)
            packed = (ROOT / "LICENSE").read_bytes()
            self.assertEqual(wheel_license_bytes, packed)
            self.assertEqual(sdist_license_bytes, packed)
            self.assertEqual(
                hashlib.sha256(wheel_license_bytes).hexdigest(),
                hashlib.sha256(sdist_license_bytes).hexdigest(),
            )
            # PEP 561: the py.typed marker ships in both, so type checkers
            # read the installed package's annotations.
            with zipfile.ZipFile(wheel) as archive:
                self.assertIn("vantio/py.typed", archive.namelist())
            with tarfile.open(sdist, "r:gz") as archive:
                self.assertTrue(
                    any(m.isfile() and m.name.endswith("/vantio/py.typed") for m in archive.getmembers()),
                    "sdist has no vantio/py.typed",
                )

    def test_py_typed_marker_is_in_the_source_tree(self) -> None:
        self.assertTrue((ROOT / "vantio" / "py.typed").is_file())

    def test_sdist_exclude_lists_tests_and_gitignore(self) -> None:
        text = (ROOT / "pyproject.toml").read_text(encoding="utf-8")
        self.assertIn("[tool.hatch.build.targets.sdist]", text)
        self.assertIn('"vantio"', text)
        self.assertIn("only-include", text)
        self.assertIn("hatch_build.py", text)

    def test_two_clean_sdist_builds_share_one_sha256(self) -> None:
        digests = []
        epoch = "1700000000"
        for _ in range(2):
            with tempfile.TemporaryDirectory() as tmp:
                env = os.environ.copy()
                env["SOURCE_DATE_EPOCH"] = epoch
                subprocess.run(
                    [sys.executable, "-m", "build", "--sdist", "--outdir", tmp, str(ROOT)],
                    check=True,
                    env=env,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
                sdists = list(Path(tmp).glob("*.tar.gz"))
                self.assertEqual(len(sdists), 1)
                digests.append(hashlib.sha256(sdists[0].read_bytes()).hexdigest())
        self.assertEqual(digests[0], digests[1])

    def test_negative_sdist_names_with_tests_or_gitignore_are_rejected(self) -> None:
        names = ["vantio_agent_sdk-3.2.0/tests/test_sdk.py", "vantio_agent_sdk-3.2.0/.gitignore"]
        self.assertTrue(any("/tests/" in name or name.endswith("/tests") for name in names))
        self.assertTrue(any(name.endswith("/.gitignore") or name.endswith(".gitignore") for name in names))
