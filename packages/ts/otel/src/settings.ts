import { BindingError, type InstrumentedTarget } from '@crewcompose/adapter';

export type OtlpProtocol = 'http/protobuf' | 'http/json' | 'grpc';

/** An `otel` block, resolved against the environment and the host's secrets. */
export interface OtelSettings {
  serviceName: string;
  serviceVersion?: string;
  /** The OTLP endpoint from the block, filled. Undefined: the exporters read the standard environment variables. */
  endpoint?: string;
  protocol: OtlpProtocol;
  /** Headers from the block, filled. */
  headers: Record<string, string>;
  signals: { traces: boolean; metrics: boolean; logs: boolean };
  captureContent: boolean;
  sampleRatio: number;
  attributes: Record<string, string | number | boolean>;
}

const PLACEHOLDER = /\$\{secret:([A-Z][A-Z0-9_]*)\}/g;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const truthy = (value: string | undefined) => ['true', '1', 'yes'].includes(String(value ?? '').toLowerCase());

function fill(value: string, secrets: InstrumentedTarget['secrets'], where: string): string {
  return value.replace(PLACEHOLDER, (_, name: string) => {
    const secret = secrets(name);
    if (secret === undefined) throw new BindingError(`secret ${name} (used by ${where}) is not available`);
    return secret;
  });
}

function protocolFrom(value: unknown): OtlpProtocol | undefined {
  return value === 'http/protobuf' || value === 'http/json' || value === 'grpc' ? value : undefined;
}

/** The settings for one agent or crew: its `otel` block over the OpenTelemetry environment variables. */
export function otelSettings(target: InstrumentedTarget, env: NodeJS.ProcessEnv = process.env): OtelSettings {
  const block = isObject(target.blocks.otel) ? target.blocks.otel : {};
  const where = `the otel block of ${target.kind} "${target.name}"`;
  const signals = isObject(block.signals) ? block.signals : {};
  const headers: Record<string, string> = {};
  if (isObject(block.headers)) for (const [key, value] of Object.entries(block.headers)) headers[key] = fill(String(value), target.secrets, where);
  const attributes: Record<string, string | number | boolean> = {};
  if (isObject(block.attributes)) {
    for (const [key, value] of Object.entries(block.attributes)) {
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') attributes[key] = value;
    }
  }
  const endpoint = typeof block.endpoint === 'string' && block.endpoint !== '' ? fill(block.endpoint, target.secrets, where) : '';
  return {
    serviceName: typeof block.service_name === 'string' ? block.service_name : (env.OTEL_SERVICE_NAME || target.name),
    ...(target.version !== undefined ? { serviceVersion: target.version } : {}),
    ...(endpoint !== '' ? { endpoint } : {}),
    protocol: protocolFrom(block.protocol) ?? protocolFrom(env.OTEL_EXPORTER_OTLP_PROTOCOL) ?? 'http/protobuf',
    headers,
    signals: { traces: signals.traces !== false, metrics: signals.metrics !== false, logs: signals.logs !== false },
    captureContent: block.capture_content === true || truthy(env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT),
    sampleRatio: typeof block.sample_ratio === 'number' ? block.sample_ratio : 1,
    attributes,
  };
}

/** Settings that export to the same place share one pipeline: this is their key. */
export function pipelineKey(settings: OtelSettings): string {
  const { captureContent: _content, ...exported } = settings;
  return JSON.stringify(Object.entries(exported).sort(([a], [b]) => a.localeCompare(b)));
}
