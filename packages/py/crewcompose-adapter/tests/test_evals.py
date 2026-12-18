import asyncio
import io
import json
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any

import pytest

from crewcompose import DirectoryRegistry, validate_eval_report_schema
from crewcompose.cli import run as crewcompose_cli
from crewcompose_adapter import (
    MISSING,
    HandlerRegistry,
    JudgeRequest,
    JudgeResult,
    PolicyTrace,
    SessionPlan,
    create_agent,
    holds,
    json_equal,
    load_agent,
    lookup,
)
from crewcompose_adapter.conformance import REGISTRY_DIR, ScriptedModel
from crewcompose_adapter.evals import (
    EvalCase,
    EvalHost,
    ExpectContext,
    check,
    eval_main,
    keyword_judge,
    merge_fixtures,
    output_of,
    run_evals,
    sample_handlers,
)
from crewcompose_adapter.evals.types import AttemptOutcome, zero_usage
from reference_adapter import ReferenceAdapter, ReferenceSession

ROOT = Path(__file__).resolve().parents[4]
DIR_REGISTRY = DirectoryRegistry(REGISTRY_DIR, default_registry="crewcompose")
DESK = str(ROOT / "examples/support-desk/config.yaml")
REGISTRY = ["--registry", str(ROOT / "registry"), "--default-registry", "crewcompose"]


async def run_cli(*argv: str) -> tuple[int, str, str]:
    out, err = io.StringIO(), io.StringIO()
    status = await eval_main(list(argv), out, err)
    return status, out.getvalue(), err.getvalue()


def test_runtimes_ignore_evals(tmp_path: Path) -> None:
    (tmp_path / "config.yaml").write_text(
        "spec: agent/v1\nname: a\nprompt: hi\nevals: [file:./evals.yaml, file:./missing.yaml]\n"
    )
    (tmp_path / "evals.yaml").write_text(
        "spec: evals/v1\ncases: [{ id: a, input: hi, expect: [{ judge: { handler: llm-judge } }] }]\n"
    )
    agent = load_agent(tmp_path / "config.yaml", handlers=HandlerRegistry().catalog())
    assert agent.name == "a"


def test_judges_are_registered_with_the_judge_kind() -> None:
    def judge(_request: JudgeRequest, _config: dict[str, Any]) -> JudgeResult:
        return JudgeResult(True)

    handlers = HandlerRegistry().judge("tone", judge, description="Judges tone.").guard("both", lambda *_: "allow")
    handlers.judge("both", judge)
    assert handlers.get_judge("tone") is judge
    assert handlers.get_judge("both") is judge and handlers.get_guard("both") is not None
    assert handlers.get_judge("nope") is None and handlers.get_judge("both") is not None
    catalog = handlers.catalog()
    assert catalog["tone"] == {"kinds": ["judge"], "description": "Judges tone."}
    assert catalog["both"]["kinds"] == ["guard", "judge"]
    assert sample_handlers().catalog()["keyword-judge"]["kinds"] == ["judge"]


def test_conditions() -> None:
    scope = {"a": {"b": [1, {"c": None}]}, "flag": True, "n": 1}
    assert lookup(scope, "a.b.0") == 1 and lookup(scope, "a.b.1.c") is None
    assert lookup(scope, "a.b.2") is MISSING and lookup(scope, "a.x") is MISSING
    assert holds({"path": "a.b.1.c", "equals": None}, scope)
    assert not holds({"path": "a.missing", "equals": None}, scope)
    assert not holds({"path": "flag", "equals": 1}, scope) and not holds({"path": "n", "equals": True}, scope)
    assert holds({"path": "n", "equals": 1.0}, scope)
    assert holds({"path": "a.b.1.c", "exists": False}, scope) and holds({"path": "a.b", "exists": True}, scope)
    assert holds({"path": "n", "in": [2, 1]}, scope) and holds({"path": "n", "not_in": [2]}, scope)
    assert holds({"all": [{"path": "n", "equals": 1}, {"not": {"path": "flag", "equals": False}}]}, scope)
    assert holds({"any": [{"path": "n", "equals": 2}, {"path": "flag", "equals": True}]}, scope)
    items = {"xs": [{"v": 1}, {"v": 2}], "none": []}
    assert holds({"some": "xs", "where": {"path": "v", "equals": 2}}, items)
    assert not holds({"every": "xs", "where": {"path": "v", "equals": 2}}, items)
    assert not holds({"every": "none", "where": {"path": "v", "exists": True}}, items)
    assert json_equal({"a": [1, "x"]}, {"a": [1, "x"]}) and not json_equal({"a": 1}, {"a": 1, "b": 2})


def test_merge_fixtures_and_output() -> None:
    suite = {
        "tools": {"a": {"returns": 1}, "b": {"returns": 2}},
        "mcp": {"s": {"x": {"returns": 1}}},
        "human": ["approve"],
    }
    own = {"tools": {"b": {"returns": 3}}, "mcp": {"s": {"y": {"returns": 2}}}, "human": ["deny"]}
    assert merge_fixtures(suite, own) == {
        "tools": {"a": {"returns": 1}, "b": {"returns": 3}},
        "mcp": {"s": {"x": {"returns": 1}, "y": {"returns": 2}}},
        "human": ["deny"],
    }
    assert output_of('```json\n{"a": 1}\n```\n') == {"a": 1}
    assert output_of(" [1, 2] ") == [1, 2]
    assert output_of("not json") is None and output_of(None) is None


async def test_judges_fail_closed_and_report_their_scores() -> None:
    case = EvalCase("file:./e.yaml", "c", "hi", {}, {}, [], 1, 1, [])
    outcome = AttemptOutcome({"status": "ok", "text": "Sorry, refunded in 5 days."}, [], [], zero_usage(), 1)

    def bad(_request: JudgeRequest, _config: dict[str, Any]) -> Any:
        return {"score": 1}

    async def mapping(request: JudgeRequest, _config: dict[str, Any]) -> Any:
        return {"pass": request.case["id"] == "c", "label": "fine"}

    handlers = sample_handlers().judge("bad", bad).judge("mapping", mapping)
    context = ExpectContext(case, outcome, handlers)
    passed = await check(
        {"judge": {"handler": "keyword-judge", "with": {"all": ["sorry"], "any": ["days"]}}}, 0, context
    )
    assert passed == {"index": 0, "kind": "judge", "passed": True, "score": 1}
    failed = await check(
        {"judge": {"handler": "keyword-judge", "with": {"none": ["refunded"], "all": ["x"]}}}, 1, context
    )
    assert failed["passed"] is False and failed["score"] == 0
    assert failed["reason"] == 'missing "x"; contains "refunded"'
    assert (await check({"judge": {"handler": "bad"}}, 2, context))["message"] == 'judge "bad" returned no pass verdict'
    assert (await check({"judge": {"handler": "nope"}}, 3, context))["message"] == 'judge "nope" is not registered'
    assert await check({"judge": {"handler": "mapping"}}, 4, context) == {
        "index": 4,
        "kind": "judge",
        "passed": True,
        "label": "fine",
    }
    request = JudgeRequest({"id": "c", "suite": "s"}, "hi", {"text": None}, [])
    assert keyword_judge(request, {}) == JudgeResult(True, score=1)


async def test_a_judge_that_runs_past_its_timeout_fails_the_expectation_rather_than_hanging() -> None:
    case = EvalCase("file:./e.yaml", "c", "hi", {}, {}, [], 1, 1, [])
    outcome = AttemptOutcome({"status": "ok", "text": "hi"}, [], [], zero_usage(), 1)

    async def slow(_request: JudgeRequest, _config: dict[str, Any]) -> Any:
        await asyncio.sleep(5)
        return {"pass": True}

    handlers = sample_handlers().judge("slow", slow)
    context = ExpectContext(case, outcome, handlers, judge_timeout_ms=20)
    result = await check({"judge": {"handler": "slow"}}, 0, context)
    assert result["passed"] is False
    assert result["message"] == 'judge "slow" timed out after 20ms'


async def test_policy_observers_see_every_event() -> None:
    traces: list[PolicyTrace] = []
    config = ROOT / "conformance/evals/02-guards-and-people/config.yaml"
    model = ScriptedModel()
    model.push([{"tool_calls": [{"name": "delete_all", "args": {}}]}, {"text": "No."}])
    agent = await create_agent(
        config,
        ReferenceAdapter(model),
        handlers=sample_handlers(),
        tools={"refund": lambda *_: "ok", "delete_all": lambda *_: "gone"},
        observe=traces.append,
    )
    result = await agent.run("Delete it all.")
    assert result.status == "ok"
    names = [t.event.name for t in traces]
    assert names == [
        "on_session_start",
        "before_turn",
        "before_tool_call",
        "before_response",
        "after_turn",
        "on_session_end",
    ]
    denied = traces[2]
    assert (denied.event.tool, denied.decision.verdict, denied.decision.reason) == (
        "delete_all",
        "deny",
        "never delete",
    )
    assert [(g.handler, g.verdict) for g in denied.guards] == [("deny-on", "deny")]


async def test_the_cli_runs_the_support_desk_evals(tmp_path: Path) -> None:
    report_path, junit_path = tmp_path / "report.json", tmp_path / "junit.xml"
    status, out, err = await run_cli(DESK, *REGISTRY, "--report", str(report_path), "--junit", str(junit_path))
    assert (status, err) == (0, "")
    assert out.splitlines() == [
        "ok damaged-order-refund (1/1 attempts passed)",
        "ok undamaged-no-refund (1/1 attempts passed)",
        "ok refund-declined (1/1 attempts passed)",
        "ok starter-where-is-my-order (1/1 attempts passed)",
        "4/4 cases passed on reference (4 attempts)",
    ]
    report = json.loads(report_path.read_text("utf-8"))
    assert validate_eval_report_schema(report) == []
    assert report["subject"]["name"] == "support-desk" and report["subject"]["lock"].startswith("sha256-")
    assert report["summary"] == {
        "cases": 4,
        "passed": 4,
        "failed": 0,
        "attempts": 4,
        "cost_usd": 0,
        "input_tokens": 0,
        "output_tokens": 0,
    }
    first = report["cases"][0]["attempts"][0]
    assert first["model"] == {"requested": ["claude-haiku", "claude-sonnet"]}
    assert [e["kind"] for e in first["expectations"]] == [
        "tool_called",
        "guard",
        "tool_called",
        "tool_order",
        "text",
        "judge",
    ]
    asked = next(
        e for e in first["transcript"] if e.get("event") == "before_tool_call" and e.get("tool") == "refund_order"
    )
    assert asked["asked"] is True and asked["guards"] == [{"handler": "ask-on", "verdict": "ask"}]
    suites = ET.parse(junit_path).getroot()
    assert (suites.get("tests"), suites.get("failures")) == ("4", "0")
    assert [c.get("name") for c in suites.iter("testcase")] == [c["id"] for c in report["cases"]]


async def test_the_cli_reports_failures_with_exit_1(tmp_path: Path) -> None:
    config = str(ROOT / "conformance/evals/01-tools-and-text/config.yaml")
    status, out, _ = await run_cli(config, "--case", "doubled-tool", "--repeat", "2", "--model", "cheap, cheaper")
    assert status == 1
    lines = out.splitlines()
    assert lines[0] == "FAIL doubled-tool (0/2 attempts passed)"
    assert '  attempt 1: expect[6] tool_called: no matching call of "lookup" (calls: add)' in lines
    assert lines[-1] == "0/1 cases passed on reference (2 attempts)"
    status, out, _ = await run_cli(config, "--json", "--junit", str(tmp_path / "j.xml"))
    report = json.loads(out)
    assert status == 1 and validate_eval_report_schema(report) == []
    assert report["summary"]["failed"] == 2
    failure = ET.parse(tmp_path / "j.xml").getroot().find("testsuite/testcase/failure")
    assert failure is not None and failure.get("message") == "0/1 attempts passed; 1 needed"


async def test_the_cli_overrides_the_model_and_repeats() -> None:
    config = str(ROOT / "conformance/evals/02-guards-and-people/config.yaml")
    status, out, _ = await run_cli(config, "--case", "approved", "--repeat", "3", "--model", "cheap,cheaper", "--json")
    report = json.loads(out)
    assert status == 0 and report["summary"]["attempts"] == 3
    assert [a["model"] for a in report["cases"][0]["attempts"]] == [{"requested": ["cheap", "cheaper"]}] * 3
    # The conformance scenario 07 names boom-judge, which only the conformance host registers.
    status, _, err = await run_cli(str(ROOT / "conformance/evals/07-starters-and-repeats/config.yaml"))
    assert status == 2 and 'unknown judge handler "boom-judge"' in err


@pytest.mark.parametrize(
    ("argv", "message"),
    [
        ([], "eval takes exactly one agent or crew file"),
        (["--bogus", DESK], "Unknown option '--bogus'"),
        ([DESK, "--repeat", "0"], "--repeat must be a whole number from 1 to 100"),
        ([DESK, *REGISTRY, "--case", "nope"], 'no case "nope"'),
        ([str(ROOT / "conformance/evals/05-workflow/crew.yaml")], "is a crew/v2 file"),
        ([str(ROOT / "conformance/evals/06-invalid-suite/config.yaml")], 'case id "same" is used twice'),
        ([DESK, "--adapter", "no_such_module_here"], "cannot load the eval host no_such_module_here"),
    ],
)
async def test_the_cli_exits_2_on_usage_and_input_errors(argv: list[str], message: str) -> None:
    status, out, err = await run_cli(*argv)
    assert status == 2 and out == ""
    assert message in err


async def test_the_cli_loads_a_host_module(tmp_path: Path) -> None:
    module = tmp_path / "my_host.py"
    module.write_text(
        "from crewcompose_adapter.conformance import ReferenceAdapter\n"
        "from crewcompose_adapter.evals import EvalHost, sample_handlers\n"
        "async def eval_host():\n"
        "    return EvalHost(adapter=lambda model: ReferenceAdapter(model), handlers=sample_handlers())\n",
        encoding="utf-8",
    )
    status, out, err = await run_cli(DESK, *REGISTRY, "--adapter", str(module))
    assert (status, err) == (0, ""), out
    assert out.endswith("4/4 cases passed on reference (4 attempts)\n")
    (tmp_path / "not_a_host.py").write_text("host = 42\n", encoding="utf-8")
    status, _, err = await run_cli(DESK, *REGISTRY, "--adapter", str(tmp_path / "not_a_host.py"))
    assert status == 2 and "does not export an eval host" in err


async def test_the_cli_runs_a_crew_with_doubled_members() -> None:
    status, out, _ = await run_cli(str(ROOT / "examples/design-review/crew.yaml"), *REGISTRY, "--json")
    report = json.loads(out)
    assert status == 0 and validate_eval_report_schema(report) == []
    assert (report["subject"]["spec"], report["summary"]["passed"], report["summary"]["cases"]) == ("crew/v1", 2, 2)


async def test_an_attempt_a_limit_stopped_fails_even_when_its_expectations_and_caps_otherwise_hold(
    tmp_path: Path,
) -> None:
    (tmp_path / "lead.yaml").write_text("spec: agent/v1\nname: lead\nprompt: Lead.\n", encoding="utf-8")
    (tmp_path / "evals.yaml").write_text(
        "spec: evals/v1\ncases:\n  - id: stuck\n    input: Go\n    limits: { max_turns: 100 }\n    expect: [{ outcome: { status: error } }]\n",
        encoding="utf-8",
    )
    crew_path = tmp_path / "crew.yaml"
    crew_path.write_text(
        json.dumps(
            {
                "spec": "crew/v1",
                "name": "stuck-crew",
                "pattern": "orchestrator@1",
                "members": {"lead": {"agent": "file:./lead.yaml"}},
                "orchestrator": {"lead": "lead"},
                "limits": {"timeout": "50ms"},
                "evals": ["file:./evals.yaml"],
            }
        ),
        encoding="utf-8",
    )

    class SlowAdapter(ReferenceAdapter):
        async def create_session(self, plan: SessionPlan) -> ReferenceSession:
            session = await super().create_session(plan)

            async def send(text: str) -> str:
                await asyncio.sleep(5)
                return "late"

            session.send = send  # type: ignore[method-assign]
            return session

    report = await run_evals(crew_path, EvalHost(adapter=SlowAdapter(ScriptedModel()), registry=DIR_REGISTRY))
    attempt = report["cases"][0]["attempts"][0]
    assert attempt["expectations"][0]["passed"] is True
    assert attempt["limits"]["within"] is False
    assert attempt["passed"] is False


def test_crewcompose_eval_runs_through_the_validator_cli(capsys: pytest.CaptureFixture[str]) -> None:
    assert crewcompose_cli(["eval", DESK, *REGISTRY]) == 0
    assert capsys.readouterr().out.endswith("4/4 cases passed on reference (4 attempts)\n")
    assert crewcompose_cli(["eval", "--help"]) == 0
    assert capsys.readouterr().out.startswith("crewcompose eval - run the eval suites")


async def test_doubles_stand_in_for_remote_agents_and_sub_agents(tmp_path: Path) -> None:
    (tmp_path / "helper.yaml").write_text("spec: agent/v1\nname: helper\nprompt: hi\n", encoding="utf-8")
    (tmp_path / "config.yaml").write_text(
        "spec: agent/v1\nname: lead\nprompt: hi\ntools:\n"
        "  helper: { type: agent, description: Helps., ref: 'file:./helper.yaml' }\n"
        "  far: { type: agent, description: Far away., remote: { protocol: http, url: 'https://x.example', auth: { bearer: '${secret:NOPE}' } } }\n"
        "  search: { type: function, description: Searches., parameters: { type: object } }\n",
        encoding="utf-8",
    )
    model = ScriptedModel()
    model.push(
        [{"tool_calls": [{"name": "far", "args": {"prompt": "go"}}, {"name": "search", "args": {}}]}, {"text": "done"}]
    )
    doubles = {
        "helper": lambda *_: "helped",
        "far": lambda args, _ctx: f"far: {args['prompt']}",
        "search": lambda *_: [],
    }
    agent = await create_agent(
        tmp_path / "config.yaml", ReferenceAdapter(model), doubles=doubles, secrets=lambda _name: None
    )
    assert agent._sub_agents == {}
    session = await agent.start_session()
    tools = {t.name: t for t in agent.plan().tools}
    assert (tools["far"].kind, tools["helper"].kind, tools["search"].kind) == ("agent", "agent", "function")
    assert (await session.turn("go")).text == "done"
    assert model.seen == ["far: go", "[]"]
