import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createAgent, defaultInstrumentation, HandlerRegistry, otelWanted, type InstrumentedTarget } from '@crewcompose/adapter';
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { AggregationTemporality, InMemoryMetricExporter, MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider, type ReadableSpan } from '@opentelemetry/sdk-trace';
import { otel, otelSettings, OtelInstrumentation } from '../src/index.ts';
import { harness, registry, tempDir } from './helpers.ts';

/** An otel instrumentation over in-memory exporters. */
function memory(options: { captureContent?: boolean } = {}) {
  const spans = new InMemorySpanExporter();
  const logs = new InMemoryLogRecordExporter();
  const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const reader = new PeriodicExportingMetricReader({ exporter: metricExporter, exportIntervalMillis: 3_600_000 });
  const providers = {
    tracerProvider: new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: spans })] }),
    meterProvider: new MeterProvider({ readers: [reader] }),
    loggerProvider: new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter: logs })] }),
  };
  const metrics = async () => {
    await reader.forceFlush();
    const found = new Map<string, { attributes: Record<string, unknown>; value: unknown }[]>();
    for (const batch of metricExporter.getMetrics()) {
      for (const scope of batch.scopeMetrics) {
        for (const metric of scope.metrics) found.set(metric.descriptor.name, metric.dataPoints.map((p) => ({ attributes: p.attributes, value: p.value })));
      }
    }
    return found;
  };
  return { instrumentation: otel({ providers, ...options }), spans, logs, metrics };
}

const byName = (spans: ReadableSpan[], name: string) => {
  const found = spans.find((s) => s.name === name);
  assert.ok(found, `no span "${name}" in ${spans.map((s) => s.name).join(', ')}`);
  return found;
};
const parentOf = (span: ReadableSpan) => span.parentSpanContext?.spanId;

const AGENT = `spec: agent/v1
name: researcher
version: 1.2.0
extensions: [otel@1]
prompt: You research things.
model: { prefer: [claude-opus] }
otel:
  service_name: research-service
tools:
  lookup:
    type: function
    description: Look something up.
  drop_table:
    type: function
    description: Drop a table.
guards:
  before_tool_call:
    - handler: no-drop
      match: { tool: "drop_*" }
`;

function guards(): HandlerRegistry {
  return new HandlerRegistry().guard('no-drop', () => ({ verdict: 'deny', reason: 'dropping tables is not allowed' }));
}

const SCRIPT = [
  { tool_calls: [{ name: 'lookup', args: { q: 'otel' } }, { name: 'drop_table', args: { name: 'users' } }] },
  { text: 'Found it.' },
];

describe('the otel instrumentation', () => {
  it('records session > turn > model call, tool calls and guard checks with GenAI attributes', async () => {
    const dir = tempDir({ 'config.yaml': AGENT });
    const t = memory();
    const agent = await createAgent(join(dir, 'config.yaml'), {
      adapter: harness(SCRIPT),
      registry,
      handlers: guards(),
      tools: { lookup: () => 'OpenTelemetry is a CNCF project', drop_table: () => 'dropped' },
      instrumentation: [t.instrumentation],
    });
    const result = await agent.run('What is OpenTelemetry?');
    assert.equal(result.status, 'ok');

    const spans = t.spans.getFinishedSpans();
    const session = byName(spans, 'session researcher');
    const turn = byName(spans, 'invoke_agent researcher');
    const chat = byName(spans, 'chat claude-test-1');
    const lookup = byName(spans, 'execute_tool lookup');
    const drop = byName(spans, 'execute_tool drop_table');
    const guard = byName(spans, 'guard no-drop');

    assert.equal(parentOf(session), undefined);
    assert.equal(parentOf(turn), session.spanContext().spanId);
    assert.equal(parentOf(chat), turn.spanContext().spanId);
    assert.equal(parentOf(lookup), turn.spanContext().spanId);
    assert.equal(parentOf(drop), turn.spanContext().spanId);
    assert.equal(parentOf(guard), drop.spanContext().spanId);
    assert.equal(new Set(spans.map((s) => s.spanContext().traceId)).size, 1, 'one trace');

    assert.equal(turn.attributes['gen_ai.operation.name'], 'invoke_agent');
    assert.equal(turn.attributes['gen_ai.agent.name'], 'researcher');
    assert.equal(turn.attributes['gen_ai.agent.version'], '1.2.0');
    assert.equal(turn.attributes['gen_ai.conversation.id'], session.attributes['crewcompose.session.id']);
    assert.equal(chat.attributes['gen_ai.operation.name'], 'chat');
    assert.equal(chat.attributes['gen_ai.request.model'], 'claude-opus');
    assert.equal(chat.attributes['gen_ai.response.model'], 'claude-test-1');
    assert.equal(chat.attributes['gen_ai.usage.input_tokens'], 12);
    assert.equal(chat.attributes['gen_ai.usage.output_tokens'], 5);
    assert.equal(turn.attributes['crewcompose.cost.usd'], 0.01);
    assert.equal(lookup.attributes['gen_ai.tool.name'], 'lookup');
    assert.equal(lookup.attributes['gen_ai.tool.type'], 'function');
    assert.equal(drop.attributes['crewcompose.before_tool_call.verdict'], 'deny');
    assert.equal(drop.attributes['crewcompose.before_tool_call.reason'], undefined, 'no denial reason unless captureContent');
    assert.equal(guard.attributes['crewcompose.guard.verdict'], 'deny');
    assert.equal(guard.attributes['crewcompose.guard.reason'], undefined, 'no guard reason unless captureContent');
    assert.equal(lookup.attributes['gen_ai.tool.call.arguments'], undefined, 'no content unless asked');
    assert.equal(chat.attributes['gen_ai.output.messages'], undefined);
  });

  it('writes the GenAI metrics and a log record per event', async () => {
    const dir = tempDir({ 'config.yaml': AGENT });
    const t = memory();
    const agent = await createAgent(join(dir, 'config.yaml'), {
      adapter: harness(SCRIPT),
      registry,
      handlers: guards(),
      tools: { lookup: () => 'x', drop_table: () => 'dropped' },
      instrumentation: [t.instrumentation],
    });
    await agent.run('go');
    const metrics = await t.metrics();
    const tokens = metrics.get('gen_ai.client.token.usage')!;
    assert.deepEqual(tokens.map((p) => [p.attributes['gen_ai.token.type'], (p.value as { sum: number }).sum]).sort(), [['input', 12], ['output', 5]]);
    assert.equal(tokens[0]!.attributes['gen_ai.response.model'], 'claude-test-1');
    assert.ok(metrics.get('gen_ai.client.operation.duration'));
    assert.ok(metrics.get('crewcompose.tool.duration'));
    assert.deepEqual(metrics.get('crewcompose.guard.denials')!.map((p) => [p.attributes['crewcompose.guard.handler'], p.value]), [['no-drop', 1]]);
    assert.equal(metrics.get('crewcompose.cost')![0]!.value, 0.01);

    const records = t.logs.getFinishedLogRecords();
    assert.deepEqual(records.map((r) => r.eventName), [
      'crewcompose.on_session_start',
      'crewcompose.before_turn',
      'crewcompose.before_tool_call',
      'crewcompose.after_tool_call',
      'crewcompose.before_tool_call',
      'crewcompose.before_response',
      'crewcompose.after_turn',
      'crewcompose.on_session_end',
    ]);
    const denied = records[4]!;
    assert.equal(denied.severityText, 'WARN');
    assert.equal(denied.attributes['crewcompose.reason'], undefined, 'no reason in the log unless captureContent');
    assert.equal(denied.body, 'before_tool_call denied', 'no reason in the body unless captureContent');
    assert.ok(denied.spanContext?.traceId, 'logs carry the trace');
  });

  it('captures content only when the block or the host asks', async () => {
    const dir = tempDir({ 'config.yaml': AGENT.replace('  service_name: research-service', '  capture_content: true') });
    const t = memory();
    const agent = await createAgent(join(dir, 'config.yaml'), {
      adapter: harness(SCRIPT),
      registry,
      handlers: guards(),
      tools: { lookup: () => 'OpenTelemetry is a CNCF project', drop_table: () => 'dropped' },
      instrumentation: [t.instrumentation],
    });
    await agent.run('What is OpenTelemetry?');
    const spans = t.spans.getFinishedSpans();
    assert.equal(byName(spans, 'execute_tool lookup').attributes['gen_ai.tool.call.arguments'], '{"q":"otel"}');
    assert.equal(byName(spans, 'execute_tool lookup').attributes['gen_ai.tool.call.result'], 'OpenTelemetry is a CNCF project');
    const input = JSON.parse(String(byName(spans, 'invoke_agent researcher').attributes['gen_ai.input.messages']));
    assert.deepEqual(input, [{ role: 'user', parts: [{ type: 'text', content: 'What is OpenTelemetry?' }] }]);
    const output = JSON.parse(String(byName(spans, 'chat claude-test-1').attributes['gen_ai.output.messages']));
    assert.equal(output[0].parts[0].content, 'Found it.');
    const drop = byName(spans, 'execute_tool drop_table');
    const guard = byName(spans, 'guard no-drop');
    assert.equal(drop.attributes['crewcompose.before_tool_call.reason'], 'dropping tables is not allowed');
    assert.equal(guard.attributes['crewcompose.guard.reason'], 'dropping tables is not allowed');
    const records = t.logs.getFinishedLogRecords();
    const denied = records.find((r) => r.eventName === 'crewcompose.before_tool_call' && r.attributes['crewcompose.verdict'] === 'deny')!;
    assert.equal(denied.attributes['crewcompose.reason'], 'dropping tables is not allowed');
    assert.equal(denied.body, 'before_tool_call denied: dropping tables is not allowed');
  });

  it('always keeps the guard verdict and handler name, and gates hook error text behind captureContent', async () => {
    const dir = tempDir({ 'config.yaml': 'spec: agent/v1\nname: hooked\nprompt: Hi.\nhooks:\n  before_turn:\n    - handler: boom\n' });
    for (const captureContent of [false, true]) {
      const t = memory({ captureContent });
      const agent = await createAgent(join(dir, 'config.yaml'), {
        adapter: harness([{ text: 'ok' }]),
        handlers: new HandlerRegistry().hook('boom', () => {
          throw new Error('secret request payload leaked here');
        }),
        onHookError: () => {},
        instrumentation: [t.instrumentation],
      });
      await agent.run('go');
      const records = t.logs.getFinishedLogRecords();
      const turn = records.find((r) => r.eventName === 'crewcompose.before_turn')!;
      assert.equal(turn.attributes['crewcompose.hooks.failed.count'], 1);
      const failed = turn.attributes['crewcompose.hooks.failed'] as string[];
      assert.ok(failed[0]!.startsWith('boom'), 'the handler name is always present');
      assert.equal(failed[0]!.includes('secret request payload leaked here'), captureContent, 'the error text only appears when captureContent is on');
    }
  });

  it('nests a sub-agent session under the tool call that started it', async () => {
    const dir = tempDir({
      'config.yaml': 'spec: agent/v1\nname: lead\nprompt: Lead.\ntools:\n  helper:\n    type: agent\n    description: Helps.\n    ref: file:./helper.yaml\n',
      'helper.yaml': 'spec: agent/v1\nname: helper\nprompt: Help.\n',
    });
    const t = memory();
    const agent = await createAgent(join(dir, 'config.yaml'), {
      adapter: harness([{ tool_calls: [{ name: 'helper', args: { prompt: 'help me' } }] }, { text: 'helped' }, { text: 'done' }]),
      instrumentation: [t.instrumentation],
    });
    await agent.run('go');
    const spans = t.spans.getFinishedSpans();
    const tool = byName(spans, 'execute_tool helper');
    const sub = byName(spans, 'session helper');
    assert.equal(parentOf(sub), tool.spanContext().spanId);
    assert.equal(sub.spanContext().traceId, tool.spanContext().traceId);
  });

  it('exports over OTLP/HTTP to the endpoint and headers the block names by secret', async () => {
    const received: { path: string; auth: string | undefined; body: string }[] = [];
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      received.push({ path: req.url ?? '', auth: req.headers['x-api-key'] as string | undefined, body });
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const dir = tempDir({
        'config.yaml': AGENT.replace('  service_name: research-service', '  endpoint: "${secret:OTLP_URL}"\n  protocol: http/json\n  headers: { x-api-key: "${secret:OTLP_KEY}" }\n  signals: { metrics: false }'),
      });
      const instrumentation = otel({ env: {} });
      const secrets: Record<string, string> = { OTLP_URL: url, OTLP_KEY: 'k-123' };
      const agent = await createAgent(join(dir, 'config.yaml'), {
        adapter: harness(SCRIPT),
        registry,
        handlers: guards(),
        secrets: (name) => secrets[name],
        tools: { lookup: () => 'x', drop_table: () => 'dropped' },
        instrumentation: [instrumentation],
      });
      await agent.run('go');
      await instrumentation.shutdown();
      const traces = received.find((r) => r.path === '/v1/traces');
      assert.ok(traces, `no traces export in ${received.map((r) => r.path).join(', ')}`);
      assert.equal(traces.auth, 'k-123');
      assert.match(traces.body, /invoke_agent researcher/);
      assert.match(traces.body, /research-service|researcher/);
      assert.ok(received.some((r) => r.path === '/v1/logs'));
      assert.ok(!received.some((r) => r.path === '/v1/metrics'), 'metrics are off');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('fails to bind when a secret the block names is missing', async () => {
    const dir = tempDir({ 'config.yaml': AGENT.replace('  service_name: research-service', '  endpoint: "${secret:NOPE}"') });
    await assert.rejects(
      createAgent(join(dir, 'config.yaml'), { adapter: harness(SCRIPT), registry, handlers: guards(), tools: { lookup: () => 'x', drop_table: () => 'x' }, instrumentation: [otel({ env: {} })] }),
      /secret NOPE/,
    );
  });
});

describe('the default instrumentation', () => {
  it('is a no-op when no endpoint is configured', async () => {
    assert.deepEqual(await defaultInstrumentation([{}], {}), []);
    assert.equal(otelWanted([{ otel: { service_name: 'x' } }], {}), false);
  });

  it('loads @crewcompose/otel when an endpoint is configured', async () => {
    const found = await defaultInstrumentation([{}], { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318' });
    assert.equal(found.length, 1);
    assert.ok(found[0] instanceof OtelInstrumentation);
    assert.equal(otelWanted([{ otel: { endpoint: '${secret:X}' } }], {}), true);
    assert.equal(otelWanted([{}], { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://x', OTEL_SDK_DISABLED: 'true' }), false);
  });

  it('treats an empty endpoint as not configured, not as a relative URL', async () => {
    assert.equal(otelWanted([{ otel: { endpoint: '' } }], {}), false, 'a literal empty endpoint does not turn telemetry on');
    const target: InstrumentedTarget = { kind: 'agent', name: 'a', blocks: { otel: { endpoint: '${secret:EMPTY}' } }, secrets: () => '' };
    assert.equal(otelSettings(target, {}).endpoint, undefined, 'a secret that resolves to "" is not a configured endpoint');
  });

  it('builds no pipeline and exports nothing when an endpoint secret resolves to an empty string and the environment has none', () => {
    const instrumentation = otel({ env: {} });
    const target: InstrumentedTarget = { kind: 'agent', name: 'a', blocks: { otel: { endpoint: '${secret:EMPTY}' } }, secrets: () => '' };
    assert.equal(instrumentation.bind(target), undefined, 'no observer, so no pipeline is built or used');
  });
});
