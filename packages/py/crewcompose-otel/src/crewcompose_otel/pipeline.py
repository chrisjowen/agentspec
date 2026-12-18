"""An OTLP pipeline: one SDK provider per signal, exporting over OTLP/HTTP (protobuf) or OTLP/gRPC."""

from __future__ import annotations

import contextlib
import os
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

from opentelemetry.logs import LoggerProvider as ApiLoggerProvider
from opentelemetry.metrics import MeterProvider as ApiMeterProvider
from opentelemetry.sdk.logs import LoggerProvider
from opentelemetry.sdk.logs.export import BatchLogRecordProcessor
from opentelemetry.sdk.metrics import MeterProvider
from opentelemetry.sdk.metrics.export import PeriodicExportingMetricReader
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from opentelemetry.sdk.trace.sampling import ParentBased, TraceIdRatioBased
from opentelemetry.trace import TracerProvider as ApiTracerProvider

from crewcompose_adapter import BindingError

from .settings import OtelSettings

_PATHS = {"traces": "v1/traces", "metrics": "v1/metrics", "logs": "v1/logs"}


@dataclass(slots=True)
class Providers:
    """Where an agent's telemetry goes: one provider per signal (None when that signal is off)."""

    tracer_provider: ApiTracerProvider | None = None
    meter_provider: ApiMeterProvider | None = None
    logger_provider: ApiLoggerProvider | None = None


def _exporter(settings: OtelSettings, signal: str) -> Any:
    kwargs: dict[str, Any] = {}
    if settings.endpoint is not None:
        kwargs["endpoint"] = (
            settings.endpoint if settings.protocol == "grpc" else f"{settings.endpoint.rstrip('/')}/{_PATHS[signal]}"
        )
    if settings.headers:
        kwargs["headers"] = dict(settings.headers)
    if settings.protocol == "grpc":
        try:
            from opentelemetry.exporter.otlp.proto.grpc import log_exporter, metric_exporter, trace_exporter
        except ImportError as error:  # pragma: no cover - depends on the extra
            raise BindingError('OTLP over gRPC needs the grpc extra: pip install "crewcompose-otel[grpc]"') from error
    else:
        from opentelemetry.exporter.otlp.proto.http import log_exporter, metric_exporter, trace_exporter
    if signal == "traces":
        return trace_exporter.OTLPSpanExporter(**kwargs)
    if signal == "metrics":
        return metric_exporter.OTLPMetricExporter(**kwargs)
    return log_exporter.OTLPLogExporter(**kwargs)


class Pipeline(Providers):
    """The providers an OTLP pipeline built, with what it takes to flush and stop them."""

    def __init__(self, settings: OtelSettings, env: Mapping[str, str] | None = None) -> None:
        env = os.environ if env is None else env
        resource = Resource.create(
            {
                "service.name": settings.service_name,
                **({"service.version": settings.service_version} if settings.service_version else {}),
                **settings.attributes,
            }
        )
        self._parts: list[Any] = []
        tracer_provider = meter_provider = logger_provider = None
        if settings.traces:
            tracer_provider = TracerProvider(
                resource=resource, sampler=ParentBased(TraceIdRatioBased(settings.sample_ratio))
            )
            tracer_provider.add_span_processor(BatchSpanProcessor(_exporter(settings, "traces")))
            self._parts.append(tracer_provider)
        if settings.metrics:
            interval = float(env.get("OTEL_METRIC_EXPORT_INTERVAL") or 60_000)
            reader = PeriodicExportingMetricReader(_exporter(settings, "metrics"), export_interval_millis=interval)
            meter_provider = MeterProvider(resource=resource, metric_readers=[reader])
            self._parts.append(meter_provider)
        if settings.logs:
            logger_provider = LoggerProvider(resource=resource)
            logger_provider.add_log_record_processor(BatchLogRecordProcessor(_exporter(settings, "logs")))
            self._parts.append(logger_provider)
        super().__init__(tracer_provider, meter_provider, logger_provider)

    def force_flush(self) -> None:
        for part in self._parts:
            with contextlib.suppress(Exception):
                part.force_flush()

    def shutdown(self) -> None:
        for part in self._parts:
            with contextlib.suppress(Exception):
                part.shutdown()
