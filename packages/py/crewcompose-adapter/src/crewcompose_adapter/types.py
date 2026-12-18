"""The harness-neutral shape of an agent after loading: every reference read and held to the lock."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Literal, TypeAlias

from crewcompose import Condition, EnvironmentNeed, Lock, SecretNeed, UiLibraryManifest

if TYPE_CHECKING:
    from .context import ContextPolicy
    from .fallback import FallbackRule
    from .limits import AgentLimits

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
    #: `model.fallback`: what to switch to when the model fails during a session (§5.6).
    fallback: list[FallbackRule] | None = None
    #: `model.context`: what happens near the context window (§5.7).
    context: ContextPolicy | None = None


@dataclass(slots=True)
class FunctionToolSpec:
    """A `type: function` tool, declared in the agent or added by a tool set."""

    name: str
    description: str
    parameters: JsonSchema
    #: JSON Pointer of the declaring entry, or the tool set reference that added it.
    source: str
    #: The part that declares it, as `used_by` names it: `tools.<key under tools>` (for a tool set, the `use` entry's key).
    part: str = ""
    kind: Literal["function"] = "function"
    #: Part of a session only when this holds over its params (see `agent_for_session`).
    when: Condition | None = None
    #: For an MCP server's tool that a host binds as a function (an eval double): the server's key, so guards can match on `mcp`.
    mcp: str | None = None


@dataclass(slots=True)
class AgentToolSpec:
    """A `type: agent` tool: a complete, independent sub-agent the model calls as a tool."""

    name: str
    description: str
    agent: ResolvedAgent
    source: str
    kind: Literal["agent"] = "agent"
    #: Part of a session only when this holds over its params (see `agent_for_session`).
    when: Condition | None = None


@dataclass(slots=True)
class RemoteSpec:
    """How to reach an agent someone else runs. Strings may still hold `${secret:NAME}` placeholders until a session fills them."""

    protocol: Literal["a2a", "mcp", "http"]
    headers: dict[str, str] = field(default_factory=dict)
    #: a2a: the agent card's URL.
    card: str | None = None
    #: mcp: the Streamable HTTP endpoint; http: the endpoint.
    url: str | None = None
    #: mcp: the server's tool that runs the agent.
    tool: str | None = None
    #: Sent as `Authorization: Bearer <bearer>`.
    bearer: str | None = None
    #: Per-call timeout in milliseconds.
    timeout_ms: int | None = None


@dataclass(slots=True)
class RemoteAgentToolSpec:
    """A `type: agent` tool with `remote:`: an agent someone else runs, called as a tool."""

    name: str
    description: str
    remote: RemoteSpec
    source: str
    kind: Literal["remote"] = "remote"
    #: Part of a session only when this holds over its params (see `agent_for_session`).
    when: Condition | None = None


ToolSpec: TypeAlias = FunctionToolSpec | AgentToolSpec | RemoteAgentToolSpec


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
    #: Part of a session only when this holds over its params (see `agent_for_session`).
    when: Condition | None = None
    #: Where a local server starts: the agent's workspace `cwd`, when it declares a workspace (§6.6).
    cwd: str | None = None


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
    #: Part of a session only when this holds over its params (see `agent_for_session`).
    when: Condition | None = None


@dataclass(slots=True)
class Match:
    """`match:` with every value normalised to a list of globs. `from_` (`from:`) and `to` are crew/v1's; `component` is
    ui@1's; `media` matches file parts' media types."""

    tool: list[str] | None = None
    mcp: list[str] | None = None
    skill: list[str] | None = None
    memory: list[str] | None = None
    knowledge: list[str] | None = None
    from_: list[str] | None = None
    to: list[str] | None = None
    component: list[str] | None = None
    #: Media types of the event's file parts (agent/v1 §5.5).
    media: list[str] | None = None
    #: Path globs (workspace rules) over the call's path arguments, relative to the workspace root.
    path: list[str] | None = None
    #: Narrows `path` to arguments read or written.
    access: Literal["read", "write"] | None = None
    #: Host patterns over the hosts of the call's URL arguments.
    host: list[str] | None = None


@dataclass(slots=True)
class WorkspaceSpec:
    """A `workspace` block with its defaults applied (agent/v1 §6.6)."""

    #: Relative to the host-provided root. None unless the file wrote one.
    cwd: str | None = None
    read: list[str] = field(default_factory=lambda: ["**"])
    write: list[str] = field(default_factory=list)
    deny: list[str] = field(default_factory=list)
    #: `network.allow`.
    allow: list[str] = field(default_factory=list)
    enforce: Literal["required", "best_effort"] = "required"


@dataclass(slots=True)
class HandlerEntry:
    """A hook or guard entry, with guard sets already expanded in place."""

    handler: str
    with_: dict[str, Any]
    #: JSON Pointer of the entry, or the guard set reference it came from.
    source: str
    match: Match | None = None
    #: Part of a session only when this holds over its params (see `agent_for_session`).
    when: Condition | None = None
    #: Marks a guard that `when:` may remove.
    optional: bool = False


#: A catalogue string: plain, or by BCP 47 locale (agent/v1 §3.1).
LocalizedString: TypeAlias = str | dict[str, str]

#: `metadata:` as written: catalogue information that never changes what the agent does (agent/v1 §3.1):
#: `title`, `owner`, `license`, `tags`, `icon`, `links`, `maturity`, `starter_prompts` and `default_locale`.
Metadata: TypeAlias = dict[str, Any]


@dataclass(slots=True)
class ExtensionSpec:
    ref: str
    id: str
    version: str
    #: The blocks this extension owns, by key, with the agent's values for those that are present.
    blocks: dict[str, Any]
    events: list[str]


#: Whose memory a memory is: the identity the runtime binds it to.
MemoryScope: TypeAlias = Literal["user", "agent", "crew", "tenant", "session"]


@dataclass(slots=True)
class MemorySpec:
    """A `memory:` entry, with defaults applied."""

    name: str
    #: The memory provider the runtime registers under this name.
    provider: str
    scope: MemoryScope
    read: Literal["auto", "tool"] = "tool"
    write: Literal["tool", "auto", "none"] = "none"
    #: At most this many memories per recall (default 5).
    top_k: int = 5
    with_: dict[str, Any] = field(default_factory=dict)
    description: str | None = None
    #: As written, e.g. `180d`.
    retention: str | None = None
    #: `retention` in milliseconds.
    retention_ms: int | None = None


@dataclass(frozen=True, slots=True)
class KnowledgeDocument:
    """One document of a knowledge part."""

    #: POSIX path inside the part.
    path: str
    text: str


@dataclass(slots=True)
class KnowledgePartSpec:
    """A knowledge source that is a part: its documents are hashed and locked."""

    name: str
    ref: str
    integrity: str
    documents: list[KnowledgeDocument]
    search: Literal["tool", "auto"] = "tool"
    #: At most this many results per search (default 5).
    top_k: int = 5
    description: str | None = None
    kind: Literal["part"] = "part"


@dataclass(slots=True)
class KnowledgeLiveSpec:
    """A knowledge source that is a live store, searched through a provider; not locked."""

    name: str
    provider: str
    with_: dict[str, Any] = field(default_factory=dict)
    search: Literal["tool", "auto"] = "tool"
    #: At most this many results per search (default 5).
    top_k: int = 5
    description: str | None = None
    kind: Literal["live"] = "live"


KnowledgeSpec: TypeAlias = KnowledgePartSpec | KnowledgeLiveSpec


@dataclass(frozen=True, slots=True)
class SessionPolicy:
    """The `session:` block: what the agent (or crew) asks of session persistence."""

    durable: bool = False
    retention: str | None = None


@dataclass(slots=True)
class UiLibrarySpec:
    """A ui@1 component library, resolved and held to the lock."""

    #: The reference as written in `ui.library`.
    ref: str
    #: Where it resolved: the exact version for a registry reference (`ui-lib://crewcompose/openui@1.0.0`).
    url: str
    integrity: str
    manifest: UiLibraryManifest


@dataclass(slots=True)
class JsonOutputSpec:
    """`output:` with `kind: json`: every answer is a value matching `schema`."""

    schema: JsonSchema
    #: Whether every answer must carry the output; False lets the model answer in plain text.
    require: bool = True
    #: How often the model is asked again before the turn fails with `output-invalid`.
    retries: int = 1
    #: JSON Pointer to the string field used as the answer's text.
    text: str | None = None
    kind: Literal["json"] = "json"
    #: The compiled schema, once the runtime has validated a value against it.
    compiled: Any = field(default=None, init=False, repr=False, compare=False)


@dataclass(slots=True)
class UiOutputSpec:
    """`output:` with `kind: ui`: every answer is a component tree from the ui@1 block's library."""

    library: UiLibrarySpec
    require: bool = True
    retries: int = 1
    #: The `ui.components` allow-list (globs), checked on every node.
    components: list[str] | None = None
    fallback: Literal["text", "markdown", "omit"] = "text"
    max_bytes: int = 65_536
    kind: Literal["ui"] = "ui"
    #: The library's compiled tree schema, once the runtime has validated a tree against it.
    compiled: Any = field(default=None, init=False, repr=False, compare=False)


OutputSpec: TypeAlias = JsonOutputSpec | UiOutputSpec


@dataclass(slots=True)
class ModalitySpec:
    """One modality of `io` after parsing: `true` is `ModalitySpec()`."""

    #: Media type patterns, e.g. `image/png` or `audio/*`; None means any of the modality.
    types: list[str] | None = None
    max_bytes: int | None = None
    max_parts: int | None = None


@dataclass(slots=True)
class IoDirection:
    """One direction of `io`. A modality that is None is not carried."""

    text: bool = True
    image: ModalitySpec | None = None
    audio: ModalitySpec | None = None
    video: ModalitySpec | None = None
    file: ModalitySpec | None = None


@dataclass(slots=True)
class IoSpec:
    """`io:` after parsing, with defaults applied: absent means text in, text out."""

    input: IoDirection = field(default_factory=IoDirection)
    output: IoDirection = field(default_factory=IoDirection)


@dataclass(slots=True)
class ResolvedAgent:
    """An agent/v1 file after validation and resolution.

    It still holds `{{params...}}` templates and every `when:` entry; a session's view of it, with
    templates filled and filtered entries gone, comes from `agent_for_session`.
    """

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
    #: `limits` (§7.5): bounds on each session.
    limits: AgentLimits | None = None
    #: The declared shape of every answer (§5.4), with its schema or component library resolved.
    output: OutputSpec | None = None
    lock: Lock | None = None
    #: The `prompt_ref` the prompt was read from, when the file gives one.
    prompt_ref: str | None = None
    memory: list[MemorySpec] = field(default_factory=list)
    knowledge: list[KnowledgeSpec] = field(default_factory=list)
    session: SessionPolicy | None = None
    #: The content hash of the agent file (or of the document's canonical JSON), recorded with each stored session.
    hash: str | None = None
    #: Catalogue metadata, for galleries and A2A cards. A runtime never lets it change behaviour.
    metadata: Metadata | None = None
    #: Where the agent works and what it may touch, when it declares a workspace.
    workspace: WorkspaceSpec | None = None
    #: True when the file declares its secrets; otherwise `secrets` is derived from its placeholders.
    secrets_declared: bool = False
    #: Every secret the agent needs, by name.
    secrets: dict[str, SecretNeed] = field(default_factory=dict)
    #: Every environment value the agent needs, by name.
    environment: dict[str, EnvironmentNeed] = field(default_factory=dict)
    #: What a session accepts and produces (agent/v1 §5.4).
    io: IoSpec = field(default_factory=IoSpec)
