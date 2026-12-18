"""What an agent is bound to a harness with: its tools, handlers, secrets, session store and the rest."""

from __future__ import annotations

import os
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

from .adapter import HarnessAdapter, ToolImplementation
from .bindings import SecretResolver, env_secrets
from .context import Summarizer
from .extensions import ExtensionApplier
from .handlers import HandlerRegistry
from .instrumentation import Instrumentation
from .media import MediaFetcher
from .memory.types import KnowledgeIndexer
from .policy import Approver, HookFailure, PolicyObserver
from .preflight import EnvironmentResolver
from .remote import RemoteOptions
from .session import Redactor
from .sessions.types import SessionStore


@dataclass
class AgentOptions:
    #: The harness to run on.
    adapter: HarnessAdapter
    #: Hook and guard handlers and memory and knowledge providers. Every one the agent names must be registered.
    handlers: HandlerRegistry = field(default_factory=HandlerRegistry)
    #: Implementations of the agent's function tools (including tool-set tools), by name.
    tools: dict[str, ToolImplementation] = field(default_factory=dict)
    #: Stand-ins for tools by name, function, agent or remote alike, used instead of the implementation,
    #: sub-agent or remote agent (eval doubles). A doubled sub-agent is not bound.
    doubles: dict[str, ToolImplementation] = field(default_factory=dict)
    #: Decides guard `ask` verdicts. Without one, `ask` denies.
    approve: Approver | None = None
    #: Fills `${secret:NAME}` placeholders. Defaults to environment variables.
    secrets: SecretResolver = env_secrets
    #: Extension block appliers by block key, merged over the built-in `persona` and `emoji` ones.
    extensions: dict[str, ExtensionApplier] = field(default_factory=dict)
    #: Extension blocks the host deliberately ignores. Any other block without an applier is an error.
    ignore_extensions: list[str] = field(default_factory=list)
    #: Render the prompt further with the session's params, after its `{{params...}}` templates are filled (SPEC.md §5.2).
    render_prompt: Callable[[str, dict[str, Any]], str] | None = None
    on_hook_error: Callable[[HookFailure], None] | None = None
    #: How remote agents (`type: agent` tools with `remote:`) are reached: an HTTP client, an MCP client.
    remote: RemoteOptions | None = None
    #: Sees every event the agent's sessions evaluate (and its sub-agents'), with each guard's verdict and each hook run.
    observe: PolicyObserver | None = None
    #: Telemetry and run tracking for every session, already resolved (see `create_agent`).
    instrumentation: list[Instrumentation] = field(default_factory=list)
    #: Where sessions are kept. Default: a MemorySessionStore of this agent's own, which is not durable.
    sessions: SessionStore | None = None
    #: Builds each knowledge part's search index. Default: `lexical_indexer`.
    knowledge_indexer: KnowledgeIndexer | None = None
    #: Redacts a turn before it is stored, after filled secrets have been replaced by their placeholders.
    redact: Redactor | None = None
    #: The clock memory retention is checked against. Default: the wall clock.
    now: Callable[[], datetime] | None = None
    #: The retention a stored session records when the agent file sets none: a crew's `session.retention`, for its members.
    session_retention: str | None = None
    #: Summarisers by name, for `model.context.summarizer.handler` (§5.7). Every one the agent names must be registered.
    summarizers: dict[str, Summarizer] = field(default_factory=dict)
    #: Fetches URL parts (agent/v1 §5.5), after `before_turn` guards have seen the URL. Without one, a
    #: URL part in a turn or a tool result is refused with MediaError.
    fetch_media: MediaFetcher | None = None
    #: Supplies declared environment values (`${env:NAME}`, agent/v1 §10.2). Defaults to environment variables, then the declared default.
    environment: EnvironmentResolver = os.environ.get
    #: The secrets each function-tool binding needs, by tool name: the tool registry's half of agent/v1 §10.1.
    tool_secrets: dict[str, list[str]] = field(default_factory=dict)
    #: The root a declared workspace is relative to (a worktree, a temp dir). Default the working directory.
    workspace_root: str | None = None
