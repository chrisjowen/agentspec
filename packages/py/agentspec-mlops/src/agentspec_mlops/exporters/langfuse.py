"""Runs to Langfuse through its ingestion API."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Any

from ..transport import MlopsExportError, basic, required, run_params, send_json
from ..types import ExportedRun, ExporterContext, RunRecord, Score


def _iso(seconds: float) -> str:
    return datetime.fromtimestamp(seconds, UTC).isoformat().replace("+00:00", "Z")


class LangfuseExporter:
    """A Langfuse trace per run, with a generation for its tokens and cost and a score per evaluation score.

    Params, versions and metrics are the trace's metadata, the experiment and tags its tags, the crew
    run its session. Reads LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY and LANGFUSE_HOST (or
    LANGFUSE_BASE_URL; default https://cloud.langfuse.com).
    """

    name = "langfuse"

    def __init__(self, context: ExporterContext) -> None:
        self._context = context
        self._base = (
            context.secrets("LANGFUSE_HOST") or context.secrets("LANGFUSE_BASE_URL") or "https://cloud.langfuse.com"
        ).rstrip("/")
        self._auth = {
            "authorization": basic(
                required(context, "langfuse", "LANGFUSE_PUBLIC_KEY"),
                required(context, "langfuse", "LANGFUSE_SECRET_KEY"),
            )
        }

    async def _ingest(self, batch: list[tuple[str, dict[str, Any]]]) -> None:
        now = _iso(datetime.now(UTC).timestamp())
        events = [{"id": str(uuid.uuid4()), "timestamp": now, "type": kind, "body": body} for kind, body in batch]
        result = await send_json(
            self._context, "langfuse", f"{self._base}/api/public/ingestion", {"batch": events}, self._auth
        )
        errors = result.get("errors") or []
        if errors:
            raise MlopsExportError("langfuse", int(errors[0].get("status") or 400), str(errors[0]))

    @staticmethod
    def _scores(trace_id: str, scores: list[Score]) -> list[tuple[str, dict[str, Any]]]:
        return [
            (
                "score-create",
                {
                    "id": f"{trace_id}:{s.name}",
                    "traceId": trace_id,
                    "name": s.name,
                    "value": s.value,
                    "dataType": "NUMERIC",
                    **({"comment": s.comment} if s.comment else {}),
                },
            )
            for s in scores
        ]

    async def export(self, run: RunRecord) -> ExportedRun:
        trace: dict[str, Any] = {
            "id": run.id,
            "timestamp": _iso(run.started_at),
            "name": run.name,
            "release": run.versions.prompt_sha256,
            "tags": [run.experiment, *(f"{k}:{v}" for k, v in run.tags.items())],
            "metadata": {"agent": run.agent, "status": run.status, "params": run_params(run), "metrics": run.metrics},
        }
        for key, value in (
            ("sessionId", run.parent),
            ("input", run.input),
            ("output", run.output),
            ("version", run.versions.agent),
        ):
            if value is not None:
                trace[key] = value
        batch: list[tuple[str, dict[str, Any]]] = [("trace-create", trace)]
        tokens_in, tokens_out, cost = (
            run.metrics.get("input_tokens", 0),
            run.metrics.get("output_tokens", 0),
            run.metrics.get("cost_usd", 0),
        )
        if tokens_in + tokens_out > 0 or cost > 0:
            model = (
                run.versions.models_used[0] if run.versions.models_used else (run.versions.model_prefer or [None])[0]
            )
            generation: dict[str, Any] = {
                "id": f"{run.id}:model",
                "traceId": run.id,
                "name": "model",
                "startTime": _iso(run.started_at),
                "endTime": _iso(run.ended_at),
                "usageDetails": {"input": tokens_in, "output": tokens_out},
                "costDetails": {"total": cost},
            }
            if model is not None:
                generation["model"] = model
            batch.append(("generation-create", generation))
        batch.extend(self._scores(run.id, run.scores))
        await self._ingest(batch)
        return ExportedRun(run.id)

    async def score(self, run: RunRecord, exported: ExportedRun, scores: list[Score]) -> None:
        await self._ingest(self._scores(exported.id, scores))
