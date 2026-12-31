"""Drop hatchling's forced .gitignore from the sdist.

Hatchling always force-includes the nearest VCS ignore file in an sdist.
That file is the repository root `.gitignore`, which this package does not
ship. Tests stay out through `only-include`.
"""
from __future__ import annotations

import os
import tarfile

from hatchling.builders.hooks.plugin.interface import BuildHookInterface


class CustomBuildHook(BuildHookInterface):
    PLUGIN_NAME = "custom"

    def finalize(self, version, build_data, artifact_path):  # noqa: ARG002
        if self.target_name != "sdist" or not str(artifact_path).endswith(".tar.gz"):
            return
        tmp_path = f"{artifact_path}.tmp"
        with tarfile.open(artifact_path, "r:gz") as src, tarfile.open(tmp_path, "w:gz") as dst:
            for member in src.getmembers():
                name = member.name.replace("\\", "/")
                if name.endswith("/.gitignore") or name == ".gitignore":
                    continue
                payload = src.extractfile(member) if member.isfile() else None
                dst.addfile(member, payload)
        os.replace(tmp_path, artifact_path)
