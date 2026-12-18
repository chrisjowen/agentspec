"""Runs to an MLflow tracking server over its REST API."""

from __future__ import annotations

import asyncio
import time
from urllib.parse import quote

from ..transport import MlopsExportError, basic, required, run_metrics, run_params, send_json
from ..types import ExportedRun, ExporterContext, RunRecord, Score

_STATUS = {"finished": "FINISHED", "failed": "FAILED", "denied": "KILLED"}


class MlflowExporter:
    """One MLflow run per agent run, in the experiment the block names, with params, metrics and tags.

    Scores are metrics named `score.<name>`. Reads MLFLOW_TRACKING_URI, and MLFLOW_TRACKING_TOKEN or
    MLFLOW_TRACKING_USERNAME and MLFLOW_TRACKING_PASSWORD when the server needs them.
    """

    name = "mlflow"

    def __init__(self, context: ExporterContext) -> None:
        self._context = context
        self._base = required(context, "mlflow", "MLFLOW_TRACKING_URI").rstrip("/")
        token = context.secrets("MLFLOW_TRACKING_TOKEN")
        user, password = context.secrets("MLFLOW_TRACKING_USERNAME"), context.secrets("MLFLOW_TRACKING_PASSWORD")
        self._auth = (
            {"authorization": f"Bearer {token}"}
            if token
            else {"authorization": basic(user, password)}
            if user and password
            else {}
        )
        self._experiments: dict[str, str] = {}
        self._lock = asyncio.Lock()

    async def _post(self, path: str, body: dict) -> dict:
        return await send_json(self._context, "mlflow", f"{self._base}/api/2.0/mlflow/{path}", body, self._auth)

    async def _find(self, name: str) -> str | None:
        async with self._context.client() as client:
            response = await client.get(
                f"{self._base}/api/2.0/mlflow/experiments/get-by-name?experiment_name={quote(name)}", headers=self._auth
            )
        if response.status_code == 404:
            return None
        if not response.is_success:
            raise MlopsExportError("mlflow", response.status_code, response.text)
        return str(response.json()["experiment"]["experiment_id"])

    async def _experiment(self, name: str) -> str:
        async with self._lock:
            if name not in self._experiments:
                found = await self._find(name)
                if found is None:
                    try:
                        found = str((await self._post("experiments/create", {"name": name}))["experiment_id"])
                    except MlopsExportError:
                        found = await self._find(name)  # another process created it first
                        if found is None:
                            raise
                self._experiments[name] = found
            return self._experiments[name]

    async def _log_metrics(self, run_id: str, metrics: dict[str, float], at: float) -> None:
        entries = [{"key": k, "value": v, "timestamp": int(at * 1000), "step": 0} for k, v in metrics.items()]
        for i in range(0, len(entries), 1000):
            await self._post("runs/log-batch", {"run_id": run_id, "metrics": entries[i : i + 1000]})

    async def export(self, run: RunRecord) -> ExportedRun:
        experiment_id = await self._experiment(run.experiment)
        tags = {
            **run.tags,
            "mlflow.runName": run.name,
            "crewcompose.agent": run.agent,
            "crewcompose.session.id": run.id,
            "crewcompose.status": run.status,
            **({"crewcompose.parent": run.parent} if run.parent else {}),
            **({"crewcompose.input": run.input[:5000]} if run.input is not None else {}),
            **({"crewcompose.output": run.output[:5000]} if run.output is not None else {}),
        }
        created = await self._post(
            "runs/create",
            {
                "experiment_id": experiment_id,
                "run_name": run.name,
                "start_time": int(run.started_at * 1000),
                "tags": [{"key": k, "value": v} for k, v in tags.items()],
            },
        )
        run_id = str(created["run"]["info"]["run_id"])
        params = [{"key": k, "value": v} for k, v in run_params(run).items()]
        for i in range(0, len(params), 100):
            await self._post("runs/log-batch", {"run_id": run_id, "params": params[i : i + 100]})
        await self._log_metrics(run_id, run_metrics(run), run.ended_at)
        await self._post(
            "runs/update", {"run_id": run_id, "status": _STATUS[run.status], "end_time": int(run.ended_at * 1000)}
        )
        return ExportedRun(run_id, f"{self._base}/#/experiments/{experiment_id}/runs/{run_id}")

    async def score(self, run: RunRecord, exported: ExportedRun, scores: list[Score]) -> None:
        await self._log_metrics(exported.id, {f"score.{s.name}": s.value for s in scores}, time.time())
