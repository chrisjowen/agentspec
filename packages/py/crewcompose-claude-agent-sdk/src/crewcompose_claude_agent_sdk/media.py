"""Message parts as Claude Code carries them: Messages API blocks in a user message, MCP content in tool results."""

from __future__ import annotations

import base64
import json
from collections.abc import Sequence
from typing import Any

from crewcompose_adapter import FilePart, MediaError, Part, TextPart

#: The image types the Messages API takes.
IMAGE_TYPES = ("image/jpeg", "image/png", "image/gif", "image/webp")


def _is_text(media_type: str) -> bool:
    return media_type.startswith("text/")


def _refusal(part: FilePart) -> str | None:
    """Why Claude Code cannot carry a file part in a user message, or None when it can."""
    if part.media_type.startswith("image/"):
        return (
            None
            if part.media_type in IMAGE_TYPES
            else f"{part.media_type}: Claude takes {', '.join(IMAGE_TYPES)} images"
        )
    if part.media_type == "application/pdf" or _is_text(part.media_type):
        return None
    return f"{part.media_type}: Claude takes PDF and text documents"


def _base64(part: FilePart) -> str:
    return base64.b64encode(part.data or b"").decode("ascii")


def user_content(parts: Sequence[Part]) -> list[dict[str, Any]]:
    """Message parts as Messages API content blocks for a Claude Code user message.

    Images are `image` blocks, PDFs and text files `document` blocks. A part Claude cannot
    take raises MediaError before anything is sent.
    """
    problems = [f"claude-agent-sdk: {r}" for p in parts if isinstance(p, FilePart) and (r := _refusal(p)) is not None]
    if problems:
        raise MediaError(problems)
    blocks: list[dict[str, Any]] = []
    for part in parts:
        if isinstance(part, TextPart):
            blocks.append({"type": "text", "text": part.text})
            continue
        title = {"title": part.name} if part.name is not None else {}
        if part.media_type.startswith("image/"):
            blocks.append(
                {"type": "image", "source": {"type": "base64", "media_type": part.media_type, "data": _base64(part)}}
            )
        elif _is_text(part.media_type):
            text = (part.data or b"").decode("utf-8", errors="replace")
            blocks.append(
                {"type": "document", "source": {"type": "text", "media_type": "text/plain", "data": text}, **title}
            )
        else:
            blocks.append(
                {
                    "type": "document",
                    "source": {"type": "base64", "media_type": part.media_type, "data": _base64(part)},
                    **title,
                }
            )
    return blocks


def mcp_content(tool: str, parts: Sequence[Part]) -> list[dict[str, Any]]:
    """A tool result's parts as MCP content for the in-process tools server.

    Claude Code shows the model MCP images; any other file raises MediaError, so the call fails and the model is told.
    """
    other = [p for p in parts if isinstance(p, FilePart) and p.media_type not in IMAGE_TYPES]
    if other:
        raise MediaError(
            [
                f'tool "{tool}" returned {p.media_type}; claude-agent-sdk carries only {", ".join(IMAGE_TYPES)} images in tool results'
                for p in other
            ]
        )
    return [
        {"type": "text", "text": p.text}
        if isinstance(p, TextPart)
        else {"type": "image", "data": _base64(p), "mimeType": p.media_type}
        for p in parts
    ]


def response_blocks(response: Any) -> list[Any] | None:
    """The blocks of a tool response as a PostToolUse hook sees it: a content list, or a dict with one."""
    if isinstance(response, list):
        return response
    content = response.get("content") if isinstance(response, dict) else None
    return content if isinstance(content, list) else None


def _file(media_type: Any, data: Any, name: Any = None) -> FilePart | None:
    if not isinstance(data, str):
        return None
    return FilePart(
        media_type if isinstance(media_type, str) else "application/octet-stream",
        data=base64.b64decode(data),
        name=name if isinstance(name, str) else None,
    )


def _block_file(block: Any) -> FilePart | None:
    """A block's file: MCP `image`/`audio` content, an MCP blob resource, or a Messages API `image`/`document` block."""
    if not isinstance(block, dict):
        return None
    kind = block.get("type")
    source = block.get("source")
    resource = block.get("resource")
    if kind in ("image", "audio") and "data" in block:
        return _file(block.get("mimeType"), block["data"])
    if kind in ("image", "document") and isinstance(source, dict) and source.get("type") == "base64":
        return _file(source.get("media_type"), source.get("data"), block.get("title"))
    if kind == "resource" and isinstance(resource, dict) and "blob" in resource:
        return _file(resource.get("mimeType"), resource["blob"], resource.get("uri"))
    return None


def response_files(blocks: Sequence[Any]) -> list[FilePart]:
    """The file parts of tool response blocks, in order."""
    return [f for b in blocks if (f := _block_file(b)) is not None]


def content_text(content: Any) -> str:
    """Text of tool response content: text blocks; media blocks travel as parts, anything else as JSON."""
    if isinstance(content, dict) and "content" in content:
        return content_text(content["content"])
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return json.dumps(content)
    texts = [
        c["text"] if isinstance(c, dict) and isinstance(c.get("text"), str) else json.dumps(c)
        for c in content
        if _block_file(c) is None
    ]
    return "\n".join(texts)
