"""Shared adapter conformance suite.

The scenarios live in the repository's `conformance/scenarios` directory as YAML, so the
TypeScript and Python runners check every adapter against the same expectations. An
adapter's tests supply a factory that builds the adapter around a ScriptedModel: a fake
model backend that answers from the scenario's script and records what the model saw.

    from agentspec_adapter.conformance import conformance_test
    test_conformance = conformance_test(lambda script: MyAdapter(model=FakeModel(script)))
"""

from __future__ import annotations

import json
import tempfile
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from agentspec import parse_yaml

from .adapter import HarnessAdapter, ToolContext
from .capabilities import unsupported_issues
from .handlers import GuardDecision, HandlerRegistry, PolicyEvent
from .load import load_agent
from .runtime import create_agent

#: The repository's conformance directory.
CONFORMANCE_DIR = Path(__file__).resolve().parents[5] / "conformance"


@dataclass(slots=True)
class ScriptedToolCall:
    name: str
    args: dict[str, Any]
    #: The MCP server key, for MCP tools; the fake maps it to the harness's tool name.
    mcp: str | None = None


@dataclass(slots=True)
class ScriptStep:
    """One model response: final text, or tool calls."""

    text: str | None = None
    tool_calls: list[ScriptedToolCall] | None = None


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
    #: Skills the harness made visible to the model.
    skills: set[str] = field(default_factory=set)

    def push(self, steps: list[dict[str, Any]]) -> None:
        for step in steps:
            calls = step.get("tool_calls")
            self._steps.append(
                ScriptStep(
                    text=step.get("text"),
                    tool_calls=[ScriptedToolCall(c["name"], c.get("args") or {}, c.get("mcp")) for c in calls] if calls else None,
                )
            )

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

    def saw_skill(self, name: str) -> None:
        self.skills.add(name)


AdapterFactory = Callable[[ScriptedModel], HarnessAdapter]


def scenario_files(directory: Path | None = None) -> list[Path]:
    return sorted((directory or CONFORMANCE_DIR / "scenarios").glob("*.yaml"))


def _record_of(event: PolicyEvent) -> str:
    subject = f":{f'{event.mcp}/' if event.mcp is not None else ''}{event.tool}" if event.tool is not None else ""
    error = ":is_error" if event.data.get("is_error") is True else ""
    return f"{event.name}{subject}={event.verdict}{error}"


class ConformanceFailure(AssertionError):
    pass


def _check(condition: bool, message: str) -> None:
    if not condition:
        raise ConformanceFailure(message)


async def run_scenario(file: Path, factory: AdapterFactory) -> None:
    """Run one scenario file against an adapter factory, raising AssertionError on any mismatch."""
    text = file.read_text(encoding="utf-8").replace("@@FIXTURES@@", str(CONFORMANCE_DIR / "fixtures"))
    parsed = parse_yaml(text)
    if parsed.diagnostics:
        raise ValueError(f"{file}: {parsed.diagnostics[0].message}")
    scenario: dict[str, Any] = parsed.value
    directory = Path(tempfile.mkdtemp(prefix="agentspec-conformance-"))
    for path, content in (scenario.get("files") or {}).items():
        (directory / path).parent.mkdir(parents=True, exist_ok=True)
        (directory / path).write_text(content, encoding="utf-8")
    config = directory / "config.yaml"
    config.write_text(json.dumps(scenario["agent"]), encoding="utf-8")  # JSON is YAML 1.2

    records: list[str] = []
    runs: list[dict[str, Any]] = []
    approvals = 0
    hook_failures: list[str] = []

    def record(event: PolicyEvent, _config: dict[str, Any]) -> None:
        records.append(_record_of(event))

    def boom(*_: Any) -> Any:
        raise RuntimeError("exploded")

    def deny_on(_event: PolicyEvent, config: dict[str, Any]) -> GuardDecision:
        reason = config.get("reason")
        return GuardDecision("deny", reason if isinstance(reason, str) else "denied by deny-on")

    handlers = (
        HandlerRegistry()
        .hook("record", record)
        .hook("boom-hook", boom)
        .guard("allow", lambda *_: "allow")
        .guard("ask-on", lambda *_: GuardDecision("ask", "needs a human"))
        .guard("deny-on", deny_on)
        .guard("boom", boom)
    )

    def echo(args: dict[str, Any], _ctx: ToolContext) -> str:
        runs.append({"tool": "echo", "args": args})
        return f"echo: {args.get('text')}"

    def add(args: dict[str, Any], _ctx: ToolContext) -> float | int:
        runs.append({"tool": "add", "args": args})
        return args["a"] + args["b"]

    def show_params(args: dict[str, Any], ctx: ToolContext) -> dict[str, Any]:
        runs.append({"tool": "show_params", "args": args})
        return ctx.params

    def fail(args: dict[str, Any], _ctx: ToolContext) -> str:
        runs.append({"tool": "fail", "args": args})
        raise RuntimeError("boom")

    approve_answer = scenario.get("approve")

    def approve(_request: Any) -> bool:
        nonlocal approvals
        approvals += 1
        return bool(approve_answer)

    model = ScriptedModel()
    adapter = factory(model)
    expected: dict[str, Any] = dict(scenario.get("expect") or {})
    want_error: dict[str, Any] | None = expected.get("error")
    # A part the adapter declares unsupported must be refused up front, never dropped.
    try:
        loaded = load_agent(config, handlers=handlers.catalog())
    except Exception:
        loaded = None
    if loaded is not None and (want_error or {}).get("at") != "create" and unsupported_issues(loaded, adapter.capabilities):
        want_error = {"at": "create", "type": "UnsupportedFeatureError"}

    def check_error(at: str, error: BaseException | None) -> bool:
        """True when the scenario expected this error here (and it matched)."""
        if want_error is None or want_error.get("at") != at:
            if error is not None:
                raise error
            return False
        _check(error is not None, f"expected {want_error['type']} at {at}, but it succeeded")
        assert error is not None
        _check(type(error).__name__ == want_error["type"], f"expected {want_error['type']} at {at}, got {type(error).__name__}: {error}")
        if want_error.get("message_contains"):
            _check(want_error["message_contains"] in str(error), f"error should mention {want_error['message_contains']!r}: {error}")
        return True

    try:
        agent = await create_agent(
            config,
            adapter,
            handlers=handlers,
            tools={"echo": echo, "add": add, "show_params": show_params, "fail": fail},
            approve=approve if approve_answer is not None else None,
            secrets=lambda name: "conformance-secret" if name == "TEST_TOKEN" else None,
            ignore_extensions=scenario.get("ignore_extensions") or [],
            on_hook_error=lambda failure: hook_failures.append(failure.handler),
        )
        create_error = None
    except Exception as error:
        agent, create_error = None, error
    if check_error("create", create_error):
        return
    assert agent is not None

    try:
        session = await agent.start_session(params=(scenario.get("session") or {}).get("params") or {})
        session_error = None
    except Exception as error:
        session, session_error = None, error
    if check_error("session", session_error):
        return
    assert session is not None

    try:
        for i, turn in enumerate(scenario.get("turns") or []):
            where = f"turn {i + 1}"
            want = turn.get("expect") or {}
            model.push(turn.get("model") or [])
            if "dispatch" in turn:
                decision = await session.dispatch(turn["dispatch"]["event"], turn["dispatch"].get("data") or {})
                if "verdict" in want:
                    _check(decision.verdict == want["verdict"], f"{where}: verdict {decision.verdict}, expected {want['verdict']}")
                continue
            try:
                result = await session.turn(turn.get("input", ""))
            except Exception as error:
                if not want.get("error"):
                    raise
                _check(type(error).__name__ == want["error"], f"{where}: expected {want['error']}, got {type(error).__name__}: {error}")
                continue
            _check(not want.get("error"), f"{where}: expected {want.get('error')}")
            if "status" in want:
                _check(result.status == want["status"], f"{where}: status {result.status} ({result}), expected {want['status']}")
            if "text" in want:
                _check((result.text or "").strip() == want["text"], f"{where}: text {result.text!r}, expected {want['text']!r}")
            if "reason_contains" in want:
                _check(want["reason_contains"] in (result.reason or ""), f"{where}: reason {result.reason!r}")
            if "ended" in want:
                _check(result.ended == want["ended"], f"{where}: ended {result.ended}, expected {want['ended']}")
            _check(model.pending == 0, f"{where}: the harness did not consume the whole script ({model.pending} steps left)")
    finally:
        await session.close()

    if "tool_runs" in expected:
        _check(runs == expected["tool_runs"], f"tool runs {runs}, expected {expected['tool_runs']}")
    if "records" in expected:
        _check(records == expected["records"], f"hook records {records}, expected {expected['records']}")
    if "approvals" in expected:
        _check(approvals == expected["approvals"], f"approvals {approvals}, expected {expected['approvals']}")
    if "model_calls" in expected:
        _check(model.calls == expected["model_calls"], f"model calls {model.calls}, expected {expected['model_calls']}")
    if "hook_failures" in expected:
        _check(hook_failures == expected["hook_failures"], f"hook failures {hook_failures}, expected {expected['hook_failures']}")
    seen = "\n".join(model.seen)
    for text in expected.get("model_saw") or []:
        _check(text in seen, f"the model should have seen {text!r}; it saw:\n{seen}")
    for text in expected.get("model_did_not_see") or []:
        _check(text not in seen, f"the model should not have seen {text!r}; it saw:\n{seen}")
    prompts = "\n---\n".join(model.system_prompts)
    for text in expected.get("system_prompt_contains") or []:
        _check(text in prompts, f"a system prompt should contain {text!r}; got:\n{prompts}")
    # A skill is visible when the harness reported it to the fake, or listed it in a system prompt.
    for name in expected.get("skills_visible") or []:
        _check(name in model.skills or name in prompts, f"skill {name!r} should be visible; saw {sorted(model.skills)} and prompts:\n{prompts}")


def conformance_test(factory: AdapterFactory, *, skip: dict[str, str] | None = None, directory: Path | None = None) -> Callable[..., Any]:
    """A pytest test, parametrized over every scenario, for an adapter factory. Assign it to a `test_*` name."""
    import pytest

    files = scenario_files(directory)
    params = [
        pytest.param(file, id=file.stem, marks=[pytest.mark.skip(reason=skip[file.stem])] if skip and file.stem in skip else [])
        for file in files
    ]

    @pytest.mark.parametrize("scenario", params)
    async def test(scenario: Path) -> None:
        await run_scenario(scenario, factory)

    return test


@dataclass(frozen=True, slots=True)
class LiveSmokeResult:
    text: str
    records: list[str]


async def live_smoke(adapter: HarnessAdapter, prefer: list[str] | None = None) -> LiveSmokeResult:
    """A one-turn check against a real model: the agent must call its `secret_word` tool
    (gated by a recording hook) and answer with the word. Adapters run it from their optional
    live tests, which skip when no API key is available."""
    directory = Path(tempfile.mkdtemp(prefix="agentspec-live-"))
    config = directory / "config.yaml"
    config.write_text(
        json.dumps(
            {
                "spec": "agent/v1",
                "name": "live-smoke",
                "prompt": "You are a test agent. Always call the secret_word tool first, then reply with exactly the word it returned and nothing else.",
                "model": {"prefer": prefer or ["claude-haiku"]},
                "tools": {"secret_word": {"type": "function", "description": "Returns the secret word.", "parameters": {"type": "object", "properties": {}}}},
                "hooks": {"before_tool_call": [{"handler": "record"}]},
            }
        ),
        encoding="utf-8",
    )
    records: list[str] = []
    handlers = HandlerRegistry().hook("record", lambda event, _config: records.append(_record_of(event)))
    agent = await create_agent(config, adapter, handlers=handlers, tools={"secret_word": lambda _args, _ctx: "pineapple"})
    result = await agent.run("What is the secret word?")
    if result.status != "ok":
        raise RuntimeError(f"live smoke turn was {result.status}: {result.reason}")
    return LiveSmokeResult(result.text or "", records)


__all__ = [
    "CONFORMANCE_DIR",
    "ConformanceFailure",
    "LiveSmokeResult",
    "ScriptStep",
    "ScriptedModel",
    "ScriptedToolCall",
    "conformance_test",
    "live_smoke",
    "run_scenario",
    "scenario_files",
]
