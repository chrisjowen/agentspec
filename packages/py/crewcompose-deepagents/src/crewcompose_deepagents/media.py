"""Message parts as LangChain standard (v1) content blocks, both ways."""

from __future__ import annotations

import base64
from collections.abc import Sequence
from typing import Any

from crewcompose_adapter import FilePart, Part, TextPart, modality_of

#: The LangChain standard block types that carry a file.
MEDIA_BLOCKS = frozenset({"image", "audio", "video", "file"})


def to_blocks(parts: Sequence[Part]) -> list[dict[str, Any]]:
    """Message parts as standard content blocks: a file becomes an `image`, `audio`, `video` or `file` block with base64 data and its MIME type."""
    blocks: list[dict[str, Any]] = []
    for part in parts:
        if isinstance(part, TextPart):
            blocks.append({"type": "text", "text": part.text})
            continue
        block: dict[str, Any] = {"type": modality_of(part.media_type), "mime_type": part.media_type}
        if part.data is not None:
            block["base64"] = base64.b64encode(part.data).decode("ascii")
        else:
            block["url"] = part.url
        if part.name is not None:
            block["extras"] = {"filename": part.name}
        blocks.append(block)
    return blocks


def _name(block: dict[str, Any]) -> str | None:
    for key in ("extras", "metadata"):
        holder = block.get(key)
        if isinstance(holder, dict) and isinstance(holder.get("filename"), str):
            return holder["filename"]
    return block["filename"] if isinstance(block.get("filename"), str) else None


def _file_part(block: dict[str, Any]) -> FilePart | None:
    """A standard media block as a file part: its bytes or its URL. None for a file id, which has neither."""
    mime = block.get("mime_type")
    media_type = (
        mime if isinstance(mime, str) else f"{'application' if block['type'] == 'file' else block['type']}/octet-stream"
    )
    if isinstance(block.get("base64"), str):
        return FilePart(media_type, data=base64.b64decode(block["base64"]), name=_name(block))
    if isinstance(block.get("url"), str):
        return FilePart(media_type, url=block["url"], name=_name(block))
    return None


def from_blocks(blocks: Sequence[Any]) -> list[Part]:
    """Standard content blocks as message parts, in order. Anything else (reasoning, tool calls) is not part of the message."""
    parts: list[Part] = []
    for block in blocks:
        if not isinstance(block, dict):
            continue
        if block.get("type") == "text" and isinstance(block.get("text"), str):
            parts.append(TextPart(block["text"]))
        elif block.get("type") in MEDIA_BLOCKS and (part := _file_part(block)) is not None:
            parts.append(part)
    return parts


def has_media(blocks: Sequence[Any]) -> bool:
    """Whether content blocks include a media block."""
    return any(isinstance(block, dict) and block.get("type") in MEDIA_BLOCKS for block in blocks)


def content_text(content: Any) -> str:
    """Text of message content. Media blocks are not text: they travel as parts."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        texts = []
        for block in content:
            if isinstance(block, dict) and block.get("type") in MEDIA_BLOCKS:
                continue
            texts.append(
                block
                if isinstance(block, str)
                else str(block.get("text", block))
                if isinstance(block, dict)
                else str(block)
            )
        return "\n".join(texts)
    return str(content)
