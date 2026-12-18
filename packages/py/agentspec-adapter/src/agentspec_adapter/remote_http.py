"""The generic HTTP remote connector: a plain JSON or text POST/response, no protocol of its own."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Literal

import httpx

from .remote_base import RemoteAgentError, RemoteEvent, RemoteOptions, RemoteReply, _headers_of, _http, _none, _timeout

if TYPE_CHECKING:
    from collections.abc import AsyncIterator

    from .crew.types import CrewCapabilities
    from .types import RemoteSpec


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
