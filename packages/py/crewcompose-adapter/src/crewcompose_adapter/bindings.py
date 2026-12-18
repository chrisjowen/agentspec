"""Host bindings a session fills in: the `${secret:NAME}` and `${env:NAME}` placeholders of memory and
knowledge sources, and the resolver that tracks every secret a session filled (MCP servers and remote
agents are filled by `preflight`)."""

from __future__ import annotations

import os
from typing import TypeVar

from crewcompose import EnvironmentNeed

from .preflight import EnvironmentResolver, SecretResolver
from .preflight import fill as fill

T = TypeVar("T")


def env_secrets(name: str) -> str | None:
    """Secrets from environment variables: the default resolver."""
    return os.environ.get(name)


def fill_deep(
    value: T,
    secrets: SecretResolver,
    where: str,
    environment: EnvironmentResolver | None = None,
    defaults: dict[str, EnvironmentNeed] | None = None,
) -> T:
    """Fill every `${secret:NAME}` and `${env:NAME}` placeholder in the strings of a JSON value (a memory or
    knowledge source's `with:`), the same two placeholder kinds `preflight.fill` fills for MCP servers and
    remote agent tools."""
    if isinstance(value, str):
        return fill(value, secrets, where, environment, defaults)  # type: ignore[return-value]
    if isinstance(value, list):
        return [fill_deep(item, secrets, where, environment, defaults) for item in value]  # type: ignore[return-value]
    if isinstance(value, dict):
        return {key: fill_deep(item, secrets, where, environment, defaults) for key, item in value.items()}  # type: ignore[return-value]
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
