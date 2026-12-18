"""The remote adapter: one client for agents someone else runs, over A2A, MCP or plain HTTP.

A crew treats a remote member exactly like a local one (both are reached through a member
session), and an agent/v1 `type: agent` tool with `remote:` calls one directly. Only the
boundary is ours: what is sent, the auth header, the timeout. The remote agent's prompt,
tools and guards belong to its owner.
"""

from __future__ import annotations

import asyncio
import base64
import json
import re
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any, Literal, Protocol
from urllib.parse import urljoin

import httpx

from .crew.types import CrewCapabilities
from .errors import MediaError
from .media import (
    FilePart,
    Part,
    TextPart,
    TurnInput,
    decode_base64,
    file_parts,
    normalise_input,
    parts_from_json,
    parts_to_json,
    text_of,
)
from .types import RemoteSpec


class RemoteAgentError(Exception):
    """A remote agent failed, timed out or answered with something we cannot read."""


@dataclass(frozen=True, slots=True)
class McpTool:
    """A tool an MCP server lists."""

    name: str
    description: str | None = None
    input_schema: dict[str, Any] | None = None


@dataclass(frozen=True, slots=True)
class McpCallResult:
    text: str
    is_error: bool = False
    #: The result's image, audio and embedded resource content, as file parts (see `mcp_files`).
    files: list[FilePart] = field(default_factory=list)


class McpToolClient(Protocol):
    """A connected MCP client: what the remote adapter needs from one."""

    async def list_tools(self) -> list[McpTool]: ...

    async def call_tool(self, name: str, args: dict[str, Any], timeout: float | None = None) -> McpCallResult: ...

    async def close(self) -> None: ...


#: Opens an MCP client for a URL and headers.
McpConnector = Callable[[str, dict[str, str]], Awaitable[McpToolClient]]


@dataclass(slots=True)
class RemoteOptions:
    """How remote agents are reached."""

    #: The HTTP client for A2A and HTTP agents. Default: a new client per connection, closed with it.
    http: httpx.AsyncClient | None = None
    #: Opens an MCP client for an `mcp` remote. Default: the `mcp` package's Streamable HTTP client.
    mcp: McpConnector | None = None


@dataclass(frozen=True, slots=True)
class RemoteReply:
    text: str
    #: The conversation the remote agent keeps (A2A `contextId`, HTTP `context_id`); send it back to continue.
    context_id: str | None = None
    #: The whole reply as message parts, when it has files (A2A file parts, HTTP `parts`); `text` is its text parts joined.
    parts: list[Part] | None = None


@dataclass(frozen=True, slots=True)
class RemoteEvent:
    """What a remote stream yields: `delta` text as it arrives, then `done` with the reply."""

    type: Literal["delta", "done"]
    text: str = ""
    reply: RemoteReply | None = None


class RemoteConnection(Protocol):
    """A connection to one remote agent."""

    protocol: Literal["a2a", "mcp", "http"]
    #: What the remote side supports, read from it where the protocol says (the A2A agent card).
    capabilities: CrewCapabilities
    #: The remote agent's own name and description, when the protocol publishes them.
    name: str | None
    description: str | None

    async def send(self, input: TurnInput, *, context_id: str | None = None) -> RemoteReply:
        """Send a message: text, or message parts with files (A2A file parts, HTTP `parts`; an MCP remote takes text only)."""
        ...

    def stream(self, input: TurnInput, *, context_id: str | None = None) -> AsyncIterator[RemoteEvent]:
        """Stream the reply. Without streaming on the remote side this yields only the final `done`."""
        ...

    async def close(self) -> None: ...


def _none() -> CrewCapabilities:
    return {"native_subagents": False, "parallel_sessions": False, "structured_output": False, "streaming": False, "cost_reporting": False}


def _headers_of(spec: RemoteSpec) -> dict[str, str]:
    """Headers for every request: the spec's headers plus the bearer token. Secrets must already be filled."""
    return {**spec.headers, **({"Authorization": f"Bearer {spec.bearer}"} if spec.bearer is not None else {})}


def _timeout(spec: RemoteSpec) -> Any:
    return spec.timeout_ms / 1000 if spec.timeout_ms is not None else httpx.USE_CLIENT_DEFAULT


def _http(spec: RemoteSpec, options: RemoteOptions) -> tuple[httpx.AsyncClient, bool]:
    """The HTTP client to use, and whether this connection owns (and closes) it."""
    if options.http is not None:
        return options.http, False
    # No timeout by default: a remote agent may think for a long time. `timeout:` bounds each call.
    return httpx.AsyncClient(timeout=None), True


async def connect_remote(spec: RemoteSpec, options: RemoteOptions | None = None) -> RemoteConnection:
    """Connect to a remote agent. For A2A this fetches and checks the agent card, so a bad endpoint fails at load time."""
    options = options or RemoteOptions()
    if spec.protocol == "a2a":
        return await _A2AConnection.connect(spec, options)
    if spec.protocol == "mcp":
        from .remote_mcp import McpConnection

        return await McpConnection.connect(spec, options)
    return _HttpConnection(spec, options)


# --------------------------------------------------------------------------- A2A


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


def _reply_parts(text: str, files: list[FilePart]) -> list[Part] | None:
    """A reply's parts: its text, then its files; None when it has no files."""
    return [TextPart(text), *files] if files else None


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


@dataclass(slots=True)
class _Read:
    text: str
    state: str | None = None
    context_id: str | None = None
    task_id: str | None = None
    files: list[FilePart] = field(default_factory=list)


def _result_text(result: Any) -> _Read:
    """The reply text of an A2A `Message` or `Task` result."""
    if not isinstance(result, dict):
        return _Read("")
    context_id = result.get("contextId") or None
    if result.get("kind") == "message" or (result.get("role") is not None and result.get("parts") is not None):
        return _Read(_parts_text(result.get("parts")), context_id=context_id, files=_parts_files(result.get("parts")))
    artifacts = [a for a in result["artifacts"] if isinstance(a, dict)] if isinstance(result.get("artifacts"), list) else []
    artifact_text = "\n".join(t for t in (_parts_text(a.get("parts")) for a in artifacts) if t)
    status = result.get("status") if isinstance(result.get("status"), dict) else {}
    message = status.get("message") if isinstance(status.get("message"), dict) else {}
    files = [f for a in artifacts for f in _parts_files(a.get("parts"))] if artifacts else _parts_files(message.get("parts"))
    return _Read(artifact_text or _parts_text(message.get("parts")), status.get("state"), context_id, result.get("id") or None, files)


async def _sse_data(chunks: AsyncIterator[str]) -> AsyncIterator[str]:
    """The `data:` payloads of a server-sent event stream."""
    buffer = ""
    separator = re.compile(r"\r?\n\r?\n")
    async for chunk in chunks:
        buffer += chunk
        while (match := separator.search(buffer)) is not None:
            event, buffer = buffer[: match.start()], buffer[match.end() :]
            data = "\n".join(re.sub(r"^ ", "", line[5:]) for line in re.split(r"\r?\n", event) if line.startswith("data:"))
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
        self.capabilities: CrewCapabilities = {**_none(), "streaming": capabilities.get("streaming") is True, "structured_output": "application/json" in outputs}
        self.name: str | None = card["name"] if isinstance(card.get("name"), str) else None
        self.description: str | None = card["description"] if isinstance(card.get("description"), str) else None

    @classmethod
    async def connect(cls, spec: RemoteSpec, options: RemoteOptions) -> _A2AConnection:
        client, owned = _http(spec, options)
        try:
            try:
                response = await client.get(spec.card or "", headers={"Accept": "application/json", **_headers_of(spec)}, timeout=_timeout(spec))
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
        message: dict[str, Any] = {"kind": "message", "role": "user", "messageId": str(uuid.uuid4()), "parts": _a2a_parts(input)}
        if context_id:
            message["contextId"] = context_id
        return message

    def _body(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        self._ids += 1
        return {"jsonrpc": "2.0", "id": self._ids, "method": method, "params": params}

    def _request_headers(self, accept: str) -> dict[str, str]:
        return {"Content-Type": "application/json", "Accept": accept, **_headers_of(self._spec)}

    async def _call(self, method: str, params: dict[str, Any]) -> Any:
        response = await self._client.post(self._endpoint, json=self._body(method, params), headers=self._request_headers("application/json"), timeout=_timeout(self._spec))
        if response.is_error:
            raise RemoteAgentError(f"A2A {method} to {self._endpoint} failed: HTTP {response.status_code}")
        body = response.json()
        if body.get("error"):
            error = body["error"]
            raise RemoteAgentError(f"A2A {method} failed: {error.get('message') if isinstance(error, dict) and error.get('message') else json.dumps(error)}")
        return body.get("result")

    async def send(self, input: TurnInput, *, context_id: str | None = None) -> RemoteReply:
        params = {"message": self._message(input, context_id), "configuration": {"blocking": True, "acceptedOutputModes": ["text/plain", "application/json"]}}
        read = _result_text(await self._call("message/send", params))
        # A server may answer before the task finishes; poll it to the end.
        i = 0
        while read.state is not None and read.state not in _TERMINAL and read.task_id:
            await asyncio.sleep(min(2.0, 0.1 * 2**i))
            read = _result_text(await self._call("tasks/get", {"id": read.task_id}))
            i += 1
        if read.state in _FAILED:
            raise RemoteAgentError(f"the remote agent's task {read.state}{f': {read.text}' if read.text else ''}")
        return RemoteReply(read.text, read.context_id, _reply_parts(read.text, read.files))

    async def stream(self, input: TurnInput, *, context_id: str | None = None) -> AsyncIterator[RemoteEvent]:
        if not self.capabilities["streaming"]:
            yield RemoteEvent("done", reply=await self.send(input, context_id=context_id))
            return
        body = self._body("message/stream", {"message": self._message(input, context_id)})
        artifacts: dict[str, str] = {}
        files: list[FilePart] = []
        context: str | None = None
        status = ""
        state: str | None = None
        async with self._client.stream("POST", self._endpoint, json=body, headers=self._request_headers("text/event-stream"), timeout=_timeout(self._spec)) as response:
            if response.is_error:
                raise RemoteAgentError(f"A2A message/stream to {self._endpoint} failed: HTTP {response.status_code}")
            async for data in _sse_data(response.aiter_text()):
                payload = json.loads(data)
                if payload.get("error"):
                    error = payload["error"]
                    raise RemoteAgentError(f"A2A message/stream failed: {error.get('message') if isinstance(error, dict) and error.get('message') else json.dumps(error)}")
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
                    state = read.state or state
                    if read.text:
                        status = read.text
        if state in _FAILED:
            raise RemoteAgentError(f"the remote agent's task {state}{f': {status}' if status else ''}")
        out = "\n".join(artifacts.values()) if artifacts else status
        yield RemoteEvent("done", reply=RemoteReply(out, context, _reply_parts(out, files)))

    async def close(self) -> None:
        if self._owned:
            await self._client.aclose()


# --------------------------------------------------------------------------- HTTP


class _HttpConnection:
    """The generic fallback: POST `{"input": <text>, "context_id": <id or null>, "parts"?: [<file parts>]}`
    as JSON and read `{"output": <text>, "context_id"?: <id>, "parts"?: [<file parts>]}`, or a
    plain-text body. File parts are in their JSON form (base64 `data`, or `url`)."""

    protocol: Literal["http"] = "http"
    name: str | None = None
    description: str | None = None

    def __init__(self, spec: RemoteSpec, options: RemoteOptions) -> None:
        self._spec = spec
        self._client, self._owned = _http(spec, options)
        self.capabilities: CrewCapabilities = _none()

    async def send(self, input: TurnInput, *, context_id: str | None = None) -> RemoteReply:
        url = self._spec.url or ""
        parts = normalise_input(input)
        files = file_parts(parts)
        payload: dict[str, Any] = {"input": text_of(parts), "context_id": context_id, **({"parts": parts_to_json(files)} if files else {})}
        try:
            response = await self._client.post(
                url,
                json=payload,
                headers={"Content-Type": "application/json", "Accept": "application/json, text/plain", **_headers_of(self._spec)},
                timeout=_timeout(self._spec),
            )
        except httpx.HTTPError as error:
            raise RemoteAgentError(f"the remote agent at {url} did not answer: {error}") from error
        if response.is_error:
            raise RemoteAgentError(f"the remote agent at {url} answered HTTP {response.status_code}")
        if "json" not in response.headers.get("content-type", ""):
            return RemoteReply(response.text)
        body = response.json()
        if not isinstance(body, dict) or not isinstance(body.get("output"), str):
            raise RemoteAgentError(f'the remote agent at {url} answered JSON without an "output" string')
        returned = file_parts(parts_from_json(body["parts"])) if isinstance(body.get("parts"), list) else []
        context = body["context_id"] if isinstance(body.get("context_id"), str) else None
        return RemoteReply(body["output"], context, _reply_parts(body["output"], returned))

    async def stream(self, input: TurnInput, *, context_id: str | None = None) -> AsyncIterator[RemoteEvent]:
        yield RemoteEvent("done", reply=await self.send(input, context_id=context_id))

    async def close(self) -> None:
        if self._owned:
            await self._client.aclose()
