"""The harness-neutral shape of an agent after loading: every reference read and held to the lock."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal, TypeAlias

from agentspec import Lock

JsonSchema: TypeAlias = dict[str, Any]
Reasoning: TypeAlias = Literal["low", "medium", "high", "xhigh"]


@dataclass(slots=True)
class ModelPreferences:
    """`model:` after parsing: preferences only, never a provider."""

    #: Model families in order of preference, e.g. `claude-opus`.
    prefer: list[str]
    reasoning: Reasoning | None = None
    #: Smallest acceptable context window, in tokens.
    min_context: int | None = None


@dataclass(slots=True)
class FunctionToolSpec:
    """A `type: function` tool, declared in the agent or added by a tool set."""

    name: str
    description: str
    parameters: JsonSchema
    #: JSON Pointer of the declaring entry, or the tool set reference that added it.
    source: str
    kind: Literal["function"] = "function"


@dataclass(slots=True)
class AgentToolSpec:
    """A `type: agent` tool: a complete, independent sub-agent the model calls as a tool."""

    name: str
    description: str
    agent: ResolvedAgent
    source: str
    kind: Literal["agent"] = "agent"


ToolSpec: TypeAlias = FunctionToolSpec | AgentToolSpec


@dataclass(slots=True)
class McpServerSpec:
    """An MCP server entry. Strings may hold `${secret:NAME}` placeholders until a session fills them."""

    #: The server's key under `mcp`.
    name: str
    transport: Literal["http", "stdio"]
    url: str | None = None
    headers: dict[str, str] = field(default_factory=dict)
    command: str | None = None
    args: list[str] = field(default_factory=list)
    env: dict[str, str] = field(default_factory=dict)
    #: The allow-list, when the agent gives one.
    tools: list[str] | None = None
    #: The `mcp://` reference it came from, for registered servers.
    ref: str | None = None


@dataclass(slots=True)
class SkillSpec:
    """A skill part, resolved to its files."""

    #: From the SKILL.md front matter, else the reference's name.
    name: str
    ref: str
    integrity: str
    #: POSIX relative path → bytes. A single-file skill is stored as `SKILL.md`.
    files: dict[str, bytes]
    description: str | None = None


@dataclass(slots=True)
class Match:
    """`match:` with every value normalised to a list of globs."""

    tool: list[str] | None = None
    mcp: list[str] | None = None
    skill: list[str] | None = None


@dataclass(slots=True)
class HandlerEntry:
    """A hook or guard entry, with guard sets already expanded in place."""

    handler: str
    with_: dict[str, Any]
    #: JSON Pointer of the entry, or the guard set reference it came from.
    source: str
    match: Match | None = None


@dataclass(slots=True)
class ExtensionSpec:
    ref: str
    id: str
    version: str
    #: The blocks this extension owns, by key, with the agent's values for those that are present.
    blocks: dict[str, Any]
    events: list[str]


@dataclass(slots=True)
class ResolvedAgent:
    """An agent/v1 file after validation and resolution."""

    name: str
    prompt: str
    params: dict[str, JsonSchema]
    tools: list[ToolSpec]
    mcp: list[McpServerSpec]
    skills: list[SkillSpec]
    hooks: dict[str, list[HandlerEntry]]
    guards: dict[str, list[HandlerEntry]]
    extensions: list[ExtensionSpec]
    #: Every event hooks and guards may use: the core events plus those of declared extensions.
    events: list[str]
    path: str | None = None
    version: str | None = None
    description: str | None = None
    model: ModelPreferences | None = None
    lock: Lock | None = None
