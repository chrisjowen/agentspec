"""Writing resolved skills to disk for harnesses that load skills from directories."""

from __future__ import annotations

import os
import re
from pathlib import Path

from .types import SkillSpec


def materialize_skills(skills: list[SkillSpec], root: str | os.PathLike[str]) -> dict[str, Path]:
    """Write skills to `<root>/<skill name>/...`. Returns each skill's directory by name."""
    dirs: dict[str, Path] = {}
    for skill in skills:
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", skill.name):
            raise ValueError(f'skill name "{skill.name}" cannot be used as a directory name')
        if skill.name in dirs:
            raise ValueError(f'two skills are named "{skill.name}"')
        directory = Path(root, skill.name)
        for path, data in skill.files.items():
            target = directory / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
        dirs[skill.name] = directory
    return dirs
