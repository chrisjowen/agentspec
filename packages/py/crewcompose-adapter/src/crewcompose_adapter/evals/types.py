"""The shapes an eval run works with (EVALS_SPEC.md). Reports and results are plain JSON dicts."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, TypeAlias

from crewcompose import RegistryResolver

from ..adapter import HarnessAdapter, ToolImplementation
from ..crew.registry import PatternRegistry
from ..extensions import ExtensionApplier
from ..handlers import HandlerRegistry
from ..remote import RemoteOptions
from ..runtime import SecretResolver

if TYPE_CHECKING:
    from ..conformance.scripted import ScriptedModel

#: One double (EVALS_SPEC.md §3): `{when?, returns | fails | live}`, or a list of them tried in order.
Double: TypeAlias = dict[str, Any] | list[dict[str, Any]]

#: `fixtures:` as written: `tools`, `mcp`, `members`, `commands`, `human` and `secrets`.
Fixtures: TypeAlias = dict[str, Any]

#: A person's answer: `approve`, `deny` or `fix`, or `{verdict, reason?, instructions?, data?}`.
HumanAnswer: TypeAlias = str | dict[str, Any]

#: An expectation as written: a mapping with one key.
Expectation: TypeAlias = dict[str, Any]

#: The harness for an attempt: an adapter, or a factory building one around a fresh scripted model.
AdapterOrFactory: TypeAlias = "HarnessAdapter | Callable[[ScriptedModel], HarnessAdapter]"


@dataclass(slots=True)
class EvalCase:
    """A case with its suite's defaults and fixtures applied."""

    #: The `evals` reference the case came from, as written.
    suite: str
    id: str
    #: The user turns (agent/v1) or the run's input (crew/v1).
    input: Any
    params: dict[str, Any]
    fixtures: Fixtures
    #: The scripted model's steps, for adapters on a scripted model.
    script: list[dict[str, Any]]
    repeat: int
    pass_rate: float
    expect: list[Expectation]
    description: str | None = None
    workflow: str | None = None
    #: `{prefer?, reasoning?}`: replaces the subject's model preferences for the run.
    model: dict[str, Any] | None = None
    #: `{max_turns?, max_tool_calls?, max_cost_usd?, max_tokens?}`.
    limits: dict[str, Any] | None = None


@dataclass(slots=True)
class EvalHost:
    """What a run of agents needs from its host: the harness, the handlers, and the real tools `live` doubles reach."""

    #: The harness, or a factory building one around a fresh scripted model for each attempt (it
    #: then answers from the case's `script`).
    adapter: AdapterOrFactory
    #: Hook, guard, gate and judge handlers.
    handlers: HandlerRegistry | None = None
    #: Real tool implementations, used only by `live: true` doubles.
    tools: dict[str, ToolImplementation] | None = None
    #: Secrets the fixtures do not stand in for.
    secrets: SecretResolver | None = None
    extensions: dict[str, ExtensionApplier] | None = None
    ignore_extensions: list[str] | None = None
    #: crew/v1 pattern strategies (default: the installed pattern packages).
    patterns: PatternRegistry | None = None
    remote: RemoteOptions | None = None
    registry: RegistryResolver | None = None
    #: How long a `judge` expectation waits for its handler before failing it (EVALS_SPEC.md §6.4; default 60000ms).
    judge_timeout_ms: float | None = None


@dataclass(slots=True)
class AttemptOutcome:
    """What one attempt produced, before its expectations are checked."""

    #: The result object (EVALS_SPEC.md §6.1).
    result: dict[str, Any]
    #: EVALS_SPEC.md §6.2.
    transcript: list[dict[str, Any]]
    #: Each `{name, mcp?, agent, args, verdict, is_error, result?}`, as the guards saw it.
    tool_calls: list[dict[str, Any]]
    #: `{cost_usd, input_tokens, output_tokens}`.
    usage: dict[str, Any]
    turns: int
    #: `{requested?, used?}`.
    model: dict[str, Any] = field(default_factory=dict)
    #: A limit of the subject's stopped the run.
    limit_stopped: bool = False
    error: str | None = None


def zero_usage() -> dict[str, Any]:
    return {"cost_usd": 0, "input_tokens": 0, "output_tokens": 0}
