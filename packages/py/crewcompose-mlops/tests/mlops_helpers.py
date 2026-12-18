"""A scripted harness that reports token usage, and agent files in a temporary directory."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from crewcompose import DirectoryRegistry
from crewcompose_adapter import HarnessTurn, SessionPlan, TokenUsage
from crewcompose_adapter.conformance import ReferenceAdapter, ScriptedModel

ROOT = Path(__file__).resolve().parents[4]
REGISTRY = DirectoryRegistry(ROOT / "registry", default_registry="crewcompose")
USAGE = TokenUsage(model="claude-test-1", input_tokens=12, output_tokens=5)


class _Session:
    def __init__(self, inner: Any, usage: TokenUsage, cost: float) -> None:
        self._inner, self._usage, self._cost = inner, usage, cost

    async def send(self, text: str) -> HarnessTurn:
        return HarnessTurn(await self._inner.send(text), cost_usd=self._cost, usage=self._usage)

    async def close(self) -> None:
        await self._inner.close()


class UsageAdapter(ReferenceAdapter):
    """The reference harness over a scripted model, reporting usage and cost for every turn."""

    def __init__(self, steps: list[dict[str, Any]], usage: TokenUsage = USAGE, cost: float = 0.01) -> None:
        model = ScriptedModel()
        model.push(steps)
        super().__init__(model)
        self._usage, self._cost = usage, cost

    async def create_session(self, plan: SessionPlan) -> _Session:  # type: ignore[override]
        return _Session(await super().create_session(plan), self._usage, self._cost)


def write(directory: Path, files: dict[str, str]) -> Path:
    """Write `files` (path → text) under `directory`; return the first one's path."""
    for name, text in files.items():
        (directory / name).parent.mkdir(parents=True, exist_ok=True)
        (directory / name).write_text(text)
    return directory / next(iter(files))


class Backend:
    """A fake tracking server: records each request and answers from `route` (status, JSON)."""

    def __init__(self, route) -> None:
        import httpx

        self.requests: list[dict] = []

        def handle(request: httpx.Request) -> httpx.Response:
            import json

            body = json.loads(request.content) if request.content else None
            seen = {"method": request.method, "url": str(request.url), "headers": dict(request.headers), "body": body}
            self.requests.append(seen)
            status, answer = route(seen)
            return httpx.Response(status, json=answer)

        self.transport = httpx.MockTransport(handle)
