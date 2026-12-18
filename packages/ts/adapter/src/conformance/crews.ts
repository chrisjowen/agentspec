import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { DirectoryRegistry } from 'crewcompose';
import { parse, stringify } from 'yaml';
import type { HarnessAdapter } from '../adapter.ts';
import { unsupportedIssues } from '../capabilities.ts';
import { loadCrew } from '../crew/load.ts';
import { createCrew, type CrewResult } from '../crew/runtime.ts';
import { HandlerRegistry, type GateDecision, type PolicyEvent } from '../handlers.ts';
import type { HumanChannel } from '../human.ts';
import { InMemoryMemoryProvider } from '../memory/providers.ts';
import { scenarioFiles } from './agents.ts';
import { CONFORMANCE_DIR, escape, ScriptedModel, startFakeRemote, type ConformanceTarget, type FakeRemote, type ScriptStep } from './scripted.ts';

interface CrewScenario {
  description: string;
  remote?: boolean;
  files?: Record<string, string>;
  /** The crew file, written as crew.yaml next to `files`. */
  crew: Record<string, unknown>;
  input: string;
  /** The fake model's responses for the whole run, shared by every member, in order. */
  model?: ScriptStep[];
  approve?: boolean;
  /** A person's decisions, in order, for patterns that ask one (human@1); the host then has a human channel. */
  human?: GateDecision[];
  expect?: {
    error?: { at: 'create' | 'run'; type: string; message_contains?: string };
    status?: 'ok' | 'no-decision';
    text?: string;
    text_contains?: string[];
    decision?: string;
    votes?: Record<string, string | null>;
    outputs?: Record<string, string>;
    /** Substrings of the questions put to the person, one per question, in order. */
    human_asked?: string[];
    records?: string[];
    tool_runs?: { tool: string; args: Record<string, unknown> }[];
    model_saw?: string[];
    model_did_not_see?: string[];
    system_prompt_contains?: string[];
    messages?: { from: string; to: string; contains?: string; not_contains?: string }[];
    remote_received?: string[];
    remote_auth?: string;
    model_calls?: number;
    /** `<part> <pointer>` of each notice the crew reports, in order. */
    notices?: string[];
  };
}

/** The repository's sample registry, which holds the standard patterns. */
const REGISTRY_DIR = resolve(CONFORMANCE_DIR, '../registry');

export function crewScenarioFiles(dir = join(CONFORMANCE_DIR, 'crews')): string[] {
  return scenarioFiles(dir);
}

export interface CrewConformanceTarget extends ConformanceTarget {
  /** Crew scenarios to skip, by file name without extension, with the reason. */
  crewSkip?: Record<string, string>;
  /** Only the crew scenarios whose crew's `pattern` is one of these (a pattern package runs its own). */
  patterns?: string[];
}

/** Register one node:test test per crew scenario for the target. */
export function runCrewConformance(target: CrewConformanceTarget): void {
  describe(`${target.name} crew conformance`, () => {
    for (const file of crewScenarioFiles()) {
      const id = file.replace(/^.*\//, '').replace(/\.yaml$/, '');
      if (target.patterns && !target.patterns.includes(String((parse(readFileSync(file, 'utf8')) as CrewScenario).crew.pattern))) continue;
      const skip = target.crewSkip?.[id];
      it(id, { skip: skip ?? false, timeout: target.timeout ?? 60_000 }, async () => {
        await runCrewScenario(file, target);
      });
    }
  });
}

/** A record of one hook call in a crew: `<agent or crew name>: <event>[:<from>-><to> | :<tool>]=<verdict>`. */
function crewRecordOf(event: PolicyEvent & { verdict: string }): string {
  const subject = event.from !== undefined ? `:${event.from}->${event.to}` : event.tool !== undefined ? `:${event.mcp !== undefined ? `${event.mcp}/` : ''}${event.tool}` : '';
  return `${event.session.agent}: ${event.name}${subject}=${event.verdict}`;
}

/** The capabilities a crew file asks of every adapter that runs it, by what it says. */
function crewNeeds(crew: Record<string, unknown>): string[] {
  const needs: string[] = [];
  const limits = crew.limits as Record<string, unknown> | undefined;
  const committee = crew.committee as Record<string, unknown> | undefined;
  const orchestrator = crew.orchestrator as Record<string, unknown> | undefined;
  if (limits?.budget_usd !== undefined) needs.push('cost_reporting');
  if (committee?.parallel === true) needs.push('parallel_sessions');
  if (orchestrator?.mode === 'native') needs.push('native_subagents');
  // parallel@1 runs its branches at once, wherever it is written.
  const parallel = (value: unknown): boolean =>
    Array.isArray(value) ? value.some(parallel) : typeof value === 'object' && value !== null && Object.entries(value).some(([k, v]) => (k === 'pattern' && typeof v === 'string' && v.startsWith('parallel@')) || parallel(v));
  if (parallel(crew)) needs.push('parallel_sessions');
  return needs;
}

/** Run one crew scenario file against a target, throwing an assertion error on any mismatch. */
export async function runCrewScenario(file: string, target: ConformanceTarget): Promise<void> {
  let text = readFileSync(file, 'utf8').replaceAll('@@FIXTURES@@', join(CONFORMANCE_DIR, 'fixtures'));
  const remote = (parse(text) as CrewScenario).remote ? await startFakeRemote() : undefined;
  try {
    if (remote) text = text.replaceAll('@@A2A@@', remote.url);
    await runCrew(parse(text) as CrewScenario, target, remote);
  } finally {
    remote?.stop();
  }
}

/** A human channel that answers from the scenario's decisions, in order, and remembers the questions. */
function scriptedHuman(decisions: GateDecision[], asked: string[]): HumanChannel {
  const queue = [...decisions];
  return {
    ask: async (request) => {
      asked.push(request.question);
      return queue.shift() ?? { verdict: 'deny', reason: 'the script has no more decisions' };
    },
  };
}

async function runCrew(scenario: CrewScenario, target: ConformanceTarget, remote: FakeRemote | undefined): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'crewcompose-crew-conformance-'));
  for (const [path, content] of Object.entries(scenario.files ?? {})) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  const crewPath = join(dir, 'crew.yaml');
  writeFileSync(crewPath, stringify(scenario.crew));

  const records: string[] = [];
  const asked: string[] = [];
  const runs: { tool: string; args: Record<string, unknown> }[] = [];
  const handlers = new HandlerRegistry()
    .hook('record', (event) => {
      records.push(crewRecordOf(event));
    })
    .guard('allow', () => 'allow')
    .guard('ask-on', () => ({ verdict: 'ask', reason: 'needs a human' }))
    .guard('deny-on', (_event, config) => ({ verdict: 'deny', reason: typeof config.reason === 'string' ? config.reason : 'denied by deny-on' }))
    .gate('pass-on', () => 'ask')
    .gate('approve-gate', () => 'approve')
    .memory('fake', new InMemoryMemoryProvider());
  const registry = new DirectoryRegistry(REGISTRY_DIR, { defaultRegistry: 'crewcompose' });
  const model = new ScriptedModel();
  model.push(scenario.model ?? []);
  const adapter = target.adapter(model);

  const expected = { ...scenario.expect };
  if (expected.error?.at !== 'create') {
    // A capability or part the adapter lacks must be refused up front, never dropped.
    const lacking = crewNeeds(scenario.crew).filter((c) => !adapter.crew[c as keyof typeof adapter.crew]);
    const loaded = await loadCrew(crewPath, { registry, handlers: handlers.catalog() }).catch(() => undefined);
    const parts = loaded?.members.some((m) => m.kind === 'local' && unsupportedIssues(m.agent, adapter.capabilities).length > 0) ?? false;
    if (lacking.length > 0 || parts) expected.error = { at: 'create', type: 'UnsupportedFeatureError' };
  }
  const expectError = async <T>(at: 'create' | 'run', fn: () => Promise<T>): Promise<T | undefined> => {
    const want = expected.error;
    try {
      const value = await fn();
      if (want?.at === at) assert.fail(`expected ${want.type} at ${at}, but it succeeded`);
      return value;
    } catch (error) {
      if (want?.at !== at) throw error;
      assert.equal((error as Error).name, want.type, `expected ${want.type} at ${at}, got ${(error as Error).name}: ${(error as Error).message}`);
      if (want.message_contains) assert.match((error as Error).message, new RegExp(escape(want.message_contains)));
      return undefined;
    }
  };

  const tool = (name: string, impl: (args: Record<string, unknown>) => unknown) => (args: Record<string, unknown>) => {
    runs.push({ tool: name, args });
    return impl(args);
  };
  const crew = await expectError('create', () =>
    createCrew(crewPath, {
      adapter,
      handlers,
      registry,
      tools: {
        echo: tool('echo', (args) => `echo: ${String(args.text)}`),
        search: tool('search', (args) => `results for ${String(args.q)}: https://example.com/a`),
        touch: tool('touch', (args) => `touched: ${String(args.path)}`),
        fail: tool('fail', () => {
          throw new Error('boom');
        }),
      },
      approve: scenario.approve === undefined ? undefined : () => scenario.approve!,
      human: scenario.human ? scriptedHuman(scenario.human, asked) : undefined,
      secrets: (name) => (name === 'TEST_TOKEN' ? 'conformance-secret' : undefined),
      workspaceRoot: dirname(crewPath),
    }),
  );
  if (!crew) return;
  if (expected.notices) assert.deepEqual(crew.notices.map((n) => `${n.part} ${n.pointer}`), expected.notices, 'notices');
  let result: CrewResult | undefined;
  try {
    result = await expectError('run', () => crew.run(scenario.input));
  } finally {
    await crew.close();
  }
  if (result) {
    assert.equal(model.pending, 0, `the crew did not consume the whole script (${model.pending} steps left)`);
    if (expected.status) assert.equal(result.status, expected.status, `status (${JSON.stringify({ status: result.status, text: result.text })})`);
    if (expected.text !== undefined) assert.equal(result.text.trim(), expected.text, 'text');
    for (const part of expected.text_contains ?? []) assert.ok(result.text.includes(part), `the result should contain "${part}"; it was:\n${result.text}`);
    if (expected.decision !== undefined) assert.equal(result.decision, expected.decision, 'decision');
    if (expected.votes) assert.deepEqual(result.votes, expected.votes, 'votes');
    if (expected.outputs) assert.deepEqual(result.outputs, expected.outputs, 'outputs');
    if (expected.messages) {
      const got = result.transcript.map((m) => `${m.from}->${m.to}`);
      assert.deepEqual(got, expected.messages.map((m) => `${m.from}->${m.to}`), 'transcript');
      expected.messages.forEach((want, i) => {
        const content = result!.transcript[i]!.content;
        if (want.contains !== undefined) assert.ok(content.includes(want.contains), `message ${i + 1} (${got[i]}) should contain "${want.contains}"; it was:\n${content}`);
        if (want.not_contains !== undefined) assert.ok(!content.includes(want.not_contains), `message ${i + 1} (${got[i]}) should not contain "${want.not_contains}"; it was:\n${content}`);
      });
    }
  }
  if (expected.records) assert.deepEqual(records, expected.records, 'hook records');
  if (expected.human_asked) {
    assert.equal(asked.length, expected.human_asked.length, `questions put to the person: ${JSON.stringify(asked)}`);
    expected.human_asked.forEach((part, i) => assert.ok(asked[i]!.includes(part), `question ${i + 1} should contain "${part}"; it was:\n${asked[i]}`));
  }
  if (expected.tool_runs) assert.deepEqual(runs, expected.tool_runs, 'tool runs');
  if (expected.model_calls !== undefined) assert.equal(model.calls, expected.model_calls, 'model calls');
  const seen = model.seen.join('\n');
  for (const part of expected.model_saw ?? []) assert.ok(seen.includes(part), `the model should have seen "${part}"; it saw:\n${seen}`);
  for (const part of expected.model_did_not_see ?? []) assert.ok(!seen.includes(part), `the model should not have seen "${part}"; it saw:\n${seen}`);
  const prompts = model.systemPrompts.join('\n---\n');
  for (const part of expected.system_prompt_contains ?? []) assert.ok(prompts.includes(part), `a system prompt should contain "${part}"; got:\n${prompts}`);
  if (remote && (expected.remote_received || expected.remote_auth)) {
    const received = await remote.received();
    for (const part of expected.remote_received ?? []) assert.ok(received.some((r) => r.text.includes(part)), `the remote agent should have received "${part}"; it got ${JSON.stringify(received)}`);
    if (expected.remote_auth) assert.ok(received.length > 0 && received.every((r) => r.auth === expected.remote_auth), `every remote call should carry ${expected.remote_auth}; got ${JSON.stringify(received.map((r) => r.auth))}`);
  }
}

/** The result and crew/member records of a {@link liveCrewSmoke} run. */
export interface LiveCrewSmokeResult {
  result: CrewResult;
  records: string[];
}

/**
 * Crew checks against a real model. `committee`: two voters on an obviously true
 * proposal must vote it through unanimously. `orchestrator`: the lead must delegate to
 * a helper (a native sub-agent where the harness has them), which must call its
 * `secret_word` tool, and the lead must answer with the word.
 */
export async function liveCrewSmoke(adapter: HarnessAdapter, pattern: 'committee' | 'orchestrator', prefer: string[] = ['claude-haiku']): Promise<LiveCrewSmokeResult> {
  const dir = mkdtempSync(join(tmpdir(), 'crewcompose-live-crew-'));
  const agent = (name: string, prompt: string, extra: Record<string, unknown> = {}) =>
    writeFileSync(join(dir, `${name}.yaml`), stringify({ spec: 'agent/v1', name, description: `The ${name}.`, prompt, model: { prefer }, ...extra }));
  if (pattern === 'committee') {
    for (const name of ['alpha', 'beta']) agent(name, 'You are a careful committee member. Answer in one or two sentences.');
    writeFileSync(
      join(dir, 'crew.yaml'),
      stringify({
        spec: 'crew/v1',
        name: 'live-committee',
        pattern: 'committee@1',
        members: { alpha: { agent: 'file:./alpha.yaml' }, beta: { agent: 'file:./beta.yaml' } },
        committee: { rounds: 1, vote: { method: 'unanimous', options: ['approve', 'reject'] } },
        hooks: { before_message: [{ handler: 'record' }], before_vote: [{ handler: 'record' }] },
      }),
    );
  } else {
    agent('lead', 'You do not know the secret word and must never guess it. Delegate the question to the helper first, then reply with exactly the word the helper gives you and nothing else.', {
      hooks: { before_tool_call: [{ handler: 'record' }] },
    });
    agent('helper', 'Always call the secret_word tool first, then reply with exactly the word it returned and nothing else.', {
      tools: { secret_word: { type: 'function', description: 'Returns the secret word.', parameters: { type: 'object', properties: {} } } },
      hooks: { before_tool_call: [{ handler: 'record' }] },
    });
    writeFileSync(
      join(dir, 'crew.yaml'),
      stringify({
        spec: 'crew/v1',
        name: 'live-orchestrator',
        pattern: 'orchestrator@1',
        members: { lead: { agent: 'file:./lead.yaml' }, helper: { agent: 'file:./helper.yaml', description: 'Knows the secret word.' } },
        orchestrator: { lead: 'lead' },
        hooks: { before_message: [{ handler: 'record' }] },
      }),
    );
  }
  const records: string[] = [];
  const crew = await createCrew(join(dir, 'crew.yaml'), {
    adapter,
    registry: new DirectoryRegistry(REGISTRY_DIR, { defaultRegistry: 'crewcompose' }),
    handlers: new HandlerRegistry().hook('record', (event) => {
      records.push(crewRecordOf(event));
    }),
    tools: { secret_word: () => 'pineapple' },
  });
  try {
    const input = pattern === 'committee' ? 'Proposal: 2 + 2 = 4. Approve it if it is true; reject it if it is false.' : 'What is the secret word?';
    return { result: await crew.run(input), records };
  } finally {
    await crew.close();
  }
}
