"""Port of test/extensions.test.ts."""

from __future__ import annotations

from crewcompose import ExtensionInfo, MemoryRegistry, validate_agent
from helpers import PERSONA_MANIFEST, agent, at, codes, memory_registry

registry = memory_registry()


def test_rejects_an_extension_block_when_no_extension_is_declared() -> None:
    result = validate_agent(agent(persona={"name": "Aunty Chan"}), registry=registry)
    assert at(result, "unknown-key") == ["/persona"]


def test_accepts_the_block_once_its_extension_is_declared() -> None:
    result = validate_agent(
        agent(extensions=["persona@1"], persona={"name": "Aunty Chan", "tone": "warm"}), registry=registry
    )
    assert result.diagnostics == []
    assert result.extensions == [
        ExtensionInfo(ref="persona@1", id="persona", version="1.0.0", blocks=["persona"], events=[])
    ]


def test_validates_the_block_against_the_extension_schema() -> None:
    result = validate_agent(
        agent(extensions=["ext://crewcompose/persona@1"], persona={"tone": "warm", "emoji": True}), registry=registry
    )
    assert codes(result) == ["extension-block", "extension-block"]
    assert sorted(at(result, "extension-block")) == ["/persona", "/persona/emoji"]


def test_allows_a_declared_extension_whose_block_is_absent() -> None:
    result = validate_agent(agent(extensions=["persona@1"]), registry=registry)
    assert result.diagnostics == []


def test_keeps_keys_of_one_extension_unknown_to_another() -> None:
    result = validate_agent(agent(extensions=["mood@2"], mood="calm", persona={"name": "A"}), registry=registry)
    assert at(result, "unknown-key") == ["/persona"]


def test_adds_extension_events_to_hooks_and_guards() -> None:
    doc = agent(hooks={"on_mood_change": [{"handler": "log"}]})
    assert at(validate_agent(doc, registry=registry), "unknown-event") == ["/hooks/on_mood_change"]
    declared = validate_agent({**doc, "extensions": ["mood@2"]}, registry=registry)
    assert declared.diagnostics == []


def test_rejects_an_extension_that_claims_a_core_key() -> None:
    reg = MemoryRegistry(
        {
            "ext://acme/bad": {
                "1.0.0": "spec: extension/v1\nid: bad\nversion: 1.0.0\nblocks:\n  tools:\n    schema: {}\n"
            }
        }
    )
    result = validate_agent(agent(extensions=["ext://acme/bad@1"]), registry=reg)
    assert codes(result) == ["extension-conflict"]


def test_rejects_two_extensions_that_claim_the_same_key() -> None:
    reg = memory_registry({"ext://acme/persona2": {"1.0.0": PERSONA_MANIFEST.replace("id: persona", "id: persona2")}})
    result = validate_agent(agent(extensions=["persona@1", "ext://acme/persona2@1"]), registry=reg)
    assert codes(result) == ["extension-conflict"]


def test_rejects_the_same_extension_declared_twice() -> None:
    result = validate_agent(agent(extensions=["persona@1", "ext://crewcompose/persona"]), registry=registry)
    assert codes(result) == ["extension-conflict"]


def test_rejects_a_manifest_whose_id_does_not_match_the_reference() -> None:
    reg = MemoryRegistry({"ext://acme/emoji": {"1.0.0": PERSONA_MANIFEST}})
    result = validate_agent(agent(extensions=["ext://acme/emoji@1"]), registry=reg)
    assert codes(result) == ["extension-invalid"]


def test_rejects_a_manifest_whose_version_does_not_match_the_registry() -> None:
    reg = MemoryRegistry({"ext://acme/persona": {"1.2.0": PERSONA_MANIFEST}})
    result = validate_agent(agent(extensions=["ext://acme/persona@1"]), registry=reg)
    assert codes(result) == ["extension-invalid"]


def test_rejects_an_invalid_manifest() -> None:
    reg = MemoryRegistry(
        {
            "ext://acme/x": {
                "1.0.0": "spec: extension/v1\nid: x\nversion: 1.0.0\nblocks:\n  x: { description: no schema }\n"
            }
        }
    )
    result = validate_agent(agent(extensions=["ext://acme/x"]), registry=reg)
    assert codes(result) == ["extension-invalid"]


def test_rejects_a_block_schema_that_does_not_compile() -> None:
    manifest = "spec: extension/v1\nid: x\nversion: 1.0.0\nblocks:\n  x:\n    schema: { $ref: '#/$defs/missing' }\n"
    reg = MemoryRegistry({"ext://acme/x": {"1.0.0": manifest}})
    result = validate_agent(agent(extensions=["ext://acme/x"]), registry=reg)
    assert codes(result) == ["extension-invalid"]


def test_fails_never_skips_when_an_extension_cannot_be_resolved() -> None:
    assert codes(validate_agent(agent(extensions=["persona@1"]))) == ["extension-unresolved"]
    no_default = MemoryRegistry({})
    assert codes(validate_agent(agent(extensions=["persona@1"]), registry=no_default)) == ["extension-unresolved"]
    assert codes(validate_agent(agent(extensions=["ext://crewcompose/persona@9"]), registry=registry)) == [
        "extension-unresolved"
    ]


def test_loads_a_local_extension_by_file_reference(temp_dir) -> None:
    d = temp_dir({"ext/persona/extension.yaml": PERSONA_MANIFEST, "persona.yaml": PERSONA_MANIFEST})
    for ref in ("file:./ext/persona", "file:persona.yaml"):
        result = validate_agent(agent(extensions=[ref], persona={"name": "A"}), base_dir=d)
        assert result.diagnostics == [], ref
