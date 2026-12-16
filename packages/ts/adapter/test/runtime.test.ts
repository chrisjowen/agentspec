import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { ResolvedAgent } from '../src/index.ts';
import {
  BindingError,
  capabilityTable,
  createAgent,
  globMatch,
  HandlerRegistry,
  loadAgent,
  matches,
  ParamsError,
  partsUsed,
  selectModel,
  validateParams,
} from '../src/index.ts';
import { ScriptedModel } from '../src/conformance/index.ts';
import { referenceAdapter, referenceCapabilities } from './reference-adapter.ts';
import { exampleHandlers, registry, ROOT, tempDir } from './helpers.ts';

describe('globs', () => {
  it('matches whole names, case-sensitively', () => {
    assert.ok(globMatch('shell.*', 'shell.rm'));
    assert.ok(globMatch('*', ''));
    assert.ok(globMatch('*.create*', 'github.create_issue'));
    assert.ok(globMatch('e?ho', 'echo'));
    assert.ok(!globMatch('e?ho', 'eho'));
    assert.ok(!globMatch('Shell.*', 'shell.rm'));
    assert.ok(!globMatch('shell', 'shell.rm'));
    assert.ok(globMatch('a+b(c)', 'a+b(c)'), 'regex characters are literal');
  });

  it('never matches a key the event does not involve', () => {
    const session = { id: 's', agent: 'a', params: {} };
    assert.ok(!matches({ tool: ['*'] }, { name: 'before_turn', data: {}, session } as never));
    assert.ok(matches({ tool: ['echo'], mcp: ['fs'] }, { tool: 'echo', mcp: 'fs' }));
    assert.ok(!matches({ tool: ['echo'], mcp: ['fs'] }, { tool: 'echo' }));
  });
});

describe('selectModel', () => {
  const catalog = { small: { model: 's', contextWindow: 8_000 }, big: { model: 'b', contextWindow: 200_000 }, unknown: { model: 'u' } };
  it('takes the first family it can serve', () => {
    assert.deepEqual(selectModel({ prefer: ['nope', 'big', 'small'] }, catalog, { harness: 'h', defaultFamily: 'small' }), { family: 'big', model: 'b', substituted: false });
  });
  it('skips families below min_context or with an unknown window', () => {
    assert.equal(selectModel({ prefer: ['small', 'unknown', 'big'], minContext: 100_000 }, catalog, { harness: 'h', defaultFamily: 'small' }).family, 'big');
  });
  it('refuses rather than substituting', () => {
    assert.throws(() => selectModel({ prefer: ['nope'] }, catalog, { harness: 'h', defaultFamily: 'small' }), BindingError);
  });
  it('records a host override as a substitution', () => {
    assert.deepEqual(selectModel({ prefer: ['nope'] }, catalog, { harness: 'h', defaultFamily: 'small', override: 'x' }), { family: 'override', model: 'x', substituted: true });
  });
});

describe('validateParams', () => {
  const agent = { params: { repo: { type: 'string' }, strict: { type: 'boolean', default: false } } } as unknown as ResolvedAgent;
  it('applies defaults', () => {
    assert.deepEqual(validateParams(agent, { repo: 'a/b' }), { repo: 'a/b', strict: false });
  });
  it('requires params without a default and rejects unknown ones', () => {
    assert.throws(() => validateParams(agent, { other: 1 }), (error: unknown) => {
      assert.ok(error instanceof ParamsError);
      assert.deepEqual(error.problems, ['unknown param "other"', 'param "repo" is required']);
      return true;
    });
  });
  it('validates values against their schemas', () => {
    assert.throws(() => validateParams(agent, { repo: 1 }), ParamsError);
  });
});

describe('createAgent', () => {
  it('fails when a secret a server needs is missing', async () => {
    const dir = tempDir({
      'config.yaml': 'spec: agent/v1\nname: a\nprompt: a\nmcp:\n  s:\n    url: https://mcp.example.com\n    headers: { Authorization: "Bearer ${secret:NOPE}" }\n',
    });
    const adapter = { ...referenceAdapter(new ScriptedModel()), prepare() {} };
    await assert.rejects(createAgent(join(dir, 'config.yaml'), { adapter, secrets: () => undefined }), /secret NOPE/);
  });

  it('keeps placeholders in the definition and fills secrets per session', async () => {
    const dir = tempDir({
      'config.yaml': 'spec: agent/v1\nname: a\nprompt: a\nmcp:\n  s:\n    url: https://mcp.example.com\n    headers: { Authorization: "Bearer ${secret:TOKEN}" }\n',
    });
    let filled: unknown;
    const adapter = {
      ...referenceAdapter(new ScriptedModel()),
      prepare() {},
      async createSession(plan: { mcp: unknown }) {
        filled = plan.mcp;
        return { send: async () => ({ text: '' }), close: async () => {} };
      },
    };
    const agent = await createAgent(join(dir, 'config.yaml'), { adapter, secrets: (name) => (name === 'TOKEN' ? 'xyz' : undefined) });
    await (await agent.startSession()).close();
    assert.equal(agent.definition.mcp[0]?.transport === 'http' ? agent.definition.mcp[0].headers.Authorization : undefined, 'Bearer ${secret:TOKEN}');
    assert.deepEqual((filled as { headers: Record<string, string> }[])[0]?.headers, { Authorization: 'Bearer xyz' });
  });

  it('passes the handler catalogue to the loader', async () => {
    const dir = tempDir({ 'config.yaml': 'spec: agent/v1\nname: a\nprompt: a\nhooks:\n  before_turn: [{ handler: nope }]\n' });
    await assert.rejects(createAgent(join(dir, 'config.yaml'), { adapter: referenceAdapter(new ScriptedModel()), handlers: new HandlerRegistry() }), /unknown handler/);
  });
});

describe('capabilities', () => {
  it('lists the parts an agent uses', async () => {
    const agent = await loadAgent(join(ROOT, 'examples/reviewer/config.yaml'), { registry, handlers: exampleHandlers() });
    const parts = new Set(partsUsed(agent).map((p) => p.part));
    for (const part of ['prompt', 'model.prefer', 'model.reasoning', 'model.min_context', 'params', 'tools.function', 'tools.toolset', 'tools.agent', 'skills', 'events.tool', 'events.response']) {
      assert.ok(parts.has(part as never), part);
    }
  });

  it('renders a Markdown table', () => {
    const table = capabilityTable(referenceCapabilities);
    assert.match(table, /^\| Part \| Support \| How \|\n\| --- \| --- \| --- \|\n\| `prompt` \/ `prompt_ref` \| native \|/);
    assert.equal(table.split('\n').length, 23);
  });
});
