"""Port of test/workspace-secrets.test.ts (crew/v2 pre-flight is TypeScript only)."""

from __future__ import annotations

import os
from pathlib import Path

import pytest

from crewcompose_adapter import (
    BindingError,
    Capability,
    SessionPlan,
    ToolArguments,
    UnsupportedFeatureError,
    WorkspaceGuard,
    WorkspaceSpec,
    arguments_of,
    create_agent,
)
from crewcompose_adapter.conformance import ScriptedModel
from crewcompose_adapter.workspace import CallTargets
from reference_adapter import CAPABILITIES, ReferenceAdapter

WRITES = ToolArguments(paths={"path": "write"})


def bounds(**extra) -> WorkspaceSpec:
    return WorkspaceSpec(**extra)


def test_denies_a_path_that_leaves_the_root_through_a_symbolic_link(tmp_path: Path) -> None:
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "target.txt").write_text("x")
    root = tmp_path / "root"
    (root / "src").mkdir(parents=True)
    os.symlink(outside, root / "src" / "link")
    guard = WorkspaceGuard(root, [bounds(write=["**"])])
    decision = guard.check("touch", guard.targets({"path": "src/link/target.txt"}, WRITES), WRITES)
    assert decision is not None and "outside the workspace" in (decision.reason or "")
    assert guard.check("touch", guard.targets({"path": "src/a.ts"}, WRITES), WRITES) is None


def test_intersects_boundaries(tmp_path: Path) -> None:
    guard = WorkspaceGuard(
        tmp_path, [bounds(write=["**"], allow=["*.example.com"]), bounds(write=["docs/**"], allow=["api.example.com"])]
    )
    assert guard.check("touch", guard.targets({"path": "docs/a.md"}, WRITES), WRITES) is None
    decision = guard.check("touch", guard.targets({"path": "src/a.ts"}, WRITES), WRITES)
    assert decision is not None and "write of src/a.ts" in (decision.reason or "")
    assert guard.allows_url("https://api.example.com/x")
    assert not guard.allows_url("https://eu.example.com/x")


def test_resolves_paths_against_the_workspace_cwd(tmp_path: Path) -> None:
    guard = WorkspaceGuard(tmp_path, [bounds(cwd="pkg", write=["pkg/src/**"])])
    targets = guard.targets({"path": "src/a.ts"}, WRITES)
    assert guard.check("touch", targets, WRITES) is None
    assert [(t.path, t.access) for t in targets.paths] == [("pkg/src/a.ts", "write")]


def test_denies_an_unbounded_tool_only_while_required(tmp_path: Path) -> None:
    shell = ToolArguments(unbounded=True)
    assert WorkspaceGuard(tmp_path, [bounds()]).check("Bash", CallTargets(), shell) is not None
    assert WorkspaceGuard(tmp_path, [bounds(enforce="best_effort")]).check("Bash", CallTargets(), shell) is None


def test_takes_an_explicit_override_cwd_even_when_deeper(tmp_path: Path) -> None:
    guard = WorkspaceGuard(
        tmp_path, [bounds(cwd="app", write=["**"]), bounds(cwd="app/sandbox", write=["**"])], cwd="app/sandbox"
    )
    targets = guard.targets({"path": "secrets.json"}, WRITES)
    assert [(t.path, t.access) for t in targets.paths] == [("app/sandbox/secrets.json", "write")]


def test_takes_an_explicit_override_cwd_even_when_shallower(tmp_path: Path) -> None:
    guard = WorkspaceGuard(
        tmp_path, [bounds(cwd="src/app", write=["**"]), bounds(cwd="shared", write=["**"])], cwd="shared"
    )
    targets = guard.targets({"path": "secrets.json"}, WRITES)
    assert [(t.path, t.access) for t in targets.paths] == [("shared/secrets.json", "write")]


def test_keeps_the_agents_own_cwd_when_no_override_cwd_is_given(tmp_path: Path) -> None:
    guard = WorkspaceGuard(tmp_path, [bounds(cwd="app", write=["**"]), bounds(write=["**"])])
    targets = guard.targets({"path": "secrets.json"}, WRITES)
    assert [(t.path, t.access) for t in targets.paths] == [("app/secrets.json", "write")]


def test_falls_back_to_the_root_when_neither_the_agent_nor_an_override_sets_a_cwd(tmp_path: Path) -> None:
    guard = WorkspaceGuard(tmp_path, [bounds(write=["**"])])
    targets = guard.targets({"path": "secrets.json"}, WRITES)
    assert [(t.path, t.access) for t in targets.paths] == [("secrets.json", "write")]


def test_reads_path_and_url_arguments_from_a_schema() -> None:
    args = arguments_of(
        {
            "type": "object",
            "properties": {
                "from": {"type": "string", "format": "path"},
                "to": {"type": "string", "format": "path", "x-access": "write"},
                "many": {"type": "array", "items": {"type": "string", "format": "path"}},
                "url": {"type": "string", "format": "uri"},
                "text": {"type": "string"},
            },
        }
    )
    assert args == ToolArguments(paths={"from": "read", "to": "write", "many": "read"}, urls=("url",))


class _NoEgress(ReferenceAdapter):
    capabilities = {
        **CAPABILITIES,
        "workspace.network": Capability("unsupported", "This harness has no egress control."),
    }

    def prepare(self, agent) -> None:
        pass  # The core must refuse on its own, whatever the adapter checks.


def _config(tmp_path: Path, enforce: str) -> Path:
    (tmp_path / "config.yaml").write_text(
        f'spec: agent/v1\nname: a\nprompt: a\nworkspace: {{ write: ["out/**"], enforce: {enforce} }}\n'
    )
    return tmp_path / "config.yaml"


async def test_refuses_a_required_workspace_a_harness_cannot_enforce(tmp_path: Path) -> None:
    with pytest.raises(
        UnsupportedFeatureError, match=r"workspace\.network at /workspace: This harness has no egress control"
    ):
        await create_agent(_config(tmp_path, "required"), _NoEgress(ScriptedModel()))


async def test_runs_a_best_effort_workspace_and_reports_it(tmp_path: Path) -> None:
    agent = await create_agent(_config(tmp_path, "best_effort"), _NoEgress(ScriptedModel()))
    assert [f"{n.part} {n.message}" for n in agent.notices] == [
        "workspace.network not enforced: This harness has no egress control."
    ]


async def test_hands_the_harness_the_workspace_cwd(tmp_path: Path) -> None:
    seen: list[SessionPlan] = []

    class Seeing(ReferenceAdapter):
        async def create_session(self, plan: SessionPlan):
            seen.append(plan)
            return await super().create_session(plan)

    root = tmp_path / "root"
    root.mkdir()
    (tmp_path / "config.yaml").write_text("spec: agent/v1\nname: a\nprompt: a\nworkspace: { cwd: app }\n")
    agent = await create_agent(tmp_path / "config.yaml", Seeing(ScriptedModel()), workspace_root=root)
    await (await agent.start_session()).close()
    assert seen[0].workspace is not None
    assert (seen[0].workspace.root, seen[0].workspace.cwd) == (str(root), str(root / "app"))


async def test_a_sub_agent_keeps_its_own_declared_cwd(tmp_path: Path) -> None:
    seen: dict[str, SessionPlan] = {}

    class Seeing(ReferenceAdapter):
        async def create_session(self, plan: SessionPlan):
            seen[plan.agent.name] = plan
            return await super().create_session(plan)

    (tmp_path / "helper.yaml").write_text(
        'spec: agent/v1\nname: helper\nprompt: h\nworkspace: { cwd: subcwd, write: ["**"] }\n'
    )
    (tmp_path / "config.yaml").write_text(
        'spec: agent/v1\nname: parent\nprompt: p\nworkspace: { cwd: parentcwd, write: ["**"] }\n'
        'tools: { helper: { type: agent, description: Ask helper., ref: "file:./helper.yaml" } }\n'
    )
    agent = await create_agent(tmp_path / "config.yaml", Seeing(ScriptedModel()), workspace_root=tmp_path)
    helper_tool = next(t for t in agent.plan().tools if t.name == "helper")
    await helper_tool.invoke({"prompt": "hi"})
    assert seen["helper"].workspace is not None
    assert seen["helper"].workspace.cwd == str(tmp_path / "subcwd")


async def test_a_sub_agent_with_no_workspace_of_its_own_keeps_its_parents_cwd(tmp_path: Path) -> None:
    seen: dict[str, SessionPlan] = {}

    class Seeing(ReferenceAdapter):
        async def create_session(self, plan: SessionPlan):
            seen[plan.agent.name] = plan
            return await super().create_session(plan)

    (tmp_path / "helper.yaml").write_text("spec: agent/v1\nname: helper\nprompt: h\n")
    (tmp_path / "config.yaml").write_text(
        'spec: agent/v1\nname: parent\nprompt: p\nworkspace: { cwd: parentcwd, write: ["**"] }\n'
        'tools: { helper: { type: agent, description: Ask helper., ref: "file:./helper.yaml" } }\n'
    )
    agent = await create_agent(tmp_path / "config.yaml", Seeing(ScriptedModel()), workspace_root=tmp_path)
    helper_tool = next(t for t in agent.plan().tools if t.name == "helper")
    await helper_tool.invoke({"prompt": "hi"})
    assert seen["helper"].workspace is not None
    assert seen["helper"].workspace.cwd == str(tmp_path / "parentcwd")


async def test_a_sub_agent_with_no_workspace_inherits_the_parents_effective_crew_narrowed_cwd(tmp_path: Path) -> None:
    seen: dict[str, SessionPlan] = {}

    class Seeing(ReferenceAdapter):
        async def create_session(self, plan: SessionPlan):
            seen[plan.agent.name] = plan
            return await super().create_session(plan)

    (tmp_path / "helper.yaml").write_text("spec: agent/v1\nname: helper\nprompt: h\n")
    (tmp_path / "config.yaml").write_text(
        'spec: agent/v1\nname: parent\nprompt: p\nworkspace: { cwd: A, write: ["**"] }\n'
        'tools: { helper: { type: agent, description: Ask helper., ref: "file:./helper.yaml" } }\n'
    )
    agent = await create_agent(tmp_path / "config.yaml", Seeing(ScriptedModel()), workspace_root=tmp_path)
    plan = agent.plan(boundaries=[bounds(cwd="B", write=["**"])], cwd="B")
    assert plan.workspace is not None
    assert plan.workspace.cwd == str(tmp_path / "B")
    helper_tool = next(t for t in plan.tools if t.name == "helper")
    await helper_tool.invoke({"prompt": "hi"})
    assert seen["helper"].workspace is not None
    assert seen["helper"].workspace.cwd == str(tmp_path / "B")


async def test_refuses_a_tool_binding_whose_secret_a_declared_file_leaves_out(tmp_path: Path) -> None:
    (tmp_path / "config.yaml").write_text(
        "spec: agent/v1\nname: a\nprompt: a\ntools: { refund: { type: function, description: Refund. } }\nsecrets: {}\n"
    )
    with pytest.raises(BindingError, match='tool "refund" needs secret STRIPE_KEY, which a does not declare'):
        await create_agent(
            tmp_path / "config.yaml",
            ReferenceAdapter(ScriptedModel()),
            tools={"refund": lambda *_: "ok"},
            tool_secrets={"refund": ["STRIPE_KEY"]},
        )


async def test_refuses_a_registry_published_secret_need_for_a_tool_used_by_does_not_name(tmp_path: Path) -> None:
    (tmp_path / "config.yaml").write_text(
        "spec: agent/v1\nname: a\nprompt: a\n"
        "tools: { refund_order: { type: function, description: Refund. }, charge: { type: function, description: Charge. } }\n"
        "secrets: { STRIPE_API_KEY: { description: x, used_by: [tools.refund_order] } }\n"
    )
    with pytest.raises(
        BindingError,
        match=r"tool \"charge\" needs secret STRIPE_API_KEY, but a's secrets\.STRIPE_API_KEY\.used_by does not name tools\.charge; add it to used_by",
    ):
        await create_agent(
            tmp_path / "config.yaml",
            ReferenceAdapter(ScriptedModel()),
            tools={"refund_order": lambda *_: "ok", "charge": lambda *_: "ok"},
            tool_secrets={"refund_order": ["STRIPE_API_KEY"], "charge": ["STRIPE_API_KEY"]},
        )


async def test_exposes_a_registry_published_secret_to_the_tool_used_by_names(tmp_path: Path) -> None:
    (tmp_path / "config.yaml").write_text(
        "spec: agent/v1\nname: a\nprompt: a\ntools: { refund_order: { type: function, description: Refund. } }\nsecrets: { STRIPE_API_KEY: { description: x, used_by: [tools.refund_order] } }\n"
    )
    seen: dict[str, str | None] = {"key": None}

    def refund_order(_args: dict, ctx: object) -> str:
        seen["key"] = ctx.secrets.get("STRIPE_API_KEY")  # type: ignore[attr-defined]
        return "ok"

    agent = await create_agent(
        tmp_path / "config.yaml",
        ReferenceAdapter(ScriptedModel()),
        tools={"refund_order": refund_order},
        tool_secrets={"refund_order": ["STRIPE_API_KEY"]},
        secrets=lambda name: "sk_test" if name == "STRIPE_API_KEY" else None,
    )
    tool = next(t for t in agent.plan().tools if t.name == "refund_order")
    await tool.invoke({})
    assert seen["key"] == "sk_test"


async def test_exposes_a_registry_published_secret_when_used_by_is_absent_though_declared_and_used_elsewhere(
    tmp_path: Path,
) -> None:
    (tmp_path / "config.yaml").write_text(
        "spec: agent/v1\nname: a\nprompt: a\ntools: { charge: { type: function, description: Charge. } }\n"
        'mcp: { s: { command: x, env: { K: "${secret:SLACK_TOKEN}" } } }\nsecrets: { SLACK_TOKEN: { description: Used by the MCP server. } }\n'
    )
    seen: dict[str, str | None] = {"key": None}

    def charge(_args: dict, ctx: object) -> str:
        seen["key"] = ctx.secrets.get("SLACK_TOKEN")  # type: ignore[attr-defined]
        return "ok"

    class NoMcpCheck(ReferenceAdapter):
        def prepare(self, agent) -> None:
            pass

    agent = await create_agent(
        tmp_path / "config.yaml",
        NoMcpCheck(ScriptedModel()),
        tools={"charge": charge},
        tool_secrets={"charge": ["SLACK_TOKEN"]},
        secrets=lambda name: "tok" if name == "SLACK_TOKEN" else None,
    )
    tool = next(t for t in agent.plan().tools if t.name == "charge")
    await tool.invoke({})
    assert seen["key"] == "tok"


async def test_keeps_todays_behaviour_for_an_undeclared_file(tmp_path: Path) -> None:
    (tmp_path / "config.yaml").write_text(
        "spec: agent/v1\nname: a\nprompt: a\ntools: { refund_order: { type: function, description: Refund. } }\n"
    )
    seen: dict[str, str | None] = {"key": None}

    def refund_order(_args: dict, ctx: object) -> str:
        seen["key"] = ctx.secrets.get("STRIPE_API_KEY")  # type: ignore[attr-defined]
        return "ok"

    agent = await create_agent(
        tmp_path / "config.yaml",
        ReferenceAdapter(ScriptedModel()),
        tools={"refund_order": refund_order},
        tool_secrets={"refund_order": ["STRIPE_API_KEY"]},
        secrets=lambda name: "sk_test" if name == "STRIPE_API_KEY" else None,
    )
    tool = next(t for t in agent.plan().tools if t.name == "refund_order")
    await tool.invoke({})
    assert seen["key"] == "sk_test"


async def test_lists_missing_environment_values_with_missing_secrets(tmp_path: Path) -> None:
    (tmp_path / "config.yaml").write_text(
        'spec: agent/v1\nname: a\nprompt: a\nmcp: { s: { command: x, env: { R: "${env:REGION}", K: "${secret:KEY}" } } }\nenvironment: { REGION: { description: r } }\n'
    )

    class NoMcpCheck(ReferenceAdapter):
        def prepare(self, agent) -> None:
            pass

    with pytest.raises(
        BindingError, match=r"a: cannot start: missing secrets KEY \(mcp\.s\); missing environment REGION \(mcp\.s\)"
    ):
        await create_agent(
            tmp_path / "config.yaml", NoMcpCheck(ScriptedModel()), secrets=lambda _: None, environment=lambda _: None
        )
