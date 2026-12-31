"""sdist build hook: leave out the .gitignore hatchling adds by itself (VAN-261).

hatchling copies the nearest .gitignore into every sdist, after the include
list. In this monorepo that is the repository's own .gitignore, which is not
part of the package. Only the sdist target loads this hook.
"""

from __future__ import annotations

import os
from typing import Any

from hatchling.builders.hooks.plugin.interface import BuildHookInterface


class CustomBuildHook(BuildHookInterface):
    def initialize(self, version: str, build_data: dict[str, Any]) -> None:
        if self.target_name != "sdist":
            return
        force = build_data.get("force_include")
        if not isinstance(force, dict):
            return
        for source, target in list(force.items()):
            if os.path.basename(str(target)) == ".gitignore":
                del force[source]
