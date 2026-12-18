import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ScriptedModel } from '@crewcompose/adapter/conformance';
import { DeepAgentsAdapter } from '@crewcompose/adapter-deepagents';
import { ScriptedChatModel } from '@crewcompose/adapter-deepagents/testing';
import { DirectoryRegistry } from 'crewcompose';
import { liveAdapter, type AdapterFactory } from '../src/harness.ts';
import { Ledger } from '../src/ledger.ts';
import { MeteringProxy } from '../src/proxy.ts';
import { Playground, type RunRequest, type StreamEvent } from '../src/session.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const example = (dir: string, files: string[]) => Object.fromEntries(files.map((f) => [f, readFileSync(join(ROOT, 'examples', dir, f), 'utf8')]));
const KEST_CREW = example('kest-crew', ['crew.yaml', 'agents/lead.yaml', 'agents/operator.yaml', 'policies/commands.rego', 'policies/messages.cedar']);
// The sidecar from the uv workspace (`uv sync --all-packages`), when it is there.
const SIDECAR = join(ROOT, '.venv/bin/crewcompose-kest');

/** The example's operator on its own, with its own kest block, so a scripted model can drive its shell. */
const OPERATOR = {
  'operator.yaml': `spec: agent/v1
name: ops-operator
prompt: You run the shell commands you are asked to.
extensions: [kest@1]
tools:
  shell:
    type: function
    description: Run one shell command.
    parameters: { type: object, properties: { command: { type: string } }, required: [command] }
guards:
  before_tool_call:
    - handler: kest
      match: { tool: shell }
      with: { policy: file:./policies/commands.rego }
hooks:
  after_tool_call:
    - handler: kest
kest:
  identity: { principal: "spiffe://playground.test/ops" }
  signing_key: "\${secret:KEST_SIGNING_KEY}"
`,
  'policies/commands.rego': KEST_CREW['policies/commands.rego']!,
};

let proxy: MeteringProxy;
let script: ScriptedModel;
const scripted: AdapterFactory = () => new DeepAgentsAdapter({ model: new ScriptedChatModel(script), onNotice: () => {} });

function playground(options: { kestCommand?: string; adapters?: AdapterFactory; maxKestSessions?: number } = {}): Playground {
  return new Playground({
    proxy,
    ledger: new Ledger({ capUsd: 10 }),
    registry: new DirectoryRegistry(join(ROOT, 'registry'), { defaultRegistry: 'crewcompose' }),
    handlersPath: join(ROOT, 'examples/handlers.yaml'),
    adapters: options.adapters ?? liveAdapter,
    workRoot: mkdtempSync(join(tmpdir(), 'playground-kest-')),
    kestCommand: options.kestCommand,
    ...(options.maxKestSessions !== undefined ? { maxKestSessions: options.maxKestSessions } : {}),
  });
}

/** A fake `crewcompose-kest` that reports ready, then idles, regardless of its arguments. */
function fakeKestCommand(): string {
  const dir = mkdtempSync(join(tmpdir(), 'fake-kest-'));
  const command = join(dir, 'crewcompose-kest');
  writeFileSync(command, '#!/bin/sh\nsleep 0.3\necho "listening on http://127.0.0.1:1"\nsleep 5\n', { mode: 0o755 });
  return command;
}

const request = (files: Record<string, string>, entry: string, harness: RunRequest['harness']): RunRequest => ({ files, entry, harness });

before(async () => {
  proxy = new MeteringProxy({ apiKey: 'unused', ledger: new Ledger({ capUsd: 10 }) });
  await proxy.listen();
});
after(() => proxy.close());

describe('Kest in the playground', () => {
  it('accepts the Kest crew on every harness when Kest is installed', async () => {
    const pg = playground({ kestCommand: '/nowhere/crewcompose-kest' });
    for (const harness of ['claude-agent-sdk', 'pi', 'deepagents'] as const) {
      const result = await pg.check(request(KEST_CREW, 'crew.yaml', harness));
      assert.ok(result.ok, `${harness}: ${JSON.stringify(result.problems)}`);
    }
  });

  it('refuses files that use Kest when the runner has no Kest', async () => {
    const result = await playground().check(request(KEST_CREW, 'crew.yaml', 'pi'));
    assert.equal(result.stage, 'sandbox');
    assert.match(result.problems[0]!.message, /Kest is not installed/);
  });

  it('caps concurrent Kest sidecars even when sessions race to start one', async () => {
    script = new ScriptedModel();
    const pg = playground({ kestCommand: fakeKestCommand(), adapters: scripted, maxKestSessions: 1 });
    after(() => pg.closeAll());
    const results = await Promise.allSettled([
      pg.create(request(KEST_CREW, 'crew.yaml', 'deepagents')),
      pg.create(request(KEST_CREW, 'crew.yaml', 'deepagents')),
    ]);
    const capped = results.filter((r) => r.status === 'rejected' && /too many Kest sessions/.test((r.reason as Error).message));
    assert.equal(capped.length, 1, JSON.stringify(results));
    const started = results.filter((r) => r.status === 'fulfilled' && r.value.session !== undefined);
    assert.equal(started.length, 1, JSON.stringify(results));
  });

  it('keeps policies inside the file set', async () => {
    const files = { ...OPERATOR, 'operator.yaml': OPERATOR['operator.yaml'].replace('file:./policies/commands.rego', 'file:../../../etc/hosts') };
    const result = await playground({ kestCommand: '/nowhere/crewcompose-kest' }).check(request(files, 'operator.yaml', 'pi'));
    assert.equal(result.stage, 'sandbox');
    assert.deepEqual(
      result.problems.map((p) => [p.file, p.message]),
      [['operator.yaml', 'the policy file:../../../etc/hosts is outside the file set']],
    );
  });

  it('guards the shell, signs each call into a lineage and verifies it', { skip: existsSync(SIDECAR) ? false : 'run uv sync --all-packages for the sidecar' }, async () => {
    script = new ScriptedModel();
    script.push([
      { tool_calls: [{ name: 'shell', args: { command: 'df -h' } }] },
      { tool_calls: [{ name: 'shell', args: { command: 'sudo rm -rf /var/log' } }] },
      { text: 'Disk is fine; I did not clear the logs.' },
    ]);
    const pg = playground({ kestCommand: SIDECAR, adapters: scripted });
    const { session, check } = await pg.create(request(OPERATOR, 'operator.yaml', 'deepagents'));
    assert.ok(session, JSON.stringify(check));
    const events: StreamEvent[] = [];
    after(() => pg.closeAll());
    await pg.turn(session, 'check the disk, then clear the logs', (e) => {
      events.push(e);
    });
    const verdicts = events.flatMap((e) => (e.type === 'event' && e.name === 'before_tool_call' ? e.guards.map((g) => g.verdict) : []));
    assert.deepEqual(verdicts, ['allow', 'deny']);
    const denied = events.find((e) => e.type === 'event' && e.name === 'before_tool_call' && e.decision.verdict === 'deny');
    assert.ok(denied?.type === 'event');
    assert.match(denied.guards[0]!.reason ?? '', /sudo rm -rf \/var\/log is a risky command/);
    // The hook signs the call that ran; the denied one never reached after_tool_call.
    const entries = events.filter((e) => e.type === 'kest');
    assert.deepEqual(
      entries.map((e) => e.type === 'kest' && [e.operation, e.signer, e.verdict]),
      [['after_tool_call:tool:shell', 'spiffe://playground.test/ops', 'allow']],
    );
    const lineage = events.find((e) => e.type === 'kest-lineage');
    assert.ok(lineage?.type === 'kest-lineage');
    assert.equal(lineage.entries, 1);
    assert.equal(lineage.verified, true);
    assert.equal(lineage.chainTip, entries[0]!.type === 'kest' ? entries[0]!.chainTip : '');
    assert.equal(events.at(-1)!.type, 'done');
  });

  it('shows a policy that does not load as a problem', { skip: existsSync(SIDECAR) ? false : 'run uv sync --all-packages for the sidecar' }, async () => {
    const files = { ...OPERATOR, 'policies/commands.rego': 'package broken\nallow if {' };
    const pg = playground({ kestCommand: SIDECAR, adapters: scripted });
    after(() => pg.closeAll());
    const { session, check } = await pg.create(request(files, 'operator.yaml', 'deepagents'));
    assert.equal(session, undefined);
    assert.equal(check.stage, 'invalid');
    assert.match(check.problems[0]!.message, /^Kest: policy "file:.\/policies\/commands.rego" \(rego\) does not load/);
  });
});
