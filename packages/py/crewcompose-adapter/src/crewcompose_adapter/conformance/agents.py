"""The agent/v1 conformance scenarios: one agent, its turns, tools, hooks and guards."""

from __future__ import annotations

import asyncio
import base64
import json
import tempfile
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from crewcompose import DirectoryRegistry

from ..adapter import HarnessAdapter, HarnessSession, SessionPlan, ToolContext
from ..capabilities import Capability, budget_issues, unsupported_issues
from ..context import TranscriptItem
from ..handlers import GuardDecision, HandlerRegistry, PolicyEvent
from ..load import load_agent
from ..media import FilePart, Part, TextPart, file_parts, parts_from_json
from ..runtime import Agent, TurnResult, create_agent
from ..types import ResolvedAgent
from .scripted import CONFORMANCE_DIR, AdapterFactory, ScriptedModel, _check, _parse, scenario_files, start_fake_remote
from .sources import check_source_expectations, register_fake_sources, watch_harness


class _RecordingAdapter:
    """The adapter under test, keeping each session plan it is given (the first is the scenario's session)."""

    def __init__(self, inner: HarnessAdapter) -> None:
        self._inner = inner
        self.plans: list[SessionPlan] = []

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)

    async def create_session(self, plan: SessionPlan) -> HarnessSession:
        self.plans.append(plan)
        return await self._inner.create_session(plan)


def _record_of(event: PolicyEvent) -> str:
    name = event.tool if event.tool is not None else event.memory if event.memory is not None else event.knowledge
    if name is not None:
        subject = f":{f'{event.mcp}/' if event.mcp is not None else ''}{name}"
    else:
        subject = f":{','.join(event.component)}" if event.component is not None else ""
    error = ":is_error" if event.data.get("is_error") is True else ""
    return f"{event.name}{subject}={event.verdict}{error}"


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
    directory = Path(tempfile.mkdtemp(prefix="crewcompose-conformance-"))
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

    def touch(args: dict[str, Any], _ctx: ToolContext) -> str:
        runs.append({"tool": "touch", "args": args})
        return f"touched: {args.get('path')}"

    def fetch(args: dict[str, Any], _ctx: ToolContext) -> str:
        runs.append({"tool": "fetch", "args": args})
        return f"fetched: {args.get('url')}"

    def show_secrets(args: dict[str, Any], ctx: ToolContext) -> str:
        runs.append({"tool": "show_secrets", "args": args})
        return f"secrets: {','.join(sorted(ctx.secrets)) or 'none'}"

    async def sleep(args: dict[str, Any], _ctx: ToolContext) -> str:
        # Cancelled (by a wall-clock limit) like any awaited call.
        runs.append({"tool": "sleep", "args": args})
        await asyncio.sleep(float(args["ms"]) / 1000)
        return "slept"

    def count_items(items: list[TranscriptItem], _config: dict[str, Any]) -> str:
        return f"[summary of {len(items)} items]"

    def snapshot(args: dict[str, Any], _ctx: ToolContext) -> list[Part]:
        runs.append({"tool": "snapshot", "args": args})
        return [
            TextPart("snapshot taken"),
            FilePart("image/png", data=bytes([0x89, 0x50, 0x4E, 0x47]), name="snapshot.png"),
        ]

    def measure(args: dict[str, Any], _ctx: ToolContext) -> str:
        runs.append({"tool": "measure", "args": args})
        return f"measured {len(base64.b64decode(str(args.get('photo'))))} bytes"

    async def fetch_media(_url: str, _part: FilePart) -> bytes:
        return b"fetched"

    approve_answer = scenario.get("approve")

    def approve(_request: Any) -> bool:
        nonlocal approvals
        approvals += 1
        return bool(approve_answer)

    sources = register_fake_sources(handlers, scenario)
    model = ScriptedModel()
    model.serve(scenario.get("models"))
    adapter = _RecordingAdapter(
        watch_harness(_without_parts(factory(model), scenario.get("harness_lacks") or []), sources)
    )
    expected: dict[str, Any] = dict(scenario.get("expect") or {})
    want_error: dict[str, Any] | None = expected.get("error")
    # A part the adapter declares unsupported must be refused up front, never dropped.
    # `registry: true` resolves registry references against the repository's registry/ (for ui@1 and its libraries).
    registry = (
        DirectoryRegistry(CONFORMANCE_DIR.parent / "registry", default_registry="crewcompose")
        if scenario.get("registry")
        else None
    )
    try:
        loaded = load_agent(config, handlers=handlers.catalog(), registry=registry)
    except Exception:
        loaded = None
    refused = loaded is not None and (
        _unsupported_anywhere(loaded, adapter) or bool(budget_issues(loaded.limits, getattr(adapter, "crew", None)))
    )
    # Parts the scenario exercises: an adapter that marks one unsupported must refuse the agent at load time instead.
    required = any(
        part in adapter.capabilities and adapter.capabilities[part].support == "unsupported"
        for part in scenario.get("requires") or []
    )
    if required or ((want_error or {}).get("at") != "create" and refused):
        want_error = {"at": "create", "type": "UnsupportedFeatureError"}

    def check_error(at: str, error: BaseException | None) -> bool:
        """True when the scenario expected this error here (and it matched)."""
        if want_error is None or want_error.get("at") != at:
            if error is not None:
                raise error
            return False
        _check(error is not None, f"expected {want_error['type']} at {at}, but it succeeded")
        assert error is not None
        _check(
            type(error).__name__ == want_error["type"],
            f"expected {want_error['type']} at {at}, got {type(error).__name__}: {error}",
        )
        if want_error.get("message_contains"):
            _check(
                want_error["message_contains"] in str(error),
                f"error should mention {want_error['message_contains']!r}: {error}",
            )
        return True

    async def create() -> Agent:
        return await create_agent(
            config,
            adapter,
            handlers=handlers,
            sessions=sources.store(),
            tools={
                "echo": echo,
                "add": add,
                "show_params": show_params,
                "fail": fail,
                "touch": touch,
                "fetch": fetch,
                "show_secrets": show_secrets,
                "sleep": sleep,
                "snapshot": snapshot,
                "measure": measure,
            },
            summarizers={"count-items": count_items},
            approve=approve if approve_answer is not None else None,
            secrets=lambda name: "conformance-secret" if name == "TEST_TOKEN" else None,
            ignore_extensions=scenario.get("ignore_extensions") or [],
            on_hook_error=lambda failure: hook_failures.append(failure.handler),
            workspace_root=directory,
            registry=registry,
            fetch_media=fetch_media if scenario.get("fetch_media") else None,
        )

    try:
        agent = await create()
        create_error = None
    except Exception as error:
        agent, create_error = None, error
    if check_error("create", create_error):
        return
    assert agent is not None
    if "notices" in expected:
        notices = [f"{n.part} {n.pointer}" for n in agent.notices]
        _check(notices == expected["notices"], f"notices {notices}, expected {expected['notices']}")

    setup = scenario.get("session") or {}
    try:
        session = await agent.start_session(setup.get("params") or {}, identity=setup.get("identity"))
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
            if "restart" in turn:
                # Close the session and resume it by id on a newly created agent: a restart.
                restart = turn["restart"] or {}
                await session.close()
                if "prompt" in restart:
                    config.write_text(json.dumps({**scenario["agent"], "prompt": restart["prompt"]}), encoding="utf-8")
                agent = await create()
                try:
                    session = await agent.resume_session(session.id, allow_changed=bool(restart.get("allow_changed")))
                except Exception as error:
                    if not want.get("error"):
                        raise
                    _check(
                        type(error).__name__ == want["error"],
                        f"{where}: expected {want['error']}, got {type(error).__name__}: {error}",
                    )
                    return
                _check(not want.get("error"), f"{where}: expected {want.get('error')}")
                continue
            if "dispatch" in turn:
                decision = await session.dispatch(turn["dispatch"]["event"], turn["dispatch"].get("data") or {})
                if "verdict" in want:
                    _check(
                        decision.verdict == want["verdict"],
                        f"{where}: verdict {decision.verdict}, expected {want['verdict']}",
                    )
                continue
            try:
                result = await session.turn(_turn_input(turn))
            except Exception as error:
                if not want.get("error"):
                    raise
                _check(
                    type(error).__name__ == want["error"],
                    f"{where}: expected {want['error']}, got {type(error).__name__}: {error}",
                )
                continue
            _check(not want.get("error"), f"{where}: expected {want.get('error')}")
            if "status" in want:
                _check(
                    result.status == want["status"],
                    f"{where}: status {result.status} ({result}), expected {want['status']}",
                )
            if "text" in want:
                _check(
                    (result.text or "").strip() == want["text"],
                    f"{where}: text {result.text!r}, expected {want['text']!r}",
                )
            if "reason_contains" in want:
                _check(want["reason_contains"] in (result.reason or ""), f"{where}: reason {result.reason!r}")
            _check_output(want, result, where)
            if "ended" in want:
                _check(result.ended == want["ended"], f"{where}: ended {result.ended}, expected {want['ended']}")
            if "limit" in want:
                _check(result.limit == want["limit"], f"{where}: limit {result.limit}, expected {want['limit']}")
            if "error_class" in want:
                _check(
                    result.error == want["error_class"],
                    f"{where}: error class {result.error}, expected {want['error_class']}",
                )
            if "model" in want:
                got_model = result.model if result.status == "ok" else None
                _check(got_model == want["model"], f"{where}: model {got_model}, expected {want['model']}")
            if "switches" in want:
                made = [{"from": s.from_, "to": s.to, "reason": s.reason} for s in result.switches or []]
                _check(made == want["switches"], f"{where}: switches {made}, expected {want['switches']}")
            if "parts" in want:
                got = [p.media_type for p in file_parts(result.parts or [])] if result.status == "ok" else None
                _check(got == want["parts"], f"{where}: parts {got}, expected {want['parts']}")
            _check(
                model.pending == 0,
                f"{where}: the harness did not consume the whole script ({model.pending} steps left)",
            )
    finally:
        await session.close()

    await check_source_expectations(expected, sources, agent, session.id, [*model.history, *model.system_prompts])
    if "tool_runs" in expected:
        _check(runs == expected["tool_runs"], f"tool runs {runs}, expected {expected['tool_runs']}")
    if "records" in expected:
        _check(records == expected["records"], f"hook records {records}, expected {expected['records']}")
    if "approvals" in expected:
        _check(approvals == expected["approvals"], f"approvals {approvals}, expected {expected['approvals']}")
    if "model_calls" in expected:
        _check(model.calls == expected["model_calls"], f"model calls {model.calls}, expected {expected['model_calls']}")
    if "hook_failures" in expected:
        _check(
            hook_failures == expected["hook_failures"],
            f"hook failures {hook_failures}, expected {expected['hook_failures']}",
        )
    if "session" in expected:
        _check(bool(adapter.plans), "the harness was never given a session")
        plan, want = adapter.plans[0], expected["session"]
        for key, names in (
            ("tools", [t.name for t in plan.tools]),
            ("mcp", [m.name for m in plan.mcp]),
            ("skills", [k.name for k in plan.skills]),
        ):
            if key in want:
                _check(names == want[key], f"session {key} {names}, expected {want[key]}")
        for name, text in (want.get("tool_descriptions") or {}).items():
            got = next((t.description for t in plan.tools if t.name == name), None)
            _check(got == text, f'tool "{name}" description {got!r}, expected {text!r}')
    context = "\n".join(model.contexts[-1] if model.contexts else [])
    for text in expected.get("model_context_contains") or []:
        _check(text in context, f"the last model call should have been sent {text!r}; it was sent:\n{context}")
    for text in expected.get("model_context_lacks") or []:
        _check(text not in context, f"the last model call should not have been sent {text!r}; it was sent:\n{context}")
    seen = "\n".join(model.seen)
    for text in expected.get("model_saw") or []:
        _check(text in seen, f"the model should have seen {text!r}; it saw:\n{seen}")
    for text in expected.get("model_did_not_see") or []:
        _check(text not in seen, f"the model should not have seen {text!r}; it saw:\n{seen}")
    for media_type in expected.get("model_saw_media") or []:
        _check(
            media_type in model.media,
            f"the model should have been shown {media_type}; it was shown {', '.join(model.media) or 'no media'}",
        )
    for media_type in expected.get("model_did_not_see_media") or []:
        _check(media_type not in model.media, f"the model should not have been shown {media_type}")
    prompts = "\n---\n".join(model.system_prompts)
    for text in expected.get("system_prompt_contains") or []:
        _check(text in prompts, f"a system prompt should contain {text!r}; got:\n{prompts}")
    # A skill is visible when the harness reported it to the fake, or listed it in a system prompt.
    for name in expected.get("skills_visible") or []:
        _check(
            name in model.skills or name in prompts,
            f"skill {name!r} should be visible; saw {sorted(model.skills)} and prompts:\n{prompts}",
        )


def _check_output(want: dict[str, Any], result: TurnResult, where: str) -> None:
    """The structured output expectations (agent/v1 §5.4): `output` exactly, the `ui` event's given fields (null: no ui event), `ui_withheld`."""
    ok = result.status == "ok"
    if "output" in want:
        _check(
            (result.output if ok else None) == want["output"],
            f"{where}: output {result.output!r}, expected {want['output']!r}",
        )
    if "ui" in want and want["ui"] is None:
        _check((result.ui if ok else None) is None, f"{where}: expected no ui event, got {result.ui!r}")
    elif "ui" in want:
        _check(ok and result.ui is not None, f"{where}: expected a ui event")
        assert result.ui is not None
        event = result.ui.to_json()
        for key, value in want["ui"].items():
            _check(event.get(key) == value, f"{where}: ui.{key} {event.get(key)!r}, expected {value!r}")
    if "ui_withheld" in want:
        withheld = ok and result.ui_withheld is not None
        _check(withheld == want["ui_withheld"], f"{where}: ui withheld {withheld}, expected {want['ui_withheld']}")


def _unsupported_anywhere(agent: ResolvedAgent, adapter: HarnessAdapter) -> bool:
    """Whether the agent, or any sub-agent it calls as a tool, uses a part the adapter cannot carry."""
    return bool(unsupported_issues(agent, adapter.capabilities)) or any(
        t.kind == "agent" and _unsupported_anywhere(t.agent, adapter) for t in agent.tools
    )


def _turn_input(turn: dict[str, Any]) -> str | list[Part]:
    """A turn's input: its text, or (with `parts`) the text as a text part followed by the wire parts."""
    if "parts" not in turn:
        return turn.get("input", "")
    text: list[Part] = [TextPart(turn["input"])] if "input" in turn else []
    return [*text, *parts_from_json(turn["parts"])]


class _WithoutParts:
    """An adapter with some capability parts marked unsupported, so the core's own refusal is exercised."""

    def __init__(self, adapter: HarnessAdapter, parts: list[str]) -> None:
        self._adapter = adapter
        self.id = adapter.id
        self.capabilities = {
            **adapter.capabilities,
            **{part: Capability("unsupported", f"the scenario removes {part}") for part in parts},
        }
        self.crew = getattr(adapter, "crew", None)

    def prepare(self, agent: ResolvedAgent) -> None:
        self._adapter.prepare(agent)

    async def create_session(self, plan: SessionPlan) -> HarnessSession:
        return await self._adapter.create_session(plan)


def _without_parts(adapter: HarnessAdapter, parts: list[str]) -> HarnessAdapter:
    return _WithoutParts(adapter, parts) if parts else adapter  # type: ignore[return-value]


def conformance_test(
    factory: AdapterFactory, *, skip: dict[str, str] | None = None, directory: Path | None = None
) -> Callable[..., Any]:
    """A pytest test, parametrized over every scenario, for an adapter factory. Assign it to a `test_*` name."""
    import pytest

    files = scenario_files(directory)
    params = [
        pytest.param(
            file, id=file.stem, marks=[pytest.mark.skip(reason=skip[file.stem])] if skip and file.stem in skip else []
        )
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
    directory = Path(tempfile.mkdtemp(prefix="crewcompose-live-"))
    config = directory / "config.yaml"
    config.write_text(
        json.dumps(
            {
                "spec": "agent/v1",
                "name": "live-smoke",
                "prompt": "You are a test agent. Always call the secret_word tool first, then reply with exactly the word it returned and nothing else.",
                "model": {"prefer": prefer or ["claude-haiku"]},
                "tools": {
                    "secret_word": {
                        "type": "function",
                        "description": "Returns the secret word.",
                        "parameters": {"type": "object", "properties": {}},
                    }
                },
                "hooks": {"before_tool_call": [{"handler": "record"}]},
            }
        ),
        encoding="utf-8",
    )
    records: list[str] = []
    handlers = HandlerRegistry().hook("record", lambda event, _config: records.append(_record_of(event)))
    agent = await create_agent(
        config, adapter, handlers=handlers, tools={"secret_word": lambda _args, _ctx: "pineapple"}
    )
    result = await agent.run("What is the secret word?")
    if result.status != "ok":
        raise RuntimeError(f"live smoke turn was {result.status}: {result.reason}")
    return LiveSmokeResult(result.text or "", records)
