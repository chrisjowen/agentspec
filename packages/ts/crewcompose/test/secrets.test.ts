import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { findSecrets } from '../src/secrets.ts';
import { validateAgent } from '../src/validate.ts';
import { agent, at } from './helpers.ts';

// Built by concatenation so that the source holds no credential-shaped literal.
const fake = {
  anthropic: 'sk-' + 'ant-' + 'x'.repeat(30),
  openai: 'sk-' + 'proj-' + 'y'.repeat(30),
  github: 'gh' + 'p_' + 'z'.repeat(36),
  aws: 'AK' + 'IA' + 'ABCDEFGHIJKLMNOP',
  slack: 'xo' + 'xb-' + '1234567890-abcdef',
  key: '-----BEGIN ' + 'RSA PRIVATE KEY-----',
  url: 'postgres://' + 'admin:hunter2' + '@db.example.com/app',
};

const remote = (headers: Record<string, string>) => agent({ mcp: { gh: { url: 'https://mcp.example.com', headers } } });
const local = (env: Record<string, string>) => agent({ mcp: { fs: { command: 'npx', env } } });

describe('literal secrets', () => {
  for (const [name, value] of Object.entries(fake)) {
    it(`finds a literal ${name} anywhere in the document`, () => {
      const findings = findSecrets(agent({ description: `uses ${value} for access` }));
      assert.deepEqual(
        findings.map((f) => [f.code, f.pointer]),
        [['literal-secret', '/description']],
      );
      assert.ok(!findings[0]!.message.includes(value), 'the message must not echo the secret');
    });
  }

  it('finds a literal credential in a sensitive header', async () => {
    const result = await validateAgent(remote({ Authorization: 'Bearer abc123' }));
    assert.deepEqual(at(result, 'literal-secret'), ['/mcp/gh/headers/Authorization']);
  });

  it('finds a literal credential in a sensitive env value', async () => {
    const result = await validateAgent(local({ API_KEY: 'abc123', GITHUB_TOKEN: 'abc', DB_PASSWORD: 'p' }));
    assert.deepEqual(at(result, 'literal-secret').sort(), ['/mcp/fs/env/API_KEY', '/mcp/fs/env/DB_PASSWORD', '/mcp/fs/env/GITHUB_TOKEN']);
  });

  it('accepts placeholders, with or without an auth scheme', async () => {
    const result = await validateAgent(
      agent({
        mcp: {
          gh: { url: 'https://mcp.example.com', headers: { Authorization: 'Bearer ${secret:GITHUB_TOKEN}', 'X-Api-Key': '${secret:KEY_1}' } },
          fs: { command: 'npx', env: { API_KEY: '${secret:FS_KEY}', LOG_LEVEL: 'warn', AUTHOR: 'me' } },
        },
      }),
    );
    assert.deepEqual(result.diagnostics, []);
  });

  it('rejects a malformed secret placeholder anywhere', async () => {
    const result = await validateAgent(agent({ prompt: 'Token is ${secret:lower-case}.' }));
    assert.deepEqual(at(result, 'invalid-secret-placeholder'), ['/prompt']);
  });

  it('rejects environment-style placeholders in headers and env', async () => {
    const result = await validateAgent(local({ TOKEN: '${GITHUB_TOKEN}' }));
    assert.deepEqual(at(result, 'invalid-secret-placeholder'), ['/mcp/fs/env/TOKEN']);
  });

  it('checks extension blocks as well', async () => {
    const findings = findSecrets({ ...agent(), persona: { greeting: `my key is ${fake.github}` } });
    assert.deepEqual(findings.map((f) => f.pointer), ['/persona/greeting']);
  });
});

describe('provider settings (memory and knowledge with:)', () => {
  const ENDPOINT = 'provider settings must not name an endpoint or connection string; the runtime binds the provider';
  const memory = (settings: Record<string, unknown>) => agent({ memory: { a: { provider: 'mem0', scope: 'user', with: settings } } });
  const knowledge = (settings: Record<string, unknown>) => agent({ knowledge: { k: { provider: 'docket', with: settings } } });

  it('finds a literal credential at any depth', async () => {
    const result = await validateAgent(
      memory({ auth: { password: 'hunter2' }, options: [{ api_key: 'plain-key' }], tokens: ['abc'], user: 'svc' }),
    );
    assert.deepEqual(at(result, 'literal-secret').sort(), [
      '/memory/a/with/auth/password',
      '/memory/a/with/options/0/api_key',
      '/memory/a/with/tokens/0',
    ]);
    assert.ok(result.diagnostics.every((d) => !d.message.includes('hunter2')));
  });

  it('rejects an endpoint or host key at any depth', async () => {
    const result = await validateAgent(
      knowledge({ index: { endpoint: 'search.internal' }, store: { connection: { host: 'db', port: 5432 } }, base_url: 'x', dsn: 'y' }),
    );
    assert.deepEqual(at(result, 'schema').sort(), [
      '/knowledge/k/with/base_url',
      '/knowledge/k/with/dsn',
      '/knowledge/k/with/index/endpoint',
      '/knowledge/k/with/store/connection',
    ]);
    assert.ok(result.diagnostics.filter((d) => d.code === 'schema').every((d) => d.message === ENDPOINT));
  });

  it('rejects a connection string or URL under any key', async () => {
    const result = await validateAgent(
      memory({ target: 'postgres://db.example.com/mem', options: { cache: ['redis://cache:6379'], cluster: 'mongodb+srv://c.example.net' } }),
    );
    assert.deepEqual(at(result, 'schema').sort(), [
      '/memory/a/with/options/cache/0',
      '/memory/a/with/options/cluster',
      '/memory/a/with/target',
    ]);
  });

  it('rejects an endpoint even when it is a placeholder', async () => {
    const result = await validateAgent(memory({ url: '${secret:MEM_URL}' }));
    assert.deepEqual(at(result, 'schema'), ['/memory/a/with/url']);
  });

  it('allows nested placeholders where a credential would be', async () => {
    const result = await validateAgent(
      memory({ collection: 'memory-desk', auth: { api_key: '${secret:MEM_KEY}', authorization: 'Bearer ${secret:MEM_TOKEN}' }, tags: ['support'] }),
    );
    assert.deepEqual(result.diagnostics, []);
    assert.deepEqual((await validateAgent(knowledge({ space: 'support-handbook' }))).diagnostics, []);
  });

  it('rejects an environment-style placeholder at any depth', async () => {
    const result = await validateAgent(knowledge({ auth: { token: '${MEM_TOKEN}' } }));
    assert.deepEqual(at(result, 'invalid-secret-placeholder'), ['/knowledge/k/with/auth/token']);
  });

  it('reads a declared environment value, but never as a credential', async () => {
    const space = { ...knowledge({ space: '${env:MEM_SPACE}' }), environment: { MEM_SPACE: { description: 'Docket space.' } } };
    assert.deepEqual((await validateAgent(space)).diagnostics, []);
    const result = await validateAgent({ ...memory({ auth: { token: '${env:MEM_TOKEN}' } }), environment: { MEM_TOKEN: { description: 'Not a credential.' } } });
    assert.deepEqual(at(result, 'invalid-secret-placeholder'), ['/memory/a/with/auth/token']);
    assert.deepEqual(at(result, 'literal-secret'), []);
  });
});
