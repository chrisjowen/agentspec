"""Handler catalogues (handlers/v1): the hook, guard, gate and judge handler and memory and knowledge provider names a runtime registers."""

from __future__ import annotations

import json
from typing import Any, Literal, NamedTuple, TypeAlias, TypedDict

from jsonschema.protocols import Validator

from .locations import is_object
from .schemas import SchemaIssue, compile_foreign_schema, handlers_validator, validate_issues

#: Where a handler may be used: hooks, guards, (crew/v2) gate deciders, (evals/v1) judges, and memory and knowledge providers.
HandlerKind: TypeAlias = Literal["hook", "guard", "gate", "judge", "memory", "knowledge"]


class HandlerInfo(TypedDict, total=False):
    """What a runtime publishes about one registered handler."""

    description: str
    #: Where the handler may be used; hook and guard when omitted.
    kinds: list[HandlerKind]
    #: JSON Schema for the entry's `with:` value.
    schema: Any
    #: Secret names the handler's implementation needs (agent/v1 §10.1).
    secrets: list[str]


#: The handler names a runtime registers, keyed by name.
HandlerCatalog: TypeAlias = dict[str, HandlerInfo]


class ParsedHandlerCatalog(NamedTuple):
    #: The catalogue, or None when the document is not a valid handlers/v1 document.
    catalog: HandlerCatalog | None
    issues: list[SchemaIssue]


def parse_handler_catalog(doc: Any) -> ParsedHandlerCatalog:
    """Read a handlers/v1 document (schema/handlers.schema.json)."""
    issues = validate_issues(handlers_validator, doc)
    if issues:
        return ParsedHandlerCatalog(None, issues)
    handlers = doc["handlers"] if is_object(doc) else {}
    return ParsedHandlerCatalog(handlers, [])


_compiled: dict[str, Validator] = {}


def handler_with_validator(info: HandlerInfo) -> Validator | None:
    """The compiled `with:` validator of a handler, if it publishes a schema. Raises SchemaCompileError."""
    if "schema" not in info:
        return None
    schema = info["schema"]
    try:
        key = json.dumps(schema, sort_keys=True, allow_nan=True)
    except (TypeError, ValueError):
        return compile_foreign_schema(schema)
    validator = _compiled.get(key)
    if validator is None:
        validator = compile_foreign_schema(schema)
        _compiled[key] = validator
    return validator
