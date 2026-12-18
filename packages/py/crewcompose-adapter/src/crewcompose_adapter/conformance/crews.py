"""The crew/v1 conformance scenarios: every pattern, with every local member on the adapter under test."""

from __future__ import annotations

import json
import tempfile
from collections.abc import Callable
from pathlib import Path
from typing import Any

from crewcompose import DirectoryRegistry

from ..adapter import ToolContext
from ..capabilities import unsupported_issues
from ..crew.load import load_crew
from ..crew.runtime import CrewResult, create_crew
from ..handlers import GuardDecision, HandlerRegistry, PolicyEvent
from ..human import HumanDecision, HumanRequest
from ..memory.providers import InMemoryMemoryProvider
from .scripted import (
    CONFORMANCE_DIR,
    AdapterFactory,
    FakeRemote,
    ScriptedModel,
    _check,
    _parse,
    scenario_files,
    start_fake_remote,
)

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

    # parallel@1 runs its branches at once, wherever it is written.
    def parallel(value: Any) -> bool:
        if isinstance(value, list):
            return any(parallel(v) for v in value)
        if isinstance(value, dict):
            return any(
                (k == "pattern" and isinstance(v, str) and v.startswith("parallel@")) or parallel(v)
                for k, v in value.items()
            )
        return False

    if parallel(crew):
        needs.append("parallel_sessions")
    return needs


class _ScriptedHuman:
    """A human channel that answers from the scenario's decisions, in order, and remembers the questions."""

    def __init__(self, decisions: list[dict[str, Any]], asked: list[str]) -> None:
        self._queue = list(decisions)
        self._asked = asked

    async def ask(self, request: HumanRequest) -> HumanDecision:
        self._asked.append(request.question)
        if not self._queue:
            return HumanDecision("deny", "the script has no more decisions")
        d = self._queue.pop(0)
        return HumanDecision(d["verdict"], d.get("reason"), d.get("instructions"), d.get("data"))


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
    directory = Path(tempfile.mkdtemp(prefix="crewcompose-crew-conformance-"))
    for path, content in (scenario.get("files") or {}).items():
        (directory / path).parent.mkdir(parents=True, exist_ok=True)
        (directory / path).write_text(content, encoding="utf-8")
    crew_path = directory / "crew.yaml"
    crew_path.write_text(json.dumps(scenario["crew"]), encoding="utf-8")  # JSON is YAML 1.2

    records: list[str] = []
    asked: list[str] = []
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
        .gate("pass-on", lambda *_: "ask")
        .gate("approve-gate", lambda *_: "approve")
        .memory("fake", InMemoryMemoryProvider())
    )
    registry = DirectoryRegistry(REGISTRY_DIR, default_registry="crewcompose")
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
        parts = loaded is not None and any(
            m.kind == "local" and unsupported_issues(m.agent, adapter.capabilities) for m in loaded.members
        )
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
                "touch": tool("touch", lambda args: f"touched: {args.get('path')}"),
                "fail": tool("fail", fail),
            },
            approve=(lambda _request: bool(approve_answer)) if approve_answer is not None else None,
            human=_ScriptedHuman(scenario["human"], asked) if scenario.get("human") is not None else None,
            secrets=lambda name: "conformance-secret" if name == "TEST_TOKEN" else None,
            workspace_root=crew_path.parent,
        )
        create_error = None
    except Exception as error:
        crew, create_error = None, error
    if check_error("create", create_error):
        return
    assert crew is not None

    if "notices" in expected:
        notices = [f"{n.part} {n.pointer}" for n in crew.notices]
        _check(notices == expected["notices"], f"notices {notices}, expected {expected['notices']}")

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
            _check(
                result.status == expected["status"],
                f"status {result.status} ({result.text!r}), expected {expected['status']}",
            )
        if "text" in expected:
            _check(result.text.strip() == expected["text"], f"text {result.text!r}, expected {expected['text']!r}")
        for part in expected.get("text_contains") or []:
            _check(part in result.text, f"the result should contain {part!r}; it was:\n{result.text}")
        if "decision" in expected:
            _check(
                result.decision == expected["decision"],
                f"decision {result.decision!r}, expected {expected['decision']!r}",
            )
        if "votes" in expected:
            _check(result.votes == expected["votes"], f"votes {result.votes}, expected {expected['votes']}")
        if "outputs" in expected:
            _check(result.outputs == expected["outputs"], f"outputs {result.outputs}, expected {expected['outputs']}")
        if "messages" in expected:
            got = [f"{m.from_}->{m.to}" for m in result.transcript]
            want = [f"{m['from']}->{m['to']}" for m in expected["messages"]]
            _check(got == want, f"transcript {got}, expected {want}")
            for i, message in enumerate(expected["messages"]):
                content = result.transcript[i].content
                if message.get("contains") is not None:
                    _check(
                        message["contains"] in content,
                        f"message {i + 1} ({got[i]}) should contain {message['contains']!r}; it was:\n{content}",
                    )
                if message.get("not_contains") is not None:
                    _check(
                        message["not_contains"] not in content,
                        f"message {i + 1} ({got[i]}) should not contain {message['not_contains']!r}; it was:\n{content}",
                    )
    if "records" in expected:
        _check(records == expected["records"], f"hook records {records}, expected {expected['records']}")
    if "human_asked" in expected:
        want_asked = expected["human_asked"]
        _check(len(asked) == len(want_asked), f"questions put to the person: {asked}")
        for i, part in enumerate(want_asked):
            _check(part in asked[i], f"question {i + 1} should contain {part!r}; it was:\n{asked[i]}")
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
            _check(
                any(part in r["text"] for r in received),
                f"the remote agent should have received {part!r}; it got {received}",
            )
        if expected.get("remote_auth"):
            _check(
                bool(received) and all(r["auth"] == expected["remote_auth"] for r in received),
                f"every remote call should carry {expected['remote_auth']}; got {[r['auth'] for r in received]}",
            )


def crew_conformance_test(
    factory: AdapterFactory,
    *,
    skip: dict[str, str] | None = None,
    directory: Path | None = None,
    patterns: list[str] | None = None,
) -> Callable[..., Any]:
    """A pytest test, parametrized over every crew scenario, for an adapter factory. Assign it to a `test_*` name.

    `patterns` keeps only the scenarios whose crew's `pattern` is one of these (a pattern package runs its own).
    """
    import pytest

    files = crew_scenario_files(directory)
    if patterns is not None:
        files = [f for f in files if _parse(f, f.read_text(encoding="utf-8"))["crew"].get("pattern") in patterns]
    params = [
        pytest.param(
            file, id=file.stem, marks=[pytest.mark.skip(reason=skip[file.stem])] if skip and file.stem in skip else []
        )
        for file in files
    ]

    @pytest.mark.parametrize("scenario", params)
    async def test(scenario: Path) -> None:
        await run_crew_scenario(scenario, factory)

    return test
