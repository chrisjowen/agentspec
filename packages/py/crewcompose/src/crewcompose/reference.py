"""Reference syntax (`<kind>://<registry>/<name>[@<version>][#sha256-<hex>]`, bare names and `file:`) and version constraints."""

from __future__ import annotations

import posixpath
import re
from collections.abc import Iterable
from dataclasses import dataclass
from typing import Literal, TypeAlias, get_args

from ._jsregex import JS_WHITESPACE_CLASS

RegistryKind: TypeAlias = Literal[
    "skills",
    "prompts",
    "ext",
    "guardsets",
    "toolsets",
    "mcp",
    "knowledge",
    "schemas",
    "ui-lib",
    "agent",
    "pattern",
    "evals",
]

#: Registry reference kinds: those of agent/v1 (including `evals`, for eval suites; `schemas` for output schemas;
#: `ui-lib` for ui@1 component libraries), plus `agent` and `pattern`, which crew/v1 uses.
REGISTRY_KINDS: tuple[RegistryKind, ...] = get_args(RegistryKind)

ReferenceErrorCode: TypeAlias = Literal["invalid-reference", "reference-kind", "file-escape"]


@dataclass(frozen=True, slots=True)
class FileReference:
    raw: str
    #: Normalised POSIX path relative to the config's directory.
    path: str
    scheme: Literal["file"] = "file"


@dataclass(frozen=True, slots=True)
class RegistryReference:
    raw: str
    kind: RegistryKind
    #: None for a bare reference, which resolves against the runtime's default registry.
    registry: str | None
    name: str
    #: Version constraint as written: a full or partial semantic version.
    version: str | None = None
    #: `sha256-<hex>` content pin.
    integrity: str | None = None
    scheme: Literal["registry"] = "registry"


Reference: TypeAlias = FileReference | RegistryReference


class ReferenceParseError(ValueError):
    """A reference string that is not valid where it is written. `code` is the diagnostic code."""

    def __init__(self, code: ReferenceErrorCode, message: str) -> None:
        super().__init__(message)
        self.code: ReferenceErrorCode = code
        self.message = message


@dataclass(frozen=True, slots=True)
class ParseReferenceOptions:
    #: The registry kind the field expects. A registry reference of any other kind is rejected.
    kind: RegistryKind | None = None
    #: Accept a bare `<name>[@<version>]` (only `extensions` in agent/v1 and `pattern` in crew/v1 do).
    allow_bare: bool = False
    #: Accept only `file:` references.
    file_only: bool = False


_NAME = r"[a-z0-9][a-z0-9._-]*"
_REGISTRY = r"[a-z0-9][a-z0-9.-]*"
_VERSION = r"[0-9]+(?:\.[0-9]+(?:\.[0-9]+(?:-[0-9A-Za-z.-]+)?)?)?"
_INTEGRITY = r"sha256-[0-9a-f]{64}"

_REGISTRY_RE = re.compile(rf"([a-z][a-z-]*)://({_REGISTRY})/({_NAME})(?:@({_VERSION}))?(?:#({_INTEGRITY}))?")
_BARE_RE = re.compile(rf"({_NAME})(?:@({_VERSION}))?(?:#({_INTEGRITY}))?")
_FILE_BAD_CHAR = re.compile(f"[{JS_WHITESPACE_CLASS}#?]")
_DRIVE = re.compile(r"[A-Za-z]:")


def parse_reference(
    raw: str,
    options: ParseReferenceOptions | None = None,
    *,
    kind: RegistryKind | None = None,
    allow_bare: bool | None = None,
    file_only: bool | None = None,
) -> Reference:
    """Parse one reference string. Raises ReferenceParseError (with a diagnostic `code`) when it is invalid.

    Options come from `options` or the keyword arguments; keywords win.
    """
    opts = options or ParseReferenceOptions()
    kind = kind if kind is not None else opts.kind
    allow_bare = allow_bare if allow_bare is not None else opts.allow_bare
    file_only = file_only if file_only is not None else opts.file_only

    if raw.startswith("file:"):
        return _parse_file_reference(raw)
    if file_only:
        raise ReferenceParseError("reference-kind", f'expected a file: reference, got "{raw}"')

    match = _REGISTRY_RE.fullmatch(raw)
    if match:
        ref_kind, registry, name, version, integrity = match.groups()
        if ref_kind not in REGISTRY_KINDS:
            kinds = ", ".join(f"{k}://" for k in REGISTRY_KINDS)
            raise ReferenceParseError(
                "invalid-reference", f'unknown reference kind "{ref_kind}://" (known kinds: {kinds})'
            )
        if kind and ref_kind != kind:
            raise ReferenceParseError("reference-kind", f"expected a {kind}:// reference, got {ref_kind}://")
        return RegistryReference(
            raw=raw,
            kind=ref_kind,  # type: ignore[arg-type]  # checked against REGISTRY_KINDS above
            registry=registry,
            name=name,
            version=version,
            integrity=integrity,
        )

    if allow_bare and kind:
        bare = _BARE_RE.fullmatch(raw)
        if bare:
            name, version, integrity = bare.groups()
            return RegistryReference(raw=raw, kind=kind, registry=None, name=name, version=version, integrity=integrity)

    expected = (
        f"{kind}://<registry>/<name>[@<version>][#sha256-<hex>]"
        if kind
        else "<kind>://<registry>/<name>[@<version>][#sha256-<hex>]"
    )
    bare_hint = ", <name>[@<version>]" if allow_bare else ""
    raise ReferenceParseError(
        "invalid-reference",
        f'"{raw}" is not a valid reference (expected {expected}{bare_hint} or file:<relative path>)',
    )


def _parse_file_reference(raw: str) -> FileReference:
    rest = raw[len("file:") :]
    if rest == "":
        raise ReferenceParseError("invalid-reference", "file: reference has an empty path")
    if _FILE_BAD_CHAR.search(rest):
        raise ReferenceParseError("invalid-reference", f'file: path "{rest}" must not contain whitespace, # or ?')
    if "\\" in rest:
        raise ReferenceParseError("invalid-reference", f'file: path "{rest}" must use forward slashes')
    if rest.startswith("/") or rest.startswith("~") or _DRIVE.match(rest):
        raise ReferenceParseError("file-escape", f'file: path "{rest}" must be relative to the config\'s directory')
    normalised = posixpath.normpath(rest).rstrip("/")
    if normalised == ".." or normalised.startswith("../"):
        raise ReferenceParseError("file-escape", f'file: path "{rest}" escapes the config\'s directory')
    if normalised in (".", ""):
        raise ReferenceParseError(
            "invalid-reference", f'file: path "{rest}" must name a file or directory inside the config\'s directory'
        )
    return FileReference(raw=raw, path=normalised)


def canonical_reference(kind: RegistryKind, registry: str, name: str, version: str) -> str:
    """Canonical exact reference for a resolved registry part, e.g. `skills://skillhub/code-review@1.4.2`."""
    return f"{kind}://{registry}/{name}@{version}"


_SEMVER_RE = re.compile(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z.-]+))?")
_NUMERIC_RE = re.compile(r"[0-9]+")


@dataclass(frozen=True, slots=True)
class _SemVer:
    parts: tuple[int, int, int]
    prerelease: str | None


def _parse_semver(version: str) -> _SemVer | None:
    match = _SEMVER_RE.fullmatch(version)
    if not match:
        return None
    return _SemVer((int(match[1]), int(match[2]), int(match[3])), match[4])


def _sign(n: int) -> int:
    return (n > 0) - (n < 0)


def _compare_prerelease(a: str | None, b: str | None) -> int:
    if a == b:
        return 0
    if a is None:
        return 1
    if b is None:
        return -1
    xs = a.split(".")
    ys = b.split(".")
    for i in range(max(len(xs), len(ys))):
        if i >= len(xs):
            return -1
        if i >= len(ys):
            return 1
        x, y = xs[i], ys[i]
        xn = bool(_NUMERIC_RE.fullmatch(x))
        yn = bool(_NUMERIC_RE.fullmatch(y))
        if xn and yn:
            d = int(x) - int(y)
            if d != 0:
                return _sign(d)
        elif xn != yn:
            return -1 if xn else 1
        elif x != y:
            # JavaScript compares strings by UTF-16 code units.
            return -1 if x.encode("utf-16-be") < y.encode("utf-16-be") else 1
    return 0


def compare_versions(a: str, b: str) -> int:
    """Compare two exact semantic versions (negative, zero or positive). Invalid versions sort first."""
    x = _parse_semver(a)
    y = _parse_semver(b)
    if not x or not y:
        return 1 if x else -1 if y else 0
    for i in range(3):
        d = x.parts[i] - y.parts[i]
        if d != 0:
            return _sign(d)
    return _compare_prerelease(x.prerelease, y.prerelease)


def is_exact_version(constraint: str | None) -> bool:
    """Whether a version constraint names exactly one version (`1.4.2`, `1.4.2-rc.1`) rather than a range."""
    return constraint is not None and _parse_semver(constraint) is not None


def satisfies(version: str, constraint: str | None) -> bool:
    """Whether an exact version satisfies a reference's version constraint.

    No constraint matches any release; `1` matches 1.x.y; `1.4` matches 1.4.y;
    a full version matches only itself. Pre-releases match only an exact constraint.
    """
    parsed = _parse_semver(version)
    if not parsed:
        return False
    if constraint is None:
        return parsed.prerelease is None
    if _parse_semver(constraint):
        return compare_versions(version, constraint) == 0
    if parsed.prerelease is not None:
        return False
    want = constraint.split(".")
    for i, part in enumerate(want):
        if i >= 3 or not _is_js_number(part) or parsed.parts[i] != float(part or 0):
            return False
    return True


def _is_js_number(text: str) -> bool:
    """Whether Number(text) is finite, for the digit strings a version constraint can hold."""
    return text == "" or _NUMERIC_RE.fullmatch(text) is not None


def select_version(available: Iterable[str], constraint: str | None) -> str | None:
    """Highest version in `available` that satisfies `constraint`."""
    best: str | None = None
    for v in available:
        if satisfies(v, constraint) and (best is None or compare_versions(v, best) >= 0):
            best = v
    return best
