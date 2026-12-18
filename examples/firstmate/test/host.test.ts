import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { GateRequest, PolicyEvent } from '@crewcompose/adapter';
import { allowCommands, nmFindings, requireGate, stayInWorktree } from '../src/handlers.ts';
import { askId, FileHumanChannel } from '../src/human.ts';

const request = (findings: unknown, step = 'review'): GateRequest => ({ id: 'ship/t-1/drive/1', workflow: 'ship', key: 't-1', gate: 'drive', question: 'q', context: { step, findings }, passed: [] });
const event = (fields: Partial<PolicyEvent>): PolicyEvent => ({ name: 'before_command', data: {}, session: { id: 's1', agent: 'firstmate', params: {} }, ...fields });

describe('the Firstmate handlers', () => {
  it('nm-findings fixes auto-fix findings, approves informational ones, and passes the rest to a person', () => {
    assert.deepEqual(nmFindings(request([{ id: 'r1', action: 'auto-fix' }, { id: 'r2', action: 'no-op' }, { id: 'r3', action: 'auto-fix' }])), {
      verdict: 'fix',
      reason: '2 auto-fix finding(s)',
      data: { findings: 'r1,r3' },
    });
    assert.equal(nmFindings(request([{ id: 'r1', action: 'no-op' }])).verdict, 'approve');
    assert.equal(nmFindings(request([{ id: 'r1', action: 'auto-fix' }, { id: 'r2', action: 'ask-user' }])).verdict, 'ask');
    assert.equal(nmFindings(request(undefined, 'test')).verdict, 'ask', 'a gate with no findings table is not the crew’s call');
  });

  it('allow-commands and require-gate', () => {
    assert.equal(allowCommands(event({ data: { program: 'gh' } }), { allow: ['gh', 'git'] }), 'allow');
    assert.equal((allowCommands(event({ data: { program: 'rm' } }), { allow: ['gh'] }) as { verdict: string }).verdict, 'deny');
    const merge = event({ command: 'gh pr merge u --squash', data: { gates: {} } });
    assert.equal((requireGate(merge, { gate: 'merge' }) as { verdict: string }).verdict, 'deny');
    assert.equal(requireGate({ ...merge, data: { gates: { merge: { verdict: 'approve' } } } }, { gate: 'merge' }), 'allow');
    assert.equal((requireGate({ ...merge, data: { gates: { merge: { verdict: 'deny' } } } }, { gate: 'merge' }) as { verdict: string }).verdict, 'deny');
  });

  it('stay-in-worktree keeps file tools inside the worktree and publishing out of the shell', () => {
    const guard = stayInWorktree((id) => (id === 's1' ? '/work/wt 1' : undefined));
    const call = (tool: string, args: Record<string, unknown>, id = 's1') => guard(event({ name: 'before_tool_call', tool, data: { args }, session: { id, agent: 'worker', params: {} } }));
    assert.equal(call('Edit', { file_path: '/work/wt 1/src/a.js' }), 'allow');
    assert.equal(call('Write', { file_path: 'test/a.test.js' }), 'allow');
    assert.equal((call('Read', { file_path: '/work/wt 1/../secrets' }) as { verdict: string }).verdict, 'deny');
    assert.equal((call('Glob', { path: '/etc' }) as { verdict: string }).verdict, 'deny');
    assert.equal(call('Bash', { command: 'npm test' }), 'allow');
    assert.equal((call('Bash', { command: 'git add -A && git push origin HEAD' }) as { verdict: string }).verdict, 'deny');
    assert.equal((call('Bash', { command: 'gh pr create --fill' }) as { verdict: string }).verdict, 'deny');
    assert.equal((call('Edit', { file_path: '/work/wt 1/a' }, 'other') as { verdict: string }).verdict, 'deny');
  });

  it('stay-in-worktree catches path-qualified programs too, not just bare ones', () => {
    const guard = stayInWorktree((id) => (id === 's1' ? '/work/wt 1' : undefined));
    const call = (command: string) => guard(event({ name: 'before_tool_call', tool: 'Bash', data: { args: { command } }, session: { id: 's1', agent: 'worker', params: {} } }));
    assert.equal((call('/usr/bin/gh pr merge u --squash') as { verdict: string }).verdict, 'deny');
    assert.equal((call('./gh pr merge u --squash') as { verdict: string }).verdict, 'deny');
    assert.equal((call('env gh pr merge u --squash') as { verdict: string }).verdict, 'deny');
  });

  it('stay-in-worktree follows symlinks before checking containment', () => {
    const dir = mkdtempSync(join(tmpdir(), 'firstmate-worktree-'));
    const root = join(dir, 'wt');
    mkdirSync(root);
    writeFileSync(join(dir, 'secret.txt'), 'top secret');
    symlinkSync(join(dir, 'secret.txt'), join(root, 'leak'));
    const guard = stayInWorktree(() => root);
    const call = (file_path: string) => guard(event({ name: 'before_tool_call', tool: 'Read', data: { args: { file_path } }, session: { id: 's1', agent: 'worker', params: {} } }));
    assert.equal((call('leak') as { verdict: string }).verdict, 'deny');
    assert.equal(call(join(root, 'inside.txt')), 'allow');
  });
});

describe('the file human channel', () => {
  it('asks once in the status file, waits for the answer file, and fills a fix from the findings', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'firstmate-human-'));
    const statusFile = join(dir, 'task.status');
    const channel = new FileHumanChannel({ dir, statusFile, pollMs: 10 });
    const ask = { ...request([{ id: 'r1', action: 'ask-user' }, { id: 'r2', action: 'ask-user' }]), verdicts: ['approve' as const, 'fix' as const, 'deny' as const] };
    const id = askId(ask);
    assert.equal(id, 'ship--t-1--drive--1');
    const pending = channel.ask(ask, new AbortController().signal);
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(existsSync(join(dir, 'asks', `${id}.json`)));
    writeFileSync(join(dir, 'answers', `${id}.json`), JSON.stringify({ verdict: 'fix', instructions: 'keep the alias', via: 'dashboard' }));
    assert.deepEqual(await pending, { verdict: 'fix', instructions: 'keep the alias', data: { findings: 'r1,r2' } });

    // Asked again after a restart: no second question, and the dashboard answer is closed once.
    assert.equal((await channel.ask(ask, new AbortController().signal)).verdict, 'fix');
    const lines = readFileSync(statusFile, 'utf8').trim().split('\n');
    assert.equal(lines.length, 2);
    assert.match(lines[0]!, /^needs-decision \[at=\d+\] \[key=sbx-ship--t-1--drive--1\]: sandbox firstmate gate drive on t-1: q \(approve\/fix\/deny\) details=/);
    assert.match(lines[1]!, /^resolved \[at=\d+\] \[key=sbx-ship--t-1--drive--1\]: answered fix in the crew dashboard$/);
  });

  it('stops waiting when the crew stops', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'firstmate-human-'));
    const channel = new FileHumanChannel({ dir, pollMs: 10 });
    const controller = new AbortController();
    const pending = channel.ask({ ...request([]), verdicts: ['approve'] }, controller.signal);
    controller.abort();
    await assert.rejects(pending, /stopped/);
  });
});
