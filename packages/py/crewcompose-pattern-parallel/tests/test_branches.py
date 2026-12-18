import json
from pathlib import Path
from typing import Any

import pytest

from crewcompose import DirectoryRegistry
from crewcompose_adapter import SessionPlan, UnsupportedFeatureError, create_crew
from crewcompose_adapter.conformance import REGISTRY_DIR, ReferenceAdapter, ScriptedModel
from crewcompose_pattern_parallel import reduce

REGISTRY = DirectoryRegistry(REGISTRY_DIR, default_registry="crewcompose")


class _EchoSession:
    def __init__(self, plan: SessionPlan) -> None:
        self.plan = plan

    async def send(self, text: str) -> str:
        return f"{self.plan.prompt.splitlines()[0]} <- {text.splitlines()[0]}"

    async def close(self) -> None:
        pass


class _Echo(ReferenceAdapter):
    """A harness whose agents answer with their own prompt, so each branch's result says who gave it, whatever the order."""

    async def create_session(self, plan: SessionPlan) -> _EchoSession:
        return _EchoSession(plan)


def crew_file(tmp_path: Path, parallel: dict[str, Any]) -> Path:
    for name in ("a", "b", "c"):
        (tmp_path / f"{name}.yaml").write_text(f"spec: agent/v1\nname: {name}\nprompt: I am {name}.\n")
    members = {name: {"agent": f"file:./{name}.yaml"} for name in ("a", "b", "c")}
    (tmp_path / "crew.yaml").write_text(
        json.dumps(
            {"spec": "crew/v1", "name": "fan-out", "pattern": "parallel@1", "members": members, "parallel": parallel}
        )
    )
    return tmp_path / "crew.yaml"


async def test_keeps_each_branch_result_under_its_own_key(tmp_path: Path) -> None:
    path = crew_file(
        tmp_path,
        {
            "branches": [{"key": "x", "run": "a", "task": "Do X."}, {"key": "y", "run": "b"}],
            "gather": {"reducer": "json"},
        },
    )
    crew = await create_crew(path, _Echo(ScriptedModel()), registry=REGISTRY)
    result = await crew.run("The input.")
    assert result.outputs == {"x": "I am a. <- Do X.", "y": "I am b. <- The input."}
    assert result.text == reduce(result.outputs, "json")


async def test_runs_a_nested_pattern_as_a_branch(tmp_path: Path) -> None:
    nested = {"pattern": "review@1", "review": {"generator": "b", "critic": "c"}}
    path = crew_file(
        tmp_path, {"branches": [{"key": "x", "run": "a"}, {"key": "y", "run": nested}], "gather": {"member": "c"}}
    )
    crew = await create_crew(path, _Echo(ScriptedModel()), registry=REGISTRY)
    result = await crew.run("The input.")
    assert result.outputs == {"x": "I am a. <- The input.", "y": "I am b. <- The input."}
    assert result.text.startswith("I am c. <- The input.")


@pytest.mark.parametrize(
    ("branches", "message"),
    [
        ([{"key": "x", "run": "a"}, {"key": "x", "run": "b"}], "every branch needs its own key"),
        ([{"key": "x", "run": "a"}, {"key": "y", "run": "a"}], "runs two branches"),
    ],
)
async def test_refuses_bad_branches(tmp_path: Path, branches: list[dict[str, Any]], message: str) -> None:
    with pytest.raises(UnsupportedFeatureError, match=message):
        await create_crew(crew_file(tmp_path, {"branches": branches}), _Echo(ScriptedModel()), registry=REGISTRY)


async def test_refuses_a_harness_that_cannot_run_sessions_at_once(tmp_path: Path) -> None:
    serial = _Echo(ScriptedModel())
    serial.crew = {**serial.crew, "parallel_sessions": False}
    with pytest.raises(UnsupportedFeatureError, match="lacks parallel_sessions"):
        await create_crew(
            crew_file(tmp_path, {"branches": [{"key": "x", "run": "a"}, {"key": "y", "run": "b"}]}),
            serial,
            registry=REGISTRY,
        )
