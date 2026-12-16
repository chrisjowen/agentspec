"""Shared adapter conformance suite.

The scenarios live in the repository's `conformance/scenarios` directory as YAML, so the
TypeScript and Python runners check every adapter against the same expectations. An
adapter's tests supply a factory that builds the adapter around a ScriptedModel: a fake
model backend that answers from the scenario's script and records what the model saw.

    from agentspec_adapter.conformance import conformance_test
    test_conformance = conformance_test(lambda script: MyAdapter(model=FakeModel(script)))
"""

from __future__ import annotations

import asyncio
import json
import shutil
import tempfile
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import httpx

from agentspec import DirectoryRegistry, parse_yaml

from .adapter import HarnessAdapter, ToolContext
from .capabilities import unsupported_issues
from .crew.load import load_crew
from .crew.runtime import CrewResult, create_crew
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
        node, str(CONFORMANCE_DIR / "fixtures" / "a2a-server.mjs"), stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE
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


async def run_scenario(file: Path, factory: AdapterFactory) -> None:
    """Run one scenario file against an adapter factory, raising AssertionError on any mismatch."""
    text = file.read_text(encoding="utf-8").replace("@@FIXTURES@@", str(CONFORMANCE_DIR / "fixtures"))
    remote = await start_fake_remote() if _parse(file, text).get("remote") else None
    try:
        if remote is not None:
            text = text.replace("@@A2A@@", remote.url)
        await _run_agent_scenario(_parse(file, text), factory)
    finally:
        if remote is not None:
            await remote.stop()


async def _run_agent_scenario(scenario: dict[str, Any], factory: AdapterFactory) -> None:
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


# ---------------------------------------------------------------- crew conformance

#: The repository's sample registry, which holds the standard patterns.
REGISTRY_DIR = CONFORMANCE_DIR.parent / "registry"


def crew_scenario_files(directory: Path | None = None) -> list[Path]:
    return scenario_files(directory or CONFORMANCE_DIR / "crews")


def _crew_record_of(event: PolicyEvent) -> str:
    """A record of one hook call in a crew: `<agent or crew name>: <event>[:<from>-><to> | :<tool>]=<verdict>`."""
    if event.from_ is not None:
        subject = f":{event.from_}->{event.to}"
    elif event.tool is not None:
        subject = f":{f'{event.mcp}/' if event.mcp is not None else ''}{event.tool}"
    else:
        subject = ""
    return f"{event.session.agent}: {event.name}{subject}={event.verdict}"


def _crew_needs(crew: dict[str, Any]) -> list[str]:
    """The capabilities a crew file asks of every adapter that runs it, by what it says."""
    needs: list[str] = []
    limits = crew.get("limits") if isinstance(crew.get("limits"), dict) else {}
    committee = crew.get("committee") if isinstance(crew.get("committee"), dict) else {}
    orchestrator = crew.get("orchestrator") if isinstance(crew.get("orchestrator"), dict) else {}
    if limits.get("budget_usd") is not None:
        needs.append("cost_reporting")
    if committee.get("parallel") is True:
        needs.append("parallel_sessions")
    if orchestrator.get("mode") == "native":
        needs.append("native_subagents")
    return needs


async def run_crew_scenario(file: Path, factory: AdapterFactory) -> None:
    """Run one crew scenario file against an adapter factory, raising AssertionError on any mismatch."""
    text = file.read_text(encoding="utf-8").replace("@@FIXTURES@@", str(CONFORMANCE_DIR / "fixtures"))
    remote = await start_fake_remote() if _parse(file, text).get("remote") else None
    try:
        if remote is not None:
            text = text.replace("@@A2A@@", remote.url)
        await _run_crew(_parse(file, text), factory, remote)
    finally:
        if remote is not None:
            await remote.stop()


async def _run_crew(scenario: dict[str, Any], factory: AdapterFactory, remote: FakeRemote | None) -> None:
    directory = Path(tempfile.mkdtemp(prefix="agentspec-crew-conformance-"))
    for path, content in (scenario.get("files") or {}).items():
        (directory / path).parent.mkdir(parents=True, exist_ok=True)
        (directory / path).write_text(content, encoding="utf-8")
    crew_path = directory / "crew.yaml"
    crew_path.write_text(json.dumps(scenario["crew"]), encoding="utf-8")  # JSON is YAML 1.2

    records: list[str] = []
    runs: list[dict[str, Any]] = []

    def deny_on(_event: PolicyEvent, config: dict[str, Any]) -> GuardDecision:
        reason = config.get("reason")
        return GuardDecision("deny", reason if isinstance(reason, str) else "denied by deny-on")

    handlers = (
        HandlerRegistry()
        .hook("record", lambda event, _config: records.append(_crew_record_of(event)))
        .guard("allow", lambda *_: "allow")
        .guard("ask-on", lambda *_: GuardDecision("ask", "needs a human"))
        .guard("deny-on", deny_on)
    )
    registry = DirectoryRegistry(REGISTRY_DIR, default_registry="agentspec")
    model = ScriptedModel()
    model.push(scenario.get("model") or [])
    adapter = factory(model)

    expected: dict[str, Any] = dict(scenario.get("expect") or {})
    if (expected.get("error") or {}).get("at") != "create":
        # A capability or part the adapter lacks must be refused up front, never dropped.
        crew_caps = getattr(adapter, "crew", None) or {}
        lacking = [c for c in _crew_needs(scenario["crew"]) if not crew_caps.get(c, False)]
        try:
            loaded = load_crew(crew_path, registry=registry, handlers=handlers.catalog())
        except Exception:
            loaded = None
        parts = loaded is not None and any(m.kind == "local" and unsupported_issues(m.agent, adapter.capabilities) for m in loaded.members)
        if lacking or parts:
            expected["error"] = {"at": "create", "type": "UnsupportedFeatureError"}
    want_error: dict[str, Any] | None = expected.get("error")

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

    def tool(name: str, impl: Callable[[dict[str, Any]], Any]) -> Callable[[dict[str, Any], ToolContext], Any]:
        def run(args: dict[str, Any], _ctx: ToolContext) -> Any:
            runs.append({"tool": name, "args": args})
            return impl(args)

        return run

    def fail(_args: dict[str, Any]) -> Any:
        raise RuntimeError("boom")

    approve_answer = scenario.get("approve")
    try:
        crew = await create_crew(
            crew_path,
            adapter,
            handlers=handlers,
            registry=registry,
            tools={
                "echo": tool("echo", lambda args: f"echo: {args.get('text')}"),
                "search": tool("search", lambda args: f"results for {args.get('q')}: https://example.com/a"),
                "fail": tool("fail", fail),
            },
            approve=(lambda _request: bool(approve_answer)) if approve_answer is not None else None,
            secrets=lambda name: "conformance-secret" if name == "TEST_TOKEN" else None,
        )
        create_error = None
    except Exception as error:
        crew, create_error = None, error
    if check_error("create", create_error):
        return
    assert crew is not None

    result: CrewResult | None = None
    try:
        try:
            result = await crew.run(scenario.get("input", ""))
            run_error = None
        except Exception as error:
            run_error = error
        check_error("run", run_error)
    finally:
        await crew.close()

    if result is not None:
        _check(model.pending == 0, f"the crew did not consume the whole script ({model.pending} steps left)")
        if "status" in expected:
            _check(result.status == expected["status"], f"status {result.status} ({result.text!r}), expected {expected['status']}")
        if "text" in expected:
            _check(result.text.strip() == expected["text"], f"text {result.text!r}, expected {expected['text']!r}")
        for part in expected.get("text_contains") or []:
            _check(part in result.text, f"the result should contain {part!r}; it was:\n{result.text}")
        if "decision" in expected:
            _check(result.decision == expected["decision"], f"decision {result.decision!r}, expected {expected['decision']!r}")
        if "votes" in expected:
            _check(result.votes == expected["votes"], f"votes {result.votes}, expected {expected['votes']}")
        if "messages" in expected:
            got = [f"{m.from_}->{m.to}" for m in result.transcript]
            want = [f"{m['from']}->{m['to']}" for m in expected["messages"]]
            _check(got == want, f"transcript {got}, expected {want}")
            for i, message in enumerate(expected["messages"]):
                content = result.transcript[i].content
                if message.get("contains") is not None:
                    _check(message["contains"] in content, f"message {i + 1} ({got[i]}) should contain {message['contains']!r}; it was:\n{content}")
                if message.get("not_contains") is not None:
                    _check(message["not_contains"] not in content, f"message {i + 1} ({got[i]}) should not contain {message['not_contains']!r}; it was:\n{content}")
    if "records" in expected:
        _check(records == expected["records"], f"hook records {records}, expected {expected['records']}")
    if "tool_runs" in expected:
        _check(runs == expected["tool_runs"], f"tool runs {runs}, expected {expected['tool_runs']}")
    if "model_calls" in expected:
        _check(model.calls == expected["model_calls"], f"model calls {model.calls}, expected {expected['model_calls']}")
    seen = "\n".join(model.seen)
    for part in expected.get("model_saw") or []:
        _check(part in seen, f"the model should have seen {part!r}; it saw:\n{seen}")
    for part in expected.get("model_did_not_see") or []:
        _check(part not in seen, f"the model should not have seen {part!r}; it saw:\n{seen}")
    prompts = "\n---\n".join(model.system_prompts)
    for part in expected.get("system_prompt_contains") or []:
        _check(part in prompts, f"a system prompt should contain {part!r}; got:\n{prompts}")
    if remote is not None and (expected.get("remote_received") or expected.get("remote_auth")):
        received = await remote.received()
        for part in expected.get("remote_received") or []:
            _check(any(part in r["text"] for r in received), f"the remote agent should have received {part!r}; it got {received}")
        if expected.get("remote_auth"):
            _check(
                bool(received) and all(r["auth"] == expected["remote_auth"] for r in received),
                f"every remote call should carry {expected['remote_auth']}; got {[r['auth'] for r in received]}",
            )


def crew_conformance_test(factory: AdapterFactory, *, skip: dict[str, str] | None = None, directory: Path | None = None) -> Callable[..., Any]:
    """A pytest test, parametrized over every crew scenario, for an adapter factory. Assign it to a `test_*` name."""
    import pytest

    params = [
        pytest.param(file, id=file.stem, marks=[pytest.mark.skip(reason=skip[file.stem])] if skip and file.stem in skip else [])
        for file in crew_scenario_files(directory)
    ]

    @pytest.mark.parametrize("scenario", params)
    async def test(scenario: Path) -> None:
        await run_crew_scenario(scenario, factory)

    return test


__all__ = [
    "CONFORMANCE_DIR",
    "REGISTRY_DIR",
    "ConformanceFailure",
    "FakeRemote",
    "LiveSmokeResult",
    "ScriptStep",
    "ScriptedModel",
    "ScriptedToolCall",
    "conformance_test",
    "crew_conformance_test",
    "crew_scenario_files",
    "live_smoke",
    "run_crew_scenario",
    "run_scenario",
    "scenario_files",
    "start_fake_remote",
]
