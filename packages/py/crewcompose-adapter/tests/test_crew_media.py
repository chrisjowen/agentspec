"""Crew attachments as message parts (port of the crew part of test/media.test.ts)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from crewcompose_adapter import (
    Attachment,
    Envelope,
    FilePart,
    MediaError,
    attachment_to_part,
    create_agent,
    part_to_attachment,
)
from crewcompose_adapter.conformance import ScriptedModel
from crewcompose_adapter.crew.sessions import LocalMemberSession
from reference_adapter import ReferenceAdapter

PNG = FilePart("image/png", data=b"\x89PNG", name="dot.png")
ENVELOPE = Envelope(
    id="m1",
    from_="lead",
    to="artist",
    content="look at this",
    attachments=[Attachment(name="dot.png", media_type="image/png", content="iVBORw==")],
)


def write_agent(tmp_path: Path, agent: dict[str, Any]) -> Path:
    path = tmp_path / "config.yaml"
    path.write_text(json.dumps({"spec": "agent/v1", "name": "artist", "prompt": "Draw.", **agent}), encoding="utf-8")
    return path


def test_attachments_and_parts_convert_both_ways() -> None:
    part = attachment_to_part(Attachment(name="dot.png", media_type="image/png", content="iVBORw=="))
    assert part == PNG
    assert part_to_attachment(part, 0) == Attachment(name="dot.png", media_type="image/png", content="iVBORw==")
    assert attachment_to_part(Attachment(name="n.txt", media_type="text/plain", content="hi")).data == b"hi"
    with pytest.raises(MediaError):
        attachment_to_part(Attachment(name="bad.png", media_type="image/png", content="not base64!"))


async def test_a_member_gets_attachments_as_parts_and_answers_with_attachments(tmp_path: Path) -> None:
    model = ScriptedModel()
    io = {"input": {"image": True}, "output": {"image": True}}
    agent = await create_agent(write_agent(tmp_path, {"io": io}), ReferenceAdapter(model))
    member = LocalMemberSession("artist", await agent.start_session())
    back = {"type": "file", "media_type": "image/png", "data": "iVBORw==", "name": "back.png"}
    model.push([{"parts": [{"type": "text", "text": "here"}, back]}])
    reply = await member.send(ENVELOPE)
    assert model.media == ["image/png"]
    assert reply.status == "ok"
    assert reply.text == "here"
    assert reply.attachments == [Attachment(name="back.png", media_type="image/png", content="iVBORw==")]
    await member.stop()


async def test_a_member_refuses_an_attachment_outside_its_io(tmp_path: Path) -> None:
    model = ScriptedModel()
    agent = await create_agent(write_agent(tmp_path, {}), ReferenceAdapter(model))
    member = LocalMemberSession("artist", await agent.start_session())
    reply = await member.send(ENVELOPE)
    assert reply.status == "denied"
    assert "image/png" in (reply.reason or "")
    assert model.calls == 0
    await member.stop()


async def test_a_member_refuses_a_message_with_a_malformed_base64_attachment_like_other_media_errors(
    tmp_path: Path,
) -> None:
    model = ScriptedModel()
    io = {"input": {"image": True}}
    agent = await create_agent(write_agent(tmp_path, {"io": io}), ReferenceAdapter(model))
    member = LocalMemberSession("artist", await agent.start_session())
    envelope = Envelope(
        id="m1",
        from_="lead",
        to="artist",
        content="look at this",
        attachments=[Attachment(name="bad.png", media_type="image/png", content="not base64!")],
    )
    reply = await member.send(envelope)
    assert reply.status == "denied"
    assert "invalid base64" in (reply.reason or "")
    await member.stop()
