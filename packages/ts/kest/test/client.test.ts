import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { HandlerRegistry, Policy, type HandlerEntry } from '@crewcompose/adapter';
import { parseHandlerCatalog, parseYaml } from 'crewcompose';
import { KEST_WITH_SCHEMA, KestClient, KestSidecarError, registerKest } from '../src/index.ts';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '../../../..');

/** A stand-in sidecar that records each request and answers from `reply`. */
async function fakeSidecar(reply: (path: string, body: any) => [number, unknown]) {
  const requests: { path: string; body: any }[] = [];
  const server: Server = createServer(async (req: IncomingMessage, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : undefined;
    requests.push({ path: req.url ?? '', body });
    const [status, answer] = reply(req.url ?? '', body);
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, requests, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

function entry(config: Record<string, unknown> = {}, match?: HandlerEntry['match']): HandlerEntry {
  return { handler: 'kest', with: config, source: '/test', ...(match ? { match } : {}) };
}

function policy(registry: HandlerRegistry, guards: Record<string, HandlerEntry[]>, hooks: Record<string, HandlerEntry[]> = {}) {
  return new Policy({ guards, hooks }, { id: 'run-1:ops', agent: 'ops', params: {} }, { handlers: registry });
}

describe('the kest handlers', () => {
  let sidecar: Awaited<ReturnType<typeof fakeSidecar>>;
  before(async () => {
    sidecar = await fakeSidecar((path, body) => {
      if (path === '/v1/guard') {
        const command = body.event.data?.args?.command ?? '';
        return command.startsWith('rm') ? [200, { verdict: 'deny', reason: 'Kest policy file:./p.rego (rego): no rm' }] : [200, { verdict: 'allow' }];
      }
      if (path === '/v1/hook') return [200, { entry: 'a.b.c', chain_tip: 'f00' }];
      if (path === '/v1/gate') return [200, { verdict: 'ask', reason: 'allowed by Kest policy' }];
      return [404, { error: 'no route' }];
    });
  });
  after(() => sidecar.close());

  it('registers a guard, a hook and a gate decider under one name, with the catalogue schema', () => {
    const registry = new HandlerRegistry();
    registerKest(registry, { url: sidecar.url });
    const info = registry.catalog().kest!;
    assert.deepEqual(info.kinds, ['hook', 'guard', 'gate']);
    const { catalog } = parseHandlerCatalog(parseYaml(readFileSync(join(ROOT, 'examples/handlers.yaml'), 'utf8')).value);
    assert.deepEqual(info.schema, catalog!.kest!.schema, 'examples/handlers.yaml carries the same with: schema');
    assert.deepEqual(KEST_WITH_SCHEMA, catalog!.kest!.schema);
  });

  it('asks the sidecar for each guard verdict and sends the event as the adapter sees it', async () => {
    const registry = new HandlerRegistry();
    registerKest(registry, { url: sidecar.url });
    const guarded = policy(registry, { before_tool_call: [entry({ policy: 'file:./p.rego' }, { tool: ['shell'] })] });
    assert.equal((await guarded.evaluate('before_tool_call', { args: { command: 'ls' } }, { tool: 'shell' })).verdict, 'allow');
    const denied = await guarded.evaluate('before_tool_call', { args: { command: 'rm -rf /' } }, { tool: 'shell' });
    assert.deepEqual([denied.verdict, denied.reason], ['deny', 'Kest policy file:./p.rego (rego): no rm']);
    const sent = sidecar.requests.at(-1)!;
    assert.equal(sent.path, '/v1/guard');
    assert.deepEqual(sent.body, {
      event: { name: 'before_tool_call', data: { args: { command: 'rm -rf /' } }, session: { id: 'run-1:ops', agent: 'ops', params: {} }, tool: 'shell' },
      config: { policy: 'file:./p.rego' },
    });
  });

  it('records each hook with the final verdict', async () => {
    const registry = new HandlerRegistry();
    registerKest(registry, { url: sidecar.url });
    const observed = policy(registry, {}, { after_command: [entry({ origin: 'internet' })] });
    await observed.evaluate('after_command', { key: 'T-1' }, { command: 'curl x', workflow: 'ship' });
    assert.deepEqual(observed.hookFailures, []);
    const sent = sidecar.requests.at(-1)!;
    assert.equal(sent.path, '/v1/hook');
    assert.equal(sent.body.event.verdict, 'allow');
    assert.equal(sent.body.event.command, 'curl x');
    assert.deepEqual(sent.body.config, { origin: 'internet' });
  });

  it('decides gates through the sidecar', async () => {
    const registry = new HandlerRegistry();
    registerKest(registry, { url: sidecar.url });
    const request = { id: 'ship/T-1/merge/1', workflow: 'ship', key: 'T-1', gate: 'merge', question: 'merge?', context: { policy: 'file:./g.rego' }, passed: [] };
    assert.deepEqual(await registry.getGate('kest')!(request, {}), { verdict: 'ask', reason: 'allowed by Kest policy' });
    assert.deepEqual(sidecar.requests.at(-1)!.body, { request, config: {} });
  });

  it('denies, saying how to start the sidecar, when it is not running', async () => {
    const registry = new HandlerRegistry();
    registerKest(registry, { url: 'http://127.0.0.1:9', timeoutMs: 2000 });
    const decision = await policy(registry, { before_tool_call: [entry({ policy: 'file:./p.rego' })] }).evaluate('before_tool_call', {}, { tool: 'shell' });
    assert.equal(decision.verdict, 'deny');
    assert.match(decision.reason!, /guard "kest" failed/);
    assert.match(decision.reason!, /Kest sidecar at http:\/\/127\.0\.0\.1:9 is not reachable/);
    assert.match(decision.reason!, /crewcompose-kest serve/);
    assert.match(decision.reason!, /PolyForm Shield 1\.0\.0/);
  });

  it('passes the sidecar\'s errors on', async () => {
    const failing = await fakeSidecar(() => [400, { error: 'policy "file:./x.rego" cannot be read: No such file or directory' }]);
    try {
      await assert.rejects(new KestClient({ url: failing.url }).guard({ name: 'before_turn', data: {}, session: { id: 's', agent: 'a', params: {} } }, {}), (error: unknown) => {
        assert.ok(error instanceof KestSidecarError);
        assert.equal(error.status, 400);
        assert.equal(error.message, 'Kest sidecar: policy "file:./x.rego" cannot be read: No such file or directory');
        return true;
      });
    } finally {
      await failing.close();
    }
  });
});
