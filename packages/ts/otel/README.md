# @crewcompose/otel

OpenTelemetry traces, metrics and logs for Crew Compose agents and crews: the handlers of the bundled `otel@1` extension. Spans for every session, turn, model call, tool call, guard check and crew step (messages, workflows, stages, commands, gates), named and attributed by the OpenTelemetry [GenAI semantic conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/); the `gen_ai.client.token.usage` and `gen_ai.client.operation.duration` metrics with crewcompose's own (guard checks and denials, tool and turn durations, cost); and a log record per event.

## On by default

Install it next to your adapter and set an OTLP endpoint:

```sh
npm install @crewcompose/otel
export OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318
```

`createAgent`, `createCrew` and `createWorkflowCrew` load this package by themselves whenever an endpoint is configured (by the standard `OTEL_EXPORTER_OTLP_*` variables or an `otel` block's `endpoint`) and attach it to everything they bind. With no endpoint nothing is loaded. `OTEL_SDK_DISABLED=true` or `instrumentation: false` turns it off.

An agent file declares `otel@1` only to tune its telemetry: `service_name`, `endpoint` and `headers` (secret placeholders only), `protocol` (`http/protobuf`, `http/json` or `grpc`), `signals`, `capture_content` (off by default), `sample_ratio` and resource `attributes`. `capture_content` also gates guard denial reasons and hook failure error text, since either can echo request content; the verdict, handler name and a failure count are always recorded regardless. See [the site page](../../../site/src/content/docs/integrations/otel.mdx) for every span, attribute and metric.

## From code

```ts
import { createAgent } from '@crewcompose/adapter';
import { otel, shutdown } from '@crewcompose/otel';

// Your own providers (in-memory ones in tests), or 'global' for a NodeSDK you registered.
const agent = await createAgent('config.yaml', { adapter, instrumentation: [otel({ providers: { tracerProvider, meterProvider, loggerProvider } })] });

await shutdown(); // flush the default instrumentation's pipelines now (they also flush at exit)
```

- `otel(options)`: an `OtelInstrumentation`. `providers` is where telemetry goes (default: an OTLP pipeline per distinct configuration); `captureContent` overrides the blocks.
- `instrumentation()`: the process's default instance, which the adapter loads.
- `recorder(...)`, `SpanBook`, `otelSettings(...)`, `otlpPipeline(...)`: the parts, for hosts that assemble their own.
