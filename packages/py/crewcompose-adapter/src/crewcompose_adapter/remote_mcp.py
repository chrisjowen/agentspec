"""The MCP remote connector: calls one tool of an MCP server over Streamable HTTP."""

from __future__ import annotations

import asyncio
import contextlib
from collections.abc import Sequence
from datetime import timedelta
from typing import TYPE_CHECKING, Any, Literal

import httpx

from .errors import MediaError
from .media import FilePart, TurnInput, decode_base64, file_parts, normalise_input, text_of
from .remote_base import (
    McpCallResult,
    McpConnector,
    McpTool,
    McpToolClient,
    RemoteAgentError,
    RemoteEvent,
    RemoteOptions,
    RemoteReply,
    _headers_of,
    _none,
    _reply_parts,
)

if TYPE_CHECKING:
    from collections.abc import AsyncIterator

    from .crew.types import CrewCapabilities
    from .types import RemoteSpec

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
    return next((name for name in TASK_ARGUMENTS if name in strings), None) or (
        strings[0] if len(strings) == 1 else None
    )


def _get(item: Any, key: str) -> Any:
    return item.get(key) if isinstance(item, dict) else getattr(item, key, None)


def mcp_files(content: Sequence[Any]) -> list[FilePart]:
    """MCP image, audio and embedded blob resource content as file parts (content as dicts or `mcp` SDK objects).

    Invalid base64 refuses the result.
    """
    files: list[FilePart] = []
    for c in content:
        kind = _get(c, "type")
        if kind in ("image", "audio") and isinstance(_get(c, "data"), str):
            data = decode_base64(_get(c, "data"))
            if data is None:
                raise MediaError([f"the MCP tool's {kind} content has invalid base64 data"])
            files.append(FilePart(str(_get(c, "mimeType") or "application/octet-stream"), data=data))
        elif kind == "resource" and isinstance(_get(_get(c, "resource"), "blob"), str):
            resource = _get(c, "resource")
            data = decode_base64(_get(resource, "blob"))
            if data is None:
                raise MediaError(["the MCP tool's resource content has an invalid base64 blob"])
            files.append(
                FilePart(
                    str(_get(resource, "mimeType") or "application/octet-stream"),
                    data=data,
                    name=str(_get(resource, "uri") or ""),
                )
            )
    return files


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
        result = await self._session.call_tool(
            name, args, read_timeout_seconds=timedelta(seconds=timeout) if timeout is not None else None
        )
        content = list(result.content or [])
        text = "\n".join(getattr(c, "text", "") for c in content if getattr(c, "type", None) == "text")
        return McpCallResult(text, result.isError is True, mcp_files(content))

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
        connector: McpConnector = options.mcp or _sdk_mcp_client
        try:
            client = await connector(spec.url or "", _headers_of(spec))
        except Exception as error:
            raise RemoteAgentError(f"cannot connect to the MCP server at {spec.url}: {error}") from error
        try:
            tools = await client.list_tools()
            tool = next((t for t in tools if t.name == spec.tool), None)
            if tool is None:
                raise RemoteAgentError(
                    f'the MCP server at {spec.url} has no tool "{spec.tool}" (it has {", ".join(t.name for t in tools) or "none"})'
                )
            argument = task_argument(tool.input_schema)
            if argument is None:
                raise RemoteAgentError(
                    f'cannot tell which argument of the MCP tool "{spec.tool}" takes the task; it needs one required string argument or one named {", ".join(TASK_ARGUMENTS)}'
                )
        except BaseException:
            await client.close()
            raise
        return cls(spec, client, argument, tool.description)

    async def send(self, input: TurnInput, *, context_id: str | None = None) -> RemoteReply:
        parts = normalise_input(input)
        if file_parts(parts):
            raise RemoteAgentError(f'the MCP tool "{self._spec.tool}" takes text only; it cannot be sent files')
        timeout = self._spec.timeout_ms / 1000 if self._spec.timeout_ms is not None else None
        result = await asyncio.wait_for(
            self._client.call_tool(self._spec.tool or "", {self._argument: text_of(parts)}, timeout), timeout
        )
        if result.is_error:
            raise RemoteAgentError(f'the MCP tool "{self._spec.tool}" failed: {result.text}')
        return RemoteReply(result.text, parts=_reply_parts(result.text, list(result.files)))

    async def stream(self, input: TurnInput, *, context_id: str | None = None) -> AsyncIterator[RemoteEvent]:
        yield RemoteEvent("done", reply=await self.send(input, context_id=context_id))

    async def close(self) -> None:
        await self._client.close()
