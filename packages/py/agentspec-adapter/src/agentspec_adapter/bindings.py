"""Host bindings a session fills in: secrets in placeholders, and params checked against the agent's schemas."""

from __future__ import annotations

import copy
import os
import re
from collections.abc import Callable
from dataclasses import replace
from typing import Any, TypeVar

from jsonschema import Draft202012Validator

from .errors import BindingError, ParamsError
from .types import McpServerSpec, RemoteSpec, ResolvedAgent

#: Looks up a secret by name; None when the secret is not available.
SecretResolver = Callable[[str], "str | None"]

T = TypeVar("T")

_PLACEHOLDER = re.compile(r"\$\{secret:([A-Z][A-Z0-9_]*)\}")


def env_secrets(name: str) -> str | None:
    """Secrets from environment variables: the default resolver."""
    return os.environ.get(name)


def fill(value: str, secrets: SecretResolver, where: str) -> str:
    """Fill every `${secret:NAME}` placeholder in a string. Raises BindingError for a secret that is not available."""

    def sub(match: re.Match[str]) -> str:
        secret = secrets(match.group(1))
        if secret is None:
            raise BindingError(f"secret {match.group(1)} (used by {where}) is not available")
        return secret

    return _PLACEHOLDER.sub(sub, value)


def fill_deep(value: T, secrets: SecretResolver, where: str) -> T:
    """Fill every `${secret:NAME}` placeholder in the strings of a JSON value (a memory or knowledge source's `with:`)."""
    if isinstance(value, str):
        return fill(value, secrets, where)  # type: ignore[return-value]
    if isinstance(value, list):
        return [fill_deep(item, secrets, where) for item in value]  # type: ignore[return-value]
    if isinstance(value, dict):
        return {key: fill_deep(item, secrets, where) for key, item in value.items()}  # type: ignore[return-value]
    return value


def track_secrets(secrets: SecretResolver) -> tuple[SecretResolver, dict[str, str]]:
    """A resolver that remembers every secret it hands out, by value (value → name), so a session can keep filled secrets out of what it stores."""
    filled: dict[str, str] = {}

    def resolver(name: str) -> str | None:
        value = secrets(name)
        if value is not None and value != "":
            filled[value] = name
        return value

    return resolver, filled


def fill_secrets(server: McpServerSpec, secrets: SecretResolver) -> McpServerSpec:
    """A copy of an MCP server entry with its `${secret:NAME}` placeholders filled."""
    where = f'mcp server "{server.name}"'
    if server.transport == "http":
        return replace(server, url=fill(server.url or "", secrets, where), headers={k: fill(v, secrets, where) for k, v in server.headers.items()})
    return replace(
        server,
        command=fill(server.command or "", secrets, where),
        args=[fill(a, secrets, where) for a in server.args],
        env={k: fill(v, secrets, where) for k, v in server.env.items()},
    )


def fill_remote_secrets(remote: RemoteSpec, secrets: SecretResolver, where: str) -> RemoteSpec:
    """A copy of a remote agent's spec with its `${secret:NAME}` placeholders filled."""
    return replace(
        remote,
        card=fill(remote.card, secrets, where) if remote.card is not None else None,
        url=fill(remote.url, secrets, where) if remote.url is not None else None,
        bearer=fill(remote.bearer, secrets, where) if remote.bearer is not None else None,
        headers={k: fill(v, secrets, where) for k, v in remote.headers.items()},
    )


def validate_params(agent: ResolvedAgent, supplied: dict[str, Any]) -> dict[str, Any]:
    """Validate supplied params, applying defaults. A param without a `default` is required; undeclared params are rejected."""
    problems = [f'unknown param "{key}"' for key in supplied if key not in agent.params]
    params: dict[str, Any] = {}
    for key, schema in agent.params.items():
        if key in supplied:
            params[key] = supplied[key]
        elif "default" in schema:
            params[key] = copy.deepcopy(schema["default"])
        else:
            problems.append(f'param "{key}" is required')
            continue
        for error in Draft202012Validator(schema).iter_errors(params[key]):
            where = "".join(f"/{p}" for p in error.absolute_path)
            problems.append(f'param "{key}"{where}: {error.message}')
    if problems:
        raise ParamsError(problems)
    return params
