"""The A2A agent card of an agent, from its identity and catalogue metadata (agent/v1 §3.1.3)."""

from __future__ import annotations

from typing import Any

from .types import LocalizedString, ResolvedAgent


def localize(value: LocalizedString | None, locale: str | None, default_locale: str = "en") -> str | None:
    """A localised catalogue string in one locale: that locale when the map has it, else the default."""
    if value is None or isinstance(value, str):
        return value
    found = value.get(locale) if locale is not None else None
    return found if found is not None else value.get(default_locale)


def agent_card(
    agent: ResolvedAgent,
    url: str,
    icon_url: str | None = None,
    locale: str | None = None,
    streaming: bool = False,
) -> dict[str, Any]:
    """The A2A agent card for an agent, as served at `/.well-known/agent-card.json`.

    `title` → `name`, `description`, `owner` → `provider`, `icon` → `iconUrl`, `links.docs` →
    `documentationUrl`, and one skill whose `tags` and `examples` are the tags and starter prompts.

    * `url`: where the agent is served (the card's `url`).
    * `icon_url`: the URL the runtime serves a `file:` icon at. An `https://` icon is used as it is;
      without this a `file:` icon is left out.
    * `locale`: the locale to present localised strings in (default: the metadata's `default_locale`).
    * `streaming`: whether the runtime streams answers.
    """
    metadata = agent.metadata or {}
    default_locale = metadata.get("default_locale") or "en"
    locale = locale if locale is not None else default_locale
    title = localize(metadata.get("title"), locale, default_locale)
    name = title if title is not None else agent.name
    description = agent.description if agent.description is not None else name
    icon = metadata.get("icon")
    icon = icon if isinstance(icon, str) and icon.startswith("https://") else icon_url
    examples = [
        text
        for s in metadata.get("starter_prompts") or []
        if (text := localize(s.get("prompt"), locale, default_locale)) is not None
    ]
    owner = metadata.get("owner")
    docs = (metadata.get("links") or {}).get("docs")
    card: dict[str, Any] = {
        "protocolVersion": "0.3.0",
        "name": name,
        "description": description,
        "url": url,
        "version": agent.version if agent.version is not None else "0.0.0",
    }
    if owner:
        card["provider"] = {"organization": owner["name"], "url": owner.get("url") or ""}
    if icon is not None:
        card["iconUrl"] = icon
    if docs is not None:
        card["documentationUrl"] = docs
    skill: dict[str, Any] = {
        "id": agent.name,
        "name": name,
        "description": description,
        "tags": list(metadata.get("tags") or []),
    }
    if examples:
        skill["examples"] = examples
    card.update(
        capabilities={"streaming": streaming},
        defaultInputModes=["text/plain"],
        defaultOutputModes=["text/plain"],
        skills=[skill],
    )
    return card
