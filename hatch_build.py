"""Package docs/errors.md with its links to other pages pointing at the docs of this release."""

import re
import tempfile
from pathlib import Path

from hatchling.builders.hooks.plugin.interface import BuildHookInterface


class CustomBuildHook(BuildHookInterface):
    def initialize(self, version: str, build_data: dict) -> None:
        """Write the packaged errors.md with absolute links and include it in the wheel.

        @param version (str): the build version kind, standard or editable.
        @param build_data (dict): the build data the hook extends.
        """
        release = self.metadata.version
        ref = "main" if "dev" in release else f"v{release}"
        text = (Path(self.root) / "docs" / "errors.md").read_text(encoding="utf-8")
        text = re.sub(r"\]\(([\w-]+\.md)", rf"](https://github.com/hydra-db/selfgraph/blob/{ref}/docs/\1", text)
        self._folder = tempfile.TemporaryDirectory()
        out = Path(self._folder.name) / "errors.md"
        out.write_text(text, encoding="utf-8")
        build_data["force_include"][str(out)] = "selfgraph/errors.md"

    def finalize(self, version: str, build_data: dict, artifact_path: str) -> None:
        """Remove the folder that held the packaged errors.md once the wheel has it.

        @param version (str): the build version kind, standard or editable.
        @param build_data (dict): the build data the hook extended.
        @param artifact_path (str): the built wheel.
        """
        self._folder.cleanup()
