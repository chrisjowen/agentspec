"""Extension appliers: the host's decision for what an extension block does (today, text added to the prompt)."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, TypeAlias


@dataclass(frozen=True, slots=True)
class ExtensionEffect:
    #: Appended to the system prompt, after a blank line.
    prompt: str | None = None


ExtensionApplier: TypeAlias = Callable[[Any, dict[str, Any]], ExtensionEffect]


def persona_applier(block: Any, params: dict[str, Any]) -> ExtensionEffect:
    """Applier for the sample `persona@1` extension: describes the character in the prompt."""
    if not isinstance(block, dict):
        return ExtensionEffect()
    lines = [f"You speak as {block.get('name')}."]
    if isinstance(block.get("tone"), str):
        lines.append(f"Tone: {block['tone']}.")
    if block.get("traits"):
        lines.append(f"Traits: {'; '.join(map(str, block['traits']))}.")
    if isinstance(block.get("locale"), str):
        lines.append(f"Speak {block['locale']}.")
    if isinstance(block.get("greeting"), str):
        lines.append(f'Greet a new conversation with: "{block["greeting"]}"')
    return ExtensionEffect("\n".join(lines))


def emoji_applier(block: Any, params: dict[str, Any]) -> ExtensionEffect:
    """Applier for the sample `emoji@1` extension."""
    if not isinstance(block, dict):
        return ExtensionEffect()
    style = block.get("style", "sparse")
    lines = [
        "Do not use emoji."
        if style == "none"
        else "Use emoji freely."
        if style == "expressive"
        else "Use emoji sparingly."
    ]
    if block.get("palette"):
        lines.append(f"Prefer these emoji: {' '.join(block['palette'])}.")
    if block.get("avoid"):
        lines.append(f"Never use: {' '.join(block['avoid'])}.")
    if isinstance(block.get("max_per_message"), int):
        lines.append(f"At most {block['max_per_message']} emoji per message.")
    return ExtensionEffect("\n".join(lines))


def instrumentation_applier(block: Any, params: dict[str, Any]) -> ExtensionEffect:
    """Applier for the bundled `otel@1` and `mlops@1` extensions: their blocks configure the instrumentation and add nothing to the prompt."""
    return ExtensionEffect()


def ui_applier(block: Any, params: dict[str, Any]) -> ExtensionEffect:
    """Applier for `ui@1`: the runtime itself carries the block, through `output: { kind: ui }` (the
    library's tree schema, the allow-list, the fallback and the size limit), so it adds nothing to the prompt."""
    return ExtensionEffect()


#: Appliers for the extensions this repository ships, keyed by block.
DEFAULT_EXTENSION_APPLIERS: dict[str, ExtensionApplier] = {
    "persona": persona_applier,
    "emoji": emoji_applier,
    "otel": instrumentation_applier,
    "mlops": instrumentation_applier,
    "ui": ui_applier,
}
