import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))

from crewcompose_kest import Kest
from kest_helpers import make_kest, write_policies


@pytest.fixture
def policies(tmp_path: Path) -> Path:
    """A policy root holding a Rego and a Cedar policy."""
    return write_policies(tmp_path)


@pytest.fixture
def kest(policies: Path) -> Kest:
    return make_kest(policies)
