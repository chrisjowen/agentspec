"""Templating for agent/v1 (`{{params.name}}`, `when:`), the same evaluator as the TypeScript one crew/v2 uses.

`{{dotted.path}}` interpolation over a scope of values, and the small structured conditions `when:`
uses. Deliberately not a language: a template only reads values, and a condition only compares them.
"""

from __future__ import annotations

import json
import re
from collections.abc import Iterable, Mapping
from typing import Any

#: A condition in its structured form: `{path, equals}`, `{path, in}`, `{all: [...]}`, ...
Condition = dict[str, Any]

#: `{{ path }}` (or `{{ path? }}`, optional) inside a template string.
INTERPOLATION = re.compile(r"\{\{\s*([^{}]*?)\s*\}\}")
#: What a `{{ }}` may hold: a dotted path, optionally ending in `?`.
TEMPLATE_PATH = re.compile(r"^[A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*\??$")
_WHOLE = re.compile(r"^\{\{\s*([^{}]*?)\s*\}\}$")
_MISSING = object()


class TemplateError(Exception):
    """A template read a path that holds nothing and was not marked optional with `?`."""


class ConditionError(Exception):
    """A `when:` written as a string that is not one of the comparisons the shorthand allows."""


def root_of(expression: str) -> str:
    """The first segment of a template expression or condition path (`params` for `params.tier?`)."""
    root = expression.split(".")[0]
    return root[:-1] if root.endswith("?") else root


def _lookup(scope: Any, path: str) -> Any:
    value = scope
    for segment in path.split("."):
        if isinstance(value, list) and re.fullmatch(r"0|[1-9][0-9]*", segment):
            index = int(segment)
            if index >= len(value):
                return _MISSING
            value = value[index]
        elif isinstance(value, Mapping) and segment in value:
            value = value[segment]
        else:
            return _MISSING
    return value


def lookup(scope: Any, path: str) -> Any:
    """The value at a dotted path (`a.b.0.c`), or None. Array elements are numbered from 0."""
    value = _lookup(scope, path)
    return None if value is _MISSING else value


def _read(scope: Mapping[str, Any], expression: str) -> Any:
    optional = expression.endswith("?")
    path = expression[:-1] if optional else expression
    value = _lookup(scope, path)
    if value is _MISSING:
        if not optional:
            raise TemplateError(f"{{{{{expression}}}}} is not set (mark it {{{{{path}?}}}} if it may be missing)")
        return None
    return value


def stringify(value: Any) -> str:
    """How a value reads inside a longer string: text as is, nothing as empty, anything else as JSON."""
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, float) and value.is_integer():
        return str(int(value))  # as JavaScript prints it: 5, not 5.0
    if isinstance(value, (int, float)):
        return json.dumps(value)
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


def render_string(text: str, scope: Mapping[str, Any], roots: Iterable[str] | None = None) -> Any:
    """Render one template string.

    A string that is exactly one `{{path}}` keeps the value's own type (an object stays an object);
    anything else is text with each `{{path}}` filled in. With `roots`, only holes whose path starts
    with one of them are filled; any other `{{ }}` is left as written (agent/v1 fills `{{params...}}`
    only, so other braces stay plain text).
    """
    allowed = None if roots is None else frozenset(roots)

    def fills(expression: str) -> bool:
        return allowed is None or root_of(expression) in allowed

    whole = _WHOLE.match(text)
    if whole and fills(whole.group(1)):
        return _read(scope, whole.group(1))
    return INTERPOLATION.sub(lambda m: stringify(_read(scope, m.group(1))) if fills(m.group(1)) else m.group(0), text)


def render(value: Any, scope: Mapping[str, Any], roots: Iterable[str] | None = None) -> Any:
    """Render every string in a value (mappings and lists deeply), leaving other values as they are."""
    if isinstance(value, str):
        return render_string(value, scope, roots)
    if isinstance(value, list):
        return [render(item, scope, roots) for item in value]
    if isinstance(value, Mapping):
        return {key: render(item, scope, roots) for key, item in value.items()}
    return value


def render_text(text: str, scope: Mapping[str, Any], roots: Iterable[str] | None = None) -> str:
    """Render a template that must produce text (an argument, a path, a prompt)."""
    return stringify(render_string(text, scope, roots))


def holes(text: str) -> list[str]:
    """The `{{ }}` expressions in a string, as written (trimmed)."""
    return [m.group(1) for m in INTERPOLATION.finditer(text)]


def _same(a: Any, b: Any) -> bool:
    """Equality as JSON values: lists and mappings structurally, numbers by value, and true is not 1."""
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool) and a == b
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(_same(x, y) for x, y in zip(a, b, strict=True))
    if isinstance(a, Mapping) and isinstance(b, Mapping):
        return a.keys() == b.keys() and all(_same(a[k], b[k]) for k in a)
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return a == b
    return type(a) is type(b) and not isinstance(a, (list, Mapping)) and a == b


def holds(condition: Mapping[str, Any], scope: Any) -> bool:
    """Whether a structured condition holds over a scope. Paths that hold nothing compare as missing."""
    if isinstance(condition.get("all"), list):
        return all(holds(c, scope) for c in condition["all"])
    if isinstance(condition.get("any"), list):
        return any(holds(c, scope) for c in condition["any"])
    if isinstance(condition.get("not"), Mapping):
        return not holds(condition["not"], scope)
    if isinstance(condition.get("every"), str) or isinstance(condition.get("some"), str):
        items = lookup(scope, condition.get("every") or condition["some"])
        if not isinstance(items, list):
            return False
        where = condition["where"]
        if isinstance(condition.get("every"), str):
            return len(items) > 0 and all(holds(where, item) for item in items)
        return any(holds(where, item) for item in items)
    value = _lookup(scope, str(condition.get("path")))
    if "exists" in condition:
        return (value is not _MISSING and value is not None) == condition["exists"]
    if value is _MISSING:
        # Missing compares like JavaScript's undefined: equal to nothing, in no list.
        return "not_in" in condition and isinstance(condition["not_in"], list)
    if "equals" in condition:
        return _same(value, condition["equals"])
    if isinstance(condition.get("in"), list):
        return any(_same(value, option) for option in condition["in"])
    if isinstance(condition.get("not_in"), list):
        return not any(_same(value, option) for option in condition["not_in"])
    return False


_SHORTHAND = re.compile(
    r"^\s*([A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*)(?:\s*(==|!=)|\s+(not\s+in|in)(?=[\s\[]))\s*(.*?)\s*$",
    re.DOTALL,
)
_NUMBER = re.compile(r"-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?")
_WORD = re.compile(r"(true|false|null)\b")
_DOUBLE = re.compile(r'"(?:[^"\\]|\\.)*"')


def _literal(text: str, at: int, allow_list: bool) -> tuple[Any, int]:
    """Read one literal (a quoted string, number, true, false or null) or a `[...]` list of them."""
    rest = text[at:]
    if allow_list and rest.startswith("["):
        items: list[Any] = []
        i = at + 1

        def skip(i: int) -> int:
            while i < len(text) and text[i].isspace():
                i += 1
            return i

        i = skip(i)
        if text[i : i + 1] == "]":
            return items, i + 1
        while True:
            i = skip(i)
            item, i = _literal(text, i, False)
            items.append(item)
            i = skip(i)
            if text[i : i + 1] == ",":
                i += 1
            elif text[i : i + 1] == "]":
                return items, i + 1
            else:
                raise ConditionError(f'expected , or ] at "{text[i:]}"')
    if rest.startswith("'"):
        close = rest.find("'", 1)
        if close < 0:
            raise ConditionError("unterminated string")
        return rest[1:close], at + close + 1
    if rest.startswith('"'):
        match = _DOUBLE.match(rest)
        if not match:
            raise ConditionError("unterminated string")
        return json.loads(match.group(0)), at + match.end()
    word = _WORD.match(rest)
    if word:
        return {"true": True, "false": False, "null": None}[word.group(1)], at + word.end()
    number = _NUMBER.match(rest)
    if number:
        return json.loads(number.group(0)), at + number.end()
    raise ConditionError(f'expected a quoted string, a number, true, false or null at "{rest}"')


def parse_condition(source: str) -> Condition:
    """Parse the string shorthand for one comparison into its structured form.

    `path == value`, `path != value`, `path in [values]` or `path not in [values]`, where a value is a
    quoted string, a number, `true`, `false` or `null`. There is nothing else: combine comparisons with
    the structured `all:`, `any:` and `not:`.
    """
    match = _SHORTHAND.match(source)
    if not match:
        raise ConditionError(
            f'"{source}" is not a comparison; write <path> == <value>, <path> != <value>, <path> in [<values>] or <path> not in [<values>]'
        )
    path = match.group(1)
    op = re.sub(r"\s+", " ", match.group(2) or match.group(3))
    raw = match.group(4)
    try:
        value, end = _literal(raw, 0, True)
    except ConditionError as error:
        raise ConditionError(f'"{source}": {error}') from None
    if end != len(raw):
        raise ConditionError(f'"{source}": unexpected "{raw[end:]}" after the value')
    if op in ("in", "not in") and (not isinstance(value, list) or not value):
        raise ConditionError(f'"{source}": {op} needs a non-empty [list]')
    if op == "==":
        return {"path": path, "equals": value}
    if op == "!=":
        return {"not": {"path": path, "equals": value}}
    return {"path": path, "in": value} if op == "in" else {"path": path, "not_in": value}


def normalise_condition(value: Any) -> Condition:
    """A condition as written (a string shorthand, or a structured form whose parts may be strings) in its structured form."""
    if isinstance(value, str):
        return parse_condition(value)
    if not isinstance(value, Mapping):
        raise ConditionError("a condition is a string or a mapping")
    out: Condition = dict(value)
    for key in ("all", "any"):
        if isinstance(value.get(key), list):
            out[key] = [normalise_condition(c) for c in value[key]]
    if "not" in value:
        out["not"] = normalise_condition(value["not"])
    return out


def condition_paths(condition: Mapping[str, Any]) -> list[str]:
    """Every path a structured condition reads, outside `where:` (whose paths are relative to a list element)."""
    out = [condition[key] for key in ("path", "every", "some") if isinstance(condition.get(key), str)]
    for key in ("all", "any"):
        if isinstance(condition.get(key), list):
            for c in condition[key]:
                if isinstance(c, Mapping):
                    out.extend(condition_paths(c))
    if isinstance(condition.get("not"), Mapping):
        out.extend(condition_paths(condition["not"]))
    return out
