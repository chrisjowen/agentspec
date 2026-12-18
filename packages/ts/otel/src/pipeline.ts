import { Metadata } from '@grpc/grpc-js';
import type { LoggerProvider as ApiLoggerProvider, MeterProvider as ApiMeterProvider, TracerProvider as ApiTracerProvider } from '@opentelemetry/api';
import { OTLPLogExporter as GrpcLogExporter } from '@opentelemetry/exporter-logs-otlp-grpc';
import { OTLPLogExporter as JsonLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { OTLPLogExporter as ProtoLogExporter } from '@opentelemetry/exporter-logs-otlp-proto';
import { OTLPMetricExporter as GrpcMetricExporter } from '@opentelemetry/exporter-metrics-otlp-grpc';
import { OTLPMetricExporter as JsonMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPMetricExporter as ProtoMetricExporter } from '@opentelemetry/exporter-metrics-otlp-proto';
import { OTLPTraceExporter as GrpcTraceExporter } from '@opentelemetry/exporter-trace-otlp-grpc';
import { OTLPTraceExporter as JsonTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPTraceExporter as ProtoTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchLogRecordProcessor, LoggerProvider, type LogRecordExporter } from '@opentelemetry/sdk-logs';
import { MeterProvider, PeriodicExportingMetricReader, type PushMetricExporter } from '@opentelemetry/sdk-metrics';
import { BatchSpanProcessor, ParentBasedSampler, TraceIdRatioBasedSampler, TracerProvider, type SpanExporter } from '@opentelemetry/sdk-trace';
import type { OtelSettings } from './settings.ts';

/** Where an agent's telemetry goes: one provider per signal (absent when that signal is off). */
export interface Providers {
  tracerProvider?: ApiTracerProvider | undefined;
  meterProvider?: ApiMeterProvider | undefined;
  loggerProvider?: ApiLoggerProvider | undefined;
}

/** The providers an OTLP pipeline built, with what it takes to flush and stop them. */
export interface Pipeline extends Providers {
  forceFlush(): Promise<void>;
  shutdown(): Promise<void>;
}

type Signal = 'traces' | 'metrics' | 'logs';
const PATHS: Record<Signal, string> = { traces: 'v1/traces', metrics: 'v1/metrics', logs: 'v1/logs' };

/** An exporter's config: the block's endpoint (with the signal's path over HTTP) and headers. Unset parts come from the environment. */
function config(settings: OtelSettings, signal: Signal): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (settings.endpoint !== undefined) {
    result.url = settings.protocol === 'grpc' ? settings.endpoint : `${settings.endpoint.replace(/\/+$/, '')}/${PATHS[signal]}`;
  }
  if (Object.keys(settings.headers).length > 0) {
    if (settings.protocol === 'grpc') {
      const metadata = new Metadata();
      for (const [key, value] of Object.entries(settings.headers)) metadata.set(key, value);
      result.metadata = metadata;
    } else result.headers = { ...settings.headers };
  }
  return result;
}

function spanExporter(settings: OtelSettings): SpanExporter {
  const c = config(settings, 'traces');
  if (settings.protocol === 'grpc') return new GrpcTraceExporter(c);
  return settings.protocol === 'http/json' ? new JsonTraceExporter(c) : new ProtoTraceExporter(c);
}

function metricExporter(settings: OtelSettings): PushMetricExporter {
  const c = config(settings, 'metrics');
  if (settings.protocol === 'grpc') return new GrpcMetricExporter(c);
  return settings.protocol === 'http/json' ? new JsonMetricExporter(c) : new ProtoMetricExporter(c);
}

function logExporter(settings: OtelSettings): LogRecordExporter {
  const c = config(settings, 'logs');
  if (settings.protocol === 'grpc') return new GrpcLogExporter(c);
  return settings.protocol === 'http/json' ? new JsonLogExporter(c) : new ProtoLogExporter(c);
}

/** Build an OTLP pipeline for `settings`: batched spans and logs, and metrics read every `OTEL_METRIC_EXPORT_INTERVAL` ms (default 60 s). */
export function otlpPipeline(settings: OtelSettings, env: NodeJS.ProcessEnv = process.env): Pipeline {
  const resource = resourceFromAttributes({
    'service.name': settings.serviceName,
    ...(settings.serviceVersion !== undefined ? { 'service.version': settings.serviceVersion } : {}),
    ...settings.attributes,
  });
  const providers: Providers = {};
  const parts: { forceFlush(): Promise<void>; shutdown(): Promise<void> }[] = [];
  if (settings.signals.traces) {
    const sampler = new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(settings.sampleRatio) });
    const provider = new TracerProvider({ resource, sampler, spanProcessors: [new BatchSpanProcessor({ exporter: spanExporter(settings) })] });
    providers.tracerProvider = provider;
    parts.push(provider);
  }
  if (settings.signals.metrics) {
    const exportIntervalMillis = Number(env.OTEL_METRIC_EXPORT_INTERVAL) || 60_000;
    const provider = new MeterProvider({ resource, readers: [new PeriodicExportingMetricReader({ exporter: metricExporter(settings), exportIntervalMillis })] });
    providers.meterProvider = provider;
    parts.push(provider);
  }
  if (settings.signals.logs) {
    const provider = new LoggerProvider({ resource, processors: [new BatchLogRecordProcessor({ exporter: logExporter(settings) })] });
    providers.loggerProvider = provider;
    parts.push(provider);
  }
  return {
    ...providers,
    forceFlush: async () => {
      await Promise.allSettled(parts.map((p) => p.forceFlush()));
    },
    shutdown: async () => {
      await Promise.allSettled(parts.map((p) => p.shutdown()));
    },
  };
}
