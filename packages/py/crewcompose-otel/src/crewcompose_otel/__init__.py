"""OpenTelemetry traces, metrics and logs for crewcompose agents and crews: the otel@1 extension.

Spans for every session, turn, model call, tool call, guard check and crew message, named and
attributed by the OpenTelemetry GenAI semantic conventions; the GenAI token and duration metrics
with crewcompose's own; and a log record per event. The adapter attaches the default instance by
itself whenever an OTLP endpoint is configured; with no endpoint it does nothing.
"""

from __future__ import annotations

import atexit
import os
from collections.abc import Mapping
from typing import Literal

from opentelemetry import logs as otel_logs
from opentelemetry import metrics, trace
from opentelemetry.logs import NoOpLoggerProvider
from opentelemetry.metrics import NoOpMeterProvider
from opentelemetry.trace import NoOpTracerProvider

from crewcompose_adapter import InstrumentedTarget, PolicyObserver

from .instruments import Instruments, instruments
from .pipeline import Pipeline, Providers
from .recorder import SpanBook, recorder
from .settings import OtelSettings, otel_settings

_SCOPE = "crewcompose-otel"
_VERSION = "0.1.0"

#: Environment variables that configure an OTLP endpoint (the OpenTelemetry SDK's own).
_OTLP_ENDPOINT_VARS = (
    "OTEL_EXPORTER_OTLP_ENDPOINT",
    "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
    "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
    "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
)


class OtelInstrumentation:
    """The otel@1 instrumentation. Pass it in `instrumentation` to `create_agent` or `create_crew`.

    `providers` says where telemetry goes. Default: an OTLP pipeline per distinct configuration,
    built from each file's `otel` block and the standard OTEL_EXPORTER_OTLP_* environment variables.
    `"global"` uses the providers registered with the OpenTelemetry API (a host's own SDK setup); a
    `Providers` uses those (tests pass in-memory ones). `capture_content` records prompts,
    responses, tool arguments and results whatever the blocks say.
    """

    name = "otel"

    def __init__(
        self,
        providers: Providers | Literal["global"] | None = None,
        *,
        capture_content: bool | None = None,
        env: Mapping[str, str] | None = None,
    ) -> None:
        self.book = SpanBook()
        self._providers = providers
        self._capture_content = capture_content
        self._env = env
        self._pipelines: dict[str, Pipeline] = {}

    def bind(self, target: InstrumentedTarget) -> PolicyObserver | None:
        settings = otel_settings(target, self._env)
        if self._providers is None and settings.endpoint is None:
            env = os.environ if self._env is None else self._env
            if not any(env.get(name) for name in _OTLP_ENDPOINT_VARS):
                return None
        providers = self._resolve(settings)
        tracer = (providers.tracer_provider or NoOpTracerProvider()).get_tracer(_SCOPE, _VERSION)
        meter = (providers.meter_provider or NoOpMeterProvider()).get_meter(_SCOPE, _VERSION)
        logger = (providers.logger_provider or NoOpLoggerProvider()).get_logger(_SCOPE, _VERSION)
        capture = self._capture_content if self._capture_content is not None else settings.capture_content
        return recorder(target, self.book, tracer, logger, instruments(meter), capture)

    def force_flush(self) -> None:
        """Export everything recorded so far."""
        for pipeline in self._pipelines.values():
            pipeline.force_flush()

    def shutdown(self) -> None:
        """Flush and stop every pipeline this instrumentation built."""
        for pipeline in self._pipelines.values():
            pipeline.shutdown()
        self._pipelines.clear()

    def _resolve(self, settings: OtelSettings) -> Providers:
        if self._providers == "global":
            return Providers(trace.get_tracer_provider(), metrics.get_meter_provider(), otel_logs.get_logger_provider())
        if isinstance(self._providers, Providers):
            return self._providers
        key = settings.pipeline_key()
        if key not in self._pipelines:
            self._pipelines[key] = Pipeline(settings, os.environ if self._env is None else self._env)
        return self._pipelines[key]


def otel(
    providers: Providers | Literal["global"] | None = None,
    *,
    capture_content: bool | None = None,
    env: Mapping[str, str] | None = None,
) -> OtelInstrumentation:
    """Build an otel@1 instrumentation."""
    return OtelInstrumentation(providers, capture_content=capture_content, env=env)


_shared: OtelInstrumentation | None = None


def instrumentation() -> OtelInstrumentation:
    """The process's default instrumentation, which the adapter loads when an OTLP endpoint is configured.

    Its pipelines flush when the interpreter exits; call `shutdown` to flush sooner.
    """
    global _shared
    if _shared is None:
        _shared = OtelInstrumentation()
        atexit.register(_shared.shutdown)
    return _shared


def shutdown() -> None:
    """Flush and stop the default instrumentation's pipelines."""
    if _shared is not None:
        _shared.shutdown()


__all__ = [
    "Instruments",
    "OtelInstrumentation",
    "OtelSettings",
    "Pipeline",
    "Providers",
    "SpanBook",
    "instrumentation",
    "instruments",
    "otel",
    "otel_settings",
    "recorder",
    "shutdown",
]
