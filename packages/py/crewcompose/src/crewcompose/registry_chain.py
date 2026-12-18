"""Route registry references to a resolver per registry name (port of packages/ts/crewcompose/src/registry-chain.ts)."""

from __future__ import annotations

import dataclasses
import os
import re
from collections.abc import Mapping
from typing import Literal

from .http_registry import HttpRegistry, SecretResolver
from .reference import RegistryReference
from .resolver import DirectoryRegistry, RegistryResolver, Resolved, ResolveError, registry_of

_REGISTRY_NAME = re.compile(r"[a-z0-9][a-z0-9.-]*")
_SECRET_NAME = re.compile(r"[A-Z][A-Z0-9_]*")


class RegistryChain:
    """Routes each registry reference to the resolver for its registry name.

    One agent can then pull parts from several registries: `skills://acme/...` from Acme's server,
    `ext://crewcompose/...` from a local directory. A bare reference resolves against
    `default_registry`; a registry name with no resolver goes to `fallback`, or is an error.
    """

    def __init__(
        self,
        registries: Mapping[str, RegistryResolver],
        *,
        default_registry: str | None = None,
        fallback: RegistryResolver | None = None,
    ) -> None:
        self.registries = dict(registries)
        self.default_registry = default_registry
        self.fallback = fallback

    def resolve(self, ref: RegistryReference) -> Resolved:
        registry = registry_of(ref, self.default_registry)
        resolver = self.registries.get(registry, self.fallback)
        if resolver is None:
            known = ", ".join(sorted(self.registries)) or "none"
            raise ResolveError(
                "unknown-registry",
                f'{ref.raw}: no resolver is configured for registry "{registry}" (configured: {known})',
            )
        return resolver.resolve(dataclasses.replace(ref, registry=registry))


def registry_chain_from(
    config: object,
    *,
    base_dir: str | os.PathLike[str] | None = None,
    secrets: SecretResolver | None = None,
    cache_dir: str | os.PathLike[str] | Literal[False] | None = None,
) -> RegistryChain:
    """Build a RegistryChain from a parsed registries file. Raises ValueError on a malformed one.

    ```yaml
    default: crewcompose
    registries:
      crewcompose: { dir: ./registry }
      acme: { url: https://registry.acme.dev/, token: { secret: ACME_REGISTRY_TOKEN } }
    ```

    A token is only ever named as a secret. Relative `dir` entries resolve against `base_dir`.
    """
    if not isinstance(config, dict) or not isinstance(config.get("registries"), dict):
        raise ValueError("a registries file needs a `registries` map")
    extra = [k for k in config if k not in ("default", "registries")]
    if extra:
        raise ValueError(f"unknown key(s) in the registries file: {', '.join(map(str, extra))}")
    default = config.get("default")
    if default is not None and not (isinstance(default, str) and _REGISTRY_NAME.fullmatch(default)):
        raise ValueError("`default` must be a registry name")
    registries: dict[str, RegistryResolver] = {}
    for name, entry in config["registries"].items():
        where = f"registries.{name}"
        if not isinstance(name, str) or not _REGISTRY_NAME.fullmatch(name):
            raise ValueError(f'{where}: "{name}" is not a registry name')
        if not isinstance(entry, dict):
            raise ValueError(f"{where} must be a map with `dir` or `url`")
        keys = sorted(entry)
        if keys == ["dir"] and isinstance(entry["dir"], str):
            registries[name] = DirectoryRegistry(os.path.join(base_dir if base_dir is not None else ".", entry["dir"]))
        elif keys in (["url"], ["token", "url"]) and isinstance(entry["url"], str):
            token = entry.get("token")
            if token is not None and not (
                isinstance(token, dict)
                and list(token) == ["secret"]
                and isinstance(token["secret"], str)
                and _SECRET_NAME.fullmatch(token["secret"])
            ):
                raise ValueError(f"{where}.token must be {{ secret: NAME }}; a token is never written literally")
            try:
                registries[name] = HttpRegistry(
                    entry["url"],
                    token_secret=token["secret"] if token is not None else None,
                    secrets=secrets,
                    cache_dir=cache_dir,
                )
            except ValueError as error:
                raise ValueError(f"{where}: {error}") from None
        else:
            raise ValueError(f"{where} must have either `dir` or `url` (with an optional `token: {{ secret: NAME }}`)")
    if default is not None and default not in registries:
        raise ValueError(f'`default` names registry "{default}", which is not configured')
    return RegistryChain(registries, default_registry=default)
