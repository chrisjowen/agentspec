"""The agent/v1, crew/v1, extension/v1, handlers/v1, pattern/v1, knowledge/v1, evals/v1, eval-report/v1 and ui-library/v1 JSON Schemas, and JSON Schema validation configured like the TypeScript validator's Ajv.

* Draft 2020-12, all errors collected, `format` not asserted (Ajv `validateFormats: false`).
* `pattern`, `patternProperties` and the matching inside `additionalProperties` use
  ECMAScript regex semantics, as JSON Schema requires.
* `schema_issues` reports errors the way Ajv does: one issue per unknown key pointing at
  the key itself, branch errors of `anyOf`/`oneOf` followed by the summary, Ajv's messages.
"""

from __future__ import annotations

import json
import math
import re
from collections.abc import Iterable, Iterator
from dataclasses import dataclass
from importlib.resources import files
from typing import Any

import jsonschema._keywords as _jsonschema_keywords
import referencing.exceptions
from jsonschema import Draft202012Validator, validators
from jsonschema.exceptions import SchemaError, ValidationError
from jsonschema.protocols import Validator

from ._jsregex import js_regex
from .locations import pointer

DRAFT_2020_12 = "https://json-schema.org/draft/2020-12/schema"


def _load_schema(name: str) -> dict[str, Any]:
    return json.loads(files("crewcompose").joinpath("schema", name).read_text(encoding="utf-8"))


#: The agent/v1 JSON Schema (schema/agent.schema.json).
agent_schema: dict[str, Any] = _load_schema("agent.schema.json")
#: The extension/v1 manifest JSON Schema (schema/extension.schema.json).
extension_schema: dict[str, Any] = _load_schema("extension.schema.json")
#: The handlers/v1 catalogue JSON Schema (schema/handlers.schema.json).
handlers_schema: dict[str, Any] = _load_schema("handlers.schema.json")
#: The crew/v1 JSON Schema (schema/crew.schema.json).
crew_schema: dict[str, Any] = _load_schema("crew.schema.json")
#: The pattern/v1 manifest JSON Schema (schema/pattern.schema.json).
pattern_schema: dict[str, Any] = _load_schema("pattern.schema.json")
#: The knowledge/v1 manifest JSON Schema (schema/knowledge.schema.json).
knowledge_schema: dict[str, Any] = _load_schema("knowledge.schema.json")
#: The evals/v1 JSON Schema (schema/evals.schema.json).
evals_schema: dict[str, Any] = _load_schema("evals.schema.json")
#: The eval-report/v1 JSON Schema (schema/eval-report.schema.json).
eval_report_schema: dict[str, Any] = _load_schema("eval-report.schema.json")
#: The ui-library/v1 manifest JSON Schema (schema/ui-library.schema.json), for ui@1 component libraries.
ui_library_schema: dict[str, Any] = _load_schema("ui-library.schema.json")


# ---------------------------------------------------------------------------
# Keywords with ECMAScript regex semantics


def _pattern(validator: Any, patrn: str, instance: Any, schema: Any) -> Iterator[ValidationError]:
    if validator.is_type(instance, "string") and not js_regex(patrn).search(instance):
        yield ValidationError(f'must match pattern "{patrn}"')


def _pattern_properties(
    validator: Any, pattern_properties: Any, instance: Any, schema: Any
) -> Iterator[ValidationError]:
    if not validator.is_type(instance, "object"):
        return
    for patrn, subschema in pattern_properties.items():
        regex = js_regex(patrn)
        for key, value in instance.items():
            if regex.search(key):
                yield from validator.descend(value, subschema, path=key, schema_path=patrn)


def _additional(instance: dict[str, Any], schema: dict[str, Any]) -> Iterator[str]:
    properties = schema.get("properties", {})
    patterns = [js_regex(p) for p in schema.get("patternProperties", {})]
    for key in instance:
        if key in properties or any(p.search(key) for p in patterns):
            continue
        yield key


def _additional_properties(validator: Any, ap: Any, instance: Any, schema: Any) -> Iterator[ValidationError]:
    if not validator.is_type(instance, "object"):
        return
    extras = list(_additional(instance, schema))
    if validator.is_type(ap, "object"):
        for extra in extras:
            yield from validator.descend(instance[extra], ap, path=extra)
    elif ap is False:
        for extra in extras:
            error = ValidationError("must NOT have additional properties")
            error.additional_property = extra  # type: ignore[attr-defined]
            yield error


def _contains(validator: Any, contains: Any, instance: Any, schema: Any) -> Iterator[ValidationError]:
    errors = list(_jsonschema_keywords.contains(validator, contains, instance, schema))
    if errors and validator.is_type(instance, "array") and errors[0].validator != "maxContains":
        # Ajv reports why each item failed, then the summary.
        for index, item in enumerate(instance):
            yield from validator.descend(item, contains, path=index)
    yield from errors


# Ajv's evaluation order (type, then keywords for any type, then per-type groups), so issues
# come out in the order the TypeScript validator reports them.
_AJV_ORDER = [
    "type",
    "$ref",
    "const",
    "enum",
    "not",
    "anyOf",
    "oneOf",
    "allOf",
    "if",
    "then",
    "else",
    "$dynamicRef",
    "maximum",
    "minimum",
    "exclusiveMaximum",
    "exclusiveMinimum",
    "multipleOf",
    "maxLength",
    "minLength",
    "pattern",
    "format",
    "maxItems",
    "minItems",
    "prefixItems",
    "items",
    "contains",
    "uniqueItems",
    "maxProperties",
    "minProperties",
    "required",
    "propertyNames",
    "additionalProperties",
    "dependencies",
    "properties",
    "patternProperties",
    "dependentRequired",
    "dependentSchemas",
    "unevaluatedProperties",
    "unevaluatedItems",
]
_AJV_RANK = {k: i for i, k in enumerate(_AJV_ORDER)}


def _ajv_ordered(schema: dict[str, Any]) -> list[tuple[str, Any]]:
    return sorted(schema.items(), key=lambda kv: _AJV_RANK.get(kv[0], len(_AJV_ORDER)))


SchemaValidator: type[Validator] = validators.create(
    meta_schema=Draft202012Validator.META_SCHEMA,
    validators={
        **Draft202012Validator.VALIDATORS,
        "pattern": _pattern,
        "patternProperties": _pattern_properties,
        "additionalProperties": _additional_properties,
        "contains": _contains,
    },
    type_checker=Draft202012Validator.TYPE_CHECKER,
    format_checker=Draft202012Validator.FORMAT_CHECKER,
    id_of=Draft202012Validator.ID_OF,
    applicable_validators=_ajv_ordered,
)
"""Draft 2020-12 validator class with ECMAScript regex semantics."""

_jsonschema_descend = SchemaValidator.descend


def _descend(
    self: Any, instance: Any, schema: Any, path: Any = None, schema_path: Any = None, resolver: Any = None
) -> Iterator[ValidationError]:
    # jsonschema drops the path of an error raised by a `false` subschema; keep it, as Ajv does.
    if schema is False:
        error = ValidationError(
            f"False schema does not allow {instance!r}",
            validator=None,
            validator_value=None,
            instance=instance,
            schema=schema,
        )
        if path is not None:
            error.path.appendleft(path)
        if schema_path is not None:
            error.schema_path.appendleft(schema_path)
        yield error
        return
    yield from _jsonschema_descend(self, instance, schema, path=path, schema_path=schema_path, resolver=resolver)


SchemaValidator.descend = _descend  # type: ignore[method-assign]


class SchemaCompileError(Exception):
    """A schema that cannot be used: invalid against the draft 2020-12 meta-schema, or with a `$ref` that does not resolve."""


def _check_refs(validator: Any, schema: Any) -> None:
    """Fail on `$ref`s that cannot resolve, as Ajv does at compile time (best effort)."""
    resolver = getattr(validator, "_resolver", None)
    if resolver is None:
        return
    skip = {"const", "enum", "default", "examples"}

    def walk(node: Any, res: Any, base: str) -> None:
        if isinstance(node, list):
            for item in node:
                walk(item, res, base)
            return
        if not isinstance(node, dict):
            return
        if isinstance(node.get("$id"), str):
            res = res.in_subresource(_resource(node))
            base = node["$id"]
        for key in ("pattern",):
            if isinstance(node.get(key), str):
                _compile_pattern(node[key])
        if isinstance(node.get("patternProperties"), dict):
            for patrn in node["patternProperties"]:
                _compile_pattern(patrn)
        ref = node.get("$ref")
        if isinstance(ref, str):
            try:
                res.lookup(ref)
            except referencing.exceptions.Unresolvable as error:
                raise SchemaCompileError(f"can't resolve reference {ref} from id {base}") from error
        for key, value in node.items():
            if key in skip:
                continue
            walk(value, res, base)

    walk(schema, resolver, "#")


def _compile_pattern(patrn: str) -> None:
    try:
        js_regex(patrn)
    except (re.error, ValueError, OverflowError) as error:
        raise SchemaCompileError(f'pattern "{patrn}" is not a supported regular expression: {error}') from None


def _resource(schema: dict[str, Any]) -> Any:
    from referencing.jsonschema import DRAFT202012

    return DRAFT202012.create_resource(schema)


def compile_schema(schema: Any) -> Validator:
    """Compile a JSON Schema the way the reference validator does (Ajv2020, strict off, formats off).

    Raises SchemaCompileError for a schema that does not compile.
    """
    if isinstance(schema, dict):
        declared = schema.get("$schema")
        if declared is not None and str(declared).rstrip("#") != DRAFT_2020_12:
            raise SchemaCompileError(f'no schema with key or ref "{declared}"')
    elif not isinstance(schema, bool):
        raise SchemaCompileError("schema must be object or boolean")
    try:
        SchemaValidator.check_schema(schema, format_checker=None)
    except SchemaError as error:
        issues = schema_issues([error])
        detail = ", ".join(f"data{i.pointer} {i.message}" for i in issues) or error.message
        raise SchemaCompileError(f"schema is invalid: {detail}") from None
    validator = SchemaValidator(schema)
    _check_refs(validator, schema)
    return validator


def compile_foreign_schema(schema: Any) -> Validator:
    """Compile a third-party schema (extension block, pattern block or handler `with:`). Raises SchemaCompileError."""
    return compile_schema(schema)


agent_validator = compile_schema(agent_schema)
extension_validator = compile_schema(extension_schema)
handlers_validator = compile_schema(handlers_schema)
crew_validator = compile_schema(crew_schema)
pattern_validator = compile_schema(pattern_schema)
knowledge_validator = compile_schema(knowledge_schema)
evals_validator = compile_schema(evals_schema)
eval_report_validator = compile_schema(eval_report_schema)
ui_library_validator = compile_schema(ui_library_schema)


# ---------------------------------------------------------------------------
# Errors -> issues


@dataclass(frozen=True, slots=True)
class SchemaIssue:
    pointer: str
    message: str
    keyword: str
    schema_path: str


def _js_json(value: Any) -> str:
    """JSON.stringify for JSON values."""
    if isinstance(value, float) and (math.isnan(value) or math.isinf(value)):
        return "null"
    if isinstance(value, float) and value.is_integer() and abs(value) < 1e21:
        return str(int(value))
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _js_value(value: Any) -> str:
    """`${value}` for the numbers and strings that appear in schema keywords."""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, float) and value.is_integer() and abs(value) < 1e21:
        return str(int(value))
    return str(value)


def _scalar_item_types(schema: Any) -> list[str] | None:
    """The item types Ajv's fast duplicate check uses: the `items` schema's `type`, when all scalar."""
    items = schema.get("items") if isinstance(schema, dict) else None
    types = items.get("type") if isinstance(items, dict) else None
    if isinstance(types, str):
        types = [types]
    if not types or not isinstance(types, list) or any(t in ("object", "array") for t in types):
        return None
    return types


def _duplicate_items(items: list[Any], schema: Any) -> tuple[int, int]:
    """Indexes (j, i) of the duplicate pair Ajv names in its uniqueItems message."""
    from jsonschema._utils import equal

    if _scalar_item_types(schema) is not None:
        seen: dict[tuple[str, Any], int] = {}
        for i in range(len(items) - 1, -1, -1):
            item = items[i]
            if isinstance(item, (dict, list)):
                continue
            key: tuple[str, Any] = (
                ("string", item)
                if isinstance(item, str)
                else ("bool", item)
                if isinstance(item, bool)
                else ("null", None)
                if item is None
                else ("number", float(item))
            )
            if key in seen:
                return seen[key], i
            seen[key] = i
        return 0, 0
    for i in range(len(items) - 1, -1, -1):
        for j in range(i - 1, -1, -1):
            if equal(items[i], items[j]):
                return j, i
    return 0, 0


_NAMED = {"properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependentRequired"}
_INDEXED = {"allOf", "anyOf", "oneOf", "prefixItems"}


def _keywords(schema_path: list[Any]) -> list[str]:
    """The keyword positions of a schema path (skipping property names and array indexes)."""
    out: list[str] = []
    skip_next = False
    for part in schema_path:
        if skip_next:
            skip_next = False
            continue
        part = str(part)
        out.append(part)
        skip_next = part in _NAMED or part in _INDEXED
    return out


def _contains_message(schema: Any) -> str:
    low = schema.get("minContains", 1) if isinstance(schema, dict) else 1
    high = schema.get("maxContains") if isinstance(schema, dict) else None
    if high is None:
        return f"must contain at least {_js_value(low)} valid item(s)"
    return f"must contain at least {_js_value(low)} and no more than {_js_value(high)} valid item(s)"


def _flatten(errors: Iterable[ValidationError]) -> Iterator[ValidationError]:
    """Branch errors of anyOf/oneOf (Ajv reports them with allErrors) before the summary error."""
    for error in errors:
        if error.validator in ("anyOf", "oneOf") and error.context:
            yield from _flatten(error.context)
        yield error


def _messages(error: ValidationError) -> list[tuple[str, str, str]]:
    """(keyword, extra pointer suffix, message) in Ajv's words."""
    keyword = str(error.validator) if error.validator is not None else "false schema"
    v = error.validator_value
    instance = error.instance
    if keyword == "additionalProperties":
        key = getattr(error, "additional_property", None)
        if key is None:
            return [(keyword, "", error.message)]
        return [(keyword, pointer([key]), f'unknown key "{key}"')]
    if keyword == "required":
        missing = [p for p in v if isinstance(instance, dict) and p not in instance]
        return [(keyword, "", f"must have required property '{p}'") for p in missing] or [(keyword, "", error.message)]
    if keyword == "enum":
        return [(keyword, "", f"must be one of {', '.join(_js_json(x) for x in v)}")]
    if keyword == "const":
        return [(keyword, "", f"must be {_js_json(v)}")]
    if keyword == "type":
        types = ",".join(v) if isinstance(v, list) else str(v)
        return [(keyword, "", f"must be {types}")]
    if keyword == "uniqueItems":
        j, i = _duplicate_items(instance, error.schema) if isinstance(instance, list) else (0, 0)
        return [(keyword, "", f"must NOT have duplicate items (items ## {j} and {i} are identical)")]
    simple = {
        "pattern": lambda: f'must match pattern "{v}"',
        "minLength": lambda: f"must NOT have fewer than {_js_value(v)} characters",
        "maxLength": lambda: f"must NOT have more than {_js_value(v)} characters",
        "minItems": lambda: f"must NOT have fewer than {_js_value(v)} items",
        "maxItems": lambda: f"must NOT have more than {_js_value(v)} items",
        "minProperties": lambda: f"must NOT have fewer than {_js_value(v)} properties",
        "maxProperties": lambda: f"must NOT have more than {_js_value(v)} properties",
        "minimum": lambda: f"must be >= {_js_value(v)}",
        "maximum": lambda: f"must be <= {_js_value(v)}",
        "exclusiveMinimum": lambda: f"must be > {_js_value(v)}",
        "exclusiveMaximum": lambda: f"must be < {_js_value(v)}",
        "multipleOf": lambda: f"must be multiple of {_js_value(v)}",
        "format": lambda: f'must match format "{v}"',
        "not": lambda: "must NOT be valid",
        "anyOf": lambda: "must match a schema in anyOf",
        "oneOf": lambda: "must match exactly one schema in oneOf",
        "false schema": lambda: "boolean schema is false",
        "contains": lambda: _contains_message(error.schema),
        "maxContains": lambda: _contains_message(error.schema),
        "unevaluatedProperties": lambda: "must NOT have unevaluated properties",
        "unevaluatedItems": lambda: "must NOT have more than 0 items",
    }
    make = simple.get(keyword)
    if keyword == "dependentRequired" and isinstance(instance, dict) and isinstance(v, dict):
        out = []
        for prop, deps in v.items():
            if prop in instance:
                if any(d not in instance for d in deps):
                    noun = "property" if len(deps) == 1 else "properties"
                    out.append((keyword, "", f"must have {noun} {', '.join(deps)} when property {prop} is present"))
        if out:
            return out
    return [(keyword, "", make() if make else error.message)]


def schema_issues(errors: Iterable[ValidationError] | None) -> list[SchemaIssue]:
    """Turn JSON Schema errors into readable issues.

    Unknown keys point at the key itself; a bad property name also gets Ajv's
    "property name must be valid" summary; repeated (pointer, message) pairs are dropped.
    """
    issues: list[SchemaIssue] = []
    for error in _flatten(errors or []):
        base = pointer(error.absolute_path)
        schema_path_parts = list(error.absolute_schema_path)
        schema_path = "#/" + "/".join(str(p) for p in schema_path_parts) if schema_path_parts else "#"
        for keyword, suffix, message in _messages(error):
            issues.append(SchemaIssue(base + suffix, message, keyword, schema_path))
        if "propertyNames" in _keywords(schema_path_parts)[:-1]:
            issues.append(SchemaIssue(base, "property name must be valid", "propertyNames", schema_path))
    seen: set[tuple[str, str]] = set()
    unique: list[SchemaIssue] = []
    for issue in issues:
        key = (issue.pointer, issue.message)
        if key in seen:
            continue
        seen.add(key)
        unique.append(issue)
    return unique


def validate_issues(validator: Validator, instance: Any) -> list[SchemaIssue]:
    """All issues of `instance` against a compiled schema; empty when it is valid."""
    return schema_issues(validator.iter_errors(instance))


def validate_evals_schema(doc: Any) -> list[SchemaIssue]:
    """Issues of a document against the evals/v1 JSON Schema; empty when it is valid."""
    return validate_issues(evals_validator, doc)


def validate_eval_report_schema(report: Any) -> list[SchemaIssue]:
    """Issues of a report against the eval-report/v1 JSON Schema; empty when it is valid."""
    return validate_issues(eval_report_validator, report)
