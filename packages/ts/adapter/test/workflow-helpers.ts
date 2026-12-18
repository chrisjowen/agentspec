import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HarnessAdapter, SessionPlan } from '../src/adapter.ts';
import type { GateDecision } from '../src/handlers.ts';
import { createWorkflowCrew, type AgentContext, type HumanChannel, type HumanRequest, type WorkflowCrewOptions } from '../src/workflow/runtime.ts';
import { referenceCapabilities, referenceCrew } from './reference-adapter.ts';
import { registry, tempDir } from './helpers.ts';

export const TOOL = fileURLToPath(new URL('./fixtures/tool.mjs', import.meta.url));
export const WORKER = 'spec: agent/v1\nname: worker\nprompt: You do the work.\n';

/** A crew/v2 file with one workflow (`work`) and the given commands, stages and extras, in a fresh directory. */
export function crewFile(yaml: string, files: Record<string, string> = {}): string {
  const dir = tempDir({ 'worker.yaml': WORKER, ...files, 'crew.yaml': `spec: crew/v2\nname: test\npattern: supervisor@1\n${yaml}` });
  return join(dir, 'crew.yaml');
}

/** A harness whose model answers each turn with `reply(input, plan)`, recording which agent each session was for. */
export function fakeHarness(reply: (input: string, plan: SessionPlan) => string | Promise<string>, seen: AgentContext[] = []) {
  return (context: AgentContext): HarnessAdapter => {
    seen.push(context);
    return {
      id: 'fake',
      capabilities: referenceCapabilities,
      crew: { ...referenceCrew, cost_reporting: true },
      prepare() {},
      async createSession(plan) {
        return { send: async (input) => ({ text: await reply(input, plan), costUsd: 0.01 }), async close() {} };
      },
    };
  };
}

/** A human channel whose answers the test gives later, by gate name. */
export function humans() {
  const asked: HumanRequest[] = [];
  const waiting = new Map<string, (decision: GateDecision) => void>();
  const channel: HumanChannel = {
    ask(request, signal) {
      asked.push(request);
      return new Promise((resolve, reject) => {
        waiting.set(request.gate, resolve);
        signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true });
      });
    },
  };
  const answer = async (gate: string, decision: GateDecision) => {
    while (!waiting.has(gate)) await new Promise((r) => setTimeout(r, 5));
    waiting.get(gate)!(decision);
    waiting.delete(gate);
  };
  return { channel, asked, answer };
}

/** A human channel that fails fast if asked, instead of hanging forever: for asserting a gate is never asked again. */
export function noAskExpected() {
  const asked: HumanRequest[] = [];
  const channel: HumanChannel = {
    ask(request) {
      asked.push(request);
      return Promise.reject(new Error(`gate "${request.gate}" was asked again`));
    },
  };
  return { channel, asked };
}

export const SUPERVISOR = `supervisor: { intake: { do: command:items, items: tasks }, dispatch: { start: workflow:work, key: "{{item.id}}", input: { task: "{{item}}" } } }\n`;
export const ITEMS = `  items: { run: node, args: ["${TOOL}", toon], output: toon }\n`;

export async function crewOf(yaml: string, options: Partial<WorkflowCrewOptions> = {}, files: Record<string, string> = {}) {
  return createWorkflowCrew(crewFile(yaml, files), { adapter: fakeHarness(() => 'done'), registry, ...options });
}
