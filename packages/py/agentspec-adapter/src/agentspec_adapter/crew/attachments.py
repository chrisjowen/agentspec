"""Crew message attachments as message parts (crew/v1 §8)."""

from __future__ import annotations

import base64
from collections.abc import Sequence

from ..errors import MediaError
from ..media import FilePart, Part, TextPart, TurnInput, decode_base64, file_parts
from .types import Attachment, Envelope


def _is_text(media_type: str) -> bool:
    return media_type.lower().startswith("text/")


def attachment_to_part(attachment: Attachment) -> FilePart:
    """An attachment as a file part: ``text/*`` content is text, anything else base64 (invalid base64 refuses the message)."""
    if _is_text(attachment.media_type):
        return FilePart(attachment.media_type, data=attachment.content.encode(), name=attachment.name)
    data = decode_base64(attachment.content)
    if data is None:
        raise MediaError([f'attachment "{attachment.name}": invalid base64 content'])
    return FilePart(attachment.media_type, data=data, name=attachment.name)


def part_to_attachment(part: FilePart, index: int) -> Attachment | None:
    """A file part with bytes as an attachment. A URL part has no content to attach, so it is left out."""
    if part.data is None:
        return None
    content = part.data.decode() if _is_text(part.media_type) else base64.b64encode(part.data).decode("ascii")
    return Attachment(name=part.name or f"attachment-{index + 1}", media_type=part.media_type, content=content)


def attachments_of(parts: Sequence[Part] | None) -> list[Attachment]:
    """The file parts of a reply as attachments."""
    out: list[Attachment] = []
    for i, part in enumerate(file_parts(parts or [])):
        attachment = part_to_attachment(part, i)
        if attachment is not None:
            out.append(attachment)
    return out


def message_input(message: Envelope) -> TurnInput:
    """What a member is sent for a message: its text, then its attachments as file parts."""
    if not message.attachments:
        return message.content
    return [TextPart(message.content), *(attachment_to_part(a) for a in message.attachments)]
