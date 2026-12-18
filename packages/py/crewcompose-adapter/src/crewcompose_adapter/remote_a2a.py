"""The A2A (Agent2Agent) remote connector: JSON-RPC `message/send` and `message/stream`."""

from __future__ import annotations

import asyncio
import base64
import json
import re
import uuid
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Literal
from urllib.parse import urljoin

import httpx

from .adapter import UNSET
from .errors import MediaError
from .media import FilePart, TextPart, TurnInput, decode_base64, normalise_input
from .remote_base import (
    RemoteAgentError,
    RemoteEvent,
    RemoteOptions,
    RemoteReply,
    _headers_of,
    _http,
    _none,
    _reply_parts,
    _timeout,
)

if TYPE_CHECKING:
    from collections.abc import AsyncIterator

    from .crew.types import CrewCapabilities
    from .types import RemoteSpec


def _parts_text(parts: Any) -> str:
    """The text of A2A parts: text parts as-is, data parts as JSON."""
    if not isinstance(parts, list):
        return ""
    out: list[str] = []
    for part in parts:
        if not isinstance(part, dict):
            continue
        if isinstance(part.get("text"), str):
            text = part["text"]
        elif part.get("kind") == "data" or "data" in part:
            text = json.dumps(part.get("data"), separators=(",", ":"), ensure_ascii=False)
        else:
            text = ""
        if text:
            out.append(text)
    return "\n".join(out)


def _parts_files(parts: Any) -> list[FilePart]:
    """The file parts of A2A parts: `{"kind": "file", "file": {"bytes" | "uri", "mimeType", "name"}}`.

    Invalid base64 refuses the reply.
    """
    files: list[FilePart] = []
    for part in parts if isinstance(parts, list) else []:
        file = part.get("file") if isinstance(part, dict) and part.get("kind") == "file" else None
        if not isinstance(file, dict) or not (isinstance(file.get("bytes"), str) or isinstance(file.get("uri"), str)):
            continue
        media_type = file["mimeType"] if isinstance(file.get("mimeType"), str) else "application/octet-stream"
        name = file["name"] if isinstance(file.get("name"), str) else None
        if isinstance(file.get("bytes"), str):
            data = decode_base64(file["bytes"])
            if data is None:
                raise MediaError([f'the remote agent\'s A2A file part "{media_type}" has invalid base64 bytes'])
            files.append(FilePart(media_type, data=data, name=name))
        else:
            files.append(FilePart(media_type, url=file["uri"], name=name))
    return files


def _a2a_parts(input: TurnInput) -> list[dict[str, Any]]:
    """Message parts as A2A parts."""
    out: list[dict[str, Any]] = []
    for p in normalise_input(input):
        if isinstance(p, TextPart):
            out.append({"kind": "text", "text": p.text})
            continue
        file: dict[str, Any] = {"mimeType": p.media_type}
        if p.data is not None:
            file["bytes"] = base64.b64encode(p.data).decode("ascii")
        else:
            file["uri"] = p.url
        if p.name is not None:
            file["name"] = p.name
        out.append({"kind": "file", "file": file})
    return out


_TERMINAL = {"completed", "failed", "canceled", "rejected", "input-required", "auth-required", "unknown"}
_FAILED = {"failed", "rejected", "canceled"}


def _parts_data(parts: Any) -> Any:
    """The structured output of A2A parts: the last data part's data, or UNSET when there is none."""
    data = [
        p.get("data")
        for p in (parts if isinstance(parts, list) else [])
        if isinstance(p, dict) and (p.get("kind") == "data" or ("data" in p and not isinstance(p.get("text"), str)))
    ]
    return data[-1] if data else UNSET


@dataclass(slots=True)
class _Read:
    text: str
    state: str | None = None
    context_id: str | None = None
    task_id: str | None = None
    output: Any = UNSET
    files: list[FilePart] = field(default_factory=list)


def _result_text(result: Any) -> _Read:
    """The reply text and structured output of an A2A `Message` or `Task` result."""
    if not isinstance(result, dict):
        return _Read("")
    context_id = result.get("contextId") or None
    if result.get("kind") == "message" or (result.get("role") is not None and result.get("parts") is not None):
        parts = result.get("parts")
        return _Read(_parts_text(parts), context_id=context_id, output=_parts_data(parts), files=_parts_files(parts))
    artifacts = (
        [a for a in result["artifacts"] if isinstance(a, dict)] if isinstance(result.get("artifacts"), list) else []
    )
    artifact_text = "\n".join(t for t in (_parts_text(a.get("parts")) for a in artifacts) if t)
    data = [d for d in (_parts_data(a.get("parts")) for a in artifacts) if d is not UNSET]
    status = result.get("status") if isinstance(result.get("status"), dict) else {}
    message = status.get("message") if isinstance(status.get("message"), dict) else {}
    files = (
        [f for a in artifacts for f in _parts_files(a.get("parts"))]
        if artifacts
        else _parts_files(message.get("parts"))
    )
    text = artifact_text or _parts_text(message.get("parts"))
    return _Read(text, status.get("state"), context_id, result.get("id") or None, data[-1] if data else UNSET, files)


async def _sse_data(chunks: AsyncIterator[str]) -> AsyncIterator[str]:
    """The `data:` payloads of a server-sent event stream."""
    buffer = ""
    separator = re.compile(r"\r?\n\r?\n")
    async for chunk in chunks:
        buffer += chunk
        while (match := separator.search(buffer)) is not None:
            event, buffer = buffer[: match.start()], buffer[match.end() :]
            data = "\n".join(
                re.sub(r"^ ", "", line[5:]) for line in re.split(r"\r?\n", event) if line.startswith("data:")
            )
            if data:
                yield data


class _A2AConnection:
    protocol: Literal["a2a"] = "a2a"

    def __init__(self, spec: RemoteSpec, client: httpx.AsyncClient, owned: bool, card: dict[str, Any]) -> None:
        self._spec = spec
        self._client = client
        self._owned = owned
        self._endpoint = urljoin(spec.card or "", str(card["url"]))
        self._ids = 0
        outputs = card.get("defaultOutputModes") if isinstance(card.get("defaultOutputModes"), list) else []
        capabilities = card.get("capabilities") if isinstance(card.get("capabilities"), dict) else {}
        self.capabilities: CrewCapabilities = {
            **_none(),
            "streaming": capabilities.get("streaming") is True,
            "structured_output": "application/json" in outputs,
        }
        self.name: str | None = card["name"] if isinstance(card.get("name"), str) else None
        self.description: str | None = card["description"] if isinstance(card.get("description"), str) else None

    @classmethod
    async def connect(cls, spec: RemoteSpec, options: RemoteOptions) -> _A2AConnection:
        client, owned = _http(spec, options)
        try:
            try:
                response = await client.get(
                    spec.card or "", headers={"Accept": "application/json", **_headers_of(spec)}, timeout=_timeout(spec)
                )
                if response.is_error:
                    raise RuntimeError(f"HTTP {response.status_code}")
                card = response.json()
            except Exception as error:
                raise RemoteAgentError(f"cannot read the A2A agent card at {spec.card}: {error}") from error
            if not isinstance(card, dict) or not isinstance(card.get("url"), str):
                raise RemoteAgentError(f"the A2A agent card at {spec.card} has no url")
        except BaseException:
            if owned:
                await client.aclose()
            raise
        return cls(spec, client, owned, card)

    def _message(self, input: TurnInput, context_id: str | None) -> dict[str, Any]:
        message: dict[str, Any] = {
            "kind": "message",
            "role": "user",
            "messageId": str(uuid.uuid4()),
            "parts": _a2a_parts(input),
        }
        if context_id:
            message["contextId"] = context_id
        return message

    def _body(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        self._ids += 1
        return {"jsonrpc": "2.0", "id": self._ids, "method": method, "params": params}

    def _request_headers(self, accept: str) -> dict[str, str]:
        return {"Content-Type": "application/json", "Accept": accept, **_headers_of(self._spec)}

    async def _call(self, method: str, params: dict[str, Any]) -> Any:
        response = await self._client.post(
            self._endpoint,
            json=self._body(method, params),
            headers=self._request_headers("application/json"),
            timeout=_timeout(self._spec),
        )
        if response.is_error:
            raise RemoteAgentError(f"A2A {method} to {self._endpoint} failed: HTTP {response.status_code}")
        body = response.json()
        if body.get("error"):
            error = body["error"]
            raise RemoteAgentError(
                f"A2A {method} failed: {error.get('message') if isinstance(error, dict) and error.get('message') else json.dumps(error)}"
            )
        return body.get("result")

    async def send(self, input: TurnInput, *, context_id: str | None = None) -> RemoteReply:
        params = {
            "message": self._message(input, context_id),
            "configuration": {"blocking": True, "acceptedOutputModes": ["text/plain", "application/json"]},
        }
        read = _result_text(await self._call("message/send", params))
        # A server may answer before the task finishes; poll it to the end.
        i = 0
        while read.state is not None and read.state not in _TERMINAL and read.task_id:
            await asyncio.sleep(min(2.0, 0.1 * 2**i))
            read = _result_text(await self._call("tasks/get", {"id": read.task_id}))
            i += 1
        if read.state in _FAILED:
            raise RemoteAgentError(f"the remote agent's task {read.state}{f': {read.text}' if read.text else ''}")
        return RemoteReply(read.text, read.context_id, read.output, _reply_parts(read.text, read.files))

    async def stream(self, input: TurnInput, *, context_id: str | None = None) -> AsyncIterator[RemoteEvent]:
        if not self.capabilities["streaming"]:
            yield RemoteEvent("done", reply=await self.send(input, context_id=context_id))
            return
        body = self._body("message/stream", {"message": self._message(input, context_id)})
        artifacts: dict[str, str] = {}
        files: list[FilePart] = []
        context: str | None = None
        output: Any = UNSET
        status = ""
        state: str | None = None
        async with self._client.stream(
            "POST",
            self._endpoint,
            json=body,
            headers=self._request_headers("text/event-stream"),
            timeout=_timeout(self._spec),
        ) as response:
            if response.is_error:
                raise RemoteAgentError(f"A2A message/stream to {self._endpoint} failed: HTTP {response.status_code}")
            async for data in _sse_data(response.aiter_text()):
                payload = json.loads(data)
                if payload.get("error"):
                    error = payload["error"]
                    raise RemoteAgentError(
                        f"A2A message/stream failed: {error.get('message') if isinstance(error, dict) and error.get('message') else json.dumps(error)}"
                    )
                event = payload.get("result")
                if not isinstance(event, dict):
                    continue
                if event.get("contextId"):
                    context = event["contextId"]
                kind = event.get("kind")
                if kind == "artifact-update":
                    artifact = event.get("artifact") if isinstance(event.get("artifact"), dict) else {}
                    artifact_id = str(artifact.get("artifactId") or "")
                    chunk = _parts_text(artifact.get("parts"))
                    files.extend(_parts_files(artifact.get("parts")))
                    output = data if (data := _parts_data(artifact.get("parts"))) is not UNSET else output
                    artifacts[artifact_id] = (artifacts.get(artifact_id, "") if event.get("append") else "") + chunk
                    if chunk:
                        yield RemoteEvent("delta", text=chunk)
                elif kind == "status-update":
                    event_status = event.get("status") if isinstance(event.get("status"), dict) else {}
                    state = event_status.get("state")
                    message = event_status.get("message") if isinstance(event_status.get("message"), dict) else {}
                    if text_of := _parts_text(message.get("parts")):
                        status = text_of
                elif kind in ("message", "task"):
                    read = _result_text(event)
                    output = read.output if read.output is not UNSET else output
                    state = read.state or state
                    if read.text:
                        status = read.text
        if state in _FAILED:
            raise RemoteAgentError(f"the remote agent's task {state}{f': {status}' if status else ''}")
        out = "\n".join(artifacts.values()) if artifacts else status
        yield RemoteEvent("done", reply=RemoteReply(out, context, output, _reply_parts(out, files)))

    async def close(self) -> None:
        if self._owned:
            await self._client.aclose()
