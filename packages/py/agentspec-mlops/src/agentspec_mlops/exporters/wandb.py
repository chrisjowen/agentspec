"""Runs to Weights & Biases through its public GraphQL API."""

from __future__ import annotations

import hashlib
import json
import re
from typing import Any

from ..transport import MlopsExportError, basic, required, run_metrics, run_params, send_json
from ..types import ExportedRun, ExporterContext, RunRecord, Score

_UPSERT = """mutation UpsertBucket($name: String, $project: String, $entity: String, $groupName: String, $displayName: String, $notes: String, $config: JSONString, $jobType: String, $state: String, $tags: [String!], $summaryMetrics: JSONString) {
  upsertBucket(input: { name: $name, modelName: $project, entityName: $entity, groupName: $groupName, displayName: $displayName, notes: $notes, config: $config, jobType: $jobType, state: $state, tags: $tags, summaryMetrics: $summaryMetrics }) {
    bucket { id name project { name entity { name } } }
  }
}"""


def _run_name(run_id: str) -> str:
    """A W&B run id: letters, digits, `-` and `_`.

    Sanitizing can map distinct ids onto the same name (e.g. the `:` in a crew member session
    id `"<run>:<member>"` becomes `-`), so a short hash of the original id is appended whenever
    sanitizing changed it, to keep names collision-free.
    """
    sanitized = re.sub(r"[^A-Za-z0-9_-]+", "-", run_id)
    if sanitized == run_id:
        return sanitized[:128]
    suffix = hashlib.sha256(run_id.encode()).hexdigest()[:8]
    return f"{sanitized[: 128 - len(suffix) - 1]}-{suffix}"


class WandbExporter:
    """A W&B run per agent run, in the project the block names (its `experiment`).

    Params and versions are the run's config, metrics and scores its summary, the crew run its group.
    Reads WANDB_API_KEY, and WANDB_ENTITY and WANDB_BASE_URL (default https://api.wandb.ai) when set.
    """

    name = "wandb"

    def __init__(self, context: ExporterContext) -> None:
        self._context = context
        self._base = (context.secrets("WANDB_BASE_URL") or "https://api.wandb.ai").rstrip("/")
        self._auth = {"authorization": basic("api", required(context, "wandb", "WANDB_API_KEY"))}
        self._entity = context.secrets("WANDB_ENTITY")

    async def _upsert(self, variables: dict[str, Any]) -> dict[str, Any]:
        body = {"query": _UPSERT, "variables": {**({"entity": self._entity} if self._entity else {}), **variables}}
        result = await send_json(self._context, "wandb", f"{self._base}/graphql", body, self._auth)
        if result.get("errors"):
            raise MlopsExportError("wandb", 400, json.dumps(result["errors"][0]))
        return result["data"]["upsertBucket"]["bucket"] or {}

    async def export(self, run: RunRecord) -> ExportedRun:
        name = _run_name(run.id)
        variables: dict[str, Any] = {
            "name": name,
            "project": run.experiment,
            "displayName": run.name,
            "jobType": "agent",
            "state": "finished" if run.status == "finished" else "failed",
            "tags": [f"{k}:{v}"[:64] for k, v in run.tags.items()],
            "config": json.dumps({k: {"value": v, "desc": None} for k, v in run_params(run).items()}),
            "summaryMetrics": json.dumps(run_metrics(run)),
        }
        if run.parent is not None:
            variables["groupName"] = _run_name(run.parent)
        if run.output is not None:
            variables["notes"] = run.output[:5000]
        bucket = await self._upsert(variables)
        owner = ((bucket.get("project") or {}).get("entity") or {}).get("name") or self._entity
        return ExportedRun(name, f"https://wandb.ai/{owner}/{run.experiment}/runs/{name}" if owner else None)

    async def score(self, run: RunRecord, exported: ExportedRun, scores: list[Score]) -> None:
        # The summary is replaced whole, so send every metric and score the run has so far.
        await self._upsert(
            {"name": exported.id, "project": run.experiment, "summaryMetrics": json.dumps(run_metrics(run))}
        )
