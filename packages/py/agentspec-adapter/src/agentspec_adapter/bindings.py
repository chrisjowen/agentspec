"""Host bindings a session fills in: the `${secret:NAME}` placeholders of memory and knowledge sources, and the
resolver that tracks every secret a session filled (MCP servers and remote agents are filled by `preflight`)."""

from __future__ import annotations

import os
import re
from typing import TypeVar

from .errors import BindingError
from .preflight import SecretResolver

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
