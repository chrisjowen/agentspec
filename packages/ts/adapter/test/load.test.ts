import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { AgentLoadError, loadAgent, parseContext, skillFrontMatter } from '../src/index.ts';
import { exampleHandlers, registry, ROOT, tempDir } from './helpers.ts';

describe('loadAgent', () => {
  it('resolves every part of the reviewer example', async () => {
    const agent = await loadAgent(join(ROOT, 'examples/reviewer/config.yaml'), { registry, handlers: exampleHandlers() });
    assert.equal(agent.name, 'reviewer');
    assert.match(agent.prompt, /careful code reviewer/);
    assert.deepEqual(agent.model, { prefer: ['claude-opus', 'gpt-5'], reasoning: 'high', minContext: 200_000 });
    assert.deepEqual(
      agent.tools.map((t) => [t.kind, t.name, t.source]),
      [
        ['function', 'search_docs', '/tools/search_docs'],
        ['agent', 'run_tests', '/tools/run_tests'],
        ['function', 'git_log', 'toolsets://crewcompose/git-readonly@1'],
        ['function', 'git_diff', 'toolsets://crewcompose/git-readonly@1'],
      ],
    );
    const sub = agent.tools.find((t) => t.kind === 'agent');
    assert.equal(sub?.kind === 'agent' ? sub.agent.name : undefined, 'test-runner');
    assert.deepEqual(
      agent.skills.map((s) => s.name),
      ['code-review', 'brainstorming', 'house-style'],
    );
    // Guard sets expand in place, in written order.
    assert.deepEqual(
      agent.guards.before_tool_call?.map((e) => [e.handler, e.source]),
      [
        ['cost-budget', '/guards/before_tool_call/0'],
        ['ask-on', '/guards/before_tool_call/1'],
        ['ask-on', 'guardsets://crewcompose/safe-shell@1'],
        ['deny-on', 'guardsets://crewcompose/safe-shell@1'],
      ],
    );
    assert.deepEqual(agent.guards.before_tool_call?.[2]?.match, { tool: ['shell.*', 'exec.*'] });
    assert.ok(agent.lock, 'the sibling config.lock is used');
  });

  it('resolves registered MCP servers and keeps allow-lists and placeholders', async () => {
    const agent = await loadAgent(join(ROOT, 'examples/mcp-heavy/config.yaml'), { registry, handlers: exampleHandlers() });
    const analytics = agent.mcp.find((s) => s.name === 'analytics');
    assert.deepEqual(analytics, {
      name: 'analytics',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@acme/postgres-mcp@3'],
      env: { DATABASE_URL: '${secret:DATABASE_URL}' },
      ref: 'mcp://crewcompose/postgres@3',
      tools: ['query'],
    });
    assert.equal(agent.model?.minContext, 1_000_000);
  });

  it('reads extension blocks and prompts from the registry', async () => {
    const agent = await loadAgent(join(ROOT, 'examples/persona/config.yaml'), { registry, handlers: exampleHandlers() });
    assert.deepEqual(
      agent.extensions.map((e) => [e.id, Object.keys(e.blocks)]),
      [
        ['persona', ['persona']],
        ['emoji', ['emoji']],
      ],
    );
    assert.ok(agent.prompt.length > 0);
  });

  it('refuses a part that no longer matches the lock', async () => {
    const dir = tempDir({});
    cpSync(join(ROOT, 'examples/reviewer'), dir, { recursive: true });
    writeFileSync(join(dir, 'prompts/reviewer.md'), 'Changed after locking.');
    await assert.rejects(loadAgent(join(dir, 'config.yaml'), { registry, handlers: exampleHandlers() }), (error: unknown) => {
      assert.ok(error instanceof AgentLoadError);
      assert.ok(error.diagnostics.some((d) => d.code === 'integrity-mismatch'));
      return true;
    });
  });

  it('reports invalid files with positions', async () => {
    const dir = tempDir({ 'config.yaml': 'spec: agent/v1\nname: bad\nprompt: hi\ntools:\n  x: { type: function }\n' });
    await assert.rejects(loadAgent(join(dir, 'config.yaml')), (error: unknown) => {
      assert.ok(error instanceof AgentLoadError);
      assert.ok(error.diagnostics.every((d) => d.line !== undefined));
      return true;
    });
  });

  it('rejects sub-agent cycles', async () => {
    const dir = tempDir({
      'config.yaml': 'spec: agent/v1\nname: a\nprompt: a\ntools:\n  b: { type: agent, description: b, ref: "file:./b.yaml" }\n',
      'b.yaml': 'spec: agent/v1\nname: b\nprompt: b\ntools:\n  a: { type: agent, description: a, ref: "file:./config.yaml" }\n',
    });
    await assert.rejects(loadAgent(join(dir, 'config.yaml')), /cycle/);
  });

  it('rejects a tool defined twice through tool sets', async () => {
    const set = 'spec: toolset/v1\ntools:\n  echo: { type: function, description: Echo. }\n';
    const dir = tempDir({
      'config.yaml': 'spec: agent/v1\nname: a\nprompt: a\ntools:\n  echo: { type: function, description: Echo. }\n  more: { use: "file:./set" }\n',
      'set/toolset.yaml': set,
    });
    await assert.rejects(loadAgent(join(dir, 'config.yaml')), /defined twice/);
  });
});

describe('helpers', () => {
  it('parses context sizes', () => {
    assert.equal(parseContext('200k'), 200_000);
    assert.equal(parseContext('1M'), 1_000_000);
    assert.equal(parseContext(4096), 4096);
  });

  it('reads SKILL.md front matter', () => {
    assert.deepEqual(skillFrontMatter('---\nname: x\ndescription: Does x.\n---\nBody'), { name: 'x', description: 'Does x.' });
    assert.deepEqual(skillFrontMatter('No front matter'), {});
  });
});

describe('agent hash', () => {
  it('is the hash of the bytes that were parsed, even when the file changes while references resolve', async () => {
    const text = 'spec: agent/v1\nname: a\nprompt: Old.\ntools:\n  git:\n    use: toolsets://crewcompose/git-readonly@1\n';
    const path = join(tempDir({ 'config.yaml': text }), 'config.yaml');
    let resolved = 0;
    const changing = {
      resolve: async (ref: Parameters<typeof registry.resolve>[0]) => {
        resolved++;
        writeFileSync(path, text.replace('Old.', 'New.'));
        return registry.resolve(ref);
      },
    };
    const agent = await loadAgent(path, { registry: changing });
    assert.ok(resolved > 0, 'the file changed during resolution');
    assert.equal(agent.prompt, 'Old.');
    assert.equal(agent.hash, `sha256-${createHash('sha256').update(text).digest('hex')}`);
  });
});
