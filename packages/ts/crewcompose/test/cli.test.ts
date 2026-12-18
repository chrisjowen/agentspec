import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { PKG, ROOT, tempDir } from './helpers.ts';

function cli(...args: string[]) {
  const result = spawnSync(process.execPath, [join(PKG, 'src/cli.ts'), ...args], { cwd: ROOT, encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

const REGISTRY = ['--registry', 'registry', '--default-registry', 'crewcompose'];

describe('cli', () => {
  it('validates the examples', () => {
    const { status, stdout } = cli('validate', 'examples/minimal/config.yaml', 'examples/persona/config.yaml', ...REGISTRY, '--handlers', 'examples/handlers.yaml');
    assert.equal(status, 0, stdout);
    assert.match(stdout, /^ok examples\/minimal\/config.yaml$/m);
    assert.doesNotMatch(stdout, /note:/);
  });

  it('exits 1 with file:line diagnostics for an invalid file', () => {
    const dir = tempDir({ 'config.yaml': 'spec: agent/v1\nname: a\nprompt: hi\npersona: { name: x }\n' });
    const { status, stdout } = cli('validate', join(dir, 'config.yaml'));
    assert.equal(status, 1);
    assert.match(stdout, /config\.yaml:4:10: error \[unknown-key\] \/persona:/);
    assert.match(stdout, /note: handler names were not checked/);
  });

  it('prints JSON with --json', () => {
    const { status, stdout } = cli('validate', 'examples/minimal/config.yaml', '--json');
    assert.equal(status, 0);
    const [result] = JSON.parse(stdout) as { file: string; valid: boolean }[];
    assert.equal(result?.valid, true);
  });

  it('secrets prints the effective set for a valid file', () => {
    const { status, stdout } = cli('secrets', 'examples/support-desk/config.yaml', ...REGISTRY, '--handlers', 'examples/handlers.yaml');
    assert.equal(status, 0, stdout);
    assert.match(stdout, /secrets:\n {2}SENTRY_DSN {2}optional {2}used by handlers\.audit-log/);
    assert.match(stdout, /environment:\n {2}ORDERS_API_URL {2}default "https:\/\/orders\.example\.com" {2}used by tools\.lookup_order, tools\.refund_order/);

    const json = cli('secrets', 'examples/support-desk/config.yaml', ...REGISTRY, '--handlers', 'examples/handlers.yaml', '--json');
    assert.equal(json.status, 0);
    const set = JSON.parse(json.stdout) as {
      declared: boolean;
      secrets: Record<string, { optional: boolean; users: string[] }>;
      environment: Record<string, { optional: boolean; users: string[]; default?: string }>;
      diagnostics: unknown[];
    };
    assert.equal(set.declared, true);
    assert.deepEqual(set.secrets.SENTRY_DSN, { optional: true, users: ['handlers.audit-log'] });
    assert.deepEqual(set.environment.ORDERS_API_URL, { optional: true, users: ['tools.lookup_order', 'tools.refund_order'], default: 'https://orders.example.com' });
    assert.deepEqual(set.diagnostics, []);
  });

  it('secrets fails the same way validate does, on the same file', () => {
    const dir = tempDir({
      'config.yaml': [
        'spec: agent/v1',
        'name: a',
        'prompt: hi',
        'mcp:',
        '  github:',
        '    url: https://mcp.example.com/github',
        '    headers:',
        '      Authorization: Bearer ${secret:GITHUB_TOKEN}',
        'secrets:',
        '  OTHER:',
        '    description: unused',
        '',
      ].join('\n'),
    });
    const config = join(dir, 'config.yaml');
    const validated = cli('validate', config);
    assert.equal(validated.status, 1);
    assert.match(validated.stdout, /\[undeclared-secret\].*GITHUB_TOKEN/);
    assert.match(validated.stdout, /\[unused-secret\].*OTHER/);

    const secrets = cli('secrets', config);
    assert.equal(secrets.status, 1, secrets.stdout);
    assert.match(secrets.stdout, /\[undeclared-secret\].*GITHUB_TOKEN/);
    assert.match(secrets.stdout, /\[unused-secret\].*OTHER/);
  });

  it('exits 2 on usage errors', () => {
    assert.equal(cli().status, 2);
    assert.equal(cli('frobnicate').status, 2);
    assert.equal(cli('validate').status, 2);
    assert.equal(cli('validate', 'does/not/exist.yaml').status, 2);
    assert.equal(cli('validate', 'examples/minimal/config.yaml', '--registry', 'nope').status, 2);
    assert.equal(cli('validate', 'examples/minimal/config.yaml', '--bogus').status, 2);
    assert.equal(cli('--help').status, 0);
  });

  it('writes a lock and checks it', () => {
    const dir = tempDir();
    cpSync(join(ROOT, 'examples/reviewer'), dir, { recursive: true });
    writeFileSync(join(dir, 'config.lock'), '{"lockVersion": 1, "spec": "agent/v1", "references": {}}\n');
    const config = join(dir, 'config.yaml');

    assert.equal(cli('lock', config, ...REGISTRY, '--check').status, 1);
    const written = cli('lock', config, ...REGISTRY);
    assert.equal(written.status, 0, written.stderr);
    assert.equal(readFileSync(join(dir, 'config.lock'), 'utf8'), readFileSync(join(ROOT, 'examples/reviewer/config.lock'), 'utf8'));
    assert.equal(cli('lock', config, ...REGISTRY, '--check').status, 0);

    writeFileSync(join(dir, 'prompts/reviewer.md'), 'changed');
    const stale = cli('lock', config, ...REGISTRY, '--check');
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /out of date/);
  });

  it('refuses to lock an invalid config', () => {
    const dir = tempDir({ 'config.yaml': 'spec: agent/v1\nname: a\nprompt: hi\nskills: [file:../x]\n' });
    const { status, stderr } = cli('lock', join(dir, 'config.yaml'));
    assert.equal(status, 1);
    assert.match(stderr, /file-escape/);
  });
});

describe('cli --registries', () => {
  it('locks through a registries file and rejects a literal token', () => {
    const fixture = join(ROOT, 'conformance/registry');
    const dir = tempDir({ 'agent.yaml': readFileSync(join(fixture, 'agent.yaml'), 'utf8') });
    const registries = join(dir, 'registries.yaml');
    writeFileSync(registries, `registries:\n  remote: { dir: ${JSON.stringify(join(fixture, 'parts'))} }\n  local: { dir: ${JSON.stringify(join(fixture, 'local'))} }\n`);
    const { status, stderr } = cli('lock', join(dir, 'agent.yaml'), '--registries', registries);
    assert.equal(status, 0, stderr);
    assert.equal(readFileSync(join(dir, 'agent.lock'), 'utf8'), readFileSync(join(fixture, 'agent.lock'), 'utf8'));

    assert.equal(cli('lock', join(dir, 'agent.yaml'), '--registries', registries, '--registry', 'registry').status, 2);
    writeFileSync(registries, 'registries:\n  remote: { url: "https://registry.example", token: "abc" }\n');
    const literal = cli('lock', join(dir, 'agent.yaml'), '--registries', registries);
    assert.equal(literal.status, 2);
    assert.match(literal.stderr, /never written literally/);
  });
});
