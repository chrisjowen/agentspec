"""Port of test/reference.test.ts."""

from __future__ import annotations

import os
from typing import Any

import pytest

from crewcompose import (
    FileReference,
    FileResolver,
    ParseReferenceOptions,
    ReferenceParseError,
    ResolveError,
    parse_reference,
    satisfies,
    select_version,
    validate_agent,
)
from helpers import REMOVE, agent, at, codes

HASH = "a" * 64

VALID: list[tuple[str, ParseReferenceOptions, dict[str, Any]]] = [
    (
        "skills://skillhub/xyz",
        ParseReferenceOptions(kind="skills"),
        {"kind": "skills", "registry": "skillhub", "name": "xyz", "version": None, "integrity": None},
    ),
    (
        "skills://skillhub/code-review@1.4",
        ParseReferenceOptions(kind="skills"),
        {"registry": "skillhub", "name": "code-review", "version": "1.4"},
    ),
    (
        f"prompts://acme/reviewer@2.0.1#sha256-{HASH}",
        ParseReferenceOptions(kind="prompts"),
        {"version": "2.0.1", "integrity": f"sha256-{HASH}"},
    ),
    (
        "ext://acme.io/emoji@2",
        ParseReferenceOptions(kind="ext"),
        {"registry": "acme.io", "name": "emoji", "version": "2"},
    ),
    (
        "persona@1",
        ParseReferenceOptions(kind="ext", allow_bare=True),
        {"kind": "ext", "registry": None, "name": "persona", "version": "1"},
    ),
    ("toolsets://acme/git-readonly@1.0.0-rc.1", ParseReferenceOptions(kind="toolsets"), {"version": "1.0.0-rc.1"}),
    ("mcp://registry/postgres@3", ParseReferenceOptions(kind="mcp"), {"kind": "mcp", "name": "postgres"}),
    ("guardsets://acme/safe-shell", ParseReferenceOptions(kind="guardsets"), {"kind": "guardsets"}),
]


@pytest.mark.parametrize(("raw", "options", "expected"), VALID, ids=[v[0] for v in VALID])
def test_accepts(raw: str, options: ParseReferenceOptions, expected: dict[str, Any]) -> None:
    ref = parse_reference(raw, options)
    assert ref.raw == raw
    for key, value in expected.items():
        assert getattr(ref, key) == value, key


def test_accepts_keyword_options() -> None:
    ref = parse_reference("persona@1", kind="ext", allow_bare=True)
    assert ref.raw == "persona@1"


def test_normalises_file_paths() -> None:
    ref = parse_reference("file:./prompts/../prompts/a.md")
    assert ref == FileReference(raw="file:./prompts/../prompts/a.md", path="prompts/a.md")


INVALID: list[tuple[str, ParseReferenceOptions, str]] = [
    ("skills:/skillhub/xyz", ParseReferenceOptions(kind="skills"), "invalid-reference"),
    ("skills://skillhub", ParseReferenceOptions(kind="skills"), "invalid-reference"),
    ("skills://SkillHub/xyz", ParseReferenceOptions(kind="skills"), "invalid-reference"),
    ("skills://skillhub/xyz@latest", ParseReferenceOptions(kind="skills"), "invalid-reference"),
    ("skills://skillhub/xyz@1.2.3.4", ParseReferenceOptions(kind="skills"), "invalid-reference"),
    ("skills://skillhub/xyz#sha256-abc", ParseReferenceOptions(kind="skills"), "invalid-reference"),
    ("skills://skillhub/a/b", ParseReferenceOptions(kind="skills"), "invalid-reference"),
    ("skills://skillhub/xyz\n", ParseReferenceOptions(kind="skills"), "invalid-reference"),
    ("agents://acme/helper", ParseReferenceOptions(), "invalid-reference"),
    ("prompts://acme/reviewer", ParseReferenceOptions(kind="skills"), "reference-kind"),
    ("persona@1", ParseReferenceOptions(kind="skills"), "invalid-reference"),
    ("skills://skillhub/xyz", ParseReferenceOptions(file_only=True), "reference-kind"),
    ("file:", ParseReferenceOptions(), "invalid-reference"),
    ("file:.", ParseReferenceOptions(), "invalid-reference"),
    ("file:a b.md", ParseReferenceOptions(), "invalid-reference"),
    ("file:a\u00a0b.md", ParseReferenceOptions(), "invalid-reference"),
    ("file:a\\b.md", ParseReferenceOptions(), "invalid-reference"),
    ("file:../secret.md", ParseReferenceOptions(), "file-escape"),
    ("file:a/../../secret.md", ParseReferenceOptions(), "file-escape"),
    ("file:/etc/passwd", ParseReferenceOptions(), "file-escape"),
    ("file:~/notes.md", ParseReferenceOptions(), "file-escape"),
    ("file:C:/notes.md", ParseReferenceOptions(), "file-escape"),
]


@pytest.mark.parametrize(("raw", "options", "code"), INVALID, ids=[f"{v[0]!r} {v[2]}" for v in INVALID])
def test_rejects(raw: str, options: ParseReferenceOptions, code: str) -> None:
    with pytest.raises(ReferenceParseError) as caught:
        parse_reference(raw, options)
    assert caught.value.code == code


class TestVersionConstraints:
    versions = ["1.3.0", "1.4.0", "1.4.2", "2.0.0", "2.1.0-beta.1"]

    def test_picks_the_highest_release_matching_a_prefix(self) -> None:
        assert select_version(self.versions, None) == "2.0.0"
        assert select_version(self.versions, "1") == "1.4.2"
        assert select_version(self.versions, "1.4") == "1.4.2"
        assert select_version(self.versions, "1.3.0") == "1.3.0"
        assert select_version(self.versions, "3") is None

    def test_matches_a_pre_release_only_exactly(self) -> None:
        assert satisfies("2.1.0-beta.1", "2") is False
        assert select_version(self.versions, "2.1.0-beta.1") == "2.1.0-beta.1"

    def test_orders_numerically_not_lexically(self) -> None:
        assert select_version(["1.9.0", "1.10.0"], "1") == "1.10.0"


class TestFileContainment:
    def test_rejects_a_path_that_escapes_the_config_directory(self, temp_dir) -> None:
        result = validate_agent(agent(prompt=REMOVE, prompt_ref="file:../outside.md"), base_dir=temp_dir())
        assert at(result, "file-escape") == ["/prompt_ref"]

    def test_rejects_a_symlink_that_leads_outside_the_config_directory(self, temp_dir) -> None:
        outside = temp_dir({"secret.md": "outside"})
        d = temp_dir()
        os.symlink(outside / "secret.md", d / "prompt.md")
        result = validate_agent(agent(prompt=REMOVE, prompt_ref="file:prompt.md"), base_dir=d)
        assert codes(result) == ["file-escape"]

    def test_rejects_a_symlink_inside_a_referenced_directory_that_leads_outside(self, temp_dir) -> None:
        outside = temp_dir({"x.md": "outside"})
        d = temp_dir({"skills/s/SKILL.md": "ok"})
        os.symlink(outside / "x.md", d / "skills/s/leak.md")
        with pytest.raises(ResolveError) as caught:
            FileResolver(d).resolve(FileReference(raw="file:skills/s", path="skills/s"))
        assert caught.value.code == "file-escape"

    def test_follows_a_symlink_that_stays_inside(self, temp_dir) -> None:
        d = temp_dir({"real/prompt.md": "hi"})
        os.symlink(d / "real/prompt.md", d / "prompt.md")
        result = validate_agent(agent(prompt=REMOVE, prompt_ref="file:prompt.md"), base_dir=d)
        assert result.diagnostics == []

    def test_reports_a_missing_file(self, temp_dir) -> None:
        result = validate_agent(agent(skills=["file:./skills/missing"]), base_dir=temp_dir())
        assert at(result, "file-not-found") == ["/skills/0"]

    def test_accepts_files_and_directories_inside(self, temp_dir) -> None:
        d = temp_dir({"prompts/p.md": "hi", "skills/s/SKILL.md": "skill", "agents/a.yaml": "spec: agent/v1"})
        (d / "skills/empty").mkdir()
        (d / "skills/empty/.keep").write_text("")
        result = validate_agent(
            agent(
                prompt=REMOVE,
                prompt_ref="file:prompts/p.md",
                skills=["file:./skills/s", "file:skills/empty"],
                tools={"helper": {"type": "agent", "ref": "file:agents/a.yaml"}},
            ),
            base_dir=d,
        )
        assert result.diagnostics == []

    def test_only_accepts_file_for_sub_agent_tools(self) -> None:
        result = validate_agent(agent(tools={"helper": {"type": "agent", "ref": "skills://skillhub/x"}}))
        assert at(result, "reference-kind") == ["/tools/helper/ref"]

    def test_reports_each_bad_reference_once_not_again_as_a_schema_error(self) -> None:
        result = validate_agent(agent(skills=["skills://skillhub/x@latest", "prompts://a/b"]))
        assert codes(result) == ["invalid-reference", "reference-kind"]
