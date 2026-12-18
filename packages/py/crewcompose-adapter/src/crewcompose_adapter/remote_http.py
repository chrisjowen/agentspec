"""The generic HTTP remote connector: a plain JSON or text POST/response, no protocol of its own."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any, Literal

import httpx

from .media import TurnInput, file_parts, normalise_input, parts_from_json, parts_to_json, text_of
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
        payload: dict[str, Any] = {
            "input": text_of(parts),
            "context_id": context_id,
            **({"parts": parts_to_json(files)} if files else {}),
        }
        try:
            response = await self._client.post(
                url,
                json=payload,
                headers={
                    "Content-Type": "application/json",
                    "Accept": "application/json, text/plain",
                    **_headers_of(self._spec),
                },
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
        returned = file_parts(parts_from_json(body["parts"])) if isinstance(body.get("parts"), list) else []
        if isinstance(out, str):
            return RemoteReply(out, context, parts=_reply_parts(out, returned))
        text = json.dumps(out, separators=(",", ":"), ensure_ascii=False)
        return RemoteReply(text, context, out, _reply_parts(text, returned))

    async def stream(self, input: TurnInput, *, context_id: str | None = None) -> AsyncIterator[RemoteEvent]:
        yield RemoteEvent("done", reply=await self.send(input, context_id=context_id))

    async def close(self) -> None:
        if self._owned:
            await self._client.aclose()
