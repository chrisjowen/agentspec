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
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { parse, stringify } from 'yaml';
import type { HarnessAdapter } from '../adapter.ts';
import { unsupportedIssues } from '../capabilities.ts';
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
  const scenario = parse(readFileSync(file, 'utf8').replaceAll('@@FIXTURES@@', fixtures)) as Scenario;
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
