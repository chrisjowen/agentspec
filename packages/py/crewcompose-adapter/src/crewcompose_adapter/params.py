"""Session params: validation against the agent's `params` schemas, and how prompts and guards see file params."""

from __future__ import annotations

import base64
import copy
from typing import Any

from jsonschema import Draft202012Validator

from .errors import ParamsError
from .media import FilePart, _is_part, decode_base64, media_matches
from .types import JsonSchema, ResolvedAgent


def _is_file_param(schema: JsonSchema) -> bool:
    return isinstance(schema.get("contentMediaType"), str)


def _is_base64_param(schema: JsonSchema) -> bool:
    return _is_file_param(schema) and schema.get("contentEncoding") == "base64"


def _file_value(key: str, schema: JsonSchema, part: FilePart, problems: list[str]) -> Any:
    """A file param supplied as a FilePart, in the form its schema takes: base64 for
    `contentEncoding: base64`, else the URL. Its media type must match `contentMediaType`."""
    pattern = str(schema["contentMediaType"])
    if not media_matches(pattern, part.media_type):
        problems.append(f'param "{key}": {part.media_type} does not match contentMediaType {pattern}')
    encoded = _is_base64_param(schema)
    if encoded and part.data is not None:
        return base64.b64encode(part.data).decode("ascii")
    if not encoded and part.url is not None:
        return part.url
    wanted = "the file's bytes" if encoded else "a URL"
    problems.append(f'param "{key}": give {wanted} for this file param')
    return None


def validate_params(agent: ResolvedAgent, supplied: dict[str, Any]) -> dict[str, Any]:
    """Validate supplied params, applying defaults. A param without a `default` is required; undeclared params are rejected.

    A file param (agent/v1 §5.1) may be supplied as a FilePart, and its base64 must decode.
    """
    problems = [f'unknown param "{key}"' for key in supplied if key not in agent.params]
    params: dict[str, Any] = {}
    for key, schema in agent.params.items():
        if key in supplied:
            value = supplied[key]
            params[key] = (
                _file_value(key, schema, value, problems)
                if _is_file_param(schema) and isinstance(value, FilePart) and _is_part(value)
                else value
            )
        elif "default" in schema:
            params[key] = copy.deepcopy(schema["default"])
        else:
            problems.append(f'param "{key}" is required')
            continue
        errors = list(Draft202012Validator(schema).iter_errors(params[key]))
        for error in errors:
            where = "".join(f"/{p}" for p in error.absolute_path)
            problems.append(f'param "{key}"{where}: {error.message}')
        if (
            not errors
            and _is_base64_param(schema)
            and isinstance(params[key], str)
            and decode_base64(params[key]) is None
        ):
            problems.append(f'param "{key}": is not valid base64')
    if problems:
        raise ParamsError(problems)
    return params


def describe_params(
    agent: ResolvedAgent, params: dict[str, Any], supplied: dict[str, Any] | None = None
) -> dict[str, Any]:
    """Params as templates, ``when:`` conditions, prompts, extension appliers and guards see them: a
    file param is described (its media type and size, or its URL), never inlined (SPEC.md §5.1). A
    file the host supplied as a part keeps its own media type and name."""
    described = dict(params)
    for key, schema in agent.params.items():
        value = params.get(key)
        if not _is_file_param(schema) or not isinstance(value, str):
            continue
        part = (supplied or {}).get(key)
        part = part if isinstance(part, FilePart) and _is_part(part) else None
        info: dict[str, Any] = {"type": "file", "media_type": part.media_type if part else schema["contentMediaType"]}
        if _is_base64_param(schema):
            decoded = decode_base64(value)
            info["size"] = len(decoded) if decoded is not None else 0
        else:
            info["url"] = value
        if part is not None and part.name is not None:
            info["name"] = part.name
        described[key] = info
    return described
