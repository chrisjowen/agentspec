import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { ResolvedCrew, SessionPlan } from '@crewcompose/adapter';
import { checkFiles, clampCrew, LIMITS, RequestError, sandboxRefusal, SKILLS_PREFIX } from '../src/sandbox.ts';

const rejects = (files: unknown, entry: unknown, pattern: RegExp) => assert.throws(() => checkFiles(files, entry), (e: unknown) => e instanceof RequestError && pattern.test(e.message));

describe('checkFiles', () => {
  it('accepts a small set of text files', () => {
    const { files, entry } = checkFiles({ 'crew.yaml': 'a', 'agents/lead.yaml': 'b', 'skills/x/SKILL.md': 'c' }, 'crew.yaml');
    assert.equal(entry, 'crew.yaml');
    assert.equal(Object.keys(files).length, 3);
  });

  it('refuses paths that leave the set', () => {
    for (const path of ['../x.yaml', '/etc/x.yaml', 'a/../../x.yaml', './x.yaml', 'a//x.yaml', 'a\\x.yaml', '.hidden.yaml']) {
      rejects({ [path]: 'x', 'config.yaml': 'y' }, 'config.yaml', /bad file path/);
    }
  });

  it('refuses binary-looking or unexpected file types', () => {
    rejects({ 'config.yaml': 'x', 'run.sh': 'rm -rf /' }, 'config.yaml', /only \.yaml/);
    rejects({ 'config.yaml': 'x', 'config.lock': '{}' }, 'config.yaml', /only \.yaml/);
    rejects({ 'config.yaml': 42 }, 'config.yaml', /must be text/);
  });

  it('enforces the count and size limits', () => {
    const many = Object.fromEntries(Array.from({ length: LIMITS.files + 1 }, (_, i) => [`f${i}.yaml`, 'x']));
    rejects(many, 'f0.yaml', /at most/);
    rejects({ 'config.yaml': 'x'.repeat(LIMITS.fileBytes + 1) }, 'config.yaml', /is over/);
    const big = Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`f${i}.yaml`, 'x'.repeat(LIMITS.fileBytes - 1)]));
    rejects(big, 'f0.yaml', /together/);
  });

  it('needs a YAML entry from the set', () => {
    rejects({ 'config.yaml': 'x' }, 'other.yaml', /entry/);
    rejects({ 'notes.md': 'x' }, 'notes.md', /YAML/);
    rejects({}, 'config.yaml', /no files/);
    rejects([], 'config.yaml', /object/);
  });
});

describe('clampCrew', () => {
  it('lowers limits above the playground maximum and fills unset ones', () => {
    const crew = { limits: { maxMessages: 100, maxRounds: 9, timeoutMs: 3_600_000 } } as unknown as ResolvedCrew;
    const changed = clampCrew(crew);
    assert.deepEqual(crew.limits, { maxMessages: LIMITS.crew.maxMessages, maxRounds: LIMITS.crew.maxRounds, timeoutMs: LIMITS.crew.timeoutMs });
    assert.equal(changed.length, 3);
    const unset = { limits: {} } as unknown as ResolvedCrew;
    clampCrew(unset);
    assert.equal(unset.limits.maxMessages, LIMITS.crew.maxMessages);
    assert.equal(unset.limits.maxRounds, undefined);
  });

  it('keeps limits that are already lower', () => {
    const crew = { limits: { maxMessages: 4, maxRounds: 2, timeoutMs: 30_000 } } as unknown as ResolvedCrew;
    assert.deepEqual(clampCrew(crew), []);
  });
});

describe('sandboxRefusal', () => {
  const plan = { tools: [{ name: 'lookup_order' }], subagents: [{ name: 'researcher' }] } as unknown as SessionPlan;
  const call = (harnessName: string, tool: string, args: Record<string, unknown> = {}, mcp?: string) => ({ harnessName, tool, args, ...(mcp ? { mcp } : {}) });

  it("allows the agent's own tools and its delegates", () => {
    assert.equal(sandboxRefusal('pi', plan, call('lookup_order', 'lookup_order')), undefined);
    assert.equal(sandboxRefusal('claude-agent-sdk', plan, call('Agent', 'researcher')), undefined);
  });

  it('denies harness built-ins that reach the machine', () => {
    assert.match(String(sandboxRefusal('claude-agent-sdk', plan, call('Bash', 'Bash'))), /off in the playground/);
    assert.match(String(sandboxRefusal('claude-agent-sdk', plan, call('WebFetch', 'WebFetch'))), /off/);
    assert.match(String(sandboxRefusal('pi', plan, call('bash', 'bash'))), /off/);
    assert.match(String(sandboxRefusal('deepagents', plan, call('execute', 'execute'))), /off/);
    assert.match(String(sandboxRefusal('pi', plan, call('mcp__fs__read', 'read', {}, 'fs'))), /MCP/);
  });

  it("allows the harnesses' safe built-ins", () => {
    assert.equal(sandboxRefusal('claude-agent-sdk', plan, call('Skill', 'Skill')), undefined);
    assert.equal(sandboxRefusal('deepagents', plan, call('read_file', 'read_file', { file_path: '/skills/x/SKILL.md' })), undefined);
  });

  it("lets Pi read only its skills, by absolute path", () => {
    assert.equal(sandboxRefusal('pi', plan, call('read', 'read', { path: join(`${SKILLS_PREFIX}abc`, 'refund-policy/SKILL.md') })), undefined);
    for (const path of ['/proc/self/environ', '/etc/passwd', 'SKILL.md', `${SKILLS_PREFIX}abc/../../etc/passwd`, '~/.ssh/id_rsa']) {
      assert.match(String(sandboxRefusal('pi', plan, call('read', 'read', { path }))), /skills only/, path);
    }
  });
});
