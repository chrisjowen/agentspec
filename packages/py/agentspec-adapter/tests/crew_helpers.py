import json
from pathlib import Path
from typing import Any

from agentspec import DirectoryRegistry
from agentspec_adapter.conformance import REGISTRY_DIR

REGISTRY = DirectoryRegistry(REGISTRY_DIR, default_registry="agentspec")


def write_crew(tmp_path: Path, crew: dict[str, Any], agents: dict[str, str]) -> Path:
    for name, prompt in agents.items():
        (tmp_path / f"{name}.yaml").write_text(f"spec: agent/v1\nname: {name}\nprompt: {prompt}\n", encoding="utf-8")
    path = tmp_path / "crew.yaml"
    path.write_text(json.dumps({"spec": "crew/v1", "name": "test-crew", **crew}), encoding="utf-8")
    return path
