"""Local wheel and sdist carry the same runtime sources.

This is a verification build in a temp directory. It does not seal a release
candidate and it does not upload anywhere.
"""
from __future__ import annotations

import hashlib
import importlib.util
import os
import re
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


# VAN-261: what the sdist may carry, relative to its top folder. hatchling adds
# PKG-INFO and pyproject.toml; hatch_build.py is the sdist hook itself.
SDIST_TOP_FILES = {"PKG-INFO", "pyproject.toml", "README.md", "LICENSE", "CHANGELOG.md", "hatch_build.py"}


def _sdist_extras(names: list[str]) -> list[str]:
    """sdist members outside vantio/ and SDIST_TOP_FILES, such as tests/ or .gitignore."""
    extras = []
    for name in names:
        rel = name.split("/", 1)[1] if "/" in name else ""
        if not rel or rel.endswith("/"):
            continue
        if rel.startswith("vantio/") or rel in SDIST_TOP_FILES:
            continue
        extras.append(rel)
    return sorted(extras)


def _package_version() -> str:
    """vantio.__version__, read from the source without importing the package."""
    text = (ROOT / "vantio" / "__init__.py").read_text(encoding="utf-8")
    found = re.search(r'^__version__\s*=\s*"([^"]+)"\s*$', text, re.M)
    if found is None:
        raise AssertionError("vantio/__init__.py declares no __version__")
    return found.group(1)


def _when_build_missing(env: "os._Environ[str] | dict[str, str]", have_build: bool) -> str:
    """run with build; without it, fail under CI (VAN-261), else skip."""
    if have_build:
        return "run"
    if env.get("CI", "").strip().lower() in {"1", "true", "yes"}:
        return "fail"
    return "skip"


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
        action = _when_build_missing(os.environ, importlib.util.find_spec("build") is not None)
        if action == "fail":
            self.fail("build is not installed and CI is set: CI must install build so this check runs")
        if action == "skip":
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
            with tarfile.open(sdist, "r:gz") as archive:
                names = [m.name for m in archive.getmembers() if m.isfile()]
            self.assertEqual(_sdist_extras(names), [], "sdist carries files outside the package")
            self.assertEqual(_package_version(), version)

    def test_py_typed_marker_is_in_the_source_tree(self) -> None:
        self.assertTrue((ROOT / "vantio" / "py.typed").is_file())


class SdistMemberRuleTests(unittest.TestCase):
    """The member rule itself, without a build (VAN-261)."""

    def test_package_files_pass(self) -> None:
        names = [
            "vantio_agent_sdk-9.9.9/PKG-INFO",
            "vantio_agent_sdk-9.9.9/pyproject.toml",
            "vantio_agent_sdk-9.9.9/README.md",
            "vantio_agent_sdk-9.9.9/LICENSE",
            "vantio_agent_sdk-9.9.9/CHANGELOG.md",
            "vantio_agent_sdk-9.9.9/hatch_build.py",
            "vantio_agent_sdk-9.9.9/vantio/__init__.py",
            "vantio_agent_sdk-9.9.9/vantio/py.typed",
            "vantio_agent_sdk-9.9.9/vantio/schemas/run-record.v3.json",
        ]
        self.assertEqual(_sdist_extras(names), [])

    def test_negative_tests_and_gitignore_are_flagged(self) -> None:
        names = [
            "vantio_agent_sdk-9.9.9/vantio/sdk.py",
            "vantio_agent_sdk-9.9.9/.gitignore",
            "vantio_agent_sdk-9.9.9/tests/__init__.py",
            "vantio_agent_sdk-9.9.9/tests/mock_server.py",
        ]
        self.assertEqual(_sdist_extras(names), [".gitignore", "tests/__init__.py", "tests/mock_server.py"])

    def test_negative_lookalike_paths_are_flagged(self) -> None:
        names = ["vantio_agent_sdk-9.9.9/vantio_extra/x.py", "vantio_agent_sdk-9.9.9/docs/README.md"]
        self.assertEqual(_sdist_extras(names), ["docs/README.md", "vantio_extra/x.py"])

    def test_pyproject_keeps_tests_and_gitignore_out_of_the_sdist(self) -> None:
        text = (ROOT / "pyproject.toml").read_text(encoding="utf-8")
        self.assertIn("[tool.hatch.build.targets.sdist]", text)
        self.assertIn("[tool.hatch.build.targets.sdist.hooks.custom]", text)
        self.assertNotIn("[tool.hatch.build.hooks.custom]", text)
        self.assertTrue((ROOT / "hatch_build.py").is_file())

    def test_package_version_matches_pyproject(self) -> None:
        self.assertEqual(_package_version(), _project_version())


class BuildMissingUnderCiTests(unittest.TestCase):
    """The build test must not skip quietly in CI (VAN-261)."""

    def test_ci_true_without_build_fails(self) -> None:
        self.assertEqual(_when_build_missing({"CI": "true"}, False), "fail")
        self.assertEqual(_when_build_missing({"CI": "1"}, False), "fail")

    def test_negative_local_without_build_skips(self) -> None:
        self.assertEqual(_when_build_missing({}, False), "skip")
        self.assertEqual(_when_build_missing({"CI": "false"}, False), "skip")
        self.assertEqual(_when_build_missing({"CI": ""}, False), "skip")

    def test_with_build_runs_everywhere(self) -> None:
        self.assertEqual(_when_build_missing({"CI": "true"}, True), "run")
        self.assertEqual(_when_build_missing({}, True), "run")

    def test_ci_true_without_build_fails_the_real_test(self) -> None:
        import unittest.mock as mock

        real = importlib.util.find_spec
        with mock.patch.dict(os.environ, {"CI": "true"}), mock.patch.object(
            importlib.util, "find_spec", side_effect=lambda n, *a: None if n == "build" else real(n, *a)
        ):
            result = unittest.TestResult()
            WheelSdistEquivalenceTests("test_wheel_and_sdist_runtime_sources_match").run(result)
        self.assertEqual(result.skipped, [])
        self.assertEqual(len(result.failures), 1)
        self.assertIn("CI must install build", result.failures[0][1])
