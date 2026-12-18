"""Resolve registry references from a remote registry over HTTP (port of packages/ts/crewcompose/src/http-registry.ts)."""

from __future__ import annotations

import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Literal

from .content import Content, FileContent, TreeContent, integrity_of
from .reference import RegistryReference, canonical_reference, is_exact_version, select_version
from .registry_cache import RegistryCache, default_cache_dir
from .resolver import Resolved, ResolveError, registry_of

#: Looks a secret up by name; None when it is not set.
SecretResolver = Callable[[str], "str | None"]

_SECRET_NAME = re.compile(r"[A-Z][A-Z0-9_]*")
_INTEGRITY = re.compile(r"sha256-[0-9a-f]{64}")


def env_secrets(name: str) -> str | None:
    """Secrets from the environment: `${secret:NAME}` is `$NAME`."""
    return os.environ.get(name)


@dataclass(frozen=True, slots=True)
class IndexVersion:
    """One version in a part's index (SPEC.md §9.6.1)."""

    type: Literal["file", "tree"]
    integrity: str
    files: list[str]
    #: The part's catalogue metadata as the registry copied it at publish time (SPEC.md §3.1.3):
    #: informative, never trusted over the part. None when the index entry has none.
    metadata: dict[str, Any] | None = None


def _is_safe_path(path: str) -> bool:
    """A relative POSIX path with no empty, `.` or `..` segments."""
    return path != "" and "\\" not in path and all(s not in ("", ".", "..") for s in path.split("/"))


def _parse_index_version(value: object) -> IndexVersion | None:
    if not isinstance(value, dict):
        return None
    kind, integrity, files = value.get("type"), value.get("integrity"), value.get("files")
    if kind not in ("file", "tree") or not isinstance(integrity, str) or not _INTEGRITY.fullmatch(integrity):
        return None
    if not isinstance(files, list) or not all(isinstance(f, str) and _is_safe_path(f) for f in files):
        return None
    if (kind == "file" and len(files) != 1) or len(set(files)) != len(files):
        return None
    metadata = value.get("metadata")
    return IndexVersion(kind, integrity, files, metadata if isinstance(metadata, dict) else None)


class HttpRegistry:
    """Resolves registry references from a remote registry, following the HTTP registry profile (SPEC.md §9.6.1).

    `GET <base>/<kind>/<registry>/<name>/index.json` lists the part's versions with their content
    hashes, the highest version matching the reference's constraint is chosen (§9.3), and its
    files are downloaded from `<base>/<kind>/<registry>/<name>/<version>/<path>`. Downloaded
    content must hash to the index's integrity. Exact versions are cached locally and served
    from the cache without a request, so a locked agent resolves offline once fetched.

    The bearer token is only ever named as a secret (`token_secret`) and looked up in `secrets`
    (the environment by default) when a request is made.
    """

    def __init__(
        self,
        base_url: str,
        *,
        default_registry: str | None = None,
        token_secret: str | None = None,
        secrets: SecretResolver | None = None,
        cache_dir: str | os.PathLike[str] | Literal[False] | None = None,
        timeout: float = 30.0,
    ) -> None:
        parts = urllib.parse.urlsplit(base_url)
        if parts.scheme not in ("http", "https") or not parts.netloc:
            raise ValueError(f"registry URL {base_url!r} must be an http: or https: URL")
        if parts.username is not None or parts.password is not None:
            raise ValueError(
                "registry URL must not carry credentials; name the token as a secret with token_secret=NAME"
            )
        if token_secret is not None and not _SECRET_NAME.fullmatch(token_secret):
            raise ValueError(f'registry token secret name "{token_secret}" must match [A-Z][A-Z0-9_]*')
        path = parts.path if parts.path.endswith("/") else f"{parts.path}/"
        self.base_url = urllib.parse.urlunsplit((parts.scheme, parts.netloc, path, "", ""))
        self.default_registry = default_registry
        self.token_secret = token_secret
        self.secrets = secrets or env_secrets
        self.timeout = timeout
        if cache_dir is None:
            cache_dir = default_cache_dir()
        self.cache = None if cache_dir is False else RegistryCache(cache_dir)

    def resolve(self, ref: RegistryReference) -> Resolved:
        registry = registry_of(ref, self.default_registry)
        part = f"{ref.kind}://{registry}/{ref.name}"

        def resolved(version: str, content: Content, integrity: str) -> Resolved:
            url = canonical_reference(ref.kind, registry, ref.name, version)
            return Resolved(version=version, url=url, content=content, integrity=integrity)

        if self.cache is not None and ref.version is not None and is_exact_version(ref.version):
            cached = self.cache.get(ref.kind, registry, ref.name, ref.version)
            if cached is not None:
                return resolved(ref.version, *cached)

        part_url = self._part_url(ref, registry)
        versions = self._index(ref, registry)
        version = select_version(versions.keys(), ref.version)
        if version is None:
            wanted = ref.version if ref.version is not None else "any release"
            available = ", ".join(versions) or "none"
            raise ResolveError("not-found", f"{ref.raw}: no version matching {wanted} (available: {available})")
        entry = _parse_index_version(versions[version])
        if entry is None:
            raise ResolveError(
                "registry-error", f"{ref.raw}: the registry's index entry for {part}@{version} is malformed"
            )

        if self.cache is not None:
            cached = self.cache.get(ref.kind, registry, ref.name, version)
            if cached is not None and cached[1] == entry.integrity:
                return resolved(version, *cached)

        version_url = part_url + urllib.parse.quote(version, safe="") + "/"
        files: dict[str, bytes] = {}
        for path in entry.files:
            status, data = self._get(
                version_url + "/".join(urllib.parse.quote(s, safe="") for s in path.split("/")), ref
            )
            if status != 200:
                raise ResolveError(
                    "registry-error", f"{ref.raw}: the registry answered {status} for {path} of {part}@{version}"
                )
            files[path] = data
        content: Content = FileContent(files[entry.files[0]]) if entry.type == "file" else TreeContent(files)
        integrity = integrity_of(content)
        if integrity != entry.integrity:
            raise ResolveError(
                "integrity-mismatch",
                f"{ref.raw}: {part}@{version} downloaded as {integrity} but the registry lists {entry.integrity}",
            )
        if self.cache is not None:
            self.cache.put(ref.kind, registry, ref.name, version, content, entry.files[0])
        return resolved(version, content, integrity)

    def versions(self, ref: RegistryReference) -> dict[str, IndexVersion]:
        """A part's versions as the registry's index lists them, each with the catalogue `metadata` the
        registry copied, if any, so a gallery can list parts without downloading them (SPEC.md §3.1.3).
        Malformed entries are left out. The metadata is informative: the part's own content is authoritative.
        """
        versions: dict[str, IndexVersion] = {}
        for version, value in self._index(ref, registry_of(ref, self.default_registry)).items():
            entry = _parse_index_version(value)
            if entry is not None:
                versions[version] = entry
        return versions

    def _part_url(self, ref: RegistryReference, registry: str) -> str:
        return self.base_url + "/".join(urllib.parse.quote(s, safe="") for s in (ref.kind, registry, ref.name)) + "/"

    def _index(self, ref: RegistryReference, registry: str) -> dict[str, Any]:
        """The raw `versions` of a part's index."""
        part = f"{ref.kind}://{registry}/{ref.name}"
        status, body = self._get(self._part_url(ref, registry) + "index.json", ref)
        if status == 404:
            raise ResolveError("not-found", f"{ref.raw}: no {part} in the registry")
        if status != 200:
            raise ResolveError("registry-error", f"{ref.raw}: the registry answered {status} for {part}")
        try:
            versions = json.loads(body)["versions"]
            if not isinstance(versions, dict):
                raise TypeError
        except (ValueError, TypeError, KeyError):
            raise ResolveError(
                "registry-error", f"{ref.raw}: the registry's index for {part} is not a valid index"
            ) from None
        return versions

    def _get(self, url: str, ref: RegistryReference) -> tuple[int, bytes]:
        request = urllib.request.Request(url, headers={"Accept": "application/json, application/octet-stream"})
        if self.token_secret is not None:
            value = self.secrets(self.token_secret)
            if not value:
                raise ResolveError(
                    "registry-error", f"{ref.raw}: the registry token secret {self.token_secret} is not set"
                )
            # Unredirected: the token is never forwarded to wherever a redirect points.
            request.add_unredirected_header("Authorization", f"Bearer {value}")
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                return response.status, response.read()
        except urllib.error.HTTPError as error:
            return error.code, b""
        except (urllib.error.URLError, OSError) as error:
            # The message names the URL and the failure, never the token.
            reason = getattr(error, "reason", error)
            raise ResolveError(
                "registry-error", f"{ref.raw}: could not reach the registry at {url} ({reason})"
            ) from None
