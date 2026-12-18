import hashlib
import shutil
from pathlib import Path

import pytest

from crewcompose import DirectoryRegistry, parse_handler_catalog, parse_yaml
from crewcompose_adapter import (
    AgentLoadError,
    BindingError,
    FilePart,
    ModelOption,
    ModelPreferences,
    ParamsError,
    TextPart,
    capability_table,
    create_agent,
    glob_match,
    load_agent,
    parse_context,
    select_model,
    validate_params,
)
from crewcompose_adapter.conformance import ScriptedModel
from crewcompose_adapter.session import with_recall
from reference_adapter import CAPABILITIES, ReferenceAdapter

ROOT = Path(__file__).resolve().parents[4]
REGISTRY = DirectoryRegistry(ROOT / "registry", default_registry="crewcompose")
HANDLERS = parse_handler_catalog(parse_yaml((ROOT / "examples/handlers.yaml").read_text("utf-8")).value).catalog


def test_loads_the_reviewer_example() -> None:
    agent = load_agent(ROOT / "examples/reviewer/config.yaml", registry=REGISTRY, handlers=HANDLERS)
    assert agent.name == "reviewer"
    assert "careful code reviewer" in agent.prompt
    assert agent.model is not None and (agent.model.prefer, agent.model.reasoning, agent.model.min_context) == (
        ["claude-opus", "gpt-5"],
        "high",
        200_000,
    )
    assert [(t.kind, t.name, t.source) for t in agent.tools] == [
        ("function", "search_docs", "/tools/search_docs"),
        ("agent", "run_tests", "/tools/run_tests"),
        ("function", "git_log", "toolsets://crewcompose/git-readonly@1"),
        ("function", "git_diff", "toolsets://crewcompose/git-readonly@1"),
    ]
    assert [s.name for s in agent.skills] == ["code-review", "brainstorming", "house-style"]
    assert [(e.handler, e.source) for e in agent.guards["before_tool_call"]] == [
        ("cost-budget", "/guards/before_tool_call/0"),
        ("ask-on", "/guards/before_tool_call/1"),
        ("ask-on", "guardsets://crewcompose/safe-shell@1"),
        ("deny-on", "guardsets://crewcompose/safe-shell@1"),
    ]
    assert agent.lock is not None


def test_resolves_registered_mcp_servers() -> None:
    agent = load_agent(ROOT / "examples/mcp-heavy/config.yaml", registry=REGISTRY, handlers=HANDLERS)
    analytics = next(s for s in agent.mcp if s.name == "analytics")
    assert (analytics.transport, analytics.command, analytics.args, analytics.env, analytics.tools, analytics.ref) == (
        "stdio",
        "npx",
        ["-y", "@acme/postgres-mcp@3"],
        {"DATABASE_URL": "${secret:DATABASE_URL}"},
        ["query"],
        "mcp://crewcompose/postgres@3",
    )


def test_refuses_parts_that_no_longer_match_the_lock(tmp_path: Path) -> None:
    shutil.copytree(ROOT / "examples/reviewer", tmp_path / "reviewer")
    (tmp_path / "reviewer/prompts/reviewer.md").write_text("Changed after locking.", encoding="utf-8")
    with pytest.raises(AgentLoadError) as error:
        load_agent(tmp_path / "reviewer/config.yaml", registry=REGISTRY, handlers=HANDLERS)
    assert any(d.code == "integrity-mismatch" for d in error.value.diagnostics)


def test_rejects_sub_agent_cycles(tmp_path: Path) -> None:
    (tmp_path / "config.yaml").write_text(
        'spec: agent/v1\nname: a\nprompt: a\ntools:\n  b: { type: agent, description: b, ref: "file:./b.yaml" }\n'
    )
    (tmp_path / "b.yaml").write_text(
        'spec: agent/v1\nname: b\nprompt: b\ntools:\n  a: { type: agent, description: a, ref: "file:./config.yaml" }\n'
    )
    with pytest.raises(AgentLoadError, match="cycle"):
        load_agent(tmp_path / "config.yaml")


def test_globs() -> None:
    assert glob_match("shell.*", "shell.rm")
    assert glob_match("*", "")
    assert glob_match("e?ho", "echo") and not glob_match("e?ho", "eho")
    assert not glob_match("Shell.*", "shell.rm")
    assert glob_match("a+b(c)", "a+b(c)")


def test_select_model() -> None:
    catalog = {"small": ModelOption("s", 8_000), "big": ModelOption("b", 200_000), "unknown": ModelOption("u")}
    assert select_model(ModelPreferences(["nope", "big"]), catalog, harness="h", default_family="small").family == "big"
    assert (
        select_model(
            ModelPreferences(["small", "unknown", "big"], min_context=100_000),
            catalog,
            harness="h",
            default_family="small",
        ).family
        == "big"
    )
    with pytest.raises(BindingError):
        select_model(ModelPreferences(["nope"]), catalog, harness="h", default_family="small")
    assert select_model(
        ModelPreferences(["nope"]), catalog, harness="h", default_family="small", override="x"
    ).substituted


def test_validate_params() -> None:
    agent = load_agent(ROOT / "examples/reviewer/config.yaml", registry=REGISTRY, handlers=HANDLERS)
    assert validate_params(agent, {"repo": "a/b"}) == {"repo": "a/b", "strict": False}
    with pytest.raises(ParamsError) as error:
        validate_params(agent, {"other": 1})
    assert error.value.problems == ['unknown param "other"', 'param "repo" is required']
    with pytest.raises(ParamsError):
        validate_params(agent, {"repo": "no-slash"})


async def test_missing_secrets_fail_the_load(tmp_path: Path) -> None:
    (tmp_path / "config.yaml").write_text(
        'spec: agent/v1\nname: a\nprompt: a\nmcp:\n  s:\n    url: https://mcp.example.com\n    headers: { Authorization: "Bearer ${secret:NOPE}" }\n'
    )

    class NoMcpCheck(ReferenceAdapter):
        def prepare(self, agent) -> None:
            pass

    with pytest.raises(BindingError, match=r"cannot start: missing secrets NOPE \(mcp\.s\)"):
        await create_agent(tmp_path / "config.yaml", NoMcpCheck(ScriptedModel()), secrets=lambda _name: None)


def test_helpers_and_table() -> None:
    assert parse_context("200k") == 200_000
    assert parse_context("1M") == 1_000_000
    table = capability_table(CAPABILITIES)
    assert table.startswith("| Part | Support | How |\n| --- | --- | --- |\n| `prompt` / `prompt_ref` | native |")
    assert len(table.splitlines()) == 42
    with pytest.raises(KeyError, match=r"io\.output\.file"):
        capability_table({part: cap for part, cap in CAPABILITIES.items() if part != "io.output.file"})


def test_the_agent_hash_is_of_the_bytes_parsed_even_when_the_file_changes_while_references_resolve(
    tmp_path: Path,
) -> None:
    text = "spec: agent/v1\nname: a\nprompt: Old.\ntools:\n  git:\n    use: toolsets://crewcompose/git-readonly@1\n"
    path = tmp_path / "config.yaml"
    path.write_bytes(text.encode("utf-8"))
    resolved: list[str] = []

    class Changing:
        def resolve(self, ref):  # type: ignore[no-untyped-def]
            resolved.append(str(ref))
            path.write_bytes(text.replace("Old.", "New.").encode("utf-8"))
            return REGISTRY.resolve(ref)

    agent = load_agent(path, registry=Changing())
    assert resolved, "the file changed during resolution"
    assert agent.prompt == "Old."
    assert agent.hash == f"sha256-{hashlib.sha256(text.encode('utf-8')).hexdigest()}"


def test_recall_joins_the_text_of_a_turn_with_file_parts_and_keeps_the_files_in_place() -> None:
    image = FilePart("image/png", data=b"png")
    recalled = "<memory>\n- likes tea\n</memory>\n\n"
    assert with_recall([image, TextPart("hi")], "hi", recalled + "hi") == [image, TextPart(recalled + "hi")]
    assert with_recall([image], "", recalled) == [TextPart(recalled.rstrip("\n")), image]
    parts = [TextPart("hi"), image]
    assert with_recall(parts, "hi", "hi") is parts
