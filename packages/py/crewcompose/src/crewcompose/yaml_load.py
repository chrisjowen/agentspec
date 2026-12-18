"""YAML 1.2 (core schema) loading with source positions, built on ruamel.yaml's parser.

ruamel.yaml's own resolver and constructor follow YAML 1.1 habits (timestamps, `<<`
merges), so this module consumes the parser's event stream and builds values itself:

* plain scalars resolve with the YAML 1.2 core schema only (`yes` and `2024-01-01` stay strings);
* `<<` is an ordinary key, never a merge;
* duplicate keys are errors;
* anchors and aliases expand, with the same "excessive alias count" guard as the
  TypeScript validator's YAML library (maxAliasCount 100);
* mapping keys become strings the way JavaScript would convert them (`1` -> "1", `null` -> "").

Scalar resolution lives in `yaml_scalars`, the node tree a `_Builder` assembles from ruamel.yaml's
events in `yaml_nodes`, and turning that tree into plain values in `yaml_convert`; this module is the
front door and re-exports all three so `from crewcompose.yaml_load import X` keeps working for every name
this module used to define itself.
"""

from __future__ import annotations

import bisect
import re
from dataclasses import dataclass, field
from typing import Any

from ruamel.yaml import YAML
from ruamel.yaml.error import MarkedYAMLError, YAMLError

from .diagnostics import Diagnostic
from .locations import pointer_path
from .yaml_convert import MAX_ALIAS_COUNT as MAX_ALIAS_COUNT
from .yaml_convert import _AnchorData as _AnchorData
from .yaml_convert import (
    _Converter,
    _ExcessiveAliases,
    _RecursiveAlias,
)
from .yaml_convert import _flow as _flow
from .yaml_convert import _js_number_string as _js_number_string
from .yaml_convert import _key_string as _key_string
from .yaml_nodes import _Alias as _Alias
from .yaml_nodes import (
    _Builder,
    _Map,
    _Node,
    _Scalar,
    _Seq,
    _YamlProblem,
)
from .yaml_nodes import _key_identity as _key_identity
from .yaml_nodes import _tag_name as _tag_name
from .yaml_scalars import _CORE_RESOLVERS as _CORE_RESOLVERS
from .yaml_scalars import _FLOAT as _FLOAT
from .yaml_scalars import _FLOAT_EXP as _FLOAT_EXP
from .yaml_scalars import _FLOAT_NAN as _FLOAT_NAN
from .yaml_scalars import _INT as _INT
from .yaml_scalars import _INT_HEX as _INT_HEX
from .yaml_scalars import _INT_OCT as _INT_OCT
from .yaml_scalars import _NO_VALUE as _NO_VALUE
from .yaml_scalars import _NULL as _NULL
from .yaml_scalars import _TAG_PREFIX as _TAG_PREFIX
from .yaml_scalars import _js_int as _js_int
from .yaml_scalars import _resolve_bool as _resolve_bool
from .yaml_scalars import _resolve_float as _resolve_float
from .yaml_scalars import _resolve_int as _resolve_int
from .yaml_scalars import _resolve_null as _resolve_null
from .yaml_scalars import _resolve_plain as _resolve_plain

# ---------------------------------------------------------------------------
# Public API


@dataclass(slots=True)
class ParsedYaml:
    #: The document as plain dict/list/str/int/float/bool/None; None when there are diagnostics.
    value: Any
    #: YAML syntax errors, including duplicate keys.
    diagnostics: list[Diagnostic]
    _root: _Node | None = field(repr=False, default=None)
    _line_starts: list[int] = field(repr=False, default_factory=lambda: [0])
    _shift: int = field(repr=False, default=0)

    def position(self, offset: int) -> tuple[int, int]:
        """1-based (line, column) of a character offset into the parsed text."""
        offset += self._shift
        line = bisect.bisect_right(self._line_starts, offset) - 1
        return line + 1, offset - self._line_starts[line] + 1

    def locate(self, ptr: str) -> tuple[int, int] | None:
        """Source position (line, column), 1-based, of the node at a JSON Pointer, or of its nearest existing parent."""
        path: list[str | int] = [int(p) if re.fullmatch(r"0|[1-9][0-9]*", p) else p for p in pointer_path(ptr)]
        for depth in range(len(path), -1, -1):
            node = _get_in(self._root, path[:depth])
            if node is not None:
                return self.position(node.offset)
        return None


def _get_in(root: _Node | None, path: list[str | int]) -> _Node | None:
    """Like the TypeScript YAML library's Document.getIn(path, true): aliases are not followed."""
    node = root
    for key in path:
        if isinstance(node, _Map):
            found = None
            for k, v in node.pairs:
                if isinstance(k, _Scalar) and _segment_matches(k.value, key):
                    found = v
                    break
            node = found
        elif isinstance(node, _Seq):
            node = node.items[key] if isinstance(key, int) and key < len(node.items) else None
        else:
            return None
        if node is None:
            return None
    return node


def _segment_matches(value: Any, key: str | int) -> bool:
    if isinstance(key, int):
        return isinstance(value, (int, float)) and not isinstance(value, bool) and value == key
    return isinstance(value, str) and value == key


def _line_starts(text: str) -> list[int]:
    starts = [0]
    index = text.find("\n")
    while index != -1:
        starts.append(index + 1)
        index = text.find("\n", index + 1)
    return starts


def parse_yaml(text: str) -> ParsedYaml:
    """Parse YAML 1.2 (JSON is valid input) keeping source positions for diagnostics."""
    # A byte order mark is not content, but it still counts as a column (as in the TypeScript validator).
    shift = 1 if text.startswith("﻿") else 0
    parsed = ParsedYaml(value=None, diagnostics=[], _line_starts=_line_starts(text), _shift=shift)
    text = text[shift:]

    def problem(message: str, offset: int) -> ParsedYaml:
        line, column = parsed.position(offset)
        parsed.diagnostics.append(Diagnostic("yaml", "", message, line, column))
        return parsed

    builder = _Builder(text)
    try:
        root = builder.build(YAML(typ="safe", pure=True).parse(text))
    except _YamlProblem as error:
        return problem(error.message, error.offset)
    except MarkedYAMLError as error:
        mark = error.problem_mark or error.context_mark
        message = error.problem or error.context or str(error)
        return problem(message.split("\n")[0], mark.index if mark is not None else 0)
    except YAMLError as error:
        position = getattr(error, "position", 0)
        return problem(str(error).split("\n")[0], position if isinstance(position, int) else 0)
    except RecursionError:
        return problem("document is nested too deeply", 0)

    parsed._root = root
    for offset in builder.duplicates:
        problem("Map keys must be unique", offset)
    if parsed.diagnostics:
        return parsed
    try:
        parsed.value = _Converter().convert(root)
    except _ExcessiveAliases:
        return problem("Excessive alias count indicates a resource exhaustion attack", root.offset if root else 0)
    except _RecursiveAlias:
        return problem(
            "An alias refers to its own anchor; recursive structures are not supported", root.offset if root else 0
        )
    except RecursionError:
        return problem("document is nested too deeply", 0)
    return parsed
