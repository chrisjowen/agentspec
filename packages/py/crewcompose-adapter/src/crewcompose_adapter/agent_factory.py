"""Build an `Agent`: load and validate its definition, then bind it to a harness adapter."""

from __future__ import annotations

import os
from collections.abc import Callable
from datetime import datetime
from typing import TYPE_CHECKING, Any, Literal

from crewcompose import Lock, RegistryResolver

from .agent_options import AgentOptions as AgentOptions
from .capabilities import CORE_PARTS, budget_issues, unsupported_issues, workspace_notices
from .context import HandlerSummarizer, Summarizer
from .errors import BindingError, UnsupportedFeatureError, UnsupportedIssue
from .extensions import DEFAULT_EXTENSION_APPLIERS, ExtensionApplier
from .handlers import HandlerRegistry
from .instrumentation import (
    Instrumentation,
    InstrumentedTarget,
    agent_blocks,
    bind_instrumentation,
    compose_observers,
    resolve_instrumentation,
)
from .load import AUTO, load_agent
from .media import MediaFetcher
from .memory.sources import check_providers, index_knowledge
from .memory.types import KnowledgeIndexer
from .policy import Approver, HookFailure, PolicyObserver
from .preflight import EnvironmentResolver, SecretResolver, assert_preflight
from .remote import RemoteOptions
from .session import Redactor
from .session_tools import needs_of
from .sessions.memory import MemorySessionStore
from .sessions.types import SessionStore
from .types import ResolvedAgent

if TYPE_CHECKING:
    from .adapter import HarnessAdapter, ToolImplementation
    from .runtime import Agent


async def create_agent(
    source: str | os.PathLike[str] | ResolvedAgent,
    adapter: HarnessAdapter,
    *,
    handlers: HandlerRegistry | None = None,
    tools: dict[str, ToolImplementation] | None = None,
    doubles: dict[str, ToolImplementation] | None = None,
    approve: Approver | None = None,
    secrets: SecretResolver | None = None,
    extensions: dict[str, ExtensionApplier] | None = None,
    ignore_extensions: list[str] | None = None,
    render_prompt: Callable[[str, dict[str, Any]], str] | None = None,
    on_hook_error: Callable[[HookFailure], None] | None = None,
    registry: RegistryResolver | None = None,
    lock: Lock | bool | str = AUTO,
    remote: RemoteOptions | None = None,
    observe: PolicyObserver | None = None,
    instrumentation: list[Instrumentation] | Literal[False] | None = None,
    sessions: SessionStore | None = None,
    knowledge_indexer: KnowledgeIndexer | None = None,
    redact: Redactor | None = None,
    now: Callable[[], datetime] | None = None,
    summarizers: dict[str, Summarizer] | None = None,
    fetch_media: MediaFetcher | None = None,
    environment: EnvironmentResolver | None = None,
    tool_secrets: dict[str, list[str]] | None = None,
    workspace_root: str | None = None,
) -> Agent:
    """Load (if given a path), validate and bind an agent to a harness.

    Fails before any session starts if the file is invalid, a handler, provider, tool
    implementation or secret is missing, or the harness cannot carry a part the agent uses.

    `instrumentation` is telemetry and run tracking for every session. By default `crewcompose_otel`
    is attached when an OTLP endpoint is configured and `crewcompose_mlops` when the file has an
    `mlops` block (see `default_instrumentation`); `False` turns both off. `environment`,
    `tool_secrets` and `workspace_root` are as for `AgentOptions` (agent/v1 §6.6, §10).
    """
    from .bindings import env_secrets
    from .runtime import Agent  # deferred: runtime.py imports create_agent from this module

    options = AgentOptions(
        adapter=adapter,
        handlers=handlers or HandlerRegistry(),
        tools=tools or {},
        doubles=doubles or {},
        approve=approve,
        secrets=secrets or env_secrets,
        extensions=extensions or {},
        ignore_extensions=ignore_extensions or [],
        render_prompt=render_prompt,
        on_hook_error=on_hook_error,
        remote=remote,
        observe=observe,
        sessions=sessions,
        knowledge_indexer=knowledge_indexer,
        redact=redact,
        now=now,
        summarizers=summarizers or {},
        fetch_media=fetch_media,
        environment=environment or os.environ.get,
        tool_secrets=tool_secrets or {},
        workspace_root=workspace_root,
    )
    definition = (
        source
        if isinstance(source, ResolvedAgent)
        else load_agent(source, registry=registry, handlers=options.handlers.catalog(), lock=lock)
    )
    options.instrumentation = resolve_instrumentation(instrumentation, agent_blocks(definition))
    return Agent.bind(definition, options)


def bind_agent(cls: type[Agent], definition: ResolvedAgent, options: AgentOptions) -> Agent:
    """The body of `Agent.bind`: validate the definition against the adapter and options, then construct it."""
    appliers = {**DEFAULT_EXTENSION_APPLIERS, **options.extensions}
    issues = [
        UnsupportedIssue(
            "extensions",
            f"/{key}",
            f'no applier for the "{key}" block of {ext.ref}; register one or list it in ignore_extensions',
        )
        for ext in definition.extensions
        for key in ext.blocks
        if key not in appliers and key not in options.ignore_extensions
    ]
    issues.extend(budget_issues(definition.limits, getattr(options.adapter, "crew", None)))
    gaps = unsupported_issues(definition, options.adapter.capabilities)
    # The core carries out io, model.fallback and model.context itself, so no adapter can drop them silently.
    issues.extend(issue for issue in gaps if issue.part in CORE_PARTS)
    # A workspace the harness cannot enforce is refused here too, whatever the adapter's own prepare checks: never silently weakened.
    issues.extend(issue for issue in gaps if issue.part.startswith("workspace."))
    if issues:
        raise UnsupportedFeatureError(options.adapter.id, issues)
    summarizer = definition.model.context.summarizer if definition.model and definition.model.context else None
    if isinstance(summarizer, HandlerSummarizer) and summarizer.handler not in options.summarizers:
        raise BindingError(f'no summariser "{summarizer.handler}" (model.context.summarizer.handler) is registered')
    missing = [
        t.name
        for t in definition.tools
        if t.kind == "function" and t.name not in options.tools and t.name not in options.doubles
    ]
    if missing:
        raise BindingError(
            f"no implementation for tool{'s' if len(missing) > 1 else ''} {', '.join(repr(m) for m in missing)}"
        )
    check_providers(definition, options.handlers)
    sessions = options.sessions if options.sessions is not None else MemorySessionStore()
    if definition.session is not None and definition.session.durable and not sessions.durable:
        raise BindingError(
            f'agent "{definition.name}" asks for durable sessions (session.durable: true), but the session store is not durable'
        )
    # Pre-flight: every required secret and environment value now, all missing ones at once. Sessions fill their own copies.
    checked = assert_preflight(definition, needs_of(options))
    options.adapter.prepare(definition)
    target = InstrumentedTarget(
        kind="agent",
        name=definition.name,
        secrets=options.secrets,
        blocks={k: v for ext in definition.extensions for k, v in ext.blocks.items()},
        version=definition.version,
        agent=definition,
        lock=definition.lock,
    )
    instrumented = bind_instrumentation(options.instrumentation, target)
    sub_agents = {
        t.name: cls.bind(t.agent, options)
        for t in definition.tools
        if t.kind == "agent" and t.name not in options.doubles
    }
    notices = [
        *workspace_notices(definition, options.adapter.capabilities),
        *(
            UnsupportedIssue(part, "/" + part.replace(".", "/", 1), f"disabled: {reason}")
            for part, reason in checked.disabled.items()
        ),
    ]
    indexes = index_knowledge(definition, options.knowledge_indexer)
    return cls(
        definition,
        options,
        sub_agents,
        appliers,
        sessions,
        indexes,
        compose_observers(options.observe, instrumented),
        notices,
    )
