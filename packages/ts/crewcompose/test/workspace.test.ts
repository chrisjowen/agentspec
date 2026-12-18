import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { validateAgent, validateDocument } from '../src/validate.ts';
import { hostMatch, pathAllowed, pathGlobMatch, urlAllowed } from '../src/workspace.ts';
import { agent, at, codes } from './helpers.ts';

describe('workspace path globs', () => {
  const cases: [string, string, boolean][] = [
    ['**', '', true],
    ['**', 'src/a/b.ts', true],
    ['src/**', 'src', true],
    ['src/**', 'src/deep/file.ts', true],
    ['src/**', 'srcx/file.ts', false],
    ['src/*.ts', 'src/a.ts', true],
    ['src/*.ts', 'src/a/b.ts', false],
    ['**/.env', '.env', true],
    ['**/.env', 'pkg/app/.env', true],
    ['**/*.pem', 'certs/key.pem', true],
    ['package.json', 'package.json', true],
    ['package.json', 'sub/package.json', false],
    ['a?c', 'abc', true],
    ['a?c', 'a/c', false],
  ];
  for (const [glob, path, expected] of cases) {
    it(`${glob} ${expected ? 'matches' : 'does not match'} "${path}"`, () => assert.equal(pathGlobMatch(glob, path), expected));
  }

  it('lets deny win over write, and write imply read', () => {
    const bounds = { read: [], write: ['src/**'], deny: ['**/.env'] };
    assert.equal(pathAllowed(bounds, 'src/a.ts', 'write'), true);
    assert.equal(pathAllowed(bounds, 'src/a.ts', 'read'), true);
    assert.equal(pathAllowed(bounds, 'src/.env', 'write'), false);
    assert.equal(pathAllowed(bounds, 'README.md', 'read'), false);
  });
});

describe('workspace hosts', () => {
  it('matches exact hosts, *. subdomains and ports', () => {
    assert.equal(hostMatch('api.github.com', 'api.github.com', 443), true);
    assert.equal(hostMatch('api.github.com', 'API.GitHub.com', 443), true);
    assert.equal(hostMatch('*.npmjs.org', 'registry.npmjs.org', 443), true);
    assert.equal(hostMatch('*.npmjs.org', 'npmjs.org', 443), false);
    assert.equal(hostMatch('*.npmjs.org', 'evilnpmjs.org', 443), false);
    assert.equal(hostMatch('registry.npmjs.org:443', 'registry.npmjs.org', 443), true);
    assert.equal(hostMatch('registry.npmjs.org:443', 'registry.npmjs.org', 80), false);
    assert.equal(hostMatch('[::1]:8080', '[::1]', 8080), true);
  });

  it('checks URLs, and allows nothing that is not http(s) or ws(s)', () => {
    assert.equal(urlAllowed(['api.github.com'], 'https://api.github.com/repos'), true);
    assert.equal(urlAllowed(['api.github.com'], 'https://evil.example/repos'), false);
    assert.equal(urlAllowed(['localhost:8080'], 'http://localhost:8080/x'), true);
    assert.equal(urlAllowed(['localhost:8080'], 'http://localhost/x'), false);
    assert.equal(urlAllowed(['**'], 'file:///etc/passwd'), false);
  });
});

describe('workspace validation', () => {
  const workspace = { cwd: './', read: ['**'], write: ['src/**'], deny: ['.git/**', '**/.env'], network: { allow: ['api.github.com', '*.npmjs.org'] } };

  it('accepts a well-formed workspace', async () => {
    const result = await validateAgent(agent({ workspace }));
    assert.deepEqual(result.diagnostics, []);
  });

  const invalid: [string, Record<string, unknown>, string, string][] = [
    ['a cwd that escapes the root', { cwd: '../elsewhere' }, 'workspace-escape', '/workspace/cwd'],
    ['an absolute cwd', { cwd: '/srv/app' }, 'workspace-escape', '/workspace/cwd'],
    ['a home cwd', { cwd: '~/app' }, 'workspace-escape', '/workspace/cwd'],
    ['an absolute glob', { write: ['/etc/**'] }, 'workspace-glob', '/workspace/write/0'],
    ['a .. glob', { read: ['src/../../x'] }, 'workspace-glob', '/workspace/read/0'],
    ['a partial ** glob', { deny: ['src**'] }, 'workspace-glob', '/workspace/deny/0'],
    ['a malformed host', { network: { allow: ['https://api.github.com'] } }, 'schema', '/workspace/network/allow/0'],
    ['an unknown enforce mode', { enforce: 'advisory' }, 'schema', '/workspace/enforce'],
  ];
  for (const [name, ws, code, ptr] of invalid) {
    it(`rejects ${name}`, async () => {
      const result = await validateAgent(agent({ workspace: ws }));
      assert.ok(at(result, code).includes(ptr), `expected [${code}] at ${ptr}, got ${JSON.stringify(result.diagnostics)}`);
    });
  }

  it('rejects a remote endpoint the network allow-list leaves out', async () => {
    const result = await validateAgent(
      agent({
        workspace: { network: { allow: ['api.github.com'] } },
        mcp: { docs: { url: 'https://mcp.example.com/docs' }, gh: { url: 'https://api.github.com/mcp' } },
      }),
    );
    assert.deepEqual(at(result, 'workspace-egress'), ['/mcp/docs/url']);
  });

  it('accepts path, access and host match keys', async () => {
    const result = await validateAgent(
      agent({ guards: { before_tool_call: [{ handler: 'ask-on', match: { path: 'migrations/**', access: 'write' } }, { handler: 'ask-on', match: { host: '*.example.com' } }] } }),
    );
    assert.deepEqual(result.diagnostics, []);
  });

  it("checks a crew member's workspace override, and refuses one on a remote member", async () => {
    const result = await validateDocument({
      spec: 'crew/v1',
      name: 'c',
      pattern: 'file:./missing',
      members: {
        coder: { agent: 'file:./coder.yaml', overrides: { workspace: { write: ['/abs'] } } },
        far: { remote: { protocol: 'http', url: 'https://x.example' }, overrides: { workspace: { write: ['src/**'] } } },
      },
    });
    assert.ok(at(result, 'workspace-glob').includes('/members/coder/overrides/workspace/write/0'), JSON.stringify(result.diagnostics));
    assert.ok(at(result, 'member-override').includes('/members/far/overrides/workspace'), JSON.stringify(result.diagnostics));
    assert.ok(!codes(result).includes('schema'), JSON.stringify(result.diagnostics));
  });
});
