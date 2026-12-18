"""Shared test helpers (port of packages/ts/crewcompose/test/helpers.ts)."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from crewcompose import MemoryPart, MemoryRegistry, ValidationResult

#: This package's directory.
PKG = Path(__file__).resolve().parents[1]
#: The repository root, which holds the shared examples, registry and schema.
ROOT = Path(__file__).resolve().parent.parents[3]  # tests/ -> crewcompose -> py -> packages -> root

#: Pass as an override to remove a key, like `undefined` in the TypeScript helper.
REMOVE: Any = object()


def codes(result: ValidationResult) -> list[str]:
    return [d.code for d in result.diagnostics]


def at(result: ValidationResult, code: str) -> list[str]:
    return [d.pointer for d in result.diagnostics if d.code == code]


def agent(**extra: Any) -> dict[str, Any]:
    """The smallest valid agent, plus overrides; an override of REMOVE removes the key."""
    doc: dict[str, Any] = {"spec": "agent/v1", "name": "test-agent", "prompt": "Be helpful.", **extra}
    return {k: v for k, v in doc.items() if v is not REMOVE}


def agent_with(extra: dict[str, Any]) -> dict[str, Any]:
    """agent() for override keys that are not Python identifiers."""
    return agent(**extra)


def write_files(root: Path, files: dict[str, str]) -> Path:
    for path, text in files.items():
        target = root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(text.encode("utf-8"))
    return root


PERSONA_MANIFEST = """spec: extension/v1
id: persona
version: 1.0.0
blocks:
  persona:
    schema:
      type: object
      required: [name]
      properties:
        name: { type: string }
        tone: { type: string }
      additionalProperties: false
"""

MOOD_MANIFEST = """spec: extension/v1
id: mood
version: 2.1.0
blocks:
  mood:
    schema: { enum: [calm, chirpy] }
events:
  - name: on_mood_change
"""


def memory_registry(extra: dict[str, dict[str, MemoryPart]] | None = None) -> MemoryRegistry:
    """An in-memory registry with persona@1, mood@2 and a few other parts."""
    return MemoryRegistry(
        {
            "ext://crewcompose/persona": {"1.0.0": {"extension.yaml": PERSONA_MANIFEST}},
            "ext://crewcompose/mood": {"2.1.0": {"extension.yaml": MOOD_MANIFEST}},
            "skills://skillhub/code-review": {"1.3.0": {"SKILL.md": "v1.3"}, "1.4.2": {"SKILL.md": "v1.4.2"}},
            "prompts://crewcompose/hello": {"1.0.0": "Say hello."},
            **(extra or {}),
        },
        default_registry="crewcompose",
    )
