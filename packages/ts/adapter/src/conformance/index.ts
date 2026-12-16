/**
 * Shared adapter conformance suite. The scenarios live in the repository's
 * `conformance/scenarios` directory as YAML, so the TypeScript and Python
 * runners check every adapter against the same expectations.
 *
 * An adapter's test supplies a factory that builds the adapter around a
 * {@link ScriptedModel}: a fake model backend that answers from the scenario's
 * script and records what the model was shown.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { DirectoryRegistry } from 'agentspec';
import { parse, stringify } from 'yaml';
import type { HarnessAdapter } from '../adapter.ts';
import { unsupportedIssues } from '../capabilities.ts';
import { loadCrew } from '../crew/load.ts';
import { createCrew, type CrewResult } from '../crew/runtime.ts';
import { HandlerRegistry, type PolicyEvent } from '../handlers.ts';
import { loadAgent } from '../load.ts';
import { createAgent, type AgentSession } from '../runtime.ts';

export interface ScriptedToolCall {
  name: string;
  /** The MCP server key, for MCP tools; the fake maps it to the harness's tool name. */
  mcp?: string;
  args: Record<string, unknown>;
}

/** One model response: final text, or tool calls. */
export interface ScriptStep {
  text?: string;
  tool_calls?: ScriptedToolCall[];
}

/**
 * The fake model backend every adapter's conformance test wires in. Responses come
 * from the scenario's script, in order, shared across the session and its sub-agents.
 */
export class ScriptedModel {
  readonly #steps: ScriptStep[] = [];
  #ids = 0;
  /** Number of model calls answered. */
  calls = 0;
  /** Tool result texts delivered to the model. */
  readonly seen: string[] = [];
  /** System prompts the model was given. */
  readonly systemPrompts: string[] = [];
  /** Skills the harness made visible to the model. */
  readonly skills = new Set<string>();

  push(steps: ScriptStep[]): void {
    this.#steps.push(...steps);
  }

  /** The next response. An exhausted script answers with a marker text. */
  next(): ScriptStep {
    this.calls++;
    return this.#steps.shift() ?? { text: '[script exhausted]' };
  }

  get pending(): number {
    return this.#steps.length;
  }

  /** A fresh tool call id. */
  id(): string {
    return `call_${++this.#ids}`;
  }

  sawToolResult(text: string): void {
    this.seen.push(text);
  }

  sawSystemPrompt(text: string): void {
    if (!this.systemPrompts.includes(text)) this.systemPrompts.push(text);
  }

  sawSkill(name: string): void {
    this.skills.add(name);
  }
}

export interface ConformanceTarget {
  /** Shown in test names. */
  name: string;
  /** Build the adapter under test around the fake model. */
  adapter(model: ScriptedModel): HarnessAdapter;
  /** Scenarios to skip, by file name without extension, with the reason. */
  skip?: Record<string, string>;
  /** Override the scenarios directory (default: the repository's conformance/scenarios). */
  scenariosDir?: string;
  /** Per-scenario timeout in milliseconds (default 60s). */
  timeout?: number;
}

type ErrorExpectation = { at: 'create' | 'session'; type: string; message_contains?: string };

interface TurnExpect {
  status?: 'ok' | 'denied' | 'withheld';
  text?: string;
  reason_contains?: string;
  ended?: boolean;
  error?: string;
  verdict?: 'allow' | 'deny';
}

interface Scenario {
  description: string;
  /** Start the fake remote agent (fixtures/a2a-server.mjs); `@@A2A@@` becomes its base URL. */
  remote?: boolean;
  files?: Record<string, string>;
  agent: Record<string, unknown>;
  approve?: boolean;
  ignore_extensions?: string[];
  session?: { params?: Record<string, unknown> };
  turns?: { input?: string; dispatch?: { event: string; data?: Record<string, unknown> }; model?: ScriptStep[]; expect: TurnExpect }[];
  expect?: {
    error?: ErrorExpectation;
    tool_runs?: { tool: string; args: Record<string, unknown> }[];
    records?: string[];
    approvals?: number;
    model_saw?: string[];
    model_did_not_see?: string[];
    model_calls?: number;
    system_prompt_contains?: string[];
    skills_visible?: string[];
    hook_failures?: string[];
  };
}

const HERE = dirname(fileURLToPath(import.meta.url));
/** The repository's conformance directory. */
export const CONFORMANCE_DIR = resolve(HERE, '../../../../../conformance');

/** The fake remote agent (fixtures/a2a-server.mjs), started for a scenario. */
export interface FakeRemote {
  /** Its base URL; the agent card is at `<url>/.well-known/agent-card.json`. */
  url: string;
  /** What it was sent so far. */
  received(): Promise<{ method: string; text: string; auth: string | null; contextId: string }[]>;
  stop(): void;
}

/** Start the fake A2A/HTTP remote agent on a free local port. */
export async function startFakeRemote(): Promise<FakeRemote> {
  const child = spawn(process.execPath, [join(CONFORMANCE_DIR, 'fixtures', 'a2a-server.mjs')], { stdio: ['ignore', 'pipe', 'inherit'] });
  const url = await new Promise<string>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`the fake remote agent exited (${code})`)));
    createInterface({ input: child.stdout }).once('line', (line) => resolve(line.replace(/^ready /, '').trim()));
  });
  return {
    url,
    received: async () => (await (await fetch(`${url}/_received`)).json()) as never,
    stop: () => child.kill(),
  };
}

export function scenarioFiles(dir = join(CONFORMANCE_DIR, 'scenarios')): string[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.yaml'))
    .sort()
    .map((f) => join(dir, f));
}

/** Register one node:test test per scenario for the target. */
export function runConformance(target: ConformanceTarget): void {
  describe(`${target.name} conformance`, () => {
    for (const file of scenarioFiles(target.scenariosDir)) {
      const id = file.replace(/^.*\//, '').replace(/\.yaml$/, '');
      const skip = target.skip?.[id];
      it(id, { skip: skip ?? false, timeout: target.timeout ?? 60_000 }, async () => {
        await runScenario(file, target);
      });
    }
  });
}

function recordOf(event: PolicyEvent & { verdict: string }): string {
  const subject = event.tool !== undefined ? `:${event.mcp !== undefined ? `${event.mcp}/` : ''}${event.tool}` : '';
  const error = event.data.isError === true ? ':is_error' : '';
  return `${event.name}${subject}=${event.verdict}${error}`;
}

/** Run one scenario file against a target, throwing an assertion error on any mismatch. */
export async function runScenario(file: string, target: ConformanceTarget): Promise<void> {
  const fixtures = join(CONFORMANCE_DIR, 'fixtures');
  let text = readFileSync(file, 'utf8').replaceAll('@@FIXTURES@@', fixtures);
  const remote = (parse(text) as Scenario).remote ? await startFakeRemote() : undefined;
  try {
    if (remote) text = text.replaceAll('@@A2A@@', remote.url);
    await runAgentScenario(parse(text) as Scenario, target);
  } finally {
    remote?.stop();
  }
}

async function runAgentScenario(scenario: Scenario, target: ConformanceTarget): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'agentspec-conformance-'));
  for (const [path, text] of Object.entries(scenario.files ?? {})) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const configPath = join(dir, 'config.yaml');
  writeFileSync(configPath, stringify(scenario.agent));

  const records: string[] = [];
  const runs: { tool: string; args: Record<string, unknown> }[] = [];
  let approvals = 0;
  const handlers = new HandlerRegistry()
    .hook('record', (event) => {
      records.push(recordOf(event));
    })
    .hook('boom-hook', () => {
      throw new Error('hook exploded');
    })
    .guard('allow', () => 'allow')
    .guard('ask-on', () => ({ verdict: 'ask', reason: 'needs a human' }))
    .guard('deny-on', (_event, config) => ({ verdict: 'deny', reason: typeof config.reason === 'string' ? config.reason : 'denied by deny-on' }))
    .guard('boom', () => {
      throw new Error('guard exploded');
    });

  const model = new ScriptedModel();
  const adapter = target.adapter(model);
  const expected = { ...scenario.expect };
  // A part the adapter declares unsupported must be refused up front, never dropped.
  const loaded = await loadAgent(configPath, { handlers: handlers.catalog() }).catch(() => undefined);
  if (loaded && expected.error?.at !== 'create' && unsupportedIssues(loaded, adapter.capabilities).length > 0) {
    expected.error = { at: 'create', type: 'UnsupportedFeatureError' };
  }
  const hookFailures: string[] = [];

  const create = () =>
    createAgent(configPath, {
      adapter,
      handlers,
      tools: {
        echo: (args) => {
          runs.push({ tool: 'echo', args });
          return `echo: ${String(args.text)}`;
        },
        add: (args) => {
          runs.push({ tool: 'add', args });
          return Number(args.a) + Number(args.b);
        },
        show_params: (args, context) => {
          runs.push({ tool: 'show_params', args });
          return context.params;
        },
        fail: (args) => {
          runs.push({ tool: 'fail', args });
          throw new Error('boom');
        },
      },
      approve:
        scenario.approve === undefined
          ? undefined
          : () => {
              approvals++;
              return scenario.approve!;
            },
      secrets: (name) => (name === 'TEST_TOKEN' ? 'conformance-secret' : undefined),
      ignoreExtensions: scenario.ignore_extensions,
      onHookError: (failure) => hookFailures.push(failure.handler),
    });

  const expectError = async (at: 'create' | 'session', fn: () => Promise<unknown>) => {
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

  const agent = await expectError('create', create);
  if (!agent) return;
  const session = (await expectError('session', () =>
    (agent as Awaited<ReturnType<typeof create>>).startSession({ params: scenario.session?.params ?? {} }),
  )) as AgentSession | undefined;
  if (!session) return;

  try {
    for (const [i, turn] of (scenario.turns ?? []).entries()) {
      const where = `turn ${i + 1}`;
      model.push(turn.model ?? []);
      if (turn.dispatch) {
        const decision = await session.dispatch(turn.dispatch.event, turn.dispatch.data ?? {});
        if (turn.expect.verdict) assert.equal(decision.verdict, turn.expect.verdict, where);
        continue;
      }
      let result;
      try {
        result = await session.turn(turn.input ?? '');
      } catch (error) {
        if (!turn.expect.error) throw error;
        assert.equal((error as Error).name, turn.expect.error, where);
        continue;
      }
      assert.ok(!turn.expect.error, `${where}: expected ${turn.expect.error}`);
      if (turn.expect.status) assert.equal(result.status, turn.expect.status, `${where} status (${JSON.stringify(result)})`);
      if (turn.expect.text !== undefined) assert.equal(result.status === 'ok' ? result.text.trim() : undefined, turn.expect.text, `${where} text`);
      if (turn.expect.reason_contains) assert.match(result.status === 'ok' ? '' : result.reason, new RegExp(escape(turn.expect.reason_contains)), where);
      if (turn.expect.ended !== undefined) assert.equal(result.ended, turn.expect.ended, `${where} ended`);
      assert.equal(model.pending, 0, `${where}: the harness did not consume the whole script`);
    }
  } finally {
    await session.close();
  }

  if (expected.tool_runs) assert.deepEqual(runs, expected.tool_runs, 'tool runs');
  if (expected.records) assert.deepEqual(records, expected.records, 'hook records');
  if (expected.approvals !== undefined) assert.equal(approvals, expected.approvals, 'approvals');
  if (expected.model_calls !== undefined) assert.equal(model.calls, expected.model_calls, 'model calls');
  if (expected.hook_failures) assert.deepEqual(hookFailures, expected.hook_failures, 'hook failures');
  const seen = model.seen.join('\n');
  for (const text of expected.model_saw ?? []) assert.ok(seen.includes(text), `the model should have seen "${text}"; it saw:\n${seen}`);
  for (const text of expected.model_did_not_see ?? []) assert.ok(!seen.includes(text), `the model should not have seen "${text}"; it saw:\n${seen}`);
  const prompts = model.systemPrompts.join('\n---\n');
  for (const text of expected.system_prompt_contains ?? []) assert.ok(prompts.includes(text), `a system prompt should contain "${text}"; got:\n${prompts}`);
  // A skill is visible when the harness reported it to the fake, or listed it in a system prompt.
  for (const name of expected.skills_visible ?? []) {
    assert.ok(model.skills.has(name) || prompts.includes(name), `skill "${name}" should be visible; saw ${[...model.skills].join(', ') || 'none'} and prompts:\n${prompts}`);
  }
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The handler records and response of a {@link liveSmoke} run. */
export interface LiveSmokeResult {
  text: string;
  records: string[];
}

/**
 * A one-turn check against a real model: the agent must call its `secret_word` tool
 * (gated by a recording hook) and answer with the word. Adapters run it from their
 * optional live tests, which skip when no API key is available.
 */
export async function liveSmoke(adapter: HarnessAdapter, prefer: string[] = ['claude-haiku']): Promise<LiveSmokeResult> {
  const dir = mkdtempSync(join(tmpdir(), 'agentspec-live-'));
  const configPath = join(dir, 'config.yaml');
  writeFileSync(
    configPath,
    stringify({
      spec: 'agent/v1',
      name: 'live-smoke',
      prompt: 'You are a test agent. Always call the secret_word tool first, then reply with exactly the word it returned and nothing else.',
      model: { prefer },
      tools: { secret_word: { type: 'function', description: 'Returns the secret word.', parameters: { type: 'object', properties: {} } } },
      hooks: { before_tool_call: [{ handler: 'record' }] },
    }),
  );
  const records: string[] = [];
  const agent = await createAgent(configPath, {
    adapter,
    handlers: new HandlerRegistry().hook('record', (event) => {
      records.push(recordOf(event));
    }),
    tools: { secret_word: () => 'pineapple' },
  });
  const result = await agent.run('What is the secret word?');
  if (result.status !== 'ok') throw new Error(`live smoke turn was ${result.status}: ${result.reason}`);
  return { text: result.text, records };
}

// ---------------------------------------------------------------- crew conformance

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
  expect?: {
    error?: { at: 'create' | 'run'; type: string; message_contains?: string };
    status?: 'ok' | 'no-decision';
    text?: string;
    text_contains?: string[];
    decision?: string;
    votes?: Record<string, string | null>;
    records?: string[];
    tool_runs?: { tool: string; args: Record<string, unknown> }[];
    model_saw?: string[];
    model_did_not_see?: string[];
    system_prompt_contains?: string[];
    messages?: { from: string; to: string; contains?: string; not_contains?: string }[];
    remote_received?: string[];
    remote_auth?: string;
    model_calls?: number;
  };
}

/** The repository's sample registry, which holds the standard patterns. */
const REGISTRY_DIR = resolve(CONFORMANCE_DIR, '../registry');

export function crewScenarioFiles(dir = join(CONFORMANCE_DIR, 'crews')): string[] {
  return scenarioFiles(dir);
}

/** Register one node:test test per crew scenario for the target. */
export function runCrewConformance(target: ConformanceTarget & { crewSkip?: Record<string, string> }): void {
  describe(`${target.name} crew conformance`, () => {
    for (const file of crewScenarioFiles()) {
      const id = file.replace(/^.*\//, '').replace(/\.yaml$/, '');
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

async function runCrew(scenario: CrewScenario, target: ConformanceTarget, remote: FakeRemote | undefined): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'agentspec-crew-conformance-'));
  for (const [path, content] of Object.entries(scenario.files ?? {})) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  const crewPath = join(dir, 'crew.yaml');
  writeFileSync(crewPath, stringify(scenario.crew));

  const records: string[] = [];
  const runs: { tool: string; args: Record<string, unknown> }[] = [];
  const handlers = new HandlerRegistry()
    .hook('record', (event) => {
      records.push(crewRecordOf(event));
    })
    .guard('allow', () => 'allow')
    .guard('ask-on', () => ({ verdict: 'ask', reason: 'needs a human' }))
    .guard('deny-on', (_event, config) => ({ verdict: 'deny', reason: typeof config.reason === 'string' ? config.reason : 'denied by deny-on' }));
  const registry = new DirectoryRegistry(REGISTRY_DIR, { defaultRegistry: 'agentspec' });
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
        fail: tool('fail', () => {
          throw new Error('boom');
        }),
      },
      approve: scenario.approve === undefined ? undefined : () => scenario.approve!,
      secrets: (name) => (name === 'TEST_TOKEN' ? 'conformance-secret' : undefined),
    }),
  );
  if (!crew) return;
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
  const dir = mkdtempSync(join(tmpdir(), 'agentspec-live-crew-'));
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
    registry: new DirectoryRegistry(REGISTRY_DIR, { defaultRegistry: 'agentspec' }),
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
