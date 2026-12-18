"""Resolve references to content: `file:` from the config's directory, everything else through a registry."""

from __future__ import annotations

import os
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Literal, Protocol, TypeAlias, runtime_checkable

from .content import ContainmentError, Content, FileContent, TreeContent, integrity_of, read_content
from .reference import FileReference, Reference, RegistryReference, canonical_reference, select_version


@dataclass(frozen=True, slots=True)
class Resolved:
    """A reference resolved to concrete content."""

    #: Where the content came from.
    url: str
    content: Content
    #: `sha256-<hex>` of `content`.
    integrity: str
    #: Exact version, for registry references.
    version: str | None = None


ResolveErrorCode: TypeAlias = Literal[
    "not-found",
    "file-escape",
    "no-registry",
    "no-default-registry",
    "no-base-dir",
    "integrity-mismatch",
    "unknown-registry",
    "registry-error",
]


class ResolveError(Exception):
    def __init__(self, code: ResolveErrorCode, message: str) -> None:
        super().__init__(message)
        self.code: ResolveErrorCode = code
        self.message = message


@runtime_checkable
class RegistryResolver(Protocol):
    """Resolves registry references.

    Implement this to plug in a real registry; HttpRegistry reaches a remote one, RegistryChain
    routes registry names to resolvers, and DirectoryRegistry and MemoryRegistry are the stub
    implementations shipped here. Raise ResolveError for anything that does not resolve.
    """

    def resolve(self, ref: RegistryReference) -> Resolved: ...


def _is_not_found(error: OSError) -> bool:
    return isinstance(error, (FileNotFoundError, NotADirectoryError))


class FileResolver:
    """Resolves `file:` references inside one directory (the config's directory)."""

    def __init__(self, base_dir: str | os.PathLike[str]) -> None:
        self.base_dir = os.path.abspath(base_dir)

    def resolve(self, ref: FileReference) -> Resolved:
        try:
            content = read_content(self.base_dir, os.path.join(self.base_dir, ref.path))
        except ContainmentError:
            raise ResolveError("file-escape", f"{ref.raw} resolves outside the config's directory") from None
        except OSError as error:
            if _is_not_found(error):
                raise ResolveError("not-found", f"{ref.raw} does not exist") from None
            raise
        return Resolved(url=f"file:{ref.path}", content=content, integrity=integrity_of(content))


def registry_of(ref: RegistryReference, default_registry: str | None) -> str:
    """The registry a reference resolves against: its own, or the default for a bare reference."""
    registry = ref.registry if ref.registry is not None else default_registry
    if registry is None:
        raise ResolveError(
            "no-default-registry", f"{ref.raw} is a bare reference but no default registry is configured"
        )
    return registry


class DirectoryRegistry:
    """Stub registry backed by a directory: `<root>/<kind>/<registry>/<name>/<version>/`.

    Each version directory is the part's content.
    """

    def __init__(self, root: str | os.PathLike[str], default_registry: str | None = None) -> None:
        self.root = os.path.abspath(root)
        #: Registry used for bare references such as `persona@1`.
        self.default_registry = default_registry

    def resolve(self, ref: RegistryReference) -> Resolved:
        registry = registry_of(ref, self.default_registry)
        part_dir = os.path.join(self.root, ref.kind, registry, ref.name)
        try:
            with os.scandir(part_dir) as entries:
                versions = [e.name for e in entries if e.is_dir(follow_symlinks=False)]
        except OSError as error:
            if _is_not_found(error):
                raise ResolveError(
                    "not-found", f"{ref.raw}: no {ref.kind}://{registry}/{ref.name} in the registry"
                ) from None
            raise
        version = select_version(versions, ref.version)
        if version is None:
            wanted = ref.version if ref.version is not None else "any release"
            raise ResolveError(
                "not-found", f"{ref.raw}: no version matching {wanted} (available: {', '.join(versions) or 'none'})"
            )
        content = read_content(self.root, os.path.join(part_dir, version))
        return Resolved(
            version=version,
            url=canonical_reference(ref.kind, registry, ref.name, version),
            content=content,
            integrity=integrity_of(content),
        )


#: One version of a part in a MemoryRegistry: a single file's text, or a map of path to text.
MemoryPart: TypeAlias = str | Mapping[str, str]


class MemoryRegistry:
    """Stub registry held in memory, keyed by `<kind>://<registry>/<name>` then exact version.

    Useful for tests and for embedding a fixed catalogue.
    """

    def __init__(self, entries: Mapping[str, Mapping[str, MemoryPart]], default_registry: str | None = None) -> None:
        self.entries = entries
        self.default_registry = default_registry

    def resolve(self, ref: RegistryReference) -> Resolved:
        registry = registry_of(ref, self.default_registry)
        key = f"{ref.kind}://{registry}/{ref.name}"
        versions = self.entries.get(key)
        if versions is None:
            raise ResolveError("not-found", f"{ref.raw}: no {key} in the registry")
        version = select_version(versions.keys(), ref.version)
        if version is None:
            wanted = ref.version if ref.version is not None else "any release"
            raise ResolveError("not-found", f"{ref.raw}: no version matching {wanted}")
        part = versions[version]
        content: Content = (
            FileContent(part.encode("utf-8"))
            if isinstance(part, str)
            else TreeContent({p: text.encode("utf-8") for p, text in part.items()})
        )
        return Resolved(
            version=version,
            url=canonical_reference(ref.kind, registry, ref.name, version),
            content=content,
            integrity=integrity_of(content),
        )


def resolve_reference(
    ref: Reference,
    base_dir: str | os.PathLike[str] | None = None,
    registry: RegistryResolver | None = None,
) -> Resolved:
    """Resolve any reference: `file:` locally (needs `base_dir`, the config's directory), everything else through `registry`."""
    if isinstance(ref, FileReference):
        if base_dir is None:
            raise ResolveError("no-base-dir", f"{ref.raw}: file: references need the config's directory")
        return FileResolver(base_dir).resolve(ref)
    if registry is None:
        raise ResolveError("no-registry", f"{ref.raw}: no registry is configured")
    return registry.resolve(ref)
