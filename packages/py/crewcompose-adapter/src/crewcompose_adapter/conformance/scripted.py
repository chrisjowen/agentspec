"""The fake model backend, the fake remote agent and the scenario files every conformance runner shares."""

from __future__ import annotations

import asyncio
import shutil
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import httpx

from crewcompose import parse_yaml

from ..adapter import HarnessAdapter
from ..fallback import ModelErrorClass
from ..media import Part, TextPart, parts_from_json

#: The repository's conformance directory.
CONFORMANCE_DIR = Path(__file__).resolve().parents[6] / "conformance"


@dataclass(slots=True)
class ScriptedToolCall:
    name: str
    args: dict[str, Any]
    #: The MCP server key, for MCP tools; the fake maps it to the harness's tool name.
    mcp: str | None = None


@dataclass(frozen=True, slots=True)
class ScriptedUsage:
    """What one scripted model call reports."""

    input: int | None = None
    output: int | None = None
    cost_usd: float | None = None


@dataclass(slots=True)
class ScriptStep:
    """One model response: final text, final message parts (wire form, base64 `data`), tool calls, or a failure
    of the given class. `usage` is what the call reports."""

    text: str | None = None
    tool_calls: list[ScriptedToolCall] | None = None
    parts: list[dict[str, Any]] | None = None
    error: ModelErrorClass | None = None
    usage: ScriptedUsage | None = None


def step_parts(step: ScriptStep) -> list[Part]:
    """A final step's response as message parts: its `parts`, or its text."""
    return parts_from_json(step.parts) if step.parts is not None else [TextPart(step.text or "")]


@dataclass(frozen=True, slots=True)
class ScriptedFamily:
    """A model family the fake serves (a scenario's `models:`): its context window, and whether it can call tools."""

    context_window: int | None = None
    tools: bool = True


@dataclass
class ScriptedModel:
    """The fake model backend every adapter's conformance test wires in. Responses are shared by a session and its sub-agents."""

    _steps: list[ScriptStep] = field(default_factory=list)
    _ids: int = 0
    #: Number of model calls answered.
    calls: int = 0
    #: Tool result texts delivered to the model.
    seen: list[str] = field(default_factory=list)
    #: System prompts the model was given.
    system_prompts: list[str] = field(default_factory=list)
    #: Prior exchanges a resumed session's model was given as messages (each input, then its output).
    history: list[str] = field(default_factory=list)
    #: Skills the harness made visible to the model.
    skills: set[str] = field(default_factory=set)
    #: The families the fake serves, when a scenario names them (`models:`); otherwise it serves any family.
    families: dict[str, ScriptedFamily] | None = None
    #: The history each model call was sent, as texts, for harnesses that report it.
    contexts: list[list[str]] = field(default_factory=list)
    #: Media types of the files the model was shown: in a turn, or in a tool result.
    media: list[str] = field(default_factory=list)

    def push(self, steps: list[dict[str, Any]]) -> None:
        for step in steps:
            calls = step.get("tool_calls")
            usage = step.get("usage")
            self._steps.append(
                ScriptStep(
                    text=step.get("text"),
                    tool_calls=[ScriptedToolCall(c["name"], c.get("args") or {}, c.get("mcp")) for c in calls]
                    if calls
                    else None,
                    parts=step.get("parts"),
                    error=step.get("error"),
                    usage=ScriptedUsage(usage.get("input"), usage.get("output"), usage.get("cost_usd"))
                    if isinstance(usage, dict)
                    else None,
                )
            )

    def serve(self, families: dict[str, dict[str, Any]] | None) -> None:
        """Serve only these families (a scenario's `models:`), or any family when None."""
        if families is not None:
            self.families = {
                name: ScriptedFamily(f.get("context_window"), f.get("tools", True)) for name, f in families.items()
            }

    def next(self) -> ScriptStep:
        """The next response. An exhausted script answers with a marker text."""
        self.calls += 1
        return self._steps.pop(0) if self._steps else ScriptStep(text="[script exhausted]")

    @property
    def pending(self) -> int:
        return len(self._steps)

    def id(self) -> str:
        """A fresh tool call id."""
        self._ids += 1
        return f"call_{self._ids}"

    def saw_tool_result(self, text: str) -> None:
        self.seen.append(text)

    def saw_system_prompt(self, text: str) -> None:
        if text not in self.system_prompts:
            self.system_prompts.append(text)

    def saw_history(self, text: str, output: str) -> None:
        """A harness seeded a session's model with a prior exchange."""
        self.history.extend([text, output])

    def saw_skill(self, name: str) -> None:
        self.skills.add(name)

    def saw_context(self, texts: list[str]) -> None:
        self.contexts.append(texts)

    def saw_media(self, media_type: str) -> None:
        self.media.append(media_type)


AdapterFactory = Callable[[ScriptedModel], HarnessAdapter]


def scenario_files(directory: Path | None = None) -> list[Path]:
    return sorted((directory or CONFORMANCE_DIR / "scenarios").glob("*.yaml"))


class ConformanceFailure(AssertionError):
    pass


def _check(condition: bool, message: str) -> None:
    if not condition:
        raise ConformanceFailure(message)


@dataclass
class FakeRemote:
    """The fake remote agent (fixtures/a2a-server.mjs), started for a scenario."""

    #: Its base URL; the agent card is at `<url>/.well-known/agent-card.json`.
    url: str
    process: asyncio.subprocess.Process

    async def received(self) -> list[dict[str, Any]]:
        """What it was sent so far: `[{method, text, auth, contextId}]`."""
        async with httpx.AsyncClient() as client:
            return (await client.get(f"{self.url}/_received")).json()

    async def stop(self) -> None:
        if self.process.returncode is None:
            self.process.terminate()
            await self.process.wait()


async def start_fake_remote() -> FakeRemote:
    """Start the fake A2A/HTTP remote agent on a free local port (needs `node`)."""
    node = shutil.which("node")
    if node is None:
        raise RuntimeError("the fake remote agent needs node on PATH")
    process = await asyncio.create_subprocess_exec(
        node,
        str(CONFORMANCE_DIR / "fixtures" / "a2a-server.mjs"),
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
    )
    assert process.stdout is not None
    line = (await asyncio.wait_for(process.stdout.readline(), 30)).decode().strip()
    if not line.startswith("ready "):
        process.kill()
        await process.wait()
        raise RuntimeError(f"the fake remote agent did not start ({process.returncode}): {line!r}")
    return FakeRemote(line[len("ready ") :].strip(), process)


def _parse(file: Path, text: str) -> dict[str, Any]:
    parsed = parse_yaml(text)
    if parsed.diagnostics:
        raise ValueError(f"{file}: {parsed.diagnostics[0].message}")
    return parsed.value
