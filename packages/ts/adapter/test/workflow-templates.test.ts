import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseVerdict } from '../src/workflow/runtime.ts';
import { render, renderString, TemplateError, test as holds } from '../src/workflow/template.ts';

describe('crew/v2 templates and conditions', () => {
  it('fills paths, keeping a whole-template value its own type', () => {
    const scope = { task: { id: 't-1', tags: ['a', 'b'], n: 2 } };
    assert.equal(renderString('fix {{task.id}} ({{task.n}})', scope), 'fix t-1 (2)');
    assert.deepEqual(renderString('{{task.tags}}', scope), ['a', 'b']);
    assert.equal(renderString('{{task.tags.1}}', scope), 'b');
    assert.equal(renderString('[{{task.missing?}}]', scope), '[]');
    assert.throws(() => renderString('{{task.missing}}', scope), TemplateError);
    assert.deepEqual(render({ a: ['{{task.id}}'], b: 3 }, scope), { a: ['t-1'], b: 3 });
  });

  it('tests comparisons, lists and combinations', () => {
    const scope = { nm: { outcome: 'checks_passed', findings: [{ severity: 'high' }, { severity: 'low' }] } };
    assert.ok(holds({ path: 'nm.outcome', in: ['checks_passed', 'failed'] }, scope));
    assert.ok(holds({ path: 'nm.outcome', equals: 'checks_passed' }, scope));
    assert.ok(holds({ path: 'nm.pr', exists: false }, scope));
    assert.ok(holds({ some: 'nm.findings', where: { path: 'severity', equals: 'high' } }, scope));
    assert.ok(!holds({ every: 'nm.findings', where: { path: 'severity', equals: 'high' } }, scope));
    assert.ok(!holds({ every: 'nm.none', where: { path: 'x', exists: true } }, scope));
    assert.ok(holds({ all: [{ path: 'nm.outcome', not_in: ['failed'] }, { not: { path: 'nm.outcome', equals: 'x' } }] }, scope));
  });

  it('compares objects and lists structurally, independent of key order', () => {
    const scope = { result: { code: 0, ok: true } };
    assert.ok(holds({ path: 'result', equals: { ok: true, code: 0 } }, scope));
    assert.ok(holds({ path: 'result', in: [{ code: 1, ok: false }, { ok: true, code: 0 }] }, scope));
    assert.ok(!holds({ path: 'result', equals: { ok: true, code: 1 } }, scope));
    assert.ok(!holds({ path: 'result', equals: { ok: true } }, scope));
  });

  it('reads verdicts from an agent decider', () => {
    assert.deepEqual(parseVerdict('VERDICT: fix\nREASON: tests missing\nINSTRUCTIONS: add a test'), { verdict: 'fix', reason: 'tests missing', instructions: 'add a test' });
    assert.equal(parseVerdict('**VERDICT:** Approve').verdict, 'approve');
    assert.equal(parseVerdict('I think it is fine').verdict, 'ask');
  });
});
