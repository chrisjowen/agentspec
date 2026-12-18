"""The kest@1 block, the handler catalogue entry and the copies of their schemas."""

import pytest
from ruamel.yaml import YAML

from crewcompose_kest import WITH_SCHEMA, KestSettings, KestSettingsError, TaintRule, block_schema, load_settings
from kest_helpers import EXAMPLE, ROOT


def test_the_bundled_block_schema_is_the_extensions() -> None:
    manifest = YAML(typ="safe").load((ROOT / "registry/ext/crewcompose/kest/1.0.0/extension.yaml").read_text())
    assert manifest["id"] == "kest"
    assert block_schema() == manifest["blocks"]["kest"]["schema"]


def test_the_sample_catalogue_carries_the_handlers_schema() -> None:
    catalogue = YAML(typ="safe").load((ROOT / "examples/handlers.yaml").read_text())
    assert catalogue["handlers"]["kest"]["kinds"] == ["hook", "guard", "gate"]
    assert catalogue["handlers"]["kest"]["schema"] == WITH_SCHEMA


def test_the_example_block_parses() -> None:
    settings = load_settings(EXAMPLE / "agents" / "lead.yaml")
    assert settings == KestSettings(
        source="static",
        principal="spiffe://example.org/crews/kest-crew",
        user="ops-oncall",
        signing_key="KEST_SIGNING_KEY",
        initial_trust=100,
        otel=True,
        taints=(
            TaintRule({"tool": ("fetch_page",)}, add=("internet",), origin="internet"),
            TaintRule({"from": ("operator",)}, add=("shell_output",)),
        ),
    )


def test_an_empty_block_has_defaults() -> None:
    assert KestSettings.from_block(None) == KestSettings()


@pytest.mark.parametrize(
    ("block", "message"),
    [
        ({"signing_key": "-----BEGIN PRIVATE KEY-----"}, "/signing_key"),
        ({"trust": {"initial": 101}}, "/trust/initial"),
        ({"taints": [{"match": {"color": "red"}}]}, "/taints/0/match"),
        ({"identity": {"source": "spiffe"}}, "/identity/source"),
        ({"surprise": True}, "Additional properties"),
    ],
)
def test_an_invalid_block_is_refused(block: dict, message: str) -> None:
    with pytest.raises(KestSettingsError, match=message):
        KestSettings.from_block(block)
