import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { PolicyEvent, PolicyObserver, PolicyTrace, SessionInfo } from '@crewcompose/adapter';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider, type ReadableSpan } from '@opentelemetry/sdk-trace';
import { otel } from '../src/index.ts';

function setup() {
  const spans = new InMemorySpanExporter();
  const instrumentation = otel({ providers: { tracerProvider: new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: spans })] }) } });
  const secrets = () => undefined;
  const crew = instrumentation.bind({ kind: 'crew', name: 'release', blocks: {}, secrets })!;
  const member = instrumentation.bind({ kind: 'agent', name: 'writer', blocks: {}, secrets })!;
  return { spans, crew, member };
}

/** Feed one allowed event to an observer. */
function emit(observer: PolicyObserver, session: SessionInfo, name: string, subject: Partial<PolicyEvent> = {}, data: Record<string, unknown> = {}, verdict: 'allow' | 'deny' = 'allow') {
  const trace: PolicyTrace = { event: { name, data, session, ...subject }, guards: [], decision: { verdict, asked: false }, hooks: [] };
  observer(trace);
}

const find = (spans: ReadableSpan[], name: string) => {
  const span = spans.find((s) => s.name === name);
  assert.ok(span, `no span "${name}" in ${spans.map((s) => s.name).join(', ')}`);
  return span;
};
const parent = (span: ReadableSpan) => span.parentSpanContext?.spanId;
const id = (span: ReadableSpan) => span.spanContext().spanId;

describe('crew telemetry', () => {
  it('nests members, messages, workflows, stages and commands under the crew run', () => {
    const { spans, crew, member } = setup();
    const run: SessionInfo = { id: 'run-1', agent: 'release', params: {} };
    const writer: SessionInfo = { id: 'run-1:writer', agent: 'writer', params: {}, parent: { id: 'run-1' } };
    const flow = { workflow: 'ship' };
    emit(crew, run, 'on_crew_start');
    emit(crew, run, 'on_workflow_start', flow, { key: 'v1' });
    emit(crew, run, 'on_stage_start', { ...flow, stage: 'draft' }, { key: 'v1' });
    emit(crew, run, 'before_message', { ...flow, stage: 'draft', from: 'coordinator', to: 'writer' });
    emit(member, writer, 'on_session_start');
    emit(member, writer, 'before_turn');
    emit(member, writer, 'before_response');
    emit(member, writer, 'after_turn');
    emit(crew, run, 'after_message', { ...flow, stage: 'draft', from: 'writer', to: 'coordinator' });
    emit(crew, run, 'before_command', { ...flow, stage: 'draft', command: 'gh pr create --fill' });
    emit(crew, run, 'after_command', { ...flow, stage: 'draft', command: 'gh pr create --fill' }, { exit: 1 });
    emit(crew, run, 'on_gate', { ...flow, gate: 'review' }, { decision: { verdict: 'approve' } });
    emit(crew, run, 'on_stage_end', { ...flow, stage: 'draft' }, { key: 'v1' });
    emit(crew, run, 'on_workflow_end', flow, { key: 'v1', status: 'done' });
    emit(member, writer, 'on_session_end');
    emit(crew, run, 'on_crew_end', {}, { status: 'ok' });

    const all = spans.getFinishedSpans();
    const root = find(all, 'crew release');
    const workflow = find(all, 'workflow ship');
    const stage = find(all, 'stage draft');
    const message = find(all, 'message coordinator -> writer');
    const command = find(all, 'command gh');
    const session = find(all, 'session writer');
    assert.equal(parent(root), undefined);
    assert.equal(parent(workflow), id(root));
    assert.equal(parent(stage), id(workflow));
    assert.equal(parent(message), id(stage));
    assert.equal(parent(command), id(stage));
    assert.equal(parent(find(all, 'event on_gate')), id(workflow));
    assert.equal(parent(session), id(root));
    assert.equal(parent(find(all, 'invoke_agent writer')), id(session));
    assert.equal(command.status.code, 2, 'a failed command is an error');
    assert.equal(command.attributes['crewcompose.command'], 'gh', 'only the program unless content is captured');
    assert.equal(workflow.attributes['crewcompose.status'], 'done');
    assert.equal(new Set(all.map((s) => s.spanContext().traceId)).size, 1);
  });

  it('ends a denied message at once', () => {
    const { spans, crew } = setup();
    const run: SessionInfo = { id: 'run-2', agent: 'release', params: {} };
    emit(crew, run, 'on_crew_start');
    emit(crew, run, 'before_message', { from: 'lead', to: 'writer' }, {}, 'deny');
    const message = find(spans.getFinishedSpans(), 'message lead -> writer');
    assert.equal(message.attributes['crewcompose.before_message.verdict'], 'deny');
  });
});
