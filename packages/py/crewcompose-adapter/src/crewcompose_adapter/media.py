"""Message parts (agent/v1 §5.5): text and files, the `io` block, and the checks the runtime holds parts to."""

from __future__ import annotations

import asyncio
import base64
import inspect
import json
import re
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, replace
from typing import Any, Literal, TypeAlias

from .errors import MediaError
from .types import IoDirection, IoSpec, ModalitySpec

__all__ = [
    "MODALITIES",
    "FilePart",
    "MediaFetcher",
    "Modality",
    "Part",
    "PartInfo",
    "TextPart",
    "TurnInput",
    "check_parts",
    "decode_base64",
    "fetch_parts",
    "file_parts",
    "is_parts",
    "media_matches",
    "media_of",
    "modality_of",
    "normalise_input",
    "parse_bytes",
    "part_info",
    "parts_from_json",
    "parts_to_json",
    "resolve_io",
    "text_of",
]


@dataclass(frozen=True, slots=True)
class TextPart:
    """A piece of text in a message."""

    text: str
    type: Literal["text"] = "text"


@dataclass(frozen=True, slots=True)
class FilePart:
    """A file in a message: its media type and either its bytes or a URL the host may fetch."""

    media_type: str
    data: bytes | None = None
    url: str | None = None
    name: str | None = None
    type: Literal["file"] = "file"


#: One part of a message: text, or a file.
Part: TypeAlias = TextPart | FilePart

#: What a turn takes: a string (one text part) or parts, in order.
TurnInput: TypeAlias = str | Sequence[Part]

Modality: TypeAlias = Literal["image", "audio", "video", "file"]

#: A file part as hooks and guards see it, never its bytes: `{"type": "file", "media_type", "size"?, "name"?, "url"?}`.
PartInfo: TypeAlias = dict[str, Any]

#: Fetches the bytes of a URL part. Hosts supply one to allow URL parts; without it they are refused.
MediaFetcher: TypeAlias = Callable[[str, FilePart], Awaitable[bytes] | bytes]

MODALITIES: tuple[Modality, ...] = ("image", "audio", "video", "file")


def modality_of(media_type: str) -> Modality:
    """A file's modality from its media type: `image/*`, `audio/*`, `video/*`, or `file` for anything else."""
    top = media_type.split("/", 1)[0].lower() if "/" in media_type else ""
    return top if top in ("image", "audio", "video") else "file"  # type: ignore[return-value]


def media_matches(pattern: str, media_type: str) -> bool:
    """Whether a media type matches a pattern: `type/subtype` exactly, or `type/*`."""
    type_ = media_type.split(";", 1)[0].strip().lower()
    if pattern.endswith("/*"):
        return type_.startswith(pattern[:-1])
    return type_ == pattern


_UNITS = {"b": 1, "kb": 1_000, "mb": 1_000_000, "gb": 1_000_000_000}


def parse_bytes(value: int | str) -> int:
    """`max_bytes` in bytes: an integer, or `512kb`, `10mb`, `1gb` (decimal units)."""
    if isinstance(value, int):
        return value
    match = re.fullmatch(r"([1-9][0-9]*)([kmg]?b)", value, flags=re.IGNORECASE)
    if not match:
        raise ValueError(f'invalid byte size "{value}"')
    return int(match.group(1)) * _UNITS[match.group(2).lower()]


def _modality(value: Any) -> ModalitySpec | None:
    if value is True:
        return ModalitySpec()
    if not isinstance(value, dict):
        return None
    types = value.get("types")
    return ModalitySpec(
        types=[str(t) for t in types] if isinstance(types, list) else None,
        max_bytes=parse_bytes(value["max_bytes"]) if value.get("max_bytes") is not None else None,
        max_parts=int(value["max_parts"]) if value.get("max_parts") is not None else None,
    )


def _direction(value: Any) -> IoDirection:
    block = value if isinstance(value, dict) else {}
    return IoDirection(text=block.get("text") is not False, **{name: _modality(block.get(name)) for name in MODALITIES})


def resolve_io(io: Any) -> IoSpec:
    """`io:` after parsing, with defaults: absent means text in, text out."""
    block = io if isinstance(io, dict) else {}
    return IoSpec(input=_direction(block.get("input")), output=_direction(block.get("output")))


def _is_part(value: Any) -> bool:
    if isinstance(value, TextPart):
        return isinstance(value.text, str)
    if not isinstance(value, FilePart) or not isinstance(value.media_type, str):
        return False
    return isinstance(value.data, bytes) != isinstance(value.url, str)


def is_parts(value: Any) -> bool:
    """Whether a tool's return value is parts (a non-empty list of TextPart and FilePart) rather than a value to send as JSON."""
    return isinstance(value, (list, tuple)) and len(value) > 0 and all(_is_part(v) for v in value)


def _describe(part: Any) -> str:
    if isinstance(part, FilePart):
        fields = {
            "type": "file",
            "media_type": part.media_type,
            "data": "<bytes>" if part.data is not None else None,
            "url": part.url,
            "name": part.name,
        }
        return json.dumps({k: v for k, v in fields.items() if v is not None})
    if isinstance(part, TextPart):
        return json.dumps({"type": "text", "text": part.text})
    return repr(part)


def normalise_input(input: TurnInput) -> list[Part]:
    """A turn's input as parts: a string is one text part. A file part must have exactly one of `data` and `url`."""
    if isinstance(input, str):
        return [TextPart(input)]
    parts = list(input)
    for part in parts:
        if isinstance(part, TextPart) and isinstance(part.text, str):
            continue
        if (
            isinstance(part, FilePart)
            and isinstance(part.media_type, str)
            and (part.data is not None) != (part.url is not None)
        ):
            continue
        raise MediaError(
            [f"invalid part {_describe(part)}: a file part has a media_type and exactly one of data and url"]
        )
    return parts


def text_of(parts: Sequence[Part]) -> str:
    """The text parts joined with newlines."""
    return "\n".join(p.text for p in parts if isinstance(p, TextPart))


def file_parts(parts: Sequence[Part]) -> list[FilePart]:
    return [p for p in parts if isinstance(p, FilePart)]


def part_info(part: FilePart) -> PartInfo:
    """A file part as hooks and guards see it."""
    info: PartInfo = {"type": "file", "media_type": part.media_type}
    if part.data is not None:
        info["size"] = len(part.data)
    if part.name is not None:
        info["name"] = part.name
    if part.url is not None:
        info["url"] = part.url
    return info


def media_of(parts: Sequence[Part]) -> tuple[dict[str, Any], list[str] | None]:
    """Event data and `match: { media }` subject for an event's file parts: `({}, None)` when there are none."""
    files = file_parts(parts)
    if not files:
        return {}, None
    return {"parts": [part_info(p) for p in files]}, [p.media_type for p in files]


def check_parts(io: IoDirection, parts: Sequence[Part], where: str) -> list[str]:
    """What is wrong with parts against one direction of `io`.

    A modality it does not carry, a media type no pattern matches, a part over `max_bytes`, more
    parts than `max_parts`, or text it does not carry. URL parts are checked for size once fetched.
    """
    problems: list[str] = []
    counts: dict[Modality, int] = {}
    for part in parts:
        if isinstance(part, TextPart):
            if not io.text and part.text != "":
                problems.append(f"{where}: text is not accepted")
            continue
        kind = modality_of(part.media_type)
        spec: ModalitySpec | None = getattr(io, kind)
        label = f"{part.media_type} ({part.name})" if part.name else part.media_type
        if spec is None:
            problems.append(f"{where}: {label} is {kind}, which it does not accept")
            continue
        if spec.types is not None and not any(media_matches(t, part.media_type) for t in spec.types):
            problems.append(f"{where}: {label} matches none of {', '.join(spec.types)}")
        if spec.max_bytes is not None and part.data is not None and len(part.data) > spec.max_bytes:
            problems.append(f"{where}: {label} is {len(part.data)} bytes, over max_bytes {spec.max_bytes}")
        counts[kind] = counts.get(kind, 0) + 1
    for kind, count in counts.items():
        spec = getattr(io, kind)
        if spec is not None and spec.max_parts is not None and count > spec.max_parts:
            problems.append(f"{where}: {count} {kind} parts, over max_parts {spec.max_parts}")
    return problems


async def fetch_parts(parts: list[Part], fetcher: MediaFetcher | None, where: str) -> list[Part]:
    """Fetch every URL part through the host's fetcher; without one a URL part is refused.

    Returns `parts` itself when it has no URL parts.
    """
    if not any(isinstance(p, FilePart) and p.url is not None for p in parts):
        return parts
    if fetcher is None:
        raise MediaError([f"{where}: a URL part needs a host that fetches media (the fetch_media option)"])

    async def fetch(part: Part) -> Part:
        if not isinstance(part, FilePart) or part.url is None:
            return part
        data = fetcher(part.url, part)
        return replace(part, url=None, data=bytes(await data if inspect.isawaitable(data) else data))

    return list(await asyncio.gather(*(fetch(p) for p in parts)))


def parts_from_json(parts: Sequence[dict[str, Any]]) -> list[Part]:
    """Parts from their JSON form (base64 `data`); invalid base64 refuses the part."""
    out: list[Part] = []
    for p in parts:
        if p.get("type") == "text":
            out.append(TextPart(str(p.get("text", ""))))
            continue
        raw = p.get("data")
        media_type = str(p.get("media_type"))
        name = p["name"] if isinstance(p.get("name"), str) else None
        data = decode_base64(raw) if isinstance(raw, str) else None
        if isinstance(raw, str) and data is None:
            raise MediaError([f'part "{media_type}"{f" ({name})" if name else ""}: data is not valid base64'])
        out.append(
            FilePart(
                media_type,
                data=data,
                url=p["url"] if isinstance(p.get("url"), str) else None,
                name=name,
            )
        )
    return out


def parts_to_json(parts: Sequence[Part]) -> list[dict[str, Any]]:
    """Parts in their JSON form (base64 `data`)."""
    out: list[dict[str, Any]] = []
    for p in parts:
        if isinstance(p, TextPart):
            out.append({"type": "text", "text": p.text})
            continue
        wire: dict[str, Any] = {"type": "file", "media_type": p.media_type}
        if p.data is not None:
            wire["data"] = base64.b64encode(p.data).decode("ascii")
        if p.url is not None:
            wire["url"] = p.url
        if p.name is not None:
            wire["name"] = p.name
        out.append(wire)
    return out


# No repeated groups: a backtracking pattern overflows the stack on inputs of a few megabytes.
_BASE64 = re.compile(r"[A-Za-z0-9+/]*={0,2}")


def decode_base64(text: str) -> bytes | None:
    """Strictly decode base64; None when it is not valid base64."""
    compact = re.sub(r"\s+", "", text)
    return base64.b64decode(compact) if len(compact) % 4 == 0 and _BASE64.fullmatch(compact) else None
