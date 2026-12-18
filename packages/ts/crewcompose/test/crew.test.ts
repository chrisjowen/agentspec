import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { parse } from 'yaml';
import { validateCrew } from '../src/crew.ts';
import { parseHandlerCatalog } from '../src/handlers.ts';
import { createLock, parseLock, serializeLock } from '../src/lock.ts';
import { DirectoryRegistry, MemoryRegistry } from '../src/resolver.ts';
import { validateAgent, validateDocument, validateFile } from '../src/validate.ts';
import { agent, at, codes, ROOT, tempDir } from './helpers.ts';

const registry = new DirectoryRegistry(join(ROOT, 'registry'), { defaultRegistry: 'crewcompose' });
const handlers = parseHandlerCatalog(parse(readFileSync(join(ROOT, 'examples/handlers.yaml'), 'utf8'))).catalog!;

const committee = { rounds: 1, vote: { options: ['approve', 'reject'] } };

/** The smallest valid crew, plus overrides; an override of `undefined` removes the key. */
function crew(extra: Record<string, unknown> = {}): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    spec: 'crew/v1',
    name: 'test-crew',
    pattern: 'committee@1',
    members: {
      a: { agent: 'file:./a.yaml' },
      b: { agent: 'file:./b.yaml' },
    },
    committee,
    ...extra,
  };
  return Object.fromEntries(Object.entries(doc).filter(([, value]) => value !== undefined));
}

const dir = tempDir({ 'a.yaml': 'spec: agent/v1\nname: a\nprompt: A.\n', 'b.yaml': 'spec: agent/v1\nname: b\nprompt: B.\n' });
const check = (doc: unknown) => validateCrew(doc, { baseDir: dir, registry, handlers });

describe('crew/v1', () => {
  it('accepts the smallest crew', async () => {
    const result = await check(crew());
    assert.deepEqual(result.diagnostics, []);
    assert.equal(result.pattern?.id, 'committee');
    assert.equal(result.pattern?.block, 'committee');
  });

  it('validates crews through validateDocument by their spec', async () => {
    assert.deepEqual((await validateDocument(crew(), { baseDir: dir, registry })).diagnostics, []);
  });

  const invalid: [string, Record<string, unknown>, string, string][] = [
    ['a wrong spec version', crew({ spec: 'crew/v2' }), 'schema', '/spec'],
    ['no members', crew({ members: {} }), 'schema', '/members'],
    ['a reserved member name', crew({ members: { coordinator: { agent: 'file:./a.yaml' } } }), 'schema', '/members/coordinator'],
    ['a member with neither agent nor remote', crew({ members: { a: { role: 'x' } } }), 'schema', '/members/a'],
    ['a member with both agent and remote', crew({ members: { a: { agent: 'file:./a.yaml', remote: { protocol: 'http', url: 'https://x.example' } } } }), 'schema', '/members/a'],
    ['an agent reference of the wrong kind', crew({ members: { a: { agent: 'skills://acme/x' } } }), 'reference-kind', '/members/a/agent'],
    ['a missing member file', crew({ members: { a: { agent: 'file:./nope.yaml' } } }), 'file-not-found', '/members/a/agent'],
    ['a member file outside the crew', crew({ members: { a: { agent: 'file:../a.yaml' } } }), 'file-escape', '/members/a/agent'],
    ['an a2a remote without a card', crew({ members: { a: { remote: { protocol: 'a2a', url: 'https://x.example' } } } }), 'schema', '/members/a/remote'],
    ['an mcp remote without a tool', crew({ members: { a: { remote: { protocol: 'mcp', url: 'https://x.example' } } } }), 'schema', '/members/a/remote'],
    ['an unknown protocol', crew({ members: { a: { remote: { protocol: 'grpc', url: 'https://x.example' } } } }), 'schema', '/members/a/remote/protocol'],
    ['a malformed timeout', crew({ members: { a: { remote: { protocol: 'http', url: 'https://x.example', timeout: '5 minutes' } } } }), 'schema', '/members/a/remote/timeout'],
    ['params for a remote member', crew({ members: { a: { remote: { protocol: 'http', url: 'https://x.example' }, params: { x: 1 } } } }), 'member-override', '/members/a/params'],
    [
      'a prompt_append for a remote member',
      crew({ members: { a: { remote: { protocol: 'http', url: 'https://x.example' }, overrides: { prompt_append: 'Be brief.' } } } }),
      'member-override',
      '/members/a/overrides/prompt_append',
    ],
    ['a literal bearer token', crew({ members: { a: { remote: { protocol: 'http', url: 'https://x.example', auth: { bearer: 'hunter2' } } } } }), 'literal-secret', '/members/a/remote/auth/bearer'],
    [
      'a literal credential header',
      crew({ members: { a: { remote: { protocol: 'http', url: 'https://x.example', headers: { 'X-Api-Key': 'hunter2' } } } } }),
      'literal-secret',
      '/members/a/remote/headers/X-Api-Key',
    ],
    ['an unresolvable pattern', crew({ pattern: 'debate@1' }), 'pattern-unresolved', '/pattern'],
    ['a pattern reference of the wrong kind', crew({ pattern: 'ext://crewcompose/persona@1' }), 'reference-kind', '/pattern'],
    ['a block that fails the pattern schema', crew({ committee: { rounds: 0 } }), 'pattern-block', '/committee/rounds'],
    ['a missing required block', crew({ pattern: 'orchestrator@1', committee: undefined }), 'pattern-block', ''],
    ['a block field naming no member', crew({ committee: { ...committee, voters: ['a', 'c'] } }), 'unknown-member', '/committee/voters/1'],
    ['a report_by naming no member', crew({ outcome: { by: 'vote', report_by: 'c' } }), 'unknown-member', '/outcome/report_by'],
    ['a judge naming no member', crew({ outcome: { by: 'judge:c' } }), 'unknown-member', '/outcome/by'],
    ['an outcome the pattern does not support', crew({ outcome: { by: 'lead' } }), 'pattern-block', '/outcome/by'],
    ['a malformed outcome', crew({ outcome: { by: 'consensus' } }), 'schema', '/outcome/by'],
    ['an unknown top-level key', crew({ comittee: {} }), 'unknown-key', '/comittee'],
    ['another pattern\'s block', crew({ orchestrator: { lead: 'a' } }), 'unknown-key', '/orchestrator'],
    ['an agent/v1 event', crew({ hooks: { before_tool_call: [{ handler: 'audit-log' }] } }), 'unknown-event', '/hooks/before_tool_call'],
    ['an agent/v1 match key', crew({ guards: { before_message: [{ handler: 'deny-on', match: { tool: 'x' } }] } }), 'schema', '/guards/before_message/0/match/tool'],
    ['an unknown handler', crew({ guards: { before_message: [{ handler: 'nope' }] } }), 'unknown-handler', '/guards/before_message/0/handler'],
    ['a hook-only handler as a guard', crew({ guards: { before_message: [{ handler: 'audit-log' }] } }), 'handler-kind', '/guards/before_message/0/handler'],
    ['a malformed limit', crew({ limits: { budget_usd: 0 } }), 'schema', '/limits/budget_usd'],
  ];
  for (const [name, doc, code, ptr] of invalid) {
    it(`rejects ${name}`, async () => {
      const result = await check(doc);
      assert.equal(result.valid, false);
      assert.ok(at(result, code).includes(ptr), `expected [${code}] at "${ptr}", got ${JSON.stringify(result.diagnostics)}`);
    });
  }

  it('accepts every kind of remote member, with secrets as placeholders', async () => {
    const result = await check(
      crew({
        members: {
          a: { agent: 'file:./a.yaml' },
          b: { remote: { protocol: 'a2a', card: 'https://x.example/.well-known/agent-card.json', auth: { bearer: '${secret:B_TOKEN}' }, timeout: '30s' } },
          c: { remote: { protocol: 'mcp', url: 'https://x.example/mcp', tool: 'research', headers: { Authorization: 'Bearer ${secret:C_TOKEN}' } } },
          d: { remote: { protocol: 'http', url: 'https://x.example/run' }, overrides: { visibility: 'none' } },
        },
      }),
    );
    assert.deepEqual(result.diagnostics, []);
  });

  it('adds the events a pattern declares', async () => {
    const reg = new MemoryRegistry(
      {
        'pattern://acme/debate': {
          '1.0.0': { 'pattern.yaml': 'spec: pattern/v1\nid: debate\nversion: 1.0.0\nblock: debate\nschema: { type: object }\nevents: [{ name: on_rebuttal }]\n' },
        },
      },
      { defaultRegistry: 'acme' },
    );
    const doc = crew({ pattern: 'debate@1', committee: undefined, debate: {}, hooks: { on_rebuttal: [{ handler: 'audit-log' }] } });
    const result = await validateCrew(doc, { baseDir: dir, registry: reg, handlers });
    assert.deepEqual(result.diagnostics, []);
    assert.deepEqual(result.pattern?.events, ['on_rebuttal']);
  });

  it('rejects a pattern manifest that is invalid or claims a core key', async () => {
    const reg = new MemoryRegistry({
      'pattern://acme/bad': { '1.0.0': { 'pattern.yaml': 'spec: pattern/v1\nid: bad\nversion: 1.0.0\nblock: members\nschema: {}\n' } },
      'pattern://acme/worse': { '1.0.0': { 'pattern.yaml': 'spec: pattern/v1\nid: worse\nversion: 1.0.0\n' } },
      'pattern://acme/other': { '1.0.0': { 'pattern.yaml': 'spec: pattern/v1\nid: different\nversion: 1.0.0\nblock: other\nschema: {}\n' } },
    });
    for (const ref of ['pattern://acme/bad@1', 'pattern://acme/worse@1', 'pattern://acme/other@1']) {
      const result = await validateCrew(crew({ pattern: ref, committee: undefined }), { baseDir: dir, registry: reg });
      assert.deepEqual(codes(result), ['pattern-invalid'], `${ref}: ${JSON.stringify(result.diagnostics)}`);
    }
  });

  it('locks the pattern and member agents, registry and file alike', async () => {
    const doc = crew({ members: { a: { agent: 'file:./a.yaml' }, s: { agent: 'agent://crewcompose/security-reviewer@1' } } });
    const { lock, diagnostics } = await createLock(doc, { baseDir: dir, registry });
    assert.deepEqual(diagnostics, []);
    assert.equal(lock.spec, 'crew/v1');
    assert.deepEqual(Object.keys(lock.references).sort(), ['agent://crewcompose/security-reviewer@1', 'committee@1', 'file:./a.yaml']);
    assert.equal(lock.references['committee@1']!.kind, 'pattern');
    assert.equal(lock.references['agent://crewcompose/security-reviewer@1']!.version, '1.0.0');
    assert.deepEqual(parseLock(serializeLock(lock)), lock);
  });
});

describe('agent/v1 remote agent tools', () => {
  const remote = { protocol: 'a2a', card: 'https://x.example/.well-known/agent-card.json' };

  it('accepts a remote agent tool', async () => {
    const result = await validateAgent(agent({ tools: { research: { type: 'agent', description: 'Deep research.', remote } } }));
    assert.deepEqual(result.diagnostics, []);
  });

  const invalid: [string, Record<string, unknown>, string, string][] = [
    ['a remote tool without a description', { research: { type: 'agent', remote } }, 'schema', '/tools/research'],
    ['a tool with both ref and remote', { research: { type: 'agent', description: 'x', ref: 'file:./a.yaml', remote } }, 'schema', '/tools/research'],
    ['a remote without a protocol', { research: { type: 'agent', description: 'x', remote: { card: remote.card } } }, 'schema', '/tools/research/remote'],
    ['a literal bearer token', { research: { type: 'agent', description: 'x', remote: { ...remote, auth: { bearer: 'Bearer abc' } } } }, 'literal-secret', '/tools/research/remote/auth/bearer'],
    [
      'a non-secret placeholder in a header',
      { research: { type: 'agent', description: 'x', remote: { ...remote, headers: { 'X-Team': '${host:TEAM}' } } } },
      'invalid-secret-placeholder',
      '/tools/research/remote/headers/X-Team',
    ],
  ];
  for (const [name, tools, code, ptr] of invalid) {
    it(`rejects ${name}`, async () => {
      const result = await validateAgent(agent({ tools }));
      assert.ok(at(result, code).includes(ptr), `expected [${code}] at "${ptr}", got ${JSON.stringify(result.diagnostics)}`);
    });
  }

  it('still accepts agent:// references nowhere in an agent file', async () => {
    const result = await validateAgent(agent({ skills: ['agent://crewcompose/security-reviewer@1'] }));
    assert.deepEqual(codes(result), ['reference-kind']);
  });
});

describe('crew examples', () => {
  for (const name of ['research-crew', 'design-review', 'mixed-crew', 'parallel-review', 'hierarchy-launch', 'review-crew', 'refine-crew', 'approval-crew']) {
    const exampleDir = join(ROOT, 'examples', name);
    const lockPath = join(exampleDir, 'crew.lock');
    it(`${name} is valid`, async () => {
      const lock = existsSync(lockPath) ? parseLock(readFileSync(lockPath, 'utf8')) : undefined;
      const result = await validateFile(join(exampleDir, 'crew.yaml'), { registry, handlers, lock });
      assert.deepEqual(result.diagnostics, []);
    });
    it(`${name} crew.lock is up to date`, async () => {
      const doc = parse(readFileSync(join(exampleDir, 'crew.yaml'), 'utf8'));
      const { lock, diagnostics } = await createLock(doc, { baseDir: exampleDir, registry });
      assert.deepEqual(diagnostics, []);
      assert.equal(serializeLock(lock), readFileSync(lockPath, 'utf8'));
    });
  }
});
