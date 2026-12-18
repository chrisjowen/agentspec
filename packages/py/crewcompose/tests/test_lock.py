"""Port of test/lock.test.ts."""

from __future__ import annotations

import dataclasses
import json
import re
import subprocess

import pytest

from crewcompose import (
    MemoryRegistry,
    TreeContent,
    create_lock,
    integrity_of,
    parse_lock,
    serialize_lock,
    validate_agent,
)
from crewcompose.content import sha256_hex
from helpers import REMOVE, agent, memory_registry

HASH_RE = re.compile(r"sha256-[0-9a-f]{64}")


def full_agent() -> dict:
    return agent(
        extensions=["persona@1", "ext://crewcompose/mood@2"],
        prompt=REMOVE,
        prompt_ref="file:./prompt.md",
        skills=["skills://skillhub/code-review@1.4", "file:./skills/house"],
    )


@pytest.fixture
def files(temp_dir):
    def make():
        return temp_dir(
            {"prompt.md": "Review carefully.", "skills/house/SKILL.md": "house rules", "skills/house/notes/a.md": "a"}
        )

    return make


def test_records_every_reference_with_exact_version_url_and_integrity(files) -> None:
    d = files()
    result = create_lock(full_agent(), base_dir=d, registry=memory_registry())
    lock, diagnostics = result.lock, result.diagnostics
    assert diagnostics == []
    assert list(lock.references) == [
        "persona@1",
        "ext://crewcompose/mood@2",
        "file:./prompt.md",
        "skills://skillhub/code-review@1.4",
        "file:./skills/house",
    ]
    entry = lock.references["skills://skillhub/code-review@1.4"]
    assert entry.to_json() == {
        "kind": "skills",
        "version": "1.4.2",
        "url": "skills://skillhub/code-review@1.4.2",
        "integrity": entry.integrity,
    }
    assert lock.references["persona@1"].url == "ext://crewcompose/persona@1.0.0"
    assert lock.references["file:./prompt.md"].integrity == f"sha256-{sha256_hex('Review carefully.')}"
    for e in lock.references.values():
        assert HASH_RE.fullmatch(e.integrity)


def test_serialises_byte_for_byte_the_same_every_time(files) -> None:
    d = files()
    first = serialize_lock(create_lock(full_agent(), base_dir=d, registry=memory_registry()).lock)
    second = serialize_lock(create_lock(full_agent(), base_dir=d, registry=memory_registry()).lock)
    assert first == second
    assert first.endswith("}\n")
    assert parse_lock(first).to_json() == json.loads(first)


def test_does_not_depend_on_the_order_references_are_written_in(files) -> None:
    d = files()
    doc = full_agent()
    reordered = {**doc, "skills": list(reversed(doc["skills"])), "extensions": list(reversed(doc["extensions"]))}
    a = serialize_lock(create_lock(doc, base_dir=d, registry=memory_registry()).lock)
    b = serialize_lock(create_lock(reordered, base_dir=d, registry=memory_registry()).lock)
    assert a == b


def test_does_not_depend_on_where_the_config_directory_is(files) -> None:
    a = serialize_lock(create_lock(full_agent(), base_dir=files(), registry=memory_registry()).lock)
    b = serialize_lock(create_lock(full_agent(), base_dir=files(), registry=memory_registry()).lock)
    assert a == b


def test_keeps_locked_versions_when_the_registry_gains_a_newer_one(files) -> None:
    d = files()
    previous = create_lock(full_agent(), base_dir=d, registry=memory_registry()).lock
    newer = memory_registry(
        {
            "skills://skillhub/code-review": {
                "1.3.0": {"SKILL.md": "v1.3"},
                "1.4.2": {"SKILL.md": "v1.4.2"},
                "1.4.9": {"SKILL.md": "v1.4.9"},
            }
        }
    )
    kept = create_lock(full_agent(), base_dir=d, registry=newer, previous=previous)
    assert serialize_lock(kept.lock) == serialize_lock(previous)
    updated = create_lock(full_agent(), base_dir=d, registry=newer, previous=previous, update=True)
    assert updated.lock.references["skills://skillhub/code-review@1.4"].version == "1.4.9"


def test_fails_when_locked_content_changed_under_the_same_version(files) -> None:
    d = files()
    previous = create_lock(full_agent(), base_dir=d, registry=memory_registry()).lock
    tampered = memory_registry({"skills://skillhub/code-review": {"1.4.2": {"SKILL.md": "tampered"}}})
    diagnostics = create_lock(full_agent(), base_dir=d, registry=tampered, previous=previous).diagnostics
    assert [(x.code, x.pointer) for x in diagnostics] == [("integrity-mismatch", "/skills/0")]


def test_re_hashes_local_files_on_re_lock_but_holds_validation_to_the_lock(files) -> None:
    d = files()
    doc = agent(extensions=["file:./ext.yaml"])
    (d / "ext.yaml").write_text("spec: extension/v1\nid: local\nversion: 1.0.0\n")
    lock = create_lock(doc, base_dir=d).lock
    (d / "ext.yaml").write_text("spec: extension/v1\nid: local\nversion: 1.0.1\n")
    relocked = create_lock(doc, base_dir=d, previous=lock)
    assert relocked.diagnostics == []
    assert relocked.lock.references["file:./ext.yaml"].integrity != lock.references["file:./ext.yaml"].integrity
    validation = validate_agent(doc, base_dir=d, lock=lock)
    assert [x.code for x in validation.diagnostics] == ["integrity-mismatch"]


def test_holds_file_prompts_and_skills_to_the_lock_during_validation(files) -> None:
    d = files()
    lock = create_lock(full_agent(), base_dir=d, registry=memory_registry()).lock
    assert validate_agent(full_agent(), base_dir=d, registry=memory_registry(), lock=lock).diagnostics == []
    (d / "skills/house/notes/a.md").write_text("edited")
    result = validate_agent(full_agent(), base_dir=d, registry=memory_registry(), lock=lock)
    assert [(x.code, x.pointer) for x in result.diagnostics] == [("integrity-mismatch", "/skills/1")]


def test_checks_a_sha256_pin_in_the_reference() -> None:
    registry = MemoryRegistry({"prompts://acme/p": {"1.0.0": "Say hello."}})
    good = f"prompts://acme/p@1#sha256-{sha256_hex('Say hello.')}"
    assert create_lock(agent(prompt=REMOVE, prompt_ref=good), registry=registry).diagnostics == []
    bad = f"prompts://acme/p@1#sha256-{'0' * 64}"
    diagnostics = create_lock(agent(prompt=REMOVE, prompt_ref=bad), registry=registry).diagnostics
    assert [x.code for x in diagnostics] == ["integrity-mismatch"]


def test_reports_references_it_cannot_resolve() -> None:
    diagnostics = create_lock(agent(skills=["skills://skillhub/missing@1"]), registry=memory_registry()).diagnostics
    assert [(x.code, x.pointer) for x in diagnostics] == [("reference-unresolved", "/skills/0")]


def test_hashes_a_tree_the_way_sha256sum_lists_it(temp_dir) -> None:
    d = temp_dir({"b.md": "bee", "a/z.md": "zed", "a.md": "ay"})
    listing = subprocess.run(
        [
            "sh",
            "-c",
            'find . -type f | sed "s|^\\./||" | LC_ALL=C sort | while read -r f; do shasum -a 256 "$f" 2>/dev/null || sha256sum "$f"; done',
        ],
        cwd=d,
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    tree = TreeContent({"b.md": b"bee", "a/z.md": b"zed", "a.md": b"ay"})
    assert integrity_of(tree) == f"sha256-{sha256_hex(listing)}"


def test_treats_reference_strings_that_look_like_object_keys_as_plain_data() -> None:
    for name in ("constructor", "items", "keys"):
        manifest = f"spec: extension/v1\nid: {name}\nversion: 1.0.0\n"
        registry = MemoryRegistry({f"ext://crewcompose/{name}": {"1.0.0": manifest}}, default_registry="crewcompose")
        doc = agent(extensions=[name])
        result = create_lock(doc, registry=registry)
        assert result.diagnostics == []
        assert list(result.lock.references) == [name]
        assert validate_agent(doc, registry=registry, lock=result.lock).diagnostics == []
        empty = dataclasses.replace(result.lock, references={})
        assert validate_agent(doc, registry=registry, lock=empty).diagnostics == []


def test_rejects_a_malformed_lock_file() -> None:
    with pytest.raises(ValueError):
        parse_lock('{"lockVersion": 2, "spec": "agent/v1", "references": {}}')
    with pytest.raises(ValueError):
        parse_lock(
            '{"lockVersion": 1, "spec": "agent/v1", "references": {"x": {"kind": "file", "url": "u", "integrity": "md5-x"}}}'
        )
    with pytest.raises(ValueError):
        parse_lock('{"lockVersion": true, "spec": "agent/v1", "references": {}}')


def test_serialises_keys_the_way_javascript_orders_them() -> None:
    lock = parse_lock(
        json.dumps(
            {
                "lockVersion": 1,
                "spec": "agent/v1",
                "references": {
                    "b": {"kind": "ext", "url": "u", "integrity": "sha256-" + "0" * 64},
                    "10": {"kind": "ext", "url": "u", "integrity": "sha256-" + "0" * 64},
                    "2": {"kind": "ext", "url": "u", "integrity": "sha256-" + "0" * 64},
                    "a": {"kind": "ext", "url": "u", "integrity": "sha256-" + "0" * 64},
                },
            }
        )
    )
    assert list(json.loads(serialize_lock(lock))["references"]) == ["2", "10", "a", "b"]
