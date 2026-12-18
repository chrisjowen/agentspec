"""Pre-flight and exposure of secrets and environment values (agent/v1 §10.3, crew/v1 §13)."""

from __future__ import annotations

import os
import re
from collections.abc import Callable
from dataclasses import dataclass, field, replace
from typing import Literal

from crewcompose import EnvironmentNeed, SecretNeed
from crewcompose.diagnostics import _collation_key

from .errors import BindingError
from .types import McpServerSpec, RemoteSpec, ResolvedAgent

#: Looks up a secret by name; None when the secret is not available.
SecretResolver = Callable[[str], "str | None"]
#: Looks up a declared environment value by name (agent/v1 §10.2); None when the host has none.
EnvironmentResolver = Callable[[str], "str | None"]


@dataclass(slots=True)
class Missing:
    """A secret or environment value that must be there before a session starts, and is not."""

    name: str
    kind: Literal["secret", "environment"]
    users: list[str]


class SecretsMissingError(BindingError):
    """Required secrets or environment values the host does not have.

    Raised before any session event fires, listing everything missing at once (agent/v1 §10.3,
    refusal `secret-missing`).
    """

    def __init__(self, agent: str, missing: list[Missing]) -> None:
        def listing(kind: str) -> str:
            return ", ".join(
                f"{m.name} ({', '.join(m.users)})" if m.users else m.name for m in missing if m.kind == kind
            )

        parts = [
            p
            for p in (
                listing("secret") and f"missing secrets {listing('secret')}",
                listing("environment") and f"missing environment {listing('environment')}",
            )
            if p
        ]
        super().__init__(f"{agent}: cannot start: {'; '.join(parts)}")
        self.agent = agent
        self.missing = missing


@dataclass(slots=True)
class Needs:
    secrets: SecretResolver
    environment: EnvironmentResolver
    #: The secrets each function-tool binding needs, by tool name: what the runtime's tool registry publishes.
    tool_secrets: dict[str, list[str]] = field(default_factory=dict)
    #: Parts a stand-in answers instead (eval doubles): a secret only they use is not needed.
    stood_in: frozenset[str] = frozenset()


@dataclass(slots=True)
class PreflightResult:
    """What pre-flight found: what is missing, and the parts an optional missing secret disables, with why."""

    missing: list[Missing] = field(default_factory=list)
    disabled: dict[str, str] = field(default_factory=dict)


@dataclass(slots=True)
class _Need:
    optional: bool
    users: dict[str, None]


#: The parts whose placeholders the runtime fills itself: an undeclared file is held only to these.
_FILLED = re.compile(r"^(?:mcp|tools|members)\.")


def secret_needs(
    agent: ResolvedAgent, tool_secrets: dict[str, list[str]] | None = None, stood_in: frozenset[str] = frozenset()
) -> dict[str, _Need]:
    """Every secret an agent needs, by name: its declared or derived set plus its tool bindings' secrets.

    A file that declares its secrets needs every declared one; an undeclared file needs only the
    secrets whose placeholders the runtime fills itself (MCP servers, tools, remote members).
    """
    needs: dict[str, _Need] = {}
    for name, need in agent.secrets.items():
        users = need.users if agent.secrets_declared else [u for u in need.users if _FILLED.match(u)]
        live = [u for u in users if u not in stood_in]
        if users and not live:
            continue  # every part that uses it is answered by a stand-in
        if agent.secrets_declared or live:
            needs[name] = _Need(need.optional, dict.fromkeys(live))
    for tool in agent.tools:
        if tool.kind != "function":
            continue
        for name in (tool_secrets or {}).get(tool.name, []):
            if agent.secrets_declared and name not in agent.secrets:
                raise BindingError(
                    f'tool "{tool.name}" needs secret {name}, which {agent.name} does not declare under secrets'
                )
            # A declared file's used_by, when it wrote one, is the least-exposure boundary: the registry cannot grant a tool a secret used_by does not name.
            used_by = agent.secrets[name].used_by if name in agent.secrets else None
            if used_by is not None and tool.part not in used_by:
                raise BindingError(
                    f'tool "{tool.name}" needs secret {name}, but {agent.name}\'s secrets.{name}.used_by does not name {tool.part}; add it to used_by'
                )
            needs.setdefault(name, _Need(False, {})).users[tool.part] = None
    return needs


def preflight(agent: ResolvedAgent, needs: Needs) -> PreflightResult:
    """Check every secret and environment value the agent needs, before `on_session_start`.

    A required one that is missing is reported; an optional one disables the parts that use it.
    """
    result = PreflightResult()
    for name, need in secret_needs(agent, needs.tool_secrets, needs.stood_in).items():
        if needs.secrets(name) is not None:
            continue
        if not need.optional:
            result.missing.append(Missing(name, "secret", sorted(need.users)))
        else:
            for part in need.users:
                result.disabled[part] = f"optional secret {name} is not available"
    for name, env in agent.environment.items():
        if needs.environment(name) is None and env.default is None:
            result.missing.append(Missing(name, "environment", list(env.users)))
    return result


def assert_preflight(agent: ResolvedAgent, needs: Needs) -> PreflightResult:
    """Raise SecretsMissingError when pre-flight found anything missing."""
    result = preflight(agent, needs)
    if result.missing:
        raise SecretsMissingError(agent.name, sorted(result.missing, key=lambda m: _collation_key(m.name)))
    return result


def assert_crew_preflight(
    name: str,
    secrets: dict[str, SecretNeed],
    environment: dict[str, EnvironmentNeed],
    members: list[tuple[str, ResolvedAgent]],
    needs: Needs,
    secrets_declared: bool = False,
) -> None:
    """A crew's pre-flight (crew/v1 §13): its own needs plus every local member's, all missing ones at once."""
    own = ResolvedAgent(
        name=name,
        prompt="",
        params={},
        tools=[],
        mcp=[],
        skills=[],
        hooks={},
        guards={},
        extensions=[],
        events=[],
        secrets=secrets,
        environment=environment,
        secrets_declared=secrets_declared,
    )
    found: dict[tuple[str, str], Missing] = {}

    def collect(missing: list[Missing], prefix: str) -> None:
        for m in missing:
            entry = found.setdefault((m.kind, m.name), Missing(m.name, m.kind, []))
            entry.users = sorted({*entry.users, *(f"{prefix}{u}" for u in m.users)})

    collect(preflight(own, needs).missing, "")
    for member, agent in members:
        collect(preflight(agent, needs).missing, f"members.{member} > ")
    if found:
        raise SecretsMissingError(name, sorted(found.values(), key=lambda m: _collation_key(m.name)))


def exposed_to(agent: ResolvedAgent, part: str, needs: Needs) -> tuple[dict[str, str], dict[str, str]]:
    """The secrets and environment values one part may see: those whose users include it (least exposure, §10.3)."""
    secrets: dict[str, str] = {}
    environment: dict[str, str] = {}
    for name, need in secret_needs(agent, needs.tool_secrets, needs.stood_in).items():
        value = needs.secrets(name) if part in need.users else None
        if value is not None:
            secrets[name] = value
    for name, env in agent.environment.items():
        value = (needs.environment(name) or env.default) if part in env.users else None
        if value is not None:
            environment[name] = value
    return secrets, environment


_SECRET = re.compile(r"\$\{secret:([A-Z][A-Z0-9_]*)\}")
_ENV = re.compile(r"\$\{env:([A-Z][A-Z0-9_]*)\}")


def fill(
    value: str,
    secrets: SecretResolver,
    where: str,
    environment: EnvironmentResolver | None = None,
    defaults: dict[str, EnvironmentNeed] | None = None,
) -> str:
    """Fill `${secret:NAME}` and `${env:NAME}` placeholders in one string."""

    def secret(match: re.Match[str]) -> str:
        found = secrets(match.group(1))
        if found is None:
            raise BindingError(f"secret {match.group(1)} (used by {where}) is not available")
        return found

    def env(match: re.Match[str]) -> str:
        key = match.group(1)
        found = environment(key) if environment is not None else None
        if found is None:
            declared = (defaults or {}).get(key)
            found = declared.default if declared is not None else None
        if found is None:
            raise BindingError(f"environment value {key} (used by {where}) is not available")
        return found

    return _ENV.sub(env, _SECRET.sub(secret, value))


def fill_remote_secrets(
    remote: RemoteSpec,
    secrets: SecretResolver,
    where: str,
    environment: EnvironmentResolver | None = None,
    defaults: dict[str, EnvironmentNeed] | None = None,
) -> RemoteSpec:
    """A copy of a remote agent's spec with its placeholders filled."""

    def f(value: str) -> str:
        return fill(value, secrets, where, environment, defaults)

    return replace(
        remote,
        card=f(remote.card) if remote.card is not None else None,
        url=f(remote.url) if remote.url is not None else None,
        bearer=f(remote.bearer) if remote.bearer is not None else None,
        headers={k: f(v) for k, v in remote.headers.items()},
    )


def fill_server(server: McpServerSpec, needs: Needs, defaults: dict[str, EnvironmentNeed]) -> McpServerSpec:
    """A copy of an MCP server entry with its placeholders filled."""
    where = f'mcp server "{server.name}"'

    def f(value: str) -> str:
        return fill(value, needs.secrets, where, needs.environment, defaults)

    if server.transport == "http":
        return replace(server, url=f(server.url or ""), headers={k: f(v) for k, v in server.headers.items()})
    return replace(
        server,
        command=f(server.command or ""),
        args=[f(a) for a in server.args],
        env={k: f(v) for k, v in server.env.items()},
    )


#: Host variables a local (stdio) MCP server may start with, besides its own `env`: enough to find and run a program, never the host's secrets.
_BASE_ENV = (
    "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL",
    "SYSTEMROOT", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT", "APPDATA", "LOCALAPPDATA", "PROGRAMFILES", "USERPROFILE",
)  # fmt: skip


def stdio_environment(env: dict[str, str]) -> dict[str, str]:
    """The environment a local MCP server starts with: a minimal base plus its own filled `env`, never another part's secrets."""
    base = {key: os.environ[key] for key in _BASE_ENV if key in os.environ}
    return {**base, **env}
