from pathlib import Path

from crewcompose import DirectoryRegistry
from crewcompose_adapter import ResolvedAgent, agent_card, load_agent, localize

ROOT = Path(__file__).resolve().parents[4]


def agent(metadata: dict | None, **fields) -> ResolvedAgent:
    return ResolvedAgent(
        name="desk",
        prompt="hi",
        params={},
        tools=[],
        mcp=[],
        skills=[],
        hooks={},
        guards={},
        extensions=[],
        events=[],
        metadata=metadata,
        **fields,
    )


def test_localize() -> None:
    assert localize(None, "fr") is None
    assert localize("Desk", "fr") == "Desk"
    assert localize({"en": "Desk", "fr": "Bureau"}, "fr") == "Bureau"
    assert localize({"en": "Desk", "fr": "Bureau"}, "de") == "Desk"
    assert localize({"fr": "Bureau"}, None, "fr") == "Bureau"
    assert localize({"fr": "Bureau"}, "de") is None


def test_a_card_without_metadata_falls_back_to_the_agent() -> None:
    assert agent_card(agent(None), "https://agents.example.com/desk") == {
        "protocolVersion": "0.3.0",
        "name": "desk",
        "description": "desk",
        "url": "https://agents.example.com/desk",
        "version": "0.0.0",
        "capabilities": {"streaming": False},
        "defaultInputModes": ["text/plain"],
        "defaultOutputModes": ["text/plain"],
        "skills": [{"id": "desk", "name": "desk", "description": "desk", "tags": []}],
    }


def test_a_card_maps_the_catalogue_metadata() -> None:
    metadata = {
        "title": {"en": "Support Desk", "fr": "Service client"},
        "owner": {"name": "Acme", "email": "a@example.com"},
        "tags": ["support"],
        "icon": "https://cdn.example.com/desk.svg",
        "links": {"docs": "https://docs.example.com/desk", "homepage": "https://example.com"},
        "starter_prompts": [
            {"label": "Order", "prompt": {"en": "Where is my order?", "fr": "Où est ma commande ?"}},
            {"label": "Hi", "prompt": "Hello"},
        ],
    }
    card = agent_card(
        agent(metadata, version="1.2.0", description="Answers order questions."),
        "https://a.example",
        locale="fr",
        streaming=True,
    )
    assert card == {
        "protocolVersion": "0.3.0",
        "name": "Service client",
        "description": "Answers order questions.",
        "url": "https://a.example",
        "version": "1.2.0",
        "provider": {"organization": "Acme", "url": ""},
        "iconUrl": "https://cdn.example.com/desk.svg",
        "documentationUrl": "https://docs.example.com/desk",
        "capabilities": {"streaming": True},
        "defaultInputModes": ["text/plain"],
        "defaultOutputModes": ["text/plain"],
        "skills": [
            {
                "id": "desk",
                "name": "Service client",
                "description": "Answers order questions.",
                "tags": ["support"],
                "examples": ["Où est ma commande ?", "Hello"],
            }
        ],
    }


def test_a_file_icon_needs_the_url_the_runtime_serves_it_at() -> None:
    desk = agent({"icon": "file:./icon.svg", "default_locale": "fr", "title": {"fr": "Bureau"}})
    assert "iconUrl" not in agent_card(desk, "https://a.example")
    card = agent_card(desk, "https://a.example", icon_url="https://a.example/icon.svg")
    assert (card["iconUrl"], card["name"]) == ("https://a.example/icon.svg", "Bureau")


def test_the_loader_keeps_the_metadata_for_the_card() -> None:
    registry = DirectoryRegistry(ROOT / "registry", default_registry="crewcompose")
    desk = load_agent(ROOT / "examples/support-desk/config.yaml", registry=registry)
    assert desk.metadata is not None and desk.metadata["title"] == "Support Desk"
    card = agent_card(desk, "https://a.example")
    assert card["provider"] == {
        "organization": "Crew Compose examples",
        "url": "https://github.com/chrisjowen/crewcompose",
    }
    assert card["skills"][0]["examples"] == ["Where is order 123?", "My order 123 arrived damaged. What can you do?"]
    assert card["skills"][0]["tags"] == ["support", "e-commerce", "refunds"]
