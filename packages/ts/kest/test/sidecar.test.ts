/**
 * End to end: the real Python sidecar (`crewcompose-kest serve`, from the uv workspace) running Kest's
 * Rego and Cedar engines behind the TypeScript adapter's crews and workflows.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createWorkflowCrew, HandlerRegistry, loadCrew, Policy, type HarnessAdapter, type LocalMemberSpec } from '@crewcompose/adapter';
import { DirectoryRegistry } from 'crewcompose';
import { KestClient, registerKest } from '../src/index.ts';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '../../../..');
const EXAMPLE = join(ROOT, 'examples/kest-crew');
const registry = new DirectoryRegistry(join(ROOT, 'registry'), { defaultRegistry: 'crewcompose' });
const uv = spawnSync('uv', ['--version']).status === 0;

/** Start `crewcompose-kest serve` on a free port and wait until it listens. */
async function startSidecar(args: string[]): Promise<{ client: KestClient; process: ChildProcess }> {
  const child = spawn('uv', ['run', '--frozen', '--all-packages', 'crewcompose-kest', 'serve', '--port', '0', ...args], {
    cwd: ROOT,
    env: { ...process.env, KEST_SIGNING_KEY: '11'.repeat(32) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the sidecar did not start: ${output}`)), 60_000);
    const read = (chunk: Buffer) => {
      output += chunk.toString();
      const found = /listening on (http:\/\/\S+)/.exec(output);
      if (found) {
        clearTimeout(timer);
        resolve(found[1]!);
      }
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.on('exit', (code) => reject(new Error(`the sidecar exited (${code}): ${output}`)));
  });
  return { client: new KestClient({ url }), process: child };
}

/** A harness for crews whose agents never run. */
const noModel: HarnessAdapter = {
  id: 'none',
  capabilities: {} as HarnessAdapter['capabilities'],
  crew: { native_subagents: false, parallel_sessions: true, structured_output: false, streaming: false, cost_reporting: false },
  prepare() {},
  async createSession() {
    throw new Error('no agent runs in this test');
  },
};

describe('the kest handlers against the real sidecar', { skip: uv ? false : 'uv is not installed' }, () => {
  const running: ChildProcess[] = [];
  after(() => {
    for (const child of running) child.kill();
  });

  it('guards the example crew and signs one lineage across its members', async () => {
    const { client, process } = await startSidecar(['--settings', join(EXAMPLE, 'agents/lead.yaml'), '--bind', join(EXAMPLE, 'crew.yaml')]);
    running.push(process);
    assert.equal((await client.health()).principal, 'spiffe://example.org/crews/kest-crew');

    const handlers = new HandlerRegistry();
    registerKest(handlers, client);
    const crew = await loadCrew(join(EXAMPLE, 'crew.yaml'), { registry, handlers: handlers.catalog() });
    const [lead, operator] = crew.members.map((m) => (m as LocalMemberSpec).agent);
    const crewPolicy = new Policy(crew, { id: 'run-1', agent: crew.name, params: {} }, { handlers });
    const leadPolicy = new Policy(lead!, { id: 'run-1:lead', agent: lead!.name, params: {} }, { handlers });
    const operatorPolicy = new Policy(operator!, { id: 'run-1:operator', agent: operator!.name, params: {} }, { handlers });
    const shell = (command: string) => operatorPolicy.evaluate('before_tool_call', { args: { command } }, { tool: 'shell' });

    const risky = await shell('sudo rm -rf /var/log');
    assert.equal(risky.verdict, 'deny');
    assert.match(risky.reason!, /^Kest policy file:\.\.\/policies\/commands\.rego \(rego\): sudo rm -rf \/var\/log is a risky command/);
    assert.equal((await shell('touch /tmp/marker')).verdict, 'allow');

    await leadPolicy.evaluate('after_tool_call', { args: { url: 'https://example.com' }, result: '<html>', isError: false }, { tool: 'fetch_page' });
    assert.equal((await crewPolicy.evaluate('before_message', { content: 'check disk' }, { from: 'lead', to: 'operator' })).verdict, 'allow');
    assert.equal((await shell('df -h')).verdict, 'allow');
    const tainted = await shell('touch /tmp/marker');
    assert.equal(tainted.reason, 'Kest policy file:../policies/commands.rego (rego): the run has read content from the internet, so only read-only commands may run');

    await leadPolicy.evaluate('after_tool_call', { args: { url: 'https://example.org' }, result: '<html>', isError: false }, { tool: 'fetch_page' });
    const stopped = await crewPolicy.evaluate('before_message', { content: 'restart it' }, { from: 'lead', to: 'operator' });
    assert.deepEqual([stopped.verdict, stopped.reason], ['deny', "Kest policy file:./policies/messages.cedar (cedar): message 'operator' is not allowed"]);

    const lineage = await client.lineage('run-1');
    assert.deepEqual([lineage.trust_score, lineage.taints, lineage.entries.length], [1, ['internet'], 2]);
    assert.deepEqual(await client.verify('run-1'), { ok: true, entries: 2 });
    for (const p of [crewPolicy, leadPolicy, operatorPolicy]) assert.deepEqual(p.hookFailures, []);
  });

  it('refuses a risky crew/v2 command, decides a gate and signs each command into the instance lineage', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crewcompose-kest-'));
    writeFileSync(
      join(dir, 'commands.rego'),
      'package crew.commands\nimport rego.v1\ndefault allow := false\nallow if not contains(input.object.id, "rm -rf")\nreason := "rm -rf is not allowed" if contains(input.object.id, "rm -rf")\n',
    );
    writeFileSync(join(dir, 'gate.rego'), 'package crew.gate\nimport rego.v1\ndefault allow := false\nallow if input.trust_score >= 50\n');
    writeFileSync(
      join(dir, 'crew.yaml'),
      `spec: crew/v2
name: guarded
pattern: supervisor@1
supervisor: { intake: { do: command:items, items: tasks }, dispatch: { start: workflow:work, key: "{{item.id}}", input: { task: "{{item}}" } } }
commands:
  items: { run: node, args: ["-e", "process.stdout.write(JSON.stringify({ tasks: [] }))"], output: json }
  hello: { run: node, args: ["-e", "console.log('hello')"] }
  wipe: { run: node, args: ["-e", "0", "rm -rf /"] }
workflows:
  work:
    stages:
      - { id: hello, do: command:hello }
      - { id: approve, do: gate:ship }
      - { id: wipe, do: command:wipe }
    gates:
      ship: { by: ["handler:kest"], with: { policy: file:./gate.rego, on_allow: approve } }
guards:
  before_command: [{ handler: kest, with: { policy: file:./commands.rego } }]
hooks:
  after_command: [{ handler: kest }]
`,
    );
    const { client, process } = await startSidecar(['--bind', join(dir, 'crew.yaml')]);
    running.push(process);
    const handlers = new HandlerRegistry();
    registerKest(handlers, client);
    const crew = await createWorkflowCrew(join(dir, 'crew.yaml'), { adapter: noModel, registry, handlers });
    const record = await crew.run('work', {});
    assert.equal(record.status, 'failed');
    assert.match(record.error!, /refused: Kest policy file:\.\/commands\.rego \(rego\): rm -rf is not allowed/);
    assert.equal(record.gates.ship?.verdict, 'approve');
    assert.equal(record.gates.ship?.by, 'handler:kest');
    const lineage = await client.lineage(`work/${record.key}`);
    assert.equal(lineage.entries.length, 1, 'the command that ran is signed; the refused one is not');
    assert.deepEqual(await client.verify(`work/${record.key}`), { ok: true, entries: 1 });
  });
});
