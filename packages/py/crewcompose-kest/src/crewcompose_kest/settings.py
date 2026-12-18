"""The `kest@1` extension block: who signs the lineage, with which key, and the trust and taint rules."""

from __future__ import annotations

import json
import os
import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from importlib import resources
from pathlib import Path
from typing import Any, Literal

from jsonschema import Draft202012Validator
from ruamel.yaml import YAML

#: The subject fields a taint rule's `match` can narrow on, as in hook and guard `match:`.
MATCH_KEYS = ("tool", "mcp", "skill", "from", "to", "command", "workflow", "stage", "gate", "trigger")

#: The principal that signs when the block names none.
DEFAULT_PRINCIPAL = "crewcompose://local"

_SECRET = re.compile(r"^\$\{secret:([A-Z][A-Z0-9_]*)\}$")


def block_schema() -> dict[str, Any]:
    """The JSON Schema of the `kest` block, a copy of the `kest@1` extension's (the tests keep them equal)."""
    return json.loads(resources.files(__package__).joinpath("kest.schema.json").read_text("utf-8"))


class KestSettingsError(ValueError):
    """A `kest` block (or settings file) is not valid."""


@dataclass(frozen=True, slots=True)
class TaintRule:
    """One entry of `taints:`: when its `match` fits an event, the recorded entry gains and loses taints."""

    #: Subject field (`tool`, `command`, `from`, ...) to globs.
    match: dict[str, tuple[str, ...]]
    add: tuple[str, ...] = ()
    remove: tuple[str, ...] = ()
    #: A Kest origin (`internet`, `llm`, ...) whose trust score attenuates the lineage.
    origin: str | None = None


@dataclass(frozen=True, slots=True)
class KestSettings:
    """A parsed `kest` block. Every field has a default, so an agent can declare `kest@1` and write no block."""

    source: Literal["static", "auto"] = "static"
    principal: str = DEFAULT_PRINCIPAL
    user: str | None = None
    #: The secret name of the Ed25519 signing key (never the key itself).
    signing_key: str | None = None
    initial_trust: int = 100
    otel: bool = True
    taints: tuple[TaintRule, ...] = field(default_factory=tuple)

    @classmethod
    def from_block(cls, block: Mapping[str, Any] | None) -> KestSettings:
        """Validate a `kest` block against the extension's schema and parse it."""
        block = dict(block or {})
        errors = sorted(Draft202012Validator(block_schema()).iter_errors(block), key=lambda e: list(e.absolute_path))
        if errors:
            raise KestSettingsError(
                "invalid kest block: "
                + "; ".join(f"/{'/'.join(map(str, e.absolute_path))}: {e.message}" for e in errors)
            )
        identity = block.get("identity", {})
        key = block.get("signing_key")
        return cls(
            source=identity.get("source", "static"),
            principal=identity.get("principal", DEFAULT_PRINCIPAL),
            user=identity.get("user"),
            signing_key=_SECRET.match(key).group(1) if key else None,  # type: ignore[union-attr]
            initial_trust=block.get("trust", {}).get("initial", 100),
            otel=block.get("propagate", {}).get("otel", True),
            taints=tuple(
                TaintRule(
                    match={k: tuple([v] if isinstance(v, str) else v) for k, v in rule["match"].items()},
                    add=tuple(rule.get("add", ())),
                    remove=tuple(rule.get("remove", ())),
                    origin=rule.get("origin"),
                )
                for rule in block.get("taints", ())
            ),
        )


def settings_from_agent(agent: Any) -> KestSettings | None:
    """The `kest` block of a loaded agent (`ResolvedAgent`) that declares `kest@1`, or None when it declares none."""
    for extension in getattr(agent, "extensions", ()):
        if extension.id == "kest":
            return KestSettings.from_block(extension.blocks.get("kest"))
    return None


def load_settings(path: str | os.PathLike[str]) -> KestSettings:
    """Read the top-level `kest:` block of a YAML file: an agent file, or a file holding only the block."""
    document = YAML(typ="safe").load(Path(path).read_text("utf-8")) or {}
    if not isinstance(document, dict):
        raise KestSettingsError(f"{path}: expected a mapping with a kest: block")
    return KestSettings.from_block(document.get("kest"))
