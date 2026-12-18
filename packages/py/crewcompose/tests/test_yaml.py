"""YAML 1.2 core-schema loading (behaviour of the TypeScript validator's `yaml` library)."""

from __future__ import annotations

import math

import pytest

from crewcompose import parse_yaml, validate_agent, validate_file
from helpers import at, codes


def value(text: str):
    parsed = parse_yaml(text)
    assert parsed.diagnostics == []
    return parsed.value


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("yes", "yes"),
        ("no", "no"),
        ("on", "on"),
        ("Off", "Off"),
        ("y", "y"),
        ("true", True),
        ("True", True),
        ("FALSE", False),
        ("tRUE", "tRUE"),
        ("~", None),
        ("null", None),
        ("Null", None),
        ("", None),
        ("2001-12-14", "2001-12-14"),
        ("2001-12-14t21:59:43.10-05:00", "2001-12-14t21:59:43.10-05:00"),
        ("12:30:00", "12:30:00"),
        ("1_000", "1_000"),
        ("017", 17),
        ("0o17", 15),
        ("0x1F", 31),
        ("+12", 12),
        ("-3", -3),
        ("1.5", 1.5),
        ("1e3", 1000.0),
        (".5", 0.5),
        ("1.", 1.0),
        (".inf", math.inf),
        ("-.Inf", -math.inf),
        ("0b101", "0b101"),
        ("'true'", "true"),
        ('"12"', "12"),
        ("!!str 12", "12"),
        ("!!int '12'", 12),
        ("!custom 12", "12"),
        ("|\n  block\n", "block\n"),
    ],
)
def test_core_schema_scalars(text: str, expected) -> None:
    assert value(f"k: {text}\n") == {"k": expected}


def test_nan() -> None:
    assert math.isnan(value("k: .nan\n")["k"])


def test_merge_key_is_an_ordinary_key() -> None:
    doc = value("base: &b { a: 1 }\nchild:\n  <<: *b\n  c: 2\n")
    assert doc == {"base": {"a": 1}, "child": {"<<": {"a": 1}, "c": 2}}


def test_merge_key_is_reported_as_an_unknown_key() -> None:
    doc = value("spec: agent/v1\nname: a\nprompt: hi\n<<: { description: x }\n")
    assert at(validate_agent(doc), "unknown-key") == ["/<<"]


def test_anchors_and_aliases_expand() -> None:
    doc = value("a: &x [1, 2]\nb: *x\nc: &s hello\nd: *s\n")
    assert doc == {"a": [1, 2], "b": [1, 2], "c": "hello", "d": "hello"}


def test_anchor_can_be_redefined() -> None:
    assert value("- &a 1\n- *a\n- &a 2\n- *a\n") == [1, 1, 2, 2]


def test_undefined_alias_is_an_error() -> None:
    assert [d.code for d in parse_yaml("a: *nope\n").diagnostics] == ["yaml"]


def test_billion_laughs_is_refused() -> None:
    text = "a: &a [x, x, x, x, x, x, x, x, x, x]\n"
    for i, name in enumerate("bcdefghi"):
        prev = "abcdefghi"[i]
        text += f"{name}: &{name} [{', '.join(['*' + prev] * 10)}]\n"
    parsed = parse_yaml(text)
    assert [d.code for d in parsed.diagnostics] == ["yaml"]
    assert "Excessive alias count" in parsed.diagnostics[0].message


def test_recursive_alias_is_an_error() -> None:
    assert [d.code for d in parse_yaml("a: &a [*a]\n").diagnostics] == ["yaml"]


def test_duplicate_keys_are_errors_at_the_duplicate() -> None:
    parsed = parse_yaml("a: 1\nb:\n  c: 1\n  c: 2\na: 3\n")
    assert [(d.code, d.line, d.column) for d in parsed.diagnostics] == [("yaml", 4, 3), ("yaml", 5, 1)]
    assert parsed.value is None


def test_keys_that_resolve_equal_are_duplicates() -> None:
    assert parse_yaml("1: a\n1.0: b\n").diagnostics
    assert parse_yaml("~: a\nnull: b\n").diagnostics
    assert not parse_yaml("1: a\n'1': b\n").diagnostics


def test_keys_become_strings_like_javascript_object_keys() -> None:
    assert value("1: a\ntrue: b\n~: c\n1.5: d\n2.0: e\n") == {"1": "a", "true": "b", "": "c", "1.5": "d", "2": "e"}


def test_multiple_documents_are_an_error() -> None:
    assert parse_yaml("a: 1\n---\nb: 2\n").diagnostics


def test_syntax_error_has_a_position() -> None:
    parsed = parse_yaml("a: 1\nb: [1, 2\n")
    assert parsed.diagnostics[0].code == "yaml"
    assert parsed.diagnostics[0].line is not None


def test_empty_document_is_null() -> None:
    assert parse_yaml("").value is None
    assert parse_yaml("# only a comment\n").value is None


def test_json_is_valid_input() -> None:
    assert value('{"spec": "agent/v1", "n": [1, 2.5, null, true]}') == {"spec": "agent/v1", "n": [1, 2.5, None, True]}


def test_locate_positions() -> None:
    parsed = parse_yaml(
        "# c\nspec: agent/v1\nmodel:\n  prefer: [a, b]\n  reasoning:\nlist:\n  - x\n  - &y { k: v }\nz: *y\n"
    )
    assert parsed.locate("") == (2, 1)
    assert parsed.locate("/spec") == (2, 7)
    assert parsed.locate("/model") == (4, 3)
    assert parsed.locate("/model/prefer/1") == (4, 15)
    assert parsed.locate("/model/reasoning") == (5, 13)
    assert parsed.locate("/list/1/k") == (8, 13)
    assert parsed.locate("/missing/deeper") == (2, 1)
    # Aliases are not followed: the alias itself is located.
    assert parsed.locate("/z/k") == (9, 4)


def test_yes_stays_a_string_for_validation(temp_dir) -> None:
    d = temp_dir({"config.yaml": "spec: agent/v1\nname: a\nprompt: hi\ndescription: yes\nversion: 2001-12-14\n"})
    result = validate_file(d / "config.yaml")
    assert codes(result) == ["schema"]
    assert at(result, "schema") == ["/version"]


def test_pattern_dollar_does_not_match_before_a_trailing_newline() -> None:
    result = validate_agent({"spec": "agent/v1", "name": "abc\n", "prompt": "hi"})
    assert at(result, "schema") == ["/name"]
