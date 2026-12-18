import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { HttpRegistry } from '../src/http-registry.ts';
import { createLock, serializeLock } from '../src/lock.ts';
import { parseReference, type RegistryReference } from '../src/reference.ts';
import { RegistryChain, registryChainFrom } from '../src/registry-chain.ts';
import { DirectoryRegistry, ResolveError } from '../src/resolver.ts';
import { parseYaml } from '../src/yaml.ts';
import { ROOT, tempDir } from './helpers.ts';

// The HTTP registry conformance suite (conformance/registry); tests/test_http_registry.py is its Python twin.
const FIXTURE = join(ROOT, 'conformance/registry');
const TOKEN = 'conformance-registry-token';

interface Server {
  url: string;
  received(): Promise<{ path: string; auth: string | null }[]>;
  stop(): void;
}

async function startServer(env: Record<string, string> = {}): Promise<Server> {
  const child: ChildProcess = spawn(process.execPath, [join(ROOT, 'conformance/fixtures/registry-server.mjs'), join(FIXTURE, 'parts')], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const url = await new Promise<string>((resolve, reject) => {
    child.stdout!.on('data', (chunk: Buffer) => {
      const match = /ready (\S+)/.exec(chunk.toString());
      if (match) resolve(match[1]!);
    });
    child.on('exit', (code) => reject(new Error(`registry server exited with ${code}`)));
  });
  return {
    url,
    received: async () => (await (await fetch(`${url}/_received`)).json()) as { path: string; auth: string | null }[],
    stop: () => child.kill(),
  };
}

function ref(raw: string): RegistryReference {
  const parsed = parseReference(raw);
  assert.ok(parsed.ok && parsed.ref.scheme === 'registry', raw);
  return parsed.ref;
}

async function rejects(promise: Promise<unknown>, code: string, pattern?: RegExp): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof ResolveError, String(error));
    assert.equal(error.code, code, error.message);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
}

describe('HttpRegistry conformance', () => {
  let server: Server;
  let authed: Server;
  before(async () => {
    server = await startServer();
    authed = await startServer({ REGISTRY_TOKEN: TOKEN });
  });
  after(() => {
    server.stop();
    authed.stop();
  });

  const registry = (options = {}) => new HttpRegistry(server.url, { cacheDir: tempDir(), ...options });

  it('resolves a part to its exact version, canonical url and content', async () => {
    const resolved = await registry().resolve(ref('skills://remote/code-review@1.4'));
    assert.equal(resolved.version, '1.4.2');
    assert.equal(resolved.url, 'skills://remote/code-review@1.4.2');
    assert.equal(resolved.content.type, 'tree');
    assert.deepEqual([...(resolved.content.type === 'tree' ? resolved.content.files.keys() : [])].sort(), ['SKILL.md', 'notes/checklist.md']);
    const local = await new DirectoryRegistry(join(FIXTURE, 'parts')).resolve(ref('skills://remote/code-review@1.4'));
    assert.equal(resolved.integrity, local.integrity);
  });

  it('matches version constraints as §9.3 says', async () => {
    const r = registry();
    assert.equal((await r.resolve(ref('skills://remote/code-review'))).version, '1.4.2');
    assert.equal((await r.resolve(ref('skills://remote/code-review@1'))).version, '1.4.2');
    assert.equal((await r.resolve(ref('skills://remote/code-review@1.3'))).version, '1.3.0');
    assert.equal((await r.resolve(ref('skills://remote/code-review@2.0.0-rc.1'))).version, '2.0.0-rc.1');
    await rejects(r.resolve(ref('skills://remote/code-review@2')), 'not-found', /available: /);
    await rejects(r.resolve(ref('skills://remote/missing@1')), 'not-found');
  });

  it('rejects content that does not hash to the index integrity', async () => {
    await rejects(registry().resolve(ref('skills://remote/tampered@1')), 'integrity-mismatch', /registry lists sha256-0{64}/);
  });

  it('serves a cached version without downloading it again', async () => {
    const cacheDir = tempDir();
    const first = await new HttpRegistry(server.url, { cacheDir }).resolve(ref('skills://remote/code-review@1.4'));
    const before = (await server.received()).length;
    const again = await new HttpRegistry(server.url, { cacheDir }).resolve(ref('skills://remote/code-review@1.4'));
    const requests = (await server.received()).slice(before).map((r) => r.path);
    assert.deepEqual(requests, ['/skills/remote/code-review/index.json']);
    assert.equal(again.integrity, first.integrity);

    // An exact version (what a lock file resolves at) needs no request at all.
    const mark = (await server.received()).length;
    const exact = await new HttpRegistry(server.url, { cacheDir }).resolve(ref('skills://remote/code-review@1.4.2'));
    assert.equal((await server.received()).length, mark);
    assert.equal(exact.integrity, first.integrity);
  });

  it('writes a lock file byte-identical to the expected one', async () => {
    const chain = new RegistryChain({
      remote: registry(),
      local: new DirectoryRegistry(join(FIXTURE, 'local')),
    });
    const doc = parseYaml(readFileSync(join(FIXTURE, 'agent.yaml'), 'utf8')).value;
    const { lock, diagnostics } = await createLock(doc, { baseDir: FIXTURE, registry: chain });
    assert.deepEqual(diagnostics, []);
    assert.equal(serializeLock(lock), readFileSync(join(FIXTURE, 'agent.lock'), 'utf8'));
  });

  it('sends the bearer token from a secret, and only from a secret', async () => {
    const cacheDir = tempDir();
    const secrets = (name: string) => (name === 'REMOTE_REGISTRY_TOKEN' ? TOKEN : undefined);
    const withToken = new HttpRegistry(authed.url, { cacheDir, token: { secret: 'REMOTE_REGISTRY_TOKEN' }, secrets });
    assert.equal((await withToken.resolve(ref('prompts://remote/greeting@1'))).version, '1.0.0');
    const auths = (await authed.received()).map((r) => r.auth);
    assert.ok(auths.length > 0 && auths.every((a) => a === `Bearer ${TOKEN}`));

    await rejects(new HttpRegistry(authed.url, { cacheDir: tempDir() }).resolve(ref('prompts://remote/greeting@1')), 'registry-error', /401/);
    await assert.rejects(
      new HttpRegistry(authed.url, { cacheDir: tempDir(), token: { secret: 'UNSET_TOKEN' }, secrets }).resolve(ref('prompts://remote/greeting@1')),
      (error: unknown) => error instanceof ResolveError && /UNSET_TOKEN is not set/.test(error.message) && !error.message.includes(TOKEN),
    );
    assert.throws(() => new HttpRegistry(authed.url.replace('http://', `http://user:${TOKEN}@`)), /must not carry credentials/);
    assert.throws(() => registryChainFrom({ registries: { remote: { url: authed.url, token: TOKEN } } }), /never written literally/);
  });

  it('rejects a registry the chain does not know', async () => {
    const chain = registryChainFrom({ default: 'remote', registries: { remote: { url: server.url } } }, { cacheDir: tempDir() });
    await rejects(chain.resolve(ref('skills://elsewhere/code-review@1')), 'unknown-registry', /"elsewhere".*configured: remote/);
    const bare = parseReference('code-review@1.3', { kind: 'skills', allowBare: true });
    assert.ok(bare.ok && bare.ref.scheme === 'registry');
    assert.equal((await chain.resolve(bare.ref)).url, 'skills://remote/code-review@1.3.0');
    await rejects(new RegistryChain({}).resolve(bare.ref), 'no-default-registry');
  });
});
