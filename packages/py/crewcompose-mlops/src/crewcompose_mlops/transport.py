"""Small helpers the exporters share."""

from __future__ import annotations

import base64
import json
from typing import Any

from crewcompose_adapter import BindingError

from .types import ExporterContext, RunRecord


class MlopsExportError(Exception):
    """A tracking backend refused a request."""

    def __init__(self, exporter: str, status: int, detail: str) -> None:
        super().__init__(f"{exporter}: HTTP {status}{f': {detail[:300]}' if detail else ''}")
        self.status = status


async def send_json(context: ExporterContext, exporter: str, url: str, body: Any, headers: dict[str, str]) -> Any:
    """POST JSON and read JSON back; anything but a 2xx is a MlopsExportError."""
    async with context.client() as client:
        response = await client.post(url, json=body, headers=headers)
    if not response.is_success:
        raise MlopsExportError(exporter, response.status_code, response.text)
    return response.json() if response.content else {}


def required(context: ExporterContext, exporter: str, name: str) -> str:
    """A secret the exporter needs; missing fails the bind."""
    value = context.secrets(name)
    if not value:
        raise BindingError(f"the {exporter} exporter needs {name}, which is not set")
    return value


def basic(user: str, password: str) -> str:
    return "Basic " + base64.b64encode(f"{user}:{password}".encode()).decode()


def _flat(values: dict[str, Any], prefix: str = "", limit: int = 6000) -> dict[str, str]:
    return {
        f"{prefix}{k}": (v if isinstance(v, str) else json.dumps(v, default=str))[:limit]
        for k, v in values.items()
        if v is not None
    }


def run_params(run: RunRecord, limit: int = 6000) -> dict[str, str]:
    """A run's params and versions as flat string params: `param.<name>`, then `agent.version`, `prompt.sha256` and so on."""
    v = run.versions
    return {
        **_flat(run.params, "param.", limit),
        **_flat(
            {
                "agent.version": v.agent,
                "prompt.sha256": v.prompt_sha256,
                "prompt.ref": v.prompt_ref,
                "prompt.integrity": v.prompt_integrity,
                "lock.sha256": v.lock,
                "model.prefer": ",".join(v.model_prefer) if v.model_prefer else None,
                "model.reasoning": v.model_reasoning,
                "model.used": ",".join(v.models_used) if v.models_used else None,
            },
            "",
            limit,
        ),
    }


def run_metrics(run: RunRecord, scores: list | None = None) -> dict[str, float]:
    """A run's metrics and scores as one flat map; scores are `score.<name>`."""
    return {**run.metrics, **{f"score.{s.name}": s.value for s in (run.scores if scores is None else scores)}}
