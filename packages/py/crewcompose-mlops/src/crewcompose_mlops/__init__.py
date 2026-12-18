"""Run tracking for crewcompose agents and crews: the mlops@1 extension.

Each session of an agent whose file has an `mlops` block becomes a run in MLflow, Langfuse or
Weights & Biases, through the exporter the block names: its params, token use, cost and outcome,
its evaluation scores, and which prompt and model version produced it (content hashes from the
lock file). Credentials come from the host's secrets, never from the file. The adapter attaches
the default instance by itself for files with an `mlops` block.
"""

from __future__ import annotations

import asyncio
import warnings
from collections import OrderedDict
from collections.abc import Callable

import httpx

from crewcompose_adapter import BindingError, InstrumentedTarget, PolicyObserver

from .exporters import LangfuseExporter, MlflowExporter, WandbExporter
from .tracker import MlopsSettings, evaluate, mlops_settings, tracker, versions_of
from .transport import MlopsExportError, run_metrics, run_params
from .types import (
    Evaluator,
    ExportedRun,
    ExporterContext,
    ExporterFactory,
    MlopsExporter,
    RunRecord,
    RunVersions,
    Score,
)

#: The exporters every mlops instrumentation knows, by the name an `mlops` block gives.
BUILTIN_EXPORTERS: dict[str, ExporterFactory] = {
    "mlflow": MlflowExporter,
    "langfuse": LangfuseExporter,
    "wandb": WandbExporter,
}

#: How many finished runs are kept for late scores.
_KEEP = 1000


def _warn(error: BaseException, run: RunRecord | None = None) -> None:
    warnings.warn(f"mlops: {error}", stacklevel=2)


class _Tracked:
    def __init__(
        self, record: RunRecord, exporter: MlopsExporter, exported: asyncio.Future[ExportedRun | None]
    ) -> None:
        self.record, self.exporter, self.exported = record, exporter, exported


class MlopsInstrumentation:
    """The mlops@1 instrumentation. Pass it in `instrumentation` to `create_agent` or `create_crew`.

    * `exporters`: more exporters (or replacements), by name.
    * `evaluators`: evaluators, by the name an `mlops` block's `evaluators` gives.
    * `transport`: the httpx transport exporters use (tests pass an `httpx.MockTransport`).
    * `on_error`: told when an export or an evaluator fails; a run never fails because tracking did.
    """

    name = "mlops"

    def __init__(
        self,
        *,
        exporters: dict[str, ExporterFactory] | None = None,
        evaluators: dict[str, Evaluator] | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
        on_error: Callable[[BaseException, RunRecord | None], None] | None = None,
    ) -> None:
        self._exporters = {**BUILTIN_EXPORTERS, **(exporters or {})}
        self._evaluators = dict(evaluators or {})
        self._transport = transport
        self._on_error = on_error or _warn
        self._runs: OrderedDict[str, _Tracked] = OrderedDict()

    def register_exporter(self, name: str, factory: ExporterFactory) -> MlopsInstrumentation:
        self._exporters[name] = factory
        return self

    def register_evaluator(self, name: str, evaluator: Evaluator) -> MlopsInstrumentation:
        self._evaluators[name] = evaluator
        return self

    def bind(self, target: InstrumentedTarget) -> PolicyObserver | None:
        settings = mlops_settings(target)
        if settings is None:
            return None
        where = f'the mlops block of {target.kind} "{target.name}"'
        factory = self._exporters.get(settings.exporter)
        if factory is None:
            raise BindingError(
                f'{where} names exporter "{settings.exporter}", which is not registered (known: {", ".join(self._exporters)})'
            )
        missing = [name for name in settings.evaluators if name not in self._evaluators]
        if missing:
            raise BindingError(
                f"{where} names evaluator{'s' if len(missing) > 1 else ''} {', '.join(repr(m) for m in missing)}, not registered"
            )
        exporter = factory(
            ExporterContext(target.secrets, lambda: httpx.AsyncClient(transport=self._transport, timeout=30))
        )
        evaluators = [(name, self._evaluators[name]) for name in settings.evaluators]

        async def finish(record: RunRecord) -> None:
            await self._finish(record, exporter, evaluators, settings.capture_content)

        return tracker(target, settings, finish)

    def run(self, run_id: str) -> RunRecord | None:
        """A finished run, by its session id (while it is kept)."""
        tracked = self._runs.get(run_id)
        return tracked.record if tracked else None

    async def exported(self, run_id: str) -> ExportedRun | None:
        """Where a finished run went; None when its export failed."""
        tracked = self._runs.get(run_id)
        return await tracked.exported if tracked else None

    async def score(self, run_id: str, scores: Score | list[Score]) -> None:
        """Add evaluation scores to a finished run, for scores computed after it ended."""
        tracked = self._runs.get(run_id)
        if tracked is None:
            raise KeyError(f'no tracked run "{run_id}"')
        exported = await tracked.exported
        if exported is None:
            raise RuntimeError(f'run "{run_id}" was not exported, so it cannot be scored')
        added = scores if isinstance(scores, list) else [scores]
        tracked.record.scores.extend(added)
        await tracked.exporter.score(tracked.record, exported, added)

    async def flush(self) -> None:
        """Wait for every export in flight."""
        await asyncio.gather(*(t.exported for t in self._runs.values()), return_exceptions=True)

    async def _finish(
        self, record: RunRecord, exporter: MlopsExporter, evaluators: list, capture_content: bool
    ) -> None:
        exported: asyncio.Future[ExportedRun | None] = asyncio.get_running_loop().create_future()
        self._runs[record.id] = _Tracked(record, exporter, exported)
        while len(self._runs) > _KEEP:
            self._runs.popitem(last=False)
        record.scores.extend(await evaluate(record, evaluators, lambda error: self._on_error(error, record)))
        if not capture_content:
            # Evaluators saw the input and output; the backend does not unless the block asks.
            record.input = record.output = None
        try:
            exported.set_result(await exporter.export(record))
        except Exception as error:
            self._on_error(error, record)
            exported.set_result(None)


def mlops(
    *,
    exporters: dict[str, ExporterFactory] | None = None,
    evaluators: dict[str, Evaluator] | None = None,
    transport: httpx.AsyncBaseTransport | None = None,
    on_error: Callable[[BaseException, RunRecord | None], None] | None = None,
) -> MlopsInstrumentation:
    """Build an mlops@1 instrumentation."""
    return MlopsInstrumentation(exporters=exporters, evaluators=evaluators, transport=transport, on_error=on_error)


_shared: MlopsInstrumentation | None = None


def instrumentation() -> MlopsInstrumentation:
    """The process's default instrumentation, which the adapter loads for files with an `mlops` block."""
    global _shared
    if _shared is None:
        _shared = MlopsInstrumentation()
    return _shared


def register_evaluator(name: str, evaluator: Evaluator) -> None:
    """Register an evaluator with the default instrumentation, before binding agents that name it."""
    instrumentation().register_evaluator(name, evaluator)


def register_exporter(name: str, factory: ExporterFactory) -> None:
    """Register an exporter with the default instrumentation."""
    instrumentation().register_exporter(name, factory)


async def score_run(run_id: str, scores: Score | list[Score]) -> None:
    """Add scores to a run the default instrumentation tracked."""
    await instrumentation().score(run_id, scores)


__all__ = [
    "BUILTIN_EXPORTERS",
    "Evaluator",
    "ExportedRun",
    "ExporterContext",
    "ExporterFactory",
    "LangfuseExporter",
    "MlflowExporter",
    "MlopsExportError",
    "MlopsExporter",
    "MlopsInstrumentation",
    "MlopsSettings",
    "RunRecord",
    "RunVersions",
    "Score",
    "WandbExporter",
    "evaluate",
    "instrumentation",
    "mlops",
    "mlops_settings",
    "register_evaluator",
    "register_exporter",
    "run_metrics",
    "run_params",
    "score_run",
    "tracker",
    "versions_of",
]
