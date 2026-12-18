"""The packaged JSON Schemas are byte-identical copies of the canonical ones at the repository root."""

from __future__ import annotations

from importlib.resources import files

import pytest

from helpers import PKG, ROOT

NAMES = sorted(p.name for p in (ROOT / "schema").glob("*.json"))


def test_every_canonical_schema_is_packaged() -> None:
    assert NAMES == [
        "agent.schema.json",
        "crew-v2.schema.json",
        "crew.schema.json",
        "eval-report.schema.json",
        "evals.schema.json",
        "extension.schema.json",
        "handlers.schema.json",
        "knowledge.schema.json",
        "pattern.schema.json",
        "ui-library.schema.json",
    ]
    assert sorted(p.name for p in (PKG / "src/crewcompose/schema").glob("*.json")) == NAMES


@pytest.mark.parametrize("name", NAMES)
def test_packaged_schema_is_byte_identical(name: str) -> None:
    canonical = (ROOT / "schema" / name).read_bytes()
    assert (PKG / "src/crewcompose/schema" / name).read_bytes() == canonical
    assert files("crewcompose").joinpath("schema", name).read_bytes() == canonical
