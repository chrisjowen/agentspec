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
