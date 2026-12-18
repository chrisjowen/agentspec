import assert from 'node:assert/strict';
import { existsSync, mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { SessionPlan } from '../src/adapter.ts';
import { createAgent } from '../src/runtime.ts';
import type { WorkspaceSpec } from '../src/types.ts';
import { argumentsOf, WorkspaceGuard } from '../src/workspace.ts';
import { ScriptedModel } from '../src/conformance/scripted.ts';
import { referenceAdapter, referenceCapabilities } from './reference-adapter.ts';
import { tempDir } from './helpers.ts';
import { crewOf, ITEMS, SUPERVISOR, TOOL } from './workflow-helpers.ts';

const bounds = (extra: Partial<WorkspaceSpec> = {}): WorkspaceSpec => ({ read: ['**'], write: [], deny: [], allow: [], enforce: 'required', ...extra });
const writes = { paths: { path: 'write' as const } };

describe('workspace guard', () => {
  it('denies a path that leaves the root through a symbolic link', () => {
    const outside = tempDir({ 'target.txt': 'x' });
    const root = tempDir({});
    mkdirSync(join(root, 'src'));
    symlinkSync(outside, join(root, 'src', 'link'));
    const guard = new WorkspaceGuard(root, [bounds({ write: ['**'] })]);
    const targets = guard.targets({ path: 'src/link/target.txt' }, writes);
    assert.match(guard.check('touch', targets, writes)?.reason ?? '', /outside the workspace/);
    assert.equal(guard.check('touch', guard.targets({ path: 'src/a.ts' }, writes), writes), undefined);
  });

  it('intersects boundaries: a parent or crew grant can only narrow', () => {
    const guard = new WorkspaceGuard(tempDir({}), [bounds({ write: ['**'], allow: ['*.example.com'] }), bounds({ write: ['docs/**'], allow: ['api.example.com'] })]);
    assert.equal(guard.check('touch', guard.targets({ path: 'docs/a.md' }, writes), writes), undefined);
    assert.match(guard.check('touch', guard.targets({ path: 'src/a.ts' }, writes), writes)?.reason ?? '', /write of src\/a.ts/);
    assert.equal(guard.allowsUrl('https://api.example.com/x'), true);
    assert.equal(guard.allowsUrl('https://eu.example.com/x'), false);
  });

  it('resolves paths against the workspace cwd', () => {
    const guard = new WorkspaceGuard(tempDir({}), [bounds({ cwd: 'pkg', write: ['pkg/src/**'] })]);
    assert.equal(guard.check('touch', guard.targets({ path: 'src/a.ts' }, writes), writes), undefined);
    assert.deepEqual(guard.targets({ path: 'src/a.ts' }, writes).paths, [{ path: 'pkg/src/a.ts', access: 'write' }]);
  });

  it('denies a tool it cannot check only while the workspace is required', () => {
    const shell = { unbounded: true };
    assert.ok(new WorkspaceGuard(tempDir({}), [bounds()]).check('Bash', { paths: [], urls: [] }, shell));
    assert.equal(new WorkspaceGuard(tempDir({}), [bounds({ enforce: 'best_effort' })]).check('Bash', { paths: [], urls: [] }, shell), undefined);
  });

  it("takes an explicit override cwd over the agent's own, even when the override's is deeper", () => {
    const guard = new WorkspaceGuard(tempDir({}), [bounds({ cwd: 'app', write: ['**'] }), bounds({ cwd: 'app/sandbox', write: ['**'] })], 'app/sandbox');
    assert.deepEqual(guard.targets({ path: 'secrets.json' }, writes).paths, [{ path: 'app/sandbox/secrets.json', access: 'write' }]);
  });

  it("takes an explicit override cwd over the agent's own, even when the override's is shallower", () => {
    const guard = new WorkspaceGuard(tempDir({}), [bounds({ cwd: 'src/app', write: ['**'] }), bounds({ cwd: 'shared', write: ['**'] })], 'shared');
    assert.deepEqual(guard.targets({ path: 'secrets.json' }, writes).paths, [{ path: 'shared/secrets.json', access: 'write' }]);
  });

  it("keeps the agent's own cwd when no override cwd is given", () => {
    const guard = new WorkspaceGuard(tempDir({}), [bounds({ cwd: 'app', write: ['**'] }), bounds({ write: ['**'] })]);
    assert.deepEqual(guard.targets({ path: 'secrets.json' }, writes).paths, [{ path: 'app/secrets.json', access: 'write' }]);
  });

  it('falls back to the root when the agent declares no cwd and no override cwd is given', () => {
    const guard = new WorkspaceGuard(tempDir({}), [bounds({ write: ['**'] })]);
    assert.deepEqual(guard.targets({ path: 'secrets.json' }, writes).paths, [{ path: 'secrets.json', access: 'write' }]);
  });

  it('reads path and URL arguments from a function tool schema', () => {
    const args = argumentsOf({
      type: 'object',
      properties: {
        from: { type: 'string', format: 'path' },
        to: { type: 'string', format: 'path', 'x-access': 'write' },
        many: { type: 'array', items: { type: 'string', format: 'path' } },
        url: { type: 'string', format: 'uri' },
        text: { type: 'string' },
      },
    });
    assert.deepEqual(args, { paths: { from: 'read', to: 'write', many: 'read' }, urls: ['url'] });
  });
});

describe('workspace enforcement at load', () => {
  const config = (enforce: string) => {
    const dir = tempDir({ 'config.yaml': `spec: agent/v1\nname: a\nprompt: a\nworkspace: { write: ["out/**"], enforce: ${enforce} }\n` });
    return join(dir, 'config.yaml');
  };
  const noEgress = () => ({
    ...referenceAdapter(new ScriptedModel()),
    capabilities: { ...referenceCapabilities, 'workspace.network': { support: 'unsupported' as const, note: 'This harness has no egress control.' } },
  });

  it('refuses a required workspace a harness cannot enforce, naming the part', async () => {
    await assert.rejects(createAgent(config('required'), { adapter: noEgress() }), (error: Error) => {
      assert.equal(error.name, 'UnsupportedFeatureError');
      assert.match(error.message, /workspace\.network at \/workspace: This harness has no egress control/);
      return true;
    });
  });

  it('runs a best_effort workspace and reports what it does not enforce', async () => {
    const agent = await createAgent(config('best_effort'), { adapter: noEgress() });
    assert.deepEqual(agent.notices.map((n) => `${n.part} ${n.message}`), ['workspace.network not enforced: This harness has no egress control.']);
  });

  it("hands the harness the workspace's absolute cwd", async () => {
    let seen: SessionPlan | undefined;
    const root = tempDir({});
    const adapter = { ...referenceAdapter(new ScriptedModel()), createSession: async (plan: SessionPlan) => ((seen = plan), { send: async () => ({ text: '' }), close: async () => {} }) };
    const dir = tempDir({ 'config.yaml': 'spec: agent/v1\nname: a\nprompt: a\nworkspace: { cwd: app }\n' });
    const agent = await createAgent(join(dir, 'config.yaml'), { adapter, workspaceRoot: root });
    await (await agent.startSession()).close();
    assert.deepEqual(seen?.workspace, { root, cwd: join(root, 'app') });
  });

  it('a sub-agent keeps its own declared cwd, never the parent agent tool-calling it', async () => {
    const seen = new Map<string, SessionPlan>();
    const adapter = {
      ...referenceAdapter(new ScriptedModel()),
      createSession: async (plan: SessionPlan) => (seen.set(plan.agent.name, plan), { send: async () => ({ text: 'done' }), close: async () => {} }),
    };
    const dir = tempDir({
      'helper.yaml': 'spec: agent/v1\nname: helper\nprompt: h\nworkspace: { cwd: subcwd, write: ["**"] }\n',
      'config.yaml': 'spec: agent/v1\nname: parent\nprompt: p\nworkspace: { cwd: parentcwd, write: ["**"] }\ntools: { helper: { type: agent, description: Ask helper., ref: "file:./helper.yaml" } }\n',
    });
    const agent = await createAgent(join(dir, 'config.yaml'), { adapter, workspaceRoot: dir });
    const helperTool = agent.plan().tools.find((t) => t.name === 'helper')!;
    await helperTool.invoke({ prompt: 'hi' });
    assert.equal(seen.get('helper')?.workspace?.cwd, join(dir, 'subcwd'));
  });

  it('a sub-agent that declares no workspace of its own keeps the cwd its parent passes down', async () => {
    const seen = new Map<string, SessionPlan>();
    const adapter = {
      ...referenceAdapter(new ScriptedModel()),
      createSession: async (plan: SessionPlan) => (seen.set(plan.agent.name, plan), { send: async () => ({ text: 'done' }), close: async () => {} }),
    };
    const dir = tempDir({
      'helper.yaml': 'spec: agent/v1\nname: helper\nprompt: h\n',
      'config.yaml': 'spec: agent/v1\nname: parent\nprompt: p\nworkspace: { cwd: parentcwd, write: ["**"] }\ntools: { helper: { type: agent, description: Ask helper., ref: "file:./helper.yaml" } }\n',
    });
    const agent = await createAgent(join(dir, 'config.yaml'), { adapter, workspaceRoot: dir });
    const helperTool = agent.plan().tools.find((t) => t.name === 'helper')!;
    await helperTool.invoke({ prompt: 'hi' });
    assert.equal(seen.get('helper')?.workspace?.cwd, join(dir, 'parentcwd'));
  });

  it("a sub-agent that declares no workspace of its own inherits the parent's effective (crew-narrowed) cwd, not its own declared cwd", async () => {
    const seen = new Map<string, SessionPlan>();
    const adapter = {
      ...referenceAdapter(new ScriptedModel()),
      createSession: async (plan: SessionPlan) => (seen.set(plan.agent.name, plan), { send: async () => ({ text: 'done' }), close: async () => {} }),
    };
    const dir = tempDir({
      'helper.yaml': 'spec: agent/v1\nname: helper\nprompt: h\n',
      'config.yaml': 'spec: agent/v1\nname: parent\nprompt: p\nworkspace: { cwd: A, write: ["**"] }\ntools: { helper: { type: agent, description: Ask helper., ref: "file:./helper.yaml" } }\n',
    });
    const agent = await createAgent(join(dir, 'config.yaml'), { adapter, workspaceRoot: dir });
    const plan = agent.plan({ workspace: { boundaries: [bounds({ cwd: 'B', write: ['**'] })], cwd: 'B' } });
    assert.equal(plan.workspace?.cwd, join(dir, 'B'));
    const helperTool = plan.tools.find((t) => t.name === 'helper')!;
    await helperTool.invoke({ prompt: 'hi' });
    assert.equal(seen.get('helper')?.workspace?.cwd, join(dir, 'B'));
  });
});

describe('secrets', () => {
  it('refuses a tool binding whose secret a declared file leaves out', async () => {
    const dir = tempDir({ 'config.yaml': 'spec: agent/v1\nname: a\nprompt: a\ntools: { refund: { type: function, description: Refund. } }\nsecrets: {}\n' });
    await assert.rejects(
      createAgent(join(dir, 'config.yaml'), { adapter: referenceAdapter(new ScriptedModel()), tools: { refund: () => 'ok' }, toolSecrets: { refund: ['STRIPE_KEY'] } }),
      /tool "refund" needs secret STRIPE_KEY, which a does not declare/,
    );
  });

  it("refuses a registry-published secret need for a tool used_by does not name", async () => {
    const dir = tempDir({
      'config.yaml':
        'spec: agent/v1\nname: a\nprompt: a\ntools: { refund_order: { type: function, description: Refund. }, charge: { type: function, description: Charge. } }\nsecrets: { STRIPE_API_KEY: { description: x, used_by: [tools.refund_order] } }\n',
    });
    await assert.rejects(
      createAgent(join(dir, 'config.yaml'), {
        adapter: referenceAdapter(new ScriptedModel()),
        tools: { refund_order: () => 'ok', charge: () => 'ok' },
        toolSecrets: { refund_order: ['STRIPE_API_KEY'], charge: ['STRIPE_API_KEY'] },
      }),
      /tool "charge" needs secret STRIPE_API_KEY, but a's secrets\.STRIPE_API_KEY\.used_by does not name tools\.charge; add it to used_by/,
    );
  });

  it('exposes a registry-published secret to the tool used_by names', async () => {
    const dir = tempDir({
      'config.yaml': 'spec: agent/v1\nname: a\nprompt: a\ntools: { refund_order: { type: function, description: Refund. } }\nsecrets: { STRIPE_API_KEY: { description: x, used_by: [tools.refund_order] } }\n',
    });
    let seen: string | undefined;
    const agent = await createAgent(join(dir, 'config.yaml'), {
      adapter: referenceAdapter(new ScriptedModel()),
      tools: {
        refund_order: (_args, ctx) => {
          seen = ctx.secrets?.STRIPE_API_KEY;
          return 'ok';
        },
      },
      toolSecrets: { refund_order: ['STRIPE_API_KEY'] },
      secrets: (name) => (name === 'STRIPE_API_KEY' ? 'sk_test' : undefined),
    });
    const tool = agent.plan().tools.find((t) => t.name === 'refund_order')!;
    await tool.invoke({});
    assert.equal(seen, 'sk_test');
  });

  it('exposes a registry-published secret to a tool when its used_by is absent, even though the secret is declared and used elsewhere', async () => {
    const dir = tempDir({
      'config.yaml':
        'spec: agent/v1\nname: a\nprompt: a\ntools: { charge: { type: function, description: Charge. } }\nmcp: { s: { command: x, env: { K: "${secret:SLACK_TOKEN}" } } }\nsecrets: { SLACK_TOKEN: { description: Used by the MCP server. } }\n',
    });
    let seen: string | undefined;
    const agent = await createAgent(join(dir, 'config.yaml'), {
      adapter: { ...referenceAdapter(new ScriptedModel()), prepare() {} },
      tools: {
        charge: (_args, ctx) => {
          seen = ctx.secrets?.SLACK_TOKEN;
          return 'ok';
        },
      },
      toolSecrets: { charge: ['SLACK_TOKEN'] },
      secrets: (name) => (name === 'SLACK_TOKEN' ? 'tok' : undefined),
    });
    const tool = agent.plan().tools.find((t) => t.name === 'charge')!;
    await tool.invoke({});
    assert.equal(seen, 'tok');
  });

  it('keeps today\'s behaviour for an undeclared file: a registry need alone exposes the secret', async () => {
    const dir = tempDir({ 'config.yaml': 'spec: agent/v1\nname: a\nprompt: a\ntools: { refund_order: { type: function, description: Refund. } }\n' });
    let seen: string | undefined;
    const agent = await createAgent(join(dir, 'config.yaml'), {
      adapter: referenceAdapter(new ScriptedModel()),
      tools: {
        refund_order: (_args, ctx) => {
          seen = ctx.secrets?.STRIPE_API_KEY;
          return 'ok';
        },
      },
      toolSecrets: { refund_order: ['STRIPE_API_KEY'] },
      secrets: (name) => (name === 'STRIPE_API_KEY' ? 'sk_test' : undefined),
    });
    const tool = agent.plan().tools.find((t) => t.name === 'refund_order')!;
    await tool.invoke({});
    assert.equal(seen, 'sk_test');
  });

  it('lists missing environment values with missing secrets', async () => {
    const dir = tempDir({
      'config.yaml': 'spec: agent/v1\nname: a\nprompt: a\nmcp: { s: { command: x, env: { R: "${env:REGION}", K: "${secret:KEY}" } } }\nenvironment: { REGION: { description: r } }\n',
    });
    const adapter = { ...referenceAdapter(new ScriptedModel()), prepare() {} };
    await assert.rejects(createAgent(join(dir, 'config.yaml'), { adapter, secrets: () => undefined, environment: () => undefined }), /a: cannot start: missing secrets KEY \(mcp\.s\); missing environment REGION \(mcp\.s\)/);
  });

  it('refuses a crew/v2 workflow instance before its first stage when a command it can reach lacks a secret', async () => {
    const marker = join(tempDir({}), 'ran');
    const crew = await crewOf(
      `${SUPERVISOR}commands:
${ITEMS}  first: { run: node, args: ["${TOOL}", count, "${marker}"] }
  pr: { run: node, args: ["${TOOL}", echo, hi], env: { GH_TOKEN: "\${secret:GH_TOKEN}" } }
workflows:
  work:
    stages:
      - { id: first, do: command:first }
      - { id: pr, do: command:pr }
secrets:
  GH_TOKEN: { description: Opens the pull request. }
`,
      { secrets: () => undefined },
    );
    const record = await crew.run('work', {});
    assert.equal(record.status, 'failed');
    assert.match(record.error ?? '', /test workflow work: cannot start: missing secrets GH_TOKEN \(commands\.pr\)/);
    assert.equal(existsSync(marker), false, 'the first stage must not run');
  });
});
