"""Drop hatchling's forced .gitignore from the sdist and normalize timestamps.

Hatchling always force-includes the nearest VCS ignore file in an sdist.
That file is the repository root `.gitignore`, which this package does not
ship. Tests stay out through `only-include`.

The rewrite also sets every member mtime and the gzip header mtime from
SOURCE_DATE_EPOCH, or 0 when that variable is unset, so two clean builds
of the same tree produce the same sha256.
"""
from __future__ import annotations

import gzip
import io
import os
import tarfile

from hatchling.builders.hooks.plugin.interface import BuildHookInterface


def _epoch() -> int:
    raw = os.environ.get("SOURCE_DATE_EPOCH", "0")
    return int(raw)


class CustomBuildHook(BuildHookInterface):
    PLUGIN_NAME = "custom"

    def finalize(self, version, build_data, artifact_path):  # noqa: ARG002
        if self.target_name != "sdist" or not str(artifact_path).endswith(".tar.gz"):
            return
        epoch = _epoch()
        tmp_path = f"{artifact_path}.tmp"
        buf = io.BytesIO()
        with tarfile.open(artifact_path, "r:gz") as src, tarfile.open(fileobj=buf, mode="w") as dst:
            for member in src.getmembers():
                name = member.name.replace("\\", "/")
                if name.endswith("/.gitignore") or name == ".gitignore":
                    continue
                member.mtime = epoch
                member.uid = 0
                member.gid = 0
                member.uname = ""
                member.gname = ""
                payload = src.extractfile(member) if member.isfile() else None
                dst.addfile(member, payload)
        with open(tmp_path, "wb") as raw:
            with gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=epoch) as gz:
                gz.write(buf.getvalue())
        os.replace(tmp_path, artifact_path)
