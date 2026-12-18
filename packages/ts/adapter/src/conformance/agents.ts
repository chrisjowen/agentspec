import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { DirectoryRegistry } from 'crewcompose';
import { parse, stringify } from 'yaml';
import type { HarnessAdapter, SessionPlan } from '../adapter.ts';
import type { ResolvedAgent } from '../types.ts';
import { budgetIssues, unsupportedIssues, type CapabilityPart } from '../capabilities.ts';
import type { ModelSwitch } from '../fallback.ts';
import { HandlerRegistry, type PolicyEvent } from '../handlers.ts';
import { loadAgent } from '../load.ts';
import { fileParts, partsFromJson, type Part, type WirePart } from '../media.ts';
import { createAgent, type Agent, type AgentSession } from '../runtime.ts';
import { CONFORMANCE_DIR, escape, ScriptedModel, startFakeRemote, type ConformanceTarget, type ScriptedFamily, type ScriptStep } from './scripted.ts';
import { checkSourceExpectations, registerFakeSources, watchHarness, type SourceExpectations, type SourceScenario } from './sources.ts';

type ErrorExpectation = { at: 'create' | 'session'; type: string; message_contains?: string };

interface TurnExpect {
  status?: 'ok' | 'denied' | 'withheld' | 'invalid' | 'limit-exceeded' | 'failed';
  /** For `limit-exceeded`: the limit that tripped. */
  limit?: string;
  /** For `failed`: the model error class. */
  error_class?: string;
  /** The family that answered. */
  model?: string;
  /** The model switches made in the turn. */
  switches?: ModelSwitch[];
  text?: string;
  /** The turn's validated structured output (agent/v1 §5.4), compared exactly. */
  output?: unknown;
  /** The ui@1 event's fields that must match exactly (`library`, `payload`, `fallback`); `null` means no ui event. */
  ui?: Record<string, unknown> | null;
  /** Whether an after_ui guard withheld the tree. */
  ui_withheld?: boolean;
  reason_contains?: string;
  ended?: boolean;
  error?: string;
  verdict?: 'allow' | 'deny';
  /** Media types of the result's file parts, in order. */
  parts?: string[];
}

interface Scenario extends SourceScenario {
  description: string;
  /** Start the fake remote agent (fixtures/a2a-server.mjs); `@@A2A@@` becomes its base URL. */
  remote?: boolean;
  /** Resolve registry references against the repository's registry/ (default registry `crewcompose`), for ui@1 and its libraries. */
  registry?: boolean;
  /** Capability parts to mark unsupported on the adapter under test, so the core's refusal runs everywhere. */
  harness_lacks?: string[];
  /** Give the session a media fetcher that answers every URL with the bytes `fetched`. */
  fetch_media?: boolean;
  files?: Record<string, string>;
  /** The model families the fake serves, with their context windows; absent, it serves any. */
  models?: Record<string, ScriptedFamily>;
  agent: Record<string, unknown>;
  /** Parts the scenario exercises: an adapter that marks one unsupported must refuse the agent at load time instead. */
  requires?: string[];
  approve?: boolean;
  ignore_extensions?: string[];
  session?: { params?: Record<string, unknown>; identity?: Record<string, string> };
  turns?: {
    input?: string;
    parts?: WirePart[];
    dispatch?: { event: string; data?: Record<string, unknown> };
    /** Close the session and resume it by id on a newly created agent: a restart. `prompt` first rewrites the agent's prompt. */
    restart?: { prompt?: string; allow_changed?: boolean };
    model?: ScriptStep[];
    expect: TurnExpect;
  }[];
  expect?: SourceExpectations & {
    error?: ErrorExpectation;
    tool_runs?: { tool: string; args: Record<string, unknown> }[];
    records?: string[];
    approvals?: number;
    model_saw?: string[];
    model_did_not_see?: string[];
    model_saw_media?: string[];
    model_did_not_see_media?: string[];
    model_calls?: number;
    system_prompt_contains?: string[];
    skills_visible?: string[];
    hook_failures?: string[];
    /** What the harness was given for the session: tool, MCP server and skill names, and tool descriptions. */
    session?: { tools?: string[]; mcp?: string[]; skills?: string[]; tool_descriptions?: Record<string, string> };
    /** What the agent reports to the operator: `<part> <pointer>` per notice (agent/v1 §6.6, §10.3). */
    notices?: string[];
    /** Substrings of the history the last model call was sent (for harnesses with a context policy). */
    model_context_contains?: string[];
    model_context_lacks?: string[];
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
  const name = event.tool ?? event.memory ?? event.knowledge;
  const subject =
    name !== undefined ? `:${event.mcp !== undefined ? `${event.mcp}/` : ''}${name}` : event.component !== undefined ? `:${event.component.join(',')}` : '';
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
  const dir = mkdtempSync(join(tmpdir(), 'crewcompose-conformance-'));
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

  const sources = registerFakeSources(handlers, scenario);
  const model = new ScriptedModel();
  model.families = scenario.models;
  const harness = withoutParts(target.adapter(model), scenario.harness_lacks ?? []);
  // The first plan is the scenario's session (sub-agents open theirs later, on the same adapter).
  const plans: SessionPlan[] = [];
  const createSession = harness.createSession.bind(harness);
  harness.createSession = (plan) => {
    plans.push(plan);
    return createSession(plan);
  };
  const adapter = watchHarness(harness, sources);
  const expected = { ...scenario.expect };
  // A part the adapter declares unsupported must be refused up front, never dropped.
  const registry = scenario.registry ? new DirectoryRegistry(join(CONFORMANCE_DIR, '..', 'registry'), { defaultRegistry: 'crewcompose' }) : undefined;
  const loaded = await loadAgent(configPath, { handlers: handlers.catalog(), registry }).catch(() => undefined);
  const refused = loaded ? unsupportedAnywhere(loaded, adapter) || budgetIssues(loaded.limits, adapter.crew).length > 0 : false;
  const required = (scenario.requires ?? []).some((part) => adapter.capabilities[part as CapabilityPart]?.support === 'unsupported');
  if (required || (expected.error?.at !== 'create' && refused)) {
    expected.error = { at: 'create', type: 'UnsupportedFeatureError' };
  }
  const hookFailures: string[] = [];

  const create = () =>
    createAgent(configPath, {
      adapter,
      handlers,
      sessions: sources.store(),
      registry,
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
        touch: (args) => {
          runs.push({ tool: 'touch', args });
          return `touched: ${String(args.path)}`;
        },
        fetch: (args) => {
          runs.push({ tool: 'fetch', args });
          return `fetched: ${String(args.url)}`;
        },
        show_secrets: (args, context) => {
          runs.push({ tool: 'show_secrets', args });
          return `secrets: ${Object.keys(context.secrets ?? {}).sort().join(',') || 'none'}`;
        },
        sleep: (args, context) => {
          runs.push({ tool: 'sleep', args });
          return new Promise((resolve, reject) => {
            const timer = setTimeout(() => resolve('slept'), Number(args.ms));
            context.signal?.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(new Error('cancelled'));
            });
          });
        },
        snapshot: (args): Part[] => {
          runs.push({ tool: 'snapshot', args });
          return [
            { type: 'text', text: 'snapshot taken' },
            { type: 'file', media_type: 'image/png', data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), name: 'snapshot.png' },
          ];
        },
        measure: (args) => {
          runs.push({ tool: 'measure', args });
          return `measured ${Buffer.from(String(args.photo), 'base64').length} bytes`;
        },
      },
      workspaceRoot: dir,
      summarizers: { 'count-items': (items) => `[summary of ${items.length} items]` },
      ...(scenario.fetch_media ? { fetchMedia: async () => new TextEncoder().encode('fetched') } : {}),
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

  const agent = (await expectError('create', create)) as Agent | undefined;
  if (!agent) return;
  if (expected.notices) assert.deepEqual(agent.notices.map((n) => `${n.part} ${n.pointer}`), expected.notices, 'notices');
  let session = (await expectError('session', () =>
    agent.startSession({ params: scenario.session?.params ?? {}, ...(scenario.session?.identity ? { identity: scenario.session.identity } : {}) }),
  )) as AgentSession | undefined;
  if (!session) return;
  let current: Agent = agent;

  try {
    for (const [i, turn] of (scenario.turns ?? []).entries()) {
      const where = `turn ${i + 1}`;
      model.push(turn.model ?? []);
      if (turn.restart) {
        await session.close();
        if (turn.restart.prompt !== undefined) writeFileSync(configPath, stringify({ ...scenario.agent, prompt: turn.restart.prompt }));
        current = await create();
        try {
          session = await current.resumeSession(session.id, { allowChanged: turn.restart.allow_changed ?? false });
        } catch (error) {
          if (!turn.expect.error) throw error;
          assert.equal((error as Error).name, turn.expect.error, where);
          return;
        }
        assert.ok(!turn.expect.error, `${where}: expected ${turn.expect.error}`);
        continue;
      }
      if (turn.dispatch) {
        const decision = await session.dispatch(turn.dispatch.event, turn.dispatch.data ?? {});
        if (turn.expect.verdict) assert.equal(decision.verdict, turn.expect.verdict, where);
        continue;
      }
      let result;
      try {
        const input: string | Part[] = turn.parts ? [...(turn.input !== undefined ? [{ type: 'text' as const, text: turn.input }] : []), ...partsFromJson(turn.parts)] : (turn.input ?? '');
        result = await session.turn(input);
      } catch (error) {
        if (!turn.expect.error) throw error;
        assert.equal((error as Error).name, turn.expect.error, where);
        continue;
      }
      assert.ok(!turn.expect.error, `${where}: expected ${turn.expect.error}`);
      if (turn.expect.status) assert.equal(result.status, turn.expect.status, `${where} status (${JSON.stringify(result)})`);
      if (turn.expect.text !== undefined) assert.equal(result.status === 'ok' ? result.text.trim() : undefined, turn.expect.text, `${where} text`);
      if (turn.expect.reason_contains) assert.match(result.status === 'ok' ? '' : result.reason, new RegExp(escape(turn.expect.reason_contains)), where);
      if (turn.expect.output !== undefined) assert.deepEqual(result.status === 'ok' ? result.output : undefined, turn.expect.output, `${where} output`);
      if (turn.expect.ui === null) assert.equal(result.status === 'ok' ? result.ui : undefined, undefined, `${where}: no ui event`);
      else if (turn.expect.ui !== undefined) {
        const ui: Record<string, unknown> | undefined = result.status === 'ok' ? (result.ui as unknown as Record<string, unknown> | undefined) : undefined;
        assert.ok(ui, `${where}: expected a ui event`);
        for (const [key, value] of Object.entries(turn.expect.ui)) assert.deepEqual(ui[key], value, `${where} ui.${key}`);
      }
      if (turn.expect.ui_withheld !== undefined) assert.equal(result.status === 'ok' && result.uiWithheld !== undefined, turn.expect.ui_withheld, `${where} ui withheld`);
      if (turn.expect.ended !== undefined) assert.equal(result.ended, turn.expect.ended, `${where} ended`);
      if (turn.expect.limit !== undefined) assert.equal(result.status === 'limit-exceeded' ? result.limit : undefined, turn.expect.limit, `${where} limit`);
      if (turn.expect.error_class !== undefined) assert.equal(result.status === 'failed' ? result.error : undefined, turn.expect.error_class, `${where} error class`);
      if (turn.expect.model !== undefined) assert.equal(result.status === 'ok' ? result.model : undefined, turn.expect.model, `${where} model`);
      if (turn.expect.switches !== undefined) {
        assert.deepEqual(result.status === 'ok' || result.status === 'failed' ? (result.switches ?? []) : [], turn.expect.switches, `${where} switches`);
      }
      if (turn.expect.parts) assert.deepEqual(result.status === 'ok' ? fileParts(result.parts).map((p) => p.media_type) : undefined, turn.expect.parts, `${where} parts`);
      assert.equal(model.pending, 0, `${where}: the harness did not consume the whole script`);
    }
  } finally {
    await session.close();
  }

  await checkSourceExpectations(expected, sources, current, session.id, [...model.history, ...model.systemPrompts]);
  if (expected.tool_runs) assert.deepEqual(runs, expected.tool_runs, 'tool runs');
  if (expected.records) assert.deepEqual(records, expected.records, 'hook records');
  if (expected.approvals !== undefined) assert.equal(approvals, expected.approvals, 'approvals');
  if (expected.model_calls !== undefined) assert.equal(model.calls, expected.model_calls, 'model calls');
  if (expected.hook_failures) assert.deepEqual(hookFailures, expected.hook_failures, 'hook failures');
  if (expected.session) {
    const plan = plans[0];
    assert.ok(plan, 'the harness was never given a session');
    const { tools, mcp, skills, tool_descriptions: descriptions } = expected.session;
    if (tools) assert.deepEqual(plan.tools.map((t) => t.name), tools, 'session tools');
    if (mcp) assert.deepEqual(plan.mcp.map((m) => m.name), mcp, 'session MCP servers');
    if (skills) assert.deepEqual(plan.skills.map((k) => k.name), skills, 'session skills');
    for (const [name, text] of Object.entries(descriptions ?? {})) assert.equal(plan.tools.find((t) => t.name === name)?.description, text, `tool "${name}" description`);
  }
  const context = (model.contexts.at(-1) ?? []).join('\n');
  for (const text of expected.model_context_contains ?? []) assert.ok(context.includes(text), `the last model call should have been sent "${text}"; it was sent:\n${context}`);
  for (const text of expected.model_context_lacks ?? []) assert.ok(!context.includes(text), `the last model call should not have been sent "${text}"; it was sent:\n${context}`);
  const seen = model.seen.join('\n');
  for (const text of expected.model_saw ?? []) assert.ok(seen.includes(text), `the model should have seen "${text}"; it saw:\n${seen}`);
  for (const text of expected.model_did_not_see ?? []) assert.ok(!seen.includes(text), `the model should not have seen "${text}"; it saw:\n${seen}`);
  for (const type of expected.model_saw_media ?? []) assert.ok(model.media.includes(type), `the model should have been shown ${type}; it was shown ${model.media.join(', ') || 'no media'}`);
  for (const type of expected.model_did_not_see_media ?? []) assert.ok(!model.media.includes(type), `the model should not have been shown ${type}`);
  const prompts = model.systemPrompts.join('\n---\n');
  for (const text of expected.system_prompt_contains ?? []) assert.ok(prompts.includes(text), `a system prompt should contain "${text}"; got:\n${prompts}`);
  // A skill is visible when the harness reported it to the fake, or listed it in a system prompt.
  for (const name of expected.skills_visible ?? []) {
    assert.ok(model.skills.has(name) || prompts.includes(name), `skill "${name}" should be visible; saw ${[...model.skills].join(', ') || 'none'} and prompts:\n${prompts}`);
  }
}

/** Whether the agent, or any sub-agent it calls as a tool, uses a part the adapter cannot carry. */
function unsupportedAnywhere(agent: ResolvedAgent, adapter: HarnessAdapter): boolean {
  return unsupportedIssues(agent, adapter.capabilities).length > 0 || agent.tools.some((t) => t.kind === 'agent' && unsupportedAnywhere(t.agent, adapter));
}

/** The adapter with some capability parts marked unsupported, so the core's own refusal is exercised. */
function withoutParts(adapter: HarnessAdapter, parts: readonly string[]): HarnessAdapter {
  if (parts.length === 0) return adapter;
  const capabilities = { ...adapter.capabilities };
  for (const part of parts) (capabilities as Record<string, { support: string; note: string }>)[part] = { support: 'unsupported', note: `the scenario removes ${part}` };
  return { id: adapter.id, capabilities, crew: adapter.crew, prepare: (agent) => adapter.prepare(agent), createSession: (plan) => adapter.createSession(plan) };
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
  const dir = mkdtempSync(join(tmpdir(), 'crewcompose-live-'));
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
