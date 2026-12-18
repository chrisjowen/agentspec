"""Shared types and helpers for the remote adapter's A2A, MCP and HTTP connectors."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Literal, Protocol

import httpx

from .adapter import UNSET
from .crew.types import CrewCapabilities
from .media import FilePart, Part, TextPart, TurnInput
from .types import RemoteSpec

if TYPE_CHECKING:
    from collections.abc import AsyncIterator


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
    #: Structured output: the last A2A `DataPart`, or a non-string HTTP `output`.
    #: `UNSET` (the default) when the remote gave no structured output; `None` is a legitimate JSON `null`.
    output: Any = UNSET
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


def _reply_parts(text: str, files: list[FilePart]) -> list[Part] | None:
    """A reply's parts: its text, then its files; None when it has no files."""
    return [TextPart(text), *files] if files else None


def _none() -> CrewCapabilities:
    return {
        "native_subagents": False,
        "parallel_sessions": False,
        "structured_output": False,
        "streaming": False,
        "cost_reporting": False,
    }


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
