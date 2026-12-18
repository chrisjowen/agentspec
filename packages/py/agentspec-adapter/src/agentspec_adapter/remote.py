"""The remote adapter: one client for agents someone else runs, over A2A, MCP or plain HTTP.

A crew treats a remote member exactly like a local one (both are reached through a member
session), and an agent/v1 `type: agent` tool with `remote:` calls one directly. Only the
boundary is ours: what is sent, the auth header, the timeout. The remote agent's prompt,
tools and guards belong to its owner.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import re
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass
from datetime import timedelta
from typing import Any, Literal, Protocol
from urllib.parse import urljoin

import httpx

from .adapter import UNSET
from .crew.types import CrewCapabilities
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
    #: Structured output: the last A2A `DataPart`, or a non-string HTTP `output`.
    #: `UNSET` (the default) when the remote gave no structured output; `None` is a legitimate JSON `null`.
    output: Any = UNSET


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

    async def send(self, text: str, *, context_id: str | None = None) -> RemoteReply: ...

    def stream(self, text: str, *, context_id: str | None = None) -> AsyncIterator[RemoteEvent]:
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
        return await _McpConnection.connect(spec, options)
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


_TERMINAL = {"completed", "failed", "canceled", "rejected", "input-required", "auth-required", "unknown"}
_FAILED = {"failed", "rejected", "canceled"}


def _parts_data(parts: Any) -> Any:
    """The structured output of A2A parts: the last data part's data, or UNSET when there is none."""
    data = [p.get("data") for p in (parts if isinstance(parts, list) else []) if isinstance(p, dict) and (p.get("kind") == "data" or ("data" in p and not isinstance(p.get("text"), str)))]
    return data[-1] if data else UNSET


@dataclass(slots=True)
class _Read:
    text: str
    state: str | None = None
    context_id: str | None = None
    task_id: str | None = None
    output: Any = UNSET


def _result_text(result: Any) -> _Read:
    """The reply text and structured output of an A2A `Message` or `Task` result."""
    if not isinstance(result, dict):
        return _Read("")
    context_id = result.get("contextId") or None
    if result.get("kind") == "message" or (result.get("role") is not None and result.get("parts") is not None):
        return _Read(_parts_text(result.get("parts")), context_id=context_id, output=_parts_data(result.get("parts")))
    artifacts = [a for a in result["artifacts"] if isinstance(a, dict)] if isinstance(result.get("artifacts"), list) else []
    artifact_text = "\n".join(t for t in (_parts_text(a.get("parts")) for a in artifacts) if t)
    data = [d for d in (_parts_data(a.get("parts")) for a in artifacts) if d is not UNSET]
    status = result.get("status") if isinstance(result.get("status"), dict) else {}
    message = status.get("message") if isinstance(status.get("message"), dict) else {}
    return _Read(artifact_text or _parts_text(message.get("parts")), status.get("state"), context_id, result.get("id") or None, data[-1] if data else UNSET)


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

    def _message(self, text: str, context_id: str | None) -> dict[str, Any]:
        message: dict[str, Any] = {"kind": "message", "role": "user", "messageId": str(uuid.uuid4()), "parts": [{"kind": "text", "text": text}]}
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

    async def send(self, text: str, *, context_id: str | None = None) -> RemoteReply:
        params = {"message": self._message(text, context_id), "configuration": {"blocking": True, "acceptedOutputModes": ["text/plain", "application/json"]}}
        read = _result_text(await self._call("message/send", params))
        # A server may answer before the task finishes; poll it to the end.
        i = 0
        while read.state is not None and read.state not in _TERMINAL and read.task_id:
            await asyncio.sleep(min(2.0, 0.1 * 2**i))
            read = _result_text(await self._call("tasks/get", {"id": read.task_id}))
            i += 1
        if read.state in _FAILED:
            raise RemoteAgentError(f"the remote agent's task {read.state}{f': {read.text}' if read.text else ''}")
        return RemoteReply(read.text, read.context_id, read.output)

    async def stream(self, text: str, *, context_id: str | None = None) -> AsyncIterator[RemoteEvent]:
        if not self.capabilities["streaming"]:
            yield RemoteEvent("done", reply=await self.send(text, context_id=context_id))
            return
        body = self._body("message/stream", {"message": self._message(text, context_id)})
        artifacts: dict[str, str] = {}
        context: str | None = None
        output: Any = UNSET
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
        yield RemoteEvent("done", reply=RemoteReply(out, context, output))

    async def close(self) -> None:
        if self._owned:
            await self._client.aclose()


# --------------------------------------------------------------------------- MCP

#: The argument names a remote agent's MCP tool is most likely to take its task in.
TASK_ARGUMENTS = ("prompt", "input", "task", "query", "question", "message", "text")


def task_argument(schema: dict[str, Any] | None) -> str | None:
    """Which argument of an MCP tool takes the task: its only required string, or a conventional name."""
    schema = schema or {}
    properties = schema.get("properties") if isinstance(schema.get("properties"), dict) else {}
    required = [str(k) for k in schema["required"]] if isinstance(schema.get("required"), list) else []
    strings = [k for k, p in properties.items() if (p.get("type") if isinstance(p, dict) else None) in ("string", None)]
    required_strings = [k for k in required if k in strings]
    if len(required_strings) == 1:
        return required_strings[0]
    if len(required) > 1:
        return None
    return next((name for name in TASK_ARGUMENTS if name in strings), None) or (strings[0] if len(strings) == 1 else None)


class _SdkMcpClient:
    """The `mcp` package's Streamable HTTP client. One background task owns the transport, so the
    connection can be opened and closed from different tasks (anyio requires a context to be
    exited in the task that entered it)."""

    def __init__(self, session: Any, closed: asyncio.Event, runner: asyncio.Task[None]) -> None:
        self._session = session
        self._closed = closed
        self._runner = runner

    @classmethod
    async def open(cls, url: str, headers: dict[str, str]) -> _SdkMcpClient:
        from mcp import ClientSession
        from mcp.client.streamable_http import streamable_http_client

        ready: asyncio.Future[Any] = asyncio.get_running_loop().create_future()
        closed = asyncio.Event()

        async def run() -> None:
            try:
                async with (
                    httpx.AsyncClient(headers=headers, timeout=httpx.Timeout(30.0, read=300.0)) as http,
                    streamable_http_client(url, http_client=http) as (read, write, _),
                    ClientSession(read, write) as session,
                ):
                    await session.initialize()
                    ready.set_result(session)
                    await closed.wait()
            except BaseException as error:
                if not ready.done():
                    ready.set_exception(error if isinstance(error, Exception) else RuntimeError(str(error)))
                if not isinstance(error, Exception):
                    raise

        runner = asyncio.create_task(run())
        session = await ready
        return cls(session, closed, runner)

    async def list_tools(self) -> list[McpTool]:
        result = await self._session.list_tools()
        return [McpTool(t.name, t.description, t.inputSchema) for t in result.tools]

    async def call_tool(self, name: str, args: dict[str, Any], timeout: float | None = None) -> McpCallResult:
        result = await self._session.call_tool(name, args, read_timeout_seconds=timedelta(seconds=timeout) if timeout is not None else None)
        text = "\n".join(getattr(c, "text", "") if getattr(c, "type", None) == "text" else f"[{getattr(c, 'type', 'content')}]" for c in result.content or [])
        return McpCallResult(text, result.isError is True)

    async def close(self) -> None:
        self._closed.set()
        with contextlib.suppress(Exception):
            await self._runner


async def _sdk_mcp_client(url: str, headers: dict[str, str]) -> McpToolClient:
    return await _SdkMcpClient.open(url, headers)


class _McpConnection:
    protocol: Literal["mcp"] = "mcp"
    name: str | None = None

    def __init__(self, spec: RemoteSpec, client: McpToolClient, argument: str, description: str | None) -> None:
        self._spec = spec
        self._client = client
        self._argument = argument
        self.capabilities: CrewCapabilities = _none()
        self.description = description

    @classmethod
    async def connect(cls, spec: RemoteSpec, options: RemoteOptions) -> _McpConnection:
        try:
            client = await (options.mcp or _sdk_mcp_client)(spec.url or "", _headers_of(spec))
        except Exception as error:
            raise RemoteAgentError(f"cannot connect to the MCP server at {spec.url}: {error}") from error
        try:
            tools = await client.list_tools()
            tool = next((t for t in tools if t.name == spec.tool), None)
            if tool is None:
                raise RemoteAgentError(f'the MCP server at {spec.url} has no tool "{spec.tool}" (it has {", ".join(t.name for t in tools) or "none"})')
            argument = task_argument(tool.input_schema)
            if argument is None:
                raise RemoteAgentError(
                    f'cannot tell which argument of the MCP tool "{spec.tool}" takes the task; it needs one required string argument or one named {", ".join(TASK_ARGUMENTS)}'
                )
        except BaseException:
            await client.close()
            raise
        return cls(spec, client, argument, tool.description)

    async def send(self, text: str, *, context_id: str | None = None) -> RemoteReply:
        timeout = self._spec.timeout_ms / 1000 if self._spec.timeout_ms is not None else None
        result = await asyncio.wait_for(self._client.call_tool(self._spec.tool or "", {self._argument: text}, timeout), timeout)
        if result.is_error:
            raise RemoteAgentError(f'the MCP tool "{self._spec.tool}" failed: {result.text}')
        return RemoteReply(result.text)

    async def stream(self, text: str, *, context_id: str | None = None) -> AsyncIterator[RemoteEvent]:
        yield RemoteEvent("done", reply=await self.send(text, context_id=context_id))

    async def close(self) -> None:
        await self._client.close()


# --------------------------------------------------------------------------- HTTP


class _HttpConnection:
    """The generic fallback: POST `{"input": <text>, "context_id": <id or null>}` as JSON and read
    `{"output": <text>, "context_id"?: <id>}`, or a plain-text body."""

    protocol: Literal["http"] = "http"
    name: str | None = None
    description: str | None = None

    def __init__(self, spec: RemoteSpec, options: RemoteOptions) -> None:
        self._spec = spec
        self._client, self._owned = _http(spec, options)
        self.capabilities: CrewCapabilities = _none()

    async def send(self, text: str, *, context_id: str | None = None) -> RemoteReply:
        url = self._spec.url or ""
        try:
            response = await self._client.post(
                url,
                json={"input": text, "context_id": context_id},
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
        if not isinstance(body, dict) or "output" not in body:
            raise RemoteAgentError(f'the remote agent at {url} answered JSON without an "output"')
        # A JSON value other than a string is the remote agent's structured output.
        out, context = body["output"], body["context_id"] if isinstance(body.get("context_id"), str) else None
        return RemoteReply(out, context) if isinstance(out, str) else RemoteReply(json.dumps(out, separators=(",", ":"), ensure_ascii=False), context, out)

    async def stream(self, text: str, *, context_id: str | None = None) -> AsyncIterator[RemoteEvent]:
        yield RemoteEvent("done", reply=await self.send(text, context_id=context_id))

    async def close(self) -> None:
        if self._owned:
            await self._client.aclose()
