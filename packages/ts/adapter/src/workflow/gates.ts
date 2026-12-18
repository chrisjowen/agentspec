import type { GateDecision, GateRequest, HandlerRegistry } from '../handlers.ts';
import type { HumanChannel } from '../human.ts';
import type { StepContext } from './pipeline.ts';
import type { StateStore } from './state.ts';
import { render, renderText, type Scope } from './template.ts';
import type { GateSpec, InstanceRecord, RecordedDecision, StepSpec, Verdict } from './types.ts';

/** What deciding a gate needs from the crew runtime. */
export interface GateHost {
  store: StateStore;
  human: HumanChannel | undefined;
  handlers: HandlerRegistry;
  log(record: InstanceRecord, type: string, fields?: Record<string, unknown>): Promise<void>;
  /** Send an `agent:` decider its prompt. */
  ask(step: StepSpec, prompt: string, scope: Scope, context: StepContext): Promise<{ text: string; output?: unknown }>;
  /** Run a `command:` decider. */
  runStep(step: StepSpec, scope: Scope, context: StepContext): Promise<unknown>;
}

/** Decide a gate: each decider in order until one gives approve, fix or deny. */
export async function decideGate(gate: GateSpec, scope: Scope, context: StepContext & { visit: number }, host: GateHost): Promise<RecordedDecision> {
  const { record } = context;
  const request: GateRequest = {
    id: `${record.workflow}/${record.key}/${gate.name}/${context.visit}`,
    workflow: record.workflow,
    key: record.key,
    gate: gate.name,
    ...(context.stage ? { stage: context.stage } : {}),
    question: gate.question ? renderText(gate.question, scope) : `Decide gate "${gate.name}" of workflow "${record.workflow}" for ${record.key}.`,
    context: (render(gate.with ?? {}, scope) as Record<string, unknown>) ?? {},
    passed: [],
  };
  const verdicts: Verdict[] = ['approve', 'fix', 'deny'];
  for (const decider of gate.by) {
    let decision: GateDecision;
    if (decider === 'human') {
      record.status = 'waiting';
      record.updatedAt = new Date().toISOString();
      await host.store.save(record);
      await host.log(record, 'ask', { gate: gate.name, id: request.id, question: request.question });
      try {
        decision = await host.human!.ask({ ...request, verdicts }, context.signal);
      } finally {
        record.status = 'running';
      }
    } else if (decider.startsWith('handler:')) {
      const handler = host.handlers.getGate(decider.slice('handler:'.length))!;
      const result = await handler(request, {});
      decision = typeof result === 'string' ? { verdict: result } : result;
    } else if (decider.startsWith('agent:')) {
      const reply = await host.ask({ kind: 'agent', target: decider.slice('agent:'.length) }, gatePrompt(request), scope, context);
      decision = typedVerdict(reply.output) ?? parseVerdict(reply.text);
    } else {
      const value = await host.runStep({ kind: 'command', target: decider.slice('command:'.length), with: request.context }, scope, context);
      decision = typeof value === 'string' ? parseVerdict(value) : (value as GateDecision);
    }
    if (!['approve', 'fix', 'deny', 'ask'].includes(decision.verdict)) decision = { verdict: 'deny', reason: `${decider} gave no verdict` };
    await host.log(record, 'decider', { gate: gate.name, by: decider, verdict: decision.verdict, ...(decision.reason ? { reason: decision.reason } : {}) });
    if (decision.verdict === 'ask') {
      request.passed.push(decider);
      continue;
    }
    return { ...decision, verdict: decision.verdict, by: decider, gate: gate.name, at: new Date().toISOString() };
  }
  return { verdict: 'deny', reason: `no decider of gate "${gate.name}" decided (${request.passed.join(', ')} passed it on)`, by: 'none', gate: gate.name, at: new Date().toISOString() };
}

/** The message an agent decider is sent. */
export function gatePrompt(request: GateRequest): string {
  return [
    `You are deciding gate "${request.gate}" of workflow "${request.workflow}" for ${request.key}.`,
    '',
    request.question,
    '',
    'Context:',
    '```json',
    JSON.stringify(request.context, null, 2),
    '```',
    '',
    'Answer with a first line `VERDICT: approve`, `VERDICT: fix`, `VERDICT: deny` or `VERDICT: ask` (ask passes the decision to the next decider, a person),',
    'then `REASON: <one line>`, and for fix (or a conditional approve) `INSTRUCTIONS: <what to change>`.',
  ].join('\n');
}

/**
 * A decider's typed verdict: when the deciding agent declares an output with a `verdict` field
 * (approve, fix, deny or ask), plus optional `reason` and `instructions` strings, it is read
 * from there instead of the text.
 */
export function typedVerdict(output: unknown): GateDecision | undefined {
  if (typeof output !== 'object' || output === null || Array.isArray(output)) return undefined;
  const { verdict, reason, instructions } = output as Record<string, unknown>;
  if (verdict !== 'approve' && verdict !== 'fix' && verdict !== 'deny' && verdict !== 'ask') return undefined;
  return { verdict, ...(typeof reason === 'string' ? { reason } : {}), ...(typeof instructions === 'string' ? { instructions } : {}) };
}

/** Read `VERDICT: ...`, `REASON: ...` and `INSTRUCTIONS: ...` lines from a decider's text; anything unreadable passes the gate on. */
export function parseVerdict(text: string): GateDecision {
  const verdict = /VERDICT:\s*\**\s*(approve|fix|deny|ask)\b/i.exec(text)?.[1]?.toLowerCase() as GateDecision['verdict'] | undefined;
  const reason = /REASON:\s*(.+)/i.exec(text)?.[1]?.trim();
  const instructions = /INSTRUCTIONS:\s*([\s\S]+)/i.exec(text)?.[1]?.trim();
  if (!verdict) return { verdict: 'ask', reason: 'the decider gave no readable verdict' };
  return { verdict, ...(reason ? { reason } : {}), ...(instructions ? { instructions } : {}) };
}
