"""Literal credentials and malformed `${secret:NAME}` placeholders."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Literal

from ._jsregex import js_regex, js_trim
from .locations import is_object, pointer


@dataclass(frozen=True, slots=True)
class SecretFinding:
    code: Literal["literal-secret", "invalid-secret-placeholder"]
    pointer: str
    message: str


#: `${secret:NAME}`; NAME is upper-case letters, digits and underscores.
_PLACEHOLDER = js_regex(r"\$\{secret:([^}]*)\}")
#: `${env:NAME}`, a non-secret value declared under `environment`.
_ENV_PLACEHOLDER = js_regex(r"\$\{env:([^}]*)\}")
_ENV_USE = js_regex(r"\$\{env:")
_SECRET_NAME = js_regex(r"^[A-Z][A-Z0-9_]*$")

#: Header/env keys whose values are credentials.
_SENSITIVE_KEY = js_regex(
    r"(authorization|(?:^|[-_])auth(?:$|[-_])|token|secret|password|passwd|api[-_]?key|apikey|credential|private[-_]?key|cookie|session)",
    ignore_case=True,
)
#: Authentication scheme words allowed around a placeholder, e.g. `Bearer ${secret:X}`.
_AUTH_SCHEMES = js_regex(r"\b(bearer|basic|token|digest)\b", ignore_case=True)
_UNRESOLVED = js_regex(r"\$\{(?!secret:|env:)[^}]*\}")
_UNRESOLVED_BEARER = js_regex(r"\$\{(?!secret:)[^}]*\}")

#: Well-known credential shapes. The message names the shape, never the value.
_TOKEN_PATTERNS = [
    ("Anthropic API key", js_regex(r"\bsk-ant-[A-Za-z0-9_-]{20,}")),
    ("OpenAI-style API key", js_regex(r"\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}")),
    ("GitHub token", js_regex(r"\bgh[pousr]_[A-Za-z0-9]{36,}")),
    ("GitHub fine-grained token", js_regex(r"\bgithub_pat_[A-Za-z0-9_]{22,}")),
    ("Slack token", js_regex(r"\bxox[abposr]-[A-Za-z0-9-]{10,}")),
    ("AWS access key id", js_regex(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b")),
    ("Google API key", js_regex(r"\bAIza[0-9A-Za-z_-]{35}\b")),
    ("private key", js_regex(r"-----BEGIN [A-Z ]*PRIVATE KEY-----")),
    ("JSON Web Token", js_regex(r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}")),
    ("credentials in a URL", js_regex(r"\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@", ignore_case=True)),
]


def _spec_of(doc: Any) -> str:
    """The document's spec with its article, for messages: "an agent/v1" or "a crew/v1"."""
    return "a crew/v1" if is_object(doc) and doc.get("spec") == "crew/v1" else "an agent/v1"


def _remote_agents(doc: Any) -> list[tuple[list[str | int], dict[str, Any]]]:
    """Every remote agent in an agent document (`tools.<name>.remote`) or a crew document (`members.<name>.remote`)."""
    out: list[tuple[list[str | int], dict[str, Any]]] = []
    if not is_object(doc):
        return out
    section = "members" if doc.get("spec") == "crew/v1" else "tools"
    entries = doc.get(section)
    if not is_object(entries):
        return out
    for name, entry in entries.items():
        if is_object(entry) and is_object(entry.get("remote")):
            out.append(([section, name, "remote"], entry["remote"]))
    return out


def _credential_maps(doc: Any) -> list[tuple[list[str | int], str, dict[str, Any]]]:
    """The string maps whose values must keep credentials in placeholders: MCP `headers` and `env`, and remote agents' `headers`."""
    out: list[tuple[list[str | int], str, dict[str, Any]]] = []
    if not is_object(doc):
        return out
    if doc.get("spec") != "crew/v1" and is_object(doc.get("mcp")):
        for server, definition in doc["mcp"].items():
            if not is_object(definition):
                continue
            for section in ("headers", "env"):
                values = definition.get(section)
                if is_object(values):
                    out.append((["mcp", server], section, values))
    for path, remote in _remote_agents(doc):
        if is_object(remote.get("headers")):
            out.append((path, "headers", remote["headers"]))
    return out


def find_secrets(doc: Any) -> list[SecretFinding]:
    """Find literal secrets and malformed `${secret:...}` placeholders.

    Every string in the document is checked for well-known credential shapes; the
    values of MCP `headers` and `env` maps and of remote agents' `headers` must also keep
    credentials in placeholders, and a remote agent's `auth.bearer` must be placeholders only.
    """
    findings: list[SecretFinding] = []

    def visit(value: str, path: list[str | int]) -> None:
        ptr = pointer(path)
        for match in _ENV_PLACEHOLDER.finditer(value):
            if not _SECRET_NAME.search(match.group(1) or ""):
                findings.append(
                    SecretFinding(
                        "invalid-secret-placeholder",
                        ptr,
                        f'environment placeholder "{match.group(0)}" must name a value as ${{env:NAME}} (NAME is A-Z, 0-9 and _)',
                    )
                )
        for match in _PLACEHOLDER.finditer(value):
            if not _SECRET_NAME.search(match.group(1) or ""):
                findings.append(
                    SecretFinding(
                        "invalid-secret-placeholder",
                        ptr,
                        f'secret placeholder "{match.group(0)}" must name a secret as ${{secret:NAME}} (NAME is A-Z, 0-9 and _)',
                    )
                )
        stripped = _ENV_PLACEHOLDER.sub("", _PLACEHOLDER.sub("", value))
        for name, pattern in _TOKEN_PATTERNS:
            if pattern.search(stripped):
                findings.append(
                    SecretFinding("literal-secret", ptr, f"looks like a literal {name}; use ${{secret:NAME}}")
                )
                break

    _visit_strings(doc, [], visit)

    for path, section, values in _credential_maps(doc):
        for key, value in values.items():
            if not isinstance(value, str):
                continue
            ptr = pointer([*path, section, key])
            unresolved = _UNRESOLVED.search(value)
            if unresolved:
                findings.append(
                    SecretFinding(
                        "invalid-secret-placeholder",
                        ptr,
                        f'"{unresolved.group(0)}" is not {_spec_of(doc)} placeholder; secrets are written ${{secret:NAME}} and environment values ${{env:NAME}}',
                    )
                )
                continue
            if _SENSITIVE_KEY.search(str(key)) and _ENV_USE.search(value):
                findings.append(
                    SecretFinding(
                        "invalid-secret-placeholder",
                        ptr,
                        f'{section} value for "{key}" is a credential; use ${{secret:NAME}}, not ${{env:NAME}}',
                    )
                )
                continue
            literal = js_trim(_AUTH_SCHEMES.sub("", _ENV_PLACEHOLDER.sub("", _PLACEHOLDER.sub("", value))))
            if _SENSITIVE_KEY.search(str(key)) and literal != "" and not any(f.pointer == ptr for f in findings):
                findings.append(
                    SecretFinding(
                        "literal-secret",
                        ptr,
                        f'{section} value for "{key}" holds a literal credential; use ${{secret:NAME}}',
                    )
                )

    # A remote agent's bearer token is a credential through and through: placeholders only.
    for path, remote in _remote_agents(doc):
        auth = remote.get("auth")
        if not is_object(auth) or not isinstance(auth.get("bearer"), str):
            continue
        bearer: str = auth["bearer"]
        ptr = pointer([*path, "auth", "bearer"])
        unresolved = _UNRESOLVED_BEARER.search(bearer)
        if unresolved:
            findings.append(
                SecretFinding(
                    "invalid-secret-placeholder",
                    ptr,
                    f'"{unresolved.group(0)}" is not {_spec_of(doc)} placeholder; secrets are written ${{secret:NAME}}',
                )
            )
        elif js_trim(_PLACEHOLDER.sub("", bearer)) != "" and not any(f.pointer == ptr for f in findings):
            findings.append(
                SecretFinding("literal-secret", ptr, "auth.bearer holds a literal credential; use ${secret:NAME}")
            )
    return findings


def _visit_strings(value: Any, path: list[str | int], visit: Callable[[str, list[str | int]], None]) -> None:
    if isinstance(value, str):
        visit(value, path)
    elif isinstance(value, list):
        for i, item in enumerate(value):
            _visit_strings(item, [*path, i], visit)
    elif is_object(value):
        for key, item in value.items():
            _visit_strings(item, [*path, key], visit)
