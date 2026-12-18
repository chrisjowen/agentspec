import json
from pathlib import Path
from typing import Any

from crewcompose import DirectoryRegistry
from crewcompose_adapter import HarnessTurn, SessionPlan
from crewcompose_adapter.conformance import REGISTRY_DIR
from reference_adapter import CREW, ReferenceAdapter, ReferenceSession

REGISTRY = DirectoryRegistry(REGISTRY_DIR, default_registry="crewcompose")


def write_crew(tmp_path: Path, crew: dict[str, Any], agents: dict[str, str]) -> Path:
    for name, prompt in agents.items():
        (tmp_path / f"{name}.yaml").write_text(f"spec: agent/v1\nname: {name}\nprompt: {prompt}\n", encoding="utf-8")
    path = tmp_path / "crew.yaml"
    path.write_text(json.dumps({"spec": "crew/v1", "name": "test-crew", **crew}), encoding="utf-8")
    return path


class CostlyAdapter(ReferenceAdapter):
    crew = {**CREW, "cost_reporting": True}

    async def create_session(self, plan: SessionPlan) -> ReferenceSession:
        session = await super().create_session(plan)
        inner = session.send

        async def send(text: str) -> HarnessTurn:
            return HarnessTurn(await inner(text), cost_usd=0.75)

        session.send = send  # type: ignore[method-assign]
        return session
