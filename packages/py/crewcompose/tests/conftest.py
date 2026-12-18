from __future__ import annotations

import sys
from collections.abc import Callable
from pathlib import Path

import pytest

# Test modules import their sibling `helpers`; with --import-mode=importlib that needs the directory on the path.
sys.path.insert(0, str(Path(__file__).parent))

from helpers import write_files


@pytest.fixture
def temp_dir(tmp_path_factory: pytest.TempPathFactory) -> Callable[..., Path]:
    """A factory for temporary directories populated with the given files (path -> text)."""

    def make(files: dict[str, str] | None = None) -> Path:
        return write_files(tmp_path_factory.mktemp("crewcompose-test-"), files or {})

    return make
