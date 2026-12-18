import { createNoopLogger, createNoopMeter, logs, metrics, ProxyTracerProvider, trace } from '@opentelemetry/api';
import type { Instrumentation, InstrumentedTarget, PolicyObserver } from '@crewcompose/adapter';
import { instruments } from './instruments.ts';
import { otlpPipeline, type Pipeline, type Providers } from './pipeline.ts';
import { recorder, SpanBook } from './recorder.ts';
import { otelSettings, pipelineKey, type OtelSettings } from './settings.ts';

export { otlpPipeline, type Pipeline, type Providers } from './pipeline.ts';
export { recorder, SpanBook, type RecorderOptions } from './recorder.ts';
export { instruments, type Instruments } from './instruments.ts';
export { otelSettings, type OtelSettings, type OtlpProtocol } from './settings.ts';

const SCOPE = '@crewcompose/otel';
const VERSION = '0.1.0';

/** Environment variables that configure an OTLP endpoint (the OpenTelemetry SDK's own). */
const OTLP_ENDPOINT_VARS = [
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
  'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT',
  'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT',
] as const;

export interface OtelOptions {
  /**
   * Where telemetry goes. Default: an OTLP pipeline per distinct configuration, built from each
   * file's `otel` block and the standard OTEL_EXPORTER_OTLP_* environment variables. `'global'`
   * uses the providers registered with the OpenTelemetry API (a host's own NodeSDK); an object
   * uses those providers (tests pass in-memory ones).
   */
  providers?: Providers | 'global' | undefined;
  /** Record prompts, responses, tool arguments and results everywhere, whatever the blocks say. */
  captureContent?: boolean | undefined;
  /** The environment to read (default process.env). */
  env?: NodeJS.ProcessEnv | undefined;
}

/**
 * The otel@1 instrumentation: spans for every session, turn, model call, tool call, guard check
 * and crew step, GenAI metrics, and a log record per event. Pass it in `instrumentation` to
 * `createAgent`, `createCrew` or `createWorkflowCrew`; the adapter loads it by itself whenever an
 * OTLP endpoint is configured.
 */
export class OtelInstrumentation implements Instrumentation {
  readonly name = 'otel';
  readonly book = new SpanBook();
  readonly #options: OtelOptions;
  readonly #pipelines = new Map<string, Pipeline>();

  constructor(options: OtelOptions = {}) {
    this.#options = options;
  }

  bind(target: InstrumentedTarget): PolicyObserver | undefined {
    const env = this.#options.env ?? process.env;
    const settings = otelSettings(target, env);
    if (this.#options.providers === undefined && settings.endpoint === undefined && !OTLP_ENDPOINT_VARS.some((name) => (env[name] ?? '') !== '')) return undefined;
    const providers = this.#providers(settings);
    const tracer = (providers.tracerProvider ?? new ProxyTracerProvider()).getTracer(SCOPE, VERSION);
    const meter = providers.meterProvider?.getMeter(SCOPE, VERSION) ?? createNoopMeter();
    const logger = providers.loggerProvider?.getLogger(SCOPE, VERSION) ?? createNoopLogger();
    return recorder({ target, book: this.book, tracer, logger, instruments: instruments(meter), captureContent: this.#options.captureContent ?? settings.captureContent });
  }

  /** Export everything recorded so far. */
  async forceFlush(): Promise<void> {
    await Promise.allSettled([...this.#pipelines.values()].map((p) => p.forceFlush()));
  }

  /** Flush and stop every pipeline this instrumentation built. */
  async shutdown(): Promise<void> {
    await Promise.allSettled([...this.#pipelines.values()].map((p) => p.shutdown()));
    this.#pipelines.clear();
  }

  #providers(settings: OtelSettings): Providers {
    const chosen = this.#options.providers;
    if (chosen === 'global') return { tracerProvider: trace.getTracerProvider(), meterProvider: metrics.getMeterProvider(), loggerProvider: logs.getLoggerProvider() };
    if (chosen) return chosen;
    const key = pipelineKey(settings);
    let pipeline = this.#pipelines.get(key);
    if (!pipeline) {
      pipeline = otlpPipeline(settings, this.#options.env ?? process.env);
      this.#pipelines.set(key, pipeline);
    }
    return pipeline;
  }
}

/** Build an otel@1 instrumentation. */
export function otel(options: OtelOptions = {}): OtelInstrumentation {
  return new OtelInstrumentation(options);
}

let shared: OtelInstrumentation | undefined;

/**
 * The process's default instrumentation, which the adapter loads when an OTLP endpoint is
 * configured. Its pipelines flush when the process is about to exit; call {@link shutdown}
 * to flush sooner (for example in a serverless handler).
 */
export function instrumentation(): OtelInstrumentation {
  if (!shared) {
    const created = new OtelInstrumentation();
    shared = created;
    process.once('beforeExit', () => void created.shutdown());
  }
  return shared;
}

/** Flush and stop the default instrumentation's pipelines. */
export async function shutdown(): Promise<void> {
  await shared?.shutdown();
}
