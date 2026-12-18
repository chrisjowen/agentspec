import json
from pathlib import Path
from typing import Any

import httpx
import pytest

from crewcompose_adapter import (
    FilePart,
    HandlerRegistry,
    IoDirection,
    Match,
    MediaError,
    ModalitySpec,
    ParamsError,
    PolicyEvent,
    RemoteOptions,
    RemoteSpec,
    SessionInfo,
    TextPart,
    UnsupportedFeatureError,
    check_parts,
    connect_remote,
    create_agent,
    decode_base64,
    describe_params,
    fetch_parts,
    file_arguments,
    is_parts,
    load_agent,
    matches,
    mcp_files,
    media_matches,
    media_of,
    modality_of,
    normalise_input,
    parse_bytes,
    part_info,
    parts_from_json,
    parts_to_json,
    parts_used,
    resolve_io,
    text_of,
    unsupported_issues,
    validate_params,
)
from crewcompose_adapter.conformance import ScriptedModel
from reference_adapter import CAPABILITIES, ReferenceAdapter

PNG = FilePart("image/png", data=b"\x89PNG", name="dot.png")


def write_agent(tmp_path: Path, agent: dict[str, Any]) -> Path:
    path = tmp_path / "config.yaml"
    path.write_text(json.dumps({"spec": "agent/v1", "name": "media", "prompt": "Look.", **agent}), encoding="utf-8")
    return path


def test_modalities_patterns_and_sizes() -> None:
    assert [modality_of(t) for t in ("image/png", "AUDIO/mpeg", "video/mp4", "application/pdf", "nonsense")] == [
        "image",
        "audio",
        "video",
        "file",
        "file",
    ]
    assert media_matches("image/*", "image/png") and media_matches("image/png", "Image/PNG; charset=x")
    assert not media_matches("image/png", "image/jpeg") and not media_matches("audio/*", "image/png")
    assert [parse_bytes(v) for v in (7, "1b", "512kb", "10MB", "1gb")] == [7, 1, 512_000, 10_000_000, 1_000_000_000]
    with pytest.raises(ValueError):
        parse_bytes("10 mb")


def test_resolve_io_applies_defaults() -> None:
    plain = resolve_io(None)
    assert plain.input == IoDirection() and plain.output == IoDirection()
    io = resolve_io(
        {
            "input": {
                "text": False,
                "image": {"types": ["image/png"], "max_bytes": "1kb", "max_parts": 2},
                "audio": True,
                "video": False,
            }
        }
    )
    assert io.input.text is False
    assert io.input.image == ModalitySpec(["image/png"], 1_000, 2)
    assert io.input.audio == ModalitySpec() and io.input.video is None and io.input.file is None
    assert io.output == IoDirection()


def test_parts_helpers() -> None:
    assert normalise_input("hi") == [TextPart("hi")]
    with pytest.raises(MediaError, match="exactly one of data and url"):
        normalise_input([FilePart("image/png")])
    with pytest.raises(MediaError, match="<bytes>"):
        normalise_input([FilePart("image/png", data=b"x", url="https://x")])
    assert (
        is_parts([TextPart("a"), PNG]) and not is_parts([]) and not is_parts(["a"]) and not is_parts({"type": "text"})
    )
    assert not is_parts([FilePart("image/png")]), "neither data nor url"
    assert not is_parts([FilePart("image/png", data=b"x", url="https://x")]), "both data and url"
    parts = [TextPart("a"), PNG, TextPart("b")]
    assert text_of(parts) == "a\nb"
    assert part_info(PNG) == {"type": "file", "media_type": "image/png", "size": 4, "name": "dot.png"}
    assert part_info(FilePart("image/png", url="https://x")) == {
        "type": "file",
        "media_type": "image/png",
        "url": "https://x",
    }
    assert media_of([TextPart("a")]) == ({}, None)
    assert media_of(parts) == ({"parts": [part_info(PNG)]}, ["image/png"])


def test_wire_form_and_base64() -> None:
    wire = parts_to_json([TextPart("a"), PNG, FilePart("audio/mpeg", url="https://x/a.mp3")])
    assert wire == [
        {"type": "text", "text": "a"},
        {"type": "file", "media_type": "image/png", "data": "iVBORw==", "name": "dot.png"},
        {"type": "file", "media_type": "audio/mpeg", "url": "https://x/a.mp3"},
    ]
    assert parts_to_json(parts_from_json(wire)) == wire
    assert decode_base64("iVBO Rw==") == b"\x89PNG"
    assert decode_base64("not base64!") is None and decode_base64("abc") is None
    with pytest.raises(MediaError, match="not valid base64"):
        parts_from_json([{"type": "file", "media_type": "image/png", "data": "not base64!"}])


def test_check_parts_lists_every_problem() -> None:
    io = IoDirection(text=False, image=ModalitySpec(["image/png"], max_bytes=3, max_parts=1))
    problems = check_parts(
        io,
        [TextPart("hi"), TextPart(""), PNG, FilePart("image/jpeg", data=b"x"), FilePart("audio/mpeg", data=b"x")],
        "turn",
    )
    assert problems == [
        "turn: text is not accepted",
        "turn: image/png (dot.png) is 4 bytes, over max_bytes 3",
        "turn: image/jpeg matches none of image/png",
        "turn: audio/mpeg is audio, which it does not accept",
        "turn: 2 image parts, over max_parts 1",
    ]
    assert check_parts(IoDirection(image=ModalitySpec()), [TextPart("hi"), PNG], "turn") == []


async def test_fetch_parts() -> None:
    parts = [TextPart("a"), FilePart("image/png", url="https://x/cat.png", name="cat")]
    assert await fetch_parts([PNG], None, "turn") == [PNG]
    with pytest.raises(MediaError, match="fetch_media"):
        await fetch_parts(parts, None, "turn")
    seen: list[str] = []

    def fetcher(url: str, part: FilePart) -> bytes:
        seen.append(url)
        return b"cat"

    assert await fetch_parts(parts, fetcher, "turn") == [TextPart("a"), FilePart("image/png", data=b"cat", name="cat")]
    assert seen == ["https://x/cat.png"]


def test_media_match_and_capabilities(tmp_path: Path) -> None:
    event = PolicyEvent("before_turn", {}, SessionInfo("s", "a", {}), media=["text/plain", "image/png"])
    assert matches(Match(media=["image/*"]), event)
    assert not matches(Match(media=["audio/*"]), event)
    assert not matches(Match(media=["*"]), PolicyEvent("before_turn", {}, SessionInfo("s", "a", {})))

    agent = load_agent(
        write_agent(
            tmp_path,
            {"io": {"input": {"image": True, "audio": False}, "output": {"file": {"types": ["application/pdf"]}}}},
        )
    )
    io_used = [used for used in parts_used(agent) if used[0].startswith("io.")]
    assert io_used == [("io.input.image", "/io/input/image"), ("io.output.file", "/io/output/file")]
    older = {part: c for part, c in CAPABILITIES.items() if not part.startswith("io.")}
    assert [(i.part, i.message) for i in unsupported_issues(agent, older)] == [
        ("io.input.image", "the harness does not declare this part"),
        ("io.output.file", "the harness does not declare this part"),
    ]


class OlderAdapter(ReferenceAdapter):
    """A harness whose matrix predates io, and whose prepare checks nothing: the core still refuses."""

    capabilities = {part: c for part, c in CAPABILITIES.items() if not part.startswith("io.")}

    def prepare(self, agent: Any) -> None:
        pass


async def test_the_core_refuses_io_a_harness_lacks(tmp_path: Path) -> None:
    with pytest.raises(UnsupportedFeatureError, match=r"io\.input\.image"):
        await create_agent(write_agent(tmp_path, {"io": {"input": {"image": True}}}), OlderAdapter(ScriptedModel()))


async def test_a_turn_with_parts(tmp_path: Path) -> None:
    events: list[PolicyEvent] = []
    handlers = HandlerRegistry().hook("record", lambda event, _config: events.append(event))
    hooks = {"before_turn": [{"handler": "record"}], "before_response": [{"handler": "record"}]}
    path = write_agent(tmp_path, {"io": {"input": {"image": True}, "output": {"audio": True}}, "hooks": hooks})
    model = ScriptedModel()
    agent = await create_agent(path, ReferenceAdapter(model), handlers=handlers)
    model.push(
        [{"parts": [{"type": "text", "text": "Hello."}, {"type": "file", "media_type": "audio/mpeg", "data": "SUQz"}]}]
    )
    result = await agent.run([TextPart("what is this?"), PNG])
    assert result.status == "ok" and result.text == "Hello."
    assert result.parts == [TextPart("Hello."), FilePart("audio/mpeg", data=b"ID3")]
    assert model.media == ["image/png"]
    before, response = events
    assert before.data == {"input": "what is this?", "parts": [part_info(PNG)]} and before.media == ["image/png"]
    assert response.data["response"] == "Hello." and response.media == ["audio/mpeg"]

    model.push([{"text": "Plain."}])
    text = await agent.run("hi")
    assert (text.text, text.parts) == ("Plain.", [TextPart("Plain.")])
    assert "parts" not in events[2].data and events[2].media is None


async def test_refused_input_and_withheld_output(tmp_path: Path) -> None:
    model = ScriptedModel()
    agent = await create_agent(write_agent(tmp_path, {}), ReferenceAdapter(model))
    with pytest.raises(MediaError, match="turn input"):
        await agent.run([TextPart("look"), PNG])
    assert model.calls == 0
    model.push([{"parts": [{"type": "file", "media_type": "image/png", "data": "iVBORw=="}]}])
    result = await agent.run("draw")
    assert (result.status, result.event) == ("withheld", "io")
    assert "response (io.output): image/png is image" in (result.reason or "")


class TextOnlySession:
    async def send(self, text: str) -> str:
        return "ok"

    async def close(self) -> None:
        pass


class TextOnlyAdapter(ReferenceAdapter):
    async def create_session(self, plan: Any) -> Any:
        return TextOnlySession()


async def test_a_harness_without_send_parts_is_named(tmp_path: Path) -> None:
    agent = await create_agent(
        write_agent(tmp_path, {"io": {"input": {"image": True}}}), TextOnlyAdapter(ScriptedModel())
    )
    with pytest.raises(MediaError, match="reference: this harness session cannot take file parts"):
        await agent.run([PNG])


async def test_tools_carry_media(tmp_path: Path) -> None:
    tools = {"snap": {"type": "function", "description": "Snap."}}
    path = write_agent(tmp_path, {"io": {"input": {"image": True}}, "tools": tools})
    agent = await create_agent(
        path, ReferenceAdapter(ScriptedModel()), tools={"snap": lambda _args, _ctx: [TextPart("taken"), PNG]}
    )
    (tool,) = agent.plan().tools
    assert await tool.invoke_parts({}) == [TextPart("taken"), PNG]
    with pytest.raises(MediaError, match="must call invoke_parts"):
        await tool.invoke({})

    plain = await create_agent(
        write_agent(tmp_path, {"tools": tools}), ReferenceAdapter(ScriptedModel()), tools={"snap": lambda _a, _c: [PNG]}
    )
    with pytest.raises(MediaError, match=r'tool "snap" result \(io\.input\): image/png'):
        await plain.plan().tools[0].invoke_parts({})
    text = await create_agent(
        write_agent(tmp_path, {"tools": tools}),
        ReferenceAdapter(ScriptedModel()),
        tools={"snap": lambda _a, _c: {"n": 1}},
    )
    assert await text.plan().tools[0].invoke_parts({}) == [TextPart('{"n":1}')]


def test_file_arguments() -> None:
    schema = {
        "properties": {
            "photo": {"type": "string", "contentMediaType": "image/png", "contentEncoding": "base64"},
            "url": {"type": "string", "contentMediaType": "image/png"},
        }
    }
    assert file_arguments(schema, {"photo": "iVBORw==", "url": "https://x"}) == [
        {"type": "file", "media_type": "image/png", "size": 4, "name": "photo"}
    ]
    assert file_arguments(schema, {"photo": "not base64!"}) == [
        {"type": "file", "media_type": "image/png", "name": "photo"}
    ]
    assert file_arguments(None, {"photo": "iVBORw=="}) == []


async def test_file_params(tmp_path: Path) -> None:
    params = {
        "doc": {"type": "string", "contentMediaType": "application/pdf", "contentEncoding": "base64"},
        "photo": {"type": "string", "contentMediaType": "image/*", "default": "https://x/default.png"},
    }
    seen: list[dict[str, Any]] = []

    def render(prompt: str, values: dict[str, Any]) -> str:
        seen.append(values)
        return prompt

    agent = await create_agent(
        write_agent(tmp_path, {"params": params}), ReferenceAdapter(ScriptedModel()), render_prompt=render
    )
    resolved = agent.definition
    assert validate_params(resolved, {"doc": FilePart("application/pdf", data=b"%PDF")}) == {
        "doc": "JVBERg==",
        "photo": "https://x/default.png",
    }
    assert (
        validate_params(resolved, {"doc": "JVBERg==", "photo": FilePart("image/png", url="https://x/p.png")})["photo"]
        == "https://x/p.png"
    )
    with pytest.raises(ParamsError) as refused:
        validate_params(resolved, {"doc": "not base64!", "photo": FilePart("audio/mpeg", url="https://x/a.mp3")})
    assert refused.value.problems == [
        'param "doc": is not valid base64',
        'param "photo": audio/mpeg does not match contentMediaType image/*',
    ]
    with pytest.raises(ParamsError, match="give the file's bytes"):
        validate_params(resolved, {"doc": FilePart("application/pdf", url="https://x/a.pdf")})
    with pytest.raises(ParamsError):
        validate_params(resolved, {"doc": FilePart("application/pdf", data="JVBERg==")})  # type: ignore[arg-type]

    described = describe_params(resolved, {"doc": "JVBERg==", "photo": "https://x/p.png"})
    assert described == {
        "doc": {"type": "file", "media_type": "application/pdf", "size": 4},
        "photo": {"type": "file", "media_type": "image/*", "url": "https://x/p.png"},
    }
    plan = agent.plan({"doc": "JVBERg=="})
    assert plan.params["doc"] == "JVBERg==" and seen[-1]["doc"] == {
        "type": "file",
        "media_type": "application/pdf",
        "size": 4,
    }


async def test_http_remote_carries_parts() -> None:
    sent: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        sent.append(json.loads(request.content))
        return httpx.Response(
            200,
            json={
                "output": "here",
                "parts": [{"type": "file", "media_type": "image/png", "data": "iVBORw==", "name": "r.png"}],
            },
        )

    options = RemoteOptions(http=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
    connection = await connect_remote(RemoteSpec("http", url="http://agent/json"), options)
    reply = await connection.send([TextPart("look"), PNG])
    assert sent == [
        {
            "input": "look",
            "context_id": None,
            "parts": [{"type": "file", "media_type": "image/png", "data": "iVBORw==", "name": "dot.png"}],
        }
    ]
    assert reply.text == "here" and reply.parts == [
        TextPart("here"),
        FilePart("image/png", data=b"\x89PNG", name="r.png"),
    ]
    await connection.send("just text")
    assert sent[-1] == {"input": "just text", "context_id": None}


async def test_http_remote_refuses_malformed_base64_parts() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200, json={"output": "here", "parts": [{"type": "file", "media_type": "image/png", "data": "not base64!"}]}
        )

    options = RemoteOptions(http=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
    connection = await connect_remote(RemoteSpec("http", url="http://agent/json"), options)
    with pytest.raises(MediaError, match="not valid base64"):
        await connection.send("look")


async def test_a2a_remote_refuses_malformed_base64_file_part() -> None:
    card = {"url": "http://agent/a2a", "capabilities": {"streaming": False}, "defaultOutputModes": []}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "GET":
            return httpx.Response(200, json=card)
        body = json.loads(request.content)
        return httpx.Response(
            200,
            json={
                "jsonrpc": "2.0",
                "id": body["id"],
                "result": {
                    "kind": "message",
                    "role": "agent",
                    "parts": [{"kind": "file", "file": {"bytes": "not base64!", "mimeType": "image/png"}}],
                },
            },
        )

    options = RemoteOptions(http=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
    connection = await connect_remote(RemoteSpec("a2a", card="http://agent/card"), options)
    with pytest.raises(MediaError, match="invalid base64"):
        await connection.send("hi")


def test_mcp_files() -> None:
    content = [
        {"type": "text", "text": "hi"},
        {"type": "image", "data": "iVBORw==", "mimeType": "image/png"},
        {"type": "audio", "data": "SUQz", "mimeType": "audio/mpeg"},
        {"type": "resource", "resource": {"uri": "file:///a.pdf", "mimeType": "application/pdf", "blob": "JVBERg=="}},
        {"type": "resource", "resource": {"uri": "file:///a.txt", "text": "plain"}},
    ]
    assert mcp_files(content) == [
        FilePart("image/png", data=b"\x89PNG"),
        FilePart("audio/mpeg", data=b"ID3"),
        FilePart("application/pdf", data=b"%PDF", name="file:///a.pdf"),
    ]
    with pytest.raises(MediaError, match="invalid base64"):
        mcp_files([{"type": "image", "data": "not base64!", "mimeType": "image/png"}])
    with pytest.raises(MediaError, match="invalid base64"):
        mcp_files(
            [
                {
                    "type": "resource",
                    "resource": {"uri": "file:///a.pdf", "mimeType": "application/pdf", "blob": "not base64!"},
                }
            ]
        )


async def test_templates_and_when_read_a_file_params_description(tmp_path: Path) -> None:
    agent_file = {
        "prompt": "Read the {{params.photo.media_type}} ({{params.photo.size}} bytes).",
        "params": {"photo": {"type": "string", "contentMediaType": "image/*", "contentEncoding": "base64"}},
        "tools": {
            "crop": {
                "type": "function",
                "description": "Crop.",
                "when": {"path": "params.photo.media_type", "equals": "image/png"},
            }
        },
    }
    agent = await create_agent(
        write_agent(tmp_path, agent_file), ReferenceAdapter(ScriptedModel()), tools={"crop": lambda _a, _c: "cropped"}
    )
    png = agent.plan({"photo": PNG})
    assert png.prompt == "Read the image/png (4 bytes)."
    assert [t.name for t in png.tools] == ["crop"]
    assert png.params["photo"] == "iVBORw=="
    jpeg = agent.plan({"photo": FilePart("image/jpeg", data=b"\xff\xd8\xff")})
    assert [t.name for t in jpeg.tools] == []
