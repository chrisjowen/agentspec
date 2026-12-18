"""Crew workspace overrides (crew/v1 §4, agent/v1 §6.6)."""

import json
from pathlib import Path

import pytest
from crew_helpers import REGISTRY, write_crew

from crewcompose_adapter import Capability, UnsupportedFeatureError, create_crew
from crewcompose_adapter.conformance import ScriptedModel
from reference_adapter import CAPABILITIES, ReferenceAdapter


async def test_refuses_at_load_time_a_crew_overrides_workspace_the_member_cannot_enforce(tmp_path: Path) -> None:
    path = write_crew(
        tmp_path,
        {
            "pattern": "committee@1",
            "members": {"a": {"agent": "file:./a.yaml", "overrides": {"workspace": {"write": ["out/**"]}}}},
            "outcome": {"by": "last"},
        },
        {"a": "A."},
    )

    class NoFs(ReferenceAdapter):
        capabilities = {
            **CAPABILITIES,
            "workspace.fs": Capability("unsupported", "This harness has no filesystem sandbox."),
        }

    with pytest.raises(
        UnsupportedFeatureError,
        match=r"workspace\.fs at /members/a/overrides/workspace: This harness has no filesystem sandbox\.",
    ):
        await create_crew(path, NoFs(ScriptedModel()), registry=REGISTRY)


async def test_a_crew_overrides_workspace_only_narrows_a_members_own_at_a_real_tool_call(tmp_path: Path) -> None:
    """Mirrors conformance/crews/32-workspace-override.yaml and the TS 'intersects boundaries' test:
    the effective write boundary is the intersection of the member's own and the crew's override,
    checked through a real delegated tool call, never just the override alone."""
    (tmp_path / "lead.yaml").write_text("spec: agent/v1\nname: lead\nprompt: You are the lead.\n", encoding="utf-8")
    (tmp_path / "writer.yaml").write_text(
        "spec: agent/v1\n"
        "name: writer\n"
        "prompt: You write files.\n"
        'workspace:\n  write: ["docs/**", "src/**"]\n'
        "tools:\n"
        "  touch:\n"
        "    type: function\n"
        "    description: Write a file.\n"
        "    parameters: { type: object, properties: { path: { type: string, format: path, x-access: write } }, required: [path] }\n",
        encoding="utf-8",
    )
    path = tmp_path / "crew.yaml"
    path.write_text(
        json.dumps(
            {
                "spec": "crew/v1",
                "name": "test-crew",
                "pattern": "orchestrator@1",
                "members": {
                    "lead": {"agent": "file:./lead.yaml"},
                    "writer": {
                        "agent": "file:./writer.yaml",
                        "overrides": {"workspace": {"write": ["docs/**", "notes/**"]}},
                    },
                },
                "orchestrator": {"lead": "lead", "mode": "coordinated"},
            }
        ),
        encoding="utf-8",
    )
    model = ScriptedModel()
    model.push(
        [
            {"tool_calls": [{"name": "writer", "args": {"prompt": "Write them."}}]},
            {"tool_calls": [{"name": "touch", "args": {"path": "docs/guide.md"}}]},
            {"tool_calls": [{"name": "touch", "args": {"path": "src/app.ts"}}]},
            {"tool_calls": [{"name": "touch", "args": {"path": "notes/todo.md"}}]},
            {"text": "Wrote the guide."},
            {"text": "The writer wrote the guide."},
        ]
    )
    crew = await create_crew(
        path, ReferenceAdapter(model), registry=REGISTRY, tools={"touch": lambda args, _ctx: f"touched: {args['path']}"}
    )
    result = await crew.run("Write the docs.")
    assert result.text == "The writer wrote the guide."
    assert model.seen == [
        "touched: docs/guide.md",
        "Tool call denied: workspace: write of src/app.ts is not allowed",
        "Tool call denied: workspace: write of notes/todo.md is not allowed",
        "Wrote the guide.",
    ]
