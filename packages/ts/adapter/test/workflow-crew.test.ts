import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { SessionPlan } from '../src/adapter.ts';
import { ScriptedModel } from '../src/conformance/scripted.ts';
import { MemorySessionStore } from '../src/sessions/memory.ts';
import type { AgentContext } from '../src/workflow/runtime.ts';
import { referenceAdapter, referenceCapabilities } from './reference-adapter.ts';
import { crewOf, fakeHarness, humans, ITEMS, SUPERVISOR, TOOL } from './workflow-helpers.ts';

describe('crew/v2 supervisor@1 and triggers', () => {
  it("refuses at load time a member override's workspace a harness cannot enforce, even when the member declares none itself", async () => {
    const noFs = {
      ...referenceAdapter(new ScriptedModel()),
      capabilities: { ...referenceCapabilities, 'workspace.fs': { support: 'unsupported' as const, note: 'This harness has no filesystem sandbox.' } },
    };
    await assert.rejects(
      crewOf(`${SUPERVISOR}members: { helper: { agent: file:./worker.yaml, overrides: { workspace: { write: ["out/**"] } } } }\ncommands:\n${ITEMS}workflows:\n  work: { stages: [{ id: noop, do: command:items }] }\n`, {
        adapter: noFs,
      }),
      /workspace\.fs at \/members\/helper\/overrides\/workspace: This harness has no filesystem sandbox\./,
    );
  });

  it("refuses at load time a template's workspace a harness cannot enforce, even when its agent declares none itself", async () => {
    const noFs = {
      ...referenceAdapter(new ScriptedModel()),
      capabilities: { ...referenceCapabilities, 'workspace.fs': { support: 'unsupported' as const, note: 'This harness has no filesystem sandbox.' } },
    };
    await assert.rejects(
      crewOf(`${SUPERVISOR}templates: { worker: { agent: file:./worker.yaml, max: 1, isolation: none, overrides: { workspace: { write: ["out/**"] } } } }\ncommands:\n${ITEMS}workflows:\n  work: { stages: [{ id: noop, do: command:items }] }\n`, {
        adapter: noFs,
      }),
      /workspace\.fs at \/templates\/worker\/workspace: This harness has no filesystem sandbox\./,
    );
  });

  it("binds (never refuses) and reports a notice for a member override's best_effort workspace a harness only emulates, over a local MCP server", async () => {
    const crew = await crewOf(
      `${SUPERVISOR}members: { helper: { agent: file:./worker.yaml, overrides: { workspace: { write: ["out/**"], enforce: best_effort } } } }\ncommands:\n${ITEMS}workflows:\n  work: { stages: [{ id: noop, do: command:items }] }\n`,
      {},
      { 'worker.yaml': 'spec: agent/v1\nname: worker\nprompt: You do the work.\nmcp: { fixture: { command: node, args: ["tool.mjs"] } }\n' },
    );
    assert.deepEqual(
      crew.notices.map((n) => `${n.part} ${n.pointer}: ${n.message}`),
      ["workspace.fs /members/helper/overrides/workspace: not enforced: a local MCP server's own file and network access is outside the emulated workspace guard"],
    );
  });

  it('refuses at load time a command exposed to a required-workspace member whose params are not annotated for a path or a URL', async () => {
    await assert.rejects(
      crewOf(
        `${SUPERVISOR}members: { helper: { agent: file:./worker.yaml, commands: [write] } }\ncommands:\n${ITEMS}  write: { run: node, args: ["${TOOL}", echo, "{{args.path}}"], params: { path: { type: string } } }\nworkflows:\n  work: { stages: [{ id: noop, do: command:items }] }\n`,
        {},
        { 'worker.yaml': 'spec: agent/v1\nname: worker\nprompt: You do the work.\nworkspace: { write: ["out/**"] }\n' },
      ),
      /workspace\.fs at \/members\/helper\/commands\/write\/params\/path: command "write" param "path" is not annotated with format: path or format: uri/,
    );
  });

  it('reports a notice, and does not refuse, for the same unannotated command param when the workspace is only best_effort', async () => {
    const crew = await crewOf(
      `${SUPERVISOR}members: { helper: { agent: file:./worker.yaml, commands: [write] } }\ncommands:\n${ITEMS}  write: { run: node, args: ["${TOOL}", echo, "{{args.path}}"], params: { path: { type: string } } }\nworkflows:\n  work: { stages: [{ id: noop, do: command:items }] }\n`,
      {},
      { 'worker.yaml': 'spec: agent/v1\nname: worker\nprompt: You do the work.\nworkspace: { write: ["out/**"], enforce: best_effort }\n' },
    );
    assert.deepEqual(
      crew.notices.map((n) => `${n.part} ${n.pointer}: ${n.message}`),
      ['workspace.fs /members/helper/commands/write/params/path: not enforced: command "write" param "path" is not annotated with format: path or format: uri, so a required workspace cannot enforce it'],
    );
  });

  it("checks an annotated command tool's path argument through the member's workspace guard at call time", async () => {
    const calls: { allowed: boolean; reason?: string }[] = [];
    const adapter = () => ({
      ...referenceAdapter(new ScriptedModel()),
      async createSession(plan: SessionPlan) {
        const tool = plan.tools.find((t) => t.name === 'write')!;
        return {
          async send() {
            for (const path of ['out/a.txt', '../../etc/passwd']) {
              const before = await plan.gate.before({ harnessName: tool.name, tool: tool.name, args: { path } });
              calls.push(before.allowed ? { allowed: true } : { allowed: false, ...(before.reason !== undefined ? { reason: before.reason } : {}) });
            }
            return { text: 'done' };
          },
          async close() {},
        };
      },
    });
    const crew = await crewOf(
      `${SUPERVISOR}members: { helper: { agent: file:./worker.yaml, commands: [write] } }\ncommands:\n${ITEMS}  write: { run: node, args: ["${TOOL}", echo, "{{args.path}}"], params: { path: { type: string, format: path, "x-access": write } } }\nworkflows:\n  work: { stages: [{ id: step, do: agent:helper, prompt: go }] }\n`,
      { adapter },
      { 'worker.yaml': 'spec: agent/v1\nname: worker\nprompt: You do the work.\nworkspace: { write: ["out/**"] }\n' },
    );
    const record = await crew.run('work', {});
    assert.equal(record.status, 'done', record.error);
    assert.deepEqual(calls.map((c) => c.allowed), [true, false]);
    assert.match(calls[1]?.reason ?? '', /outside the workspace/);
  });

  it('dispatches each new item once, up to max_in_flight', async () => {
    const people = humans();
    const crew = await crewOf(
      `${SUPERVISOR}limits: { max_in_flight: 1 }
commands:
${ITEMS}workflows:
  work:
    stages: [{ id: approve, do: gate:ok }]
    gates: { ok: { by: [human] } }
`,
      { human: people.channel },
    );
    await crew.wake();
    while (people.asked.length < 1) await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual((await crew.store.list()).map((r) => r.key), ['t-1']);
    await crew.wake();
    assert.equal((await crew.store.list()).length, 1, 'max_in_flight held the second item back');
    await crew.start();
    await people.answer('ok', { verdict: 'approve' });
    while (people.asked.length < 2) await new Promise((r) => setTimeout(r, 5));
    assert.equal(people.asked[1]!.key, 't-2');
    await people.answer('ok', { verdict: 'approve' });
    await crew.idle();
    await crew.wake();
    await crew.idle();
    await crew.stop();
    const records = await crew.store.list();
    assert.deepEqual(records.map((r) => [r.key, r.status]), [['t-1', 'done'], ['t-2', 'done']]);
    assert.deepEqual((records[0]!.input as { task: unknown }).task, { id: 't-1', title: 'first task' });
  });

  it('starts a workflow from a message trigger, for matching senders', async () => {
    const crew = await crewOf(`${SUPERVISOR}triggers:
  - { id: inbox, on: message, from: captain, start: workflow:note, input: { text: "{{trigger.text}}" } }
commands:
${ITEMS}  say: { run: node, args: ["${TOOL}", echo, "{{input.text}}"] }
workflows:
  work: { stages: [{ id: noop, do: command:say }] }
  note: { key: "{{input.text}}", stages: [{ id: say, do: command:say, as: said }] }
`);
    await crew.deliver({ from: 'stranger', text: 'ignored' });
    await crew.deliver({ from: 'captain', text: 'hello' });
    await crew.idle();
    const records = await crew.store.list('note');
    assert.deepEqual(records.map((r) => [r.key, r.bindings.said]), [['hello', 'hello']]);
  });
});

describe('crew/v2 templates (dynamic members)', () => {
  it('gives each key its own instance, in its working directory, and lets agents call declared commands', async () => {
    const seen: AgentContext[] = [];
    const reply = async (input: string, plan: SessionPlan) => {
      const tool = plan.tools.find((t) => t.name === 'stamp');
      return `${input} -> ${tool ? await tool.invoke({ id: plan.sessionId.slice(0, 0) + 'x' }) : 'no tool'}`;
    };
    const crew = await crewOf(
      `${SUPERVISOR}templates: { worker: { agent: file:./worker.yaml, max: 1, isolation: worktree, commands: [stamp] } }
commands:
${ITEMS}  stamp: { run: node, args: ["${TOOL}", echo, "stamped {{args.id}}"], params: { id: { type: string } } }
workflows:
  work:
    key: "{{input.id}}"
    stages:
      - { id: one, do: template:worker, prompt: "first {{input.id}}", cwd: "/tmp/{{input.id}}", as: one }
      - { id: two, do: template:worker, prompt: "second", as: two }
`,
      { adapter: fakeHarness(reply, seen) },
    );
    const [a, b] = await Promise.all([crew.run('work', { id: 'a' }), crew.run('work', { id: 'b' })]);
    assert.equal(a.status, 'done', a.error);
    assert.equal(b.status, 'done', b.error);
    assert.equal((a.bindings.one as { text: string }).text, 'first a -> stamped x');
    // One session per key: the second stage reused the first's (created once, at the first stage).
    const sessions = seen.filter((c) => c.key !== '');
    assert.deepEqual(sessions.map((c) => [c.key, c.cwd]).sort(), [['a', '/tmp/a'], ['b', '/tmp/b']]);
    assert.ok(a.costUsd > 0);
  });

  it('never shares a session, or its crew memory identity, between two instances using the same template key', async () => {
    const sessions = new MemorySessionStore();
    const byPlan: string[] = [];
    const crew = await crewOf(
      `${SUPERVISOR}templates: { worker: { agent: file:./worker.yaml } }
session: { durable: false, retention: 30d }
commands:
${ITEMS}workflows:
  work:
    key: "{{input.id}}"
    stages:
      - { id: one, do: template:worker, key: shared, prompt: "first {{input.id}}", as: one }
      - { id: two, do: template:worker, key: shared, prompt: "second {{input.id}}", as: two }
`,
      {
        sessions,
        adapter: fakeHarness((input, plan) => {
          byPlan.push(`${plan.sessionId} ${input}`);
          return 'done';
        }),
      },
    );
    const [a, b] = await Promise.all([crew.run('work', { id: 'a' }), crew.run('work', { id: 'b' })]);
    assert.equal(a.status, 'done', a.error);
    assert.equal(b.status, 'done', b.error);
    const stored = await sessions.list();
    assert.equal(stored.length, 2, 'one session per instance');
    assert.deepEqual(stored.map((s) => s.identity?.crew).sort(), ['test/work/a', 'test/work/b']);
    for (const record of stored) {
      const { turns } = (await sessions.load(record.id))!;
      const id = record.identity!.crew!.slice(-1);
      assert.deepEqual(turns.map((t) => t.input), [`first ${id}`, `second ${id}`], 'each instance talks only to its own session');
      // The crew's session.retention, as the worker's own file sets none.
      assert.equal(record.retention, '30d');
    }
    assert.equal(new Set(byPlan.map((line) => line.split(' ')[0])).size, 2);
  });
});
