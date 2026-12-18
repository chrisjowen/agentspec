"""Telemetry and run tracking attached to every agent and crew a host binds: the otel@1 and mlops@1 seam."""

from __future__ import annotations

import asyncio
import contextlib
import importlib
import inspect
import os
import warnings
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any, Literal, Protocol

from crewcompose import Lock

from .errors import BindingError
from .policy import PolicyObserver, PolicyTrace
from .types import ResolvedAgent


@dataclass(frozen=True, slots=True)
class InstrumentedTarget:
    """What an instrumentation is shown of an agent (each sub-agent and crew member too) or a crew when it is bound."""

    kind: Literal["agent", "crew"]
    name: str
    #: The host's secrets: where endpoints and credentials come from.
    secrets: Callable[[str], str | None]
    #: The extension blocks the file carries, by key (`otel`, `mlops`, ...).
    blocks: dict[str, Any] = field(default_factory=dict)
    version: str | None = None
    #: The resolved agent, for agents.
    agent: ResolvedAgent | None = None
    #: The lock the file's references were held to, if any.
    lock: Lock | None = None


class Instrumentation(Protocol):
    """Telemetry or run tracking attached to every agent and crew a host binds.

    `bind` sees each agent and crew once, may refuse it by raising (a missing credential, an
    unknown exporter), and returns the observer for the events of its sessions, or None.
    """

    name: str

    def bind(self, target: InstrumentedTarget) -> PolicyObserver | None: ...


#: The bundled default extensions whose packages are imported on demand, by block key.
INSTRUMENTATION_PACKAGES = {"otel": "crewcompose_otel", "mlops": "crewcompose_mlops"}

#: Environment variables that configure an OTLP endpoint (the OpenTelemetry SDK's own).
_OTLP_ENDPOINT_VARS = (
    "OTEL_EXPORTER_OTLP_ENDPOINT",
    "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
    "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
    "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
)


def agent_blocks(agent: ResolvedAgent) -> list[dict[str, Any]]:
    """Every agent's extension blocks: the agent's, then each sub-agent's, depth first."""
    blocks: list[dict[str, Any]] = [{k: v for ext in agent.extensions for k, v in ext.blocks.items()}]
    for tool in agent.tools:
        if tool.kind == "agent":
            blocks.extend(agent_blocks(tool.agent))
    return blocks


def otel_wanted(blocks: list[dict[str, Any]], env: Mapping[str, str] | None = None) -> bool:
    """Whether OpenTelemetry has somewhere to send: an OTLP endpoint in the environment or an `otel` block's `endpoint`."""
    env = os.environ if env is None else env
    if env.get("OTEL_SDK_DISABLED", "").lower() == "true":
        return False
    if any(env.get(name) for name in _OTLP_ENDPOINT_VARS):
        return True
    return any(
        isinstance(b.get("otel"), dict) and isinstance(b["otel"].get("endpoint"), str) and b["otel"]["endpoint"] != ""
        for b in blocks
    )


_loaded: dict[str, Instrumentation | None] = {}
_warned = False


def _load(module_name: str) -> Instrumentation | None:
    if module_name not in _loaded:
        try:
            module = importlib.import_module(module_name)
        except ModuleNotFoundError as error:
            if error.name != module_name:
                raise
            _loaded[module_name] = None
        else:
            factory = getattr(module, "instrumentation", None)
            if not callable(factory):
                raise BindingError(f"{module_name} does not provide instrumentation()")
            _loaded[module_name] = factory()
    return _loaded[module_name]


def default_instrumentation(
    blocks: list[dict[str, Any]], env: Mapping[str, str] | None = None
) -> list[Instrumentation]:
    """The instrumentation a host gets without asking, for agents and crews whose extension blocks are `blocks`.

    OpenTelemetry (`crewcompose_otel`) whenever an endpoint is configured, and run tracking
    (`crewcompose_mlops`) whenever a file declares an `mlops` block. A file that asks for either when
    its package is not installed fails to bind; an endpoint in the environment alone only warns.
    """
    global _warned
    found: list[Instrumentation] = []
    if otel_wanted(blocks, env):
        otel = _load(INSTRUMENTATION_PACKAGES["otel"])
        if otel is not None:
            found.append(otel)
        elif any(isinstance(b.get("otel"), dict) for b in blocks):
            raise BindingError("an otel block names an endpoint, and crewcompose-otel is not installed")
        elif not _warned:
            _warned = True
            warnings.warn(
                "an OTLP endpoint is configured, and crewcompose-otel is not installed: agent telemetry is off",
                stacklevel=2,
            )
    if any(b.get("mlops") is not None for b in blocks):
        mlops = _load(INSTRUMENTATION_PACKAGES["mlops"])
        if mlops is None:
            raise BindingError("an mlops block asks for run tracking, and crewcompose-mlops is not installed")
        found.append(mlops)
    return found


def resolve_instrumentation(
    chosen: list[Instrumentation] | Literal[False] | None, blocks: list[dict[str, Any]]
) -> list[Instrumentation]:
    """The host's choice when it gave one (`False` for none), else `default_instrumentation`."""
    if chosen is False:
        return []
    return list(chosen) if chosen is not None else default_instrumentation(blocks)


def compose_observers(*observers: PolicyObserver | None) -> PolicyObserver | None:
    """One observer that calls each of `observers` in turn; one that raises never stops the others."""
    present = [o for o in observers if o is not None]
    if len(present) <= 1:
        return present[0] if present else None

    def observe(trace: PolicyTrace) -> Any:
        pending = []
        for observer in present:
            with contextlib.suppress(Exception):  # an observer never changes the outcome
                result = observer(trace)
                if inspect.isawaitable(result):
                    pending.append(result)
        return asyncio.gather(*pending, return_exceptions=True) if pending else None

    return observe


def bind_instrumentation(instrumentation: list[Instrumentation], target: InstrumentedTarget) -> PolicyObserver | None:
    """Bind every instrumentation to one target and compose their observers."""
    return compose_observers(*(i.bind(target) for i in instrumentation))
