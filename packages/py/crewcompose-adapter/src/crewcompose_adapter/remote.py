"""The remote adapter: one client for agents someone else runs, over A2A, MCP or plain HTTP.

A crew treats a remote member exactly like a local one (both are reached through a member
session), and an agent/v1 `type: agent` tool with `remote:` calls one directly. Only the
boundary is ours: what is sent, the auth header, the timeout. The remote agent's prompt,
tools and guards belong to its owner.
"""

from __future__ import annotations

from .remote_a2a import _A2AConnection
from .remote_base import (
    McpCallResult,
    McpConnector,
    McpTool,
    McpToolClient,
    RemoteAgentError,
    RemoteConnection,
    RemoteEvent,
    RemoteOptions,
    RemoteReply,
)
from .remote_http import _HttpConnection
from .remote_mcp import TASK_ARGUMENTS, _McpConnection, mcp_files, task_argument
from .types import RemoteSpec

__all__ = [
    "TASK_ARGUMENTS",
    "McpCallResult",
    "McpConnector",
    "McpTool",
    "McpToolClient",
    "RemoteAgentError",
    "RemoteConnection",
    "RemoteEvent",
    "RemoteOptions",
    "RemoteReply",
    "connect_remote",
    "mcp_files",
    "task_argument",
]


async def connect_remote(spec: RemoteSpec, options: RemoteOptions | None = None) -> RemoteConnection:
    """Connect to a remote agent. For A2A this fetches and checks the agent card, so a bad endpoint fails at load time."""
    options = options or RemoteOptions()
    if spec.protocol == "a2a":
        return await _A2AConnection.connect(spec, options)
    if spec.protocol == "mcp":
        return await _McpConnection.connect(spec, options)
    return _HttpConnection(spec, options)
