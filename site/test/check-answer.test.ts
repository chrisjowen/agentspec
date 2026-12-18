import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkAnswer } from '../src/lib/check-answer.ts';

describe('checkAnswer', () => {
  it('passes a 200 check result through, valid or not', () => {
    const valid = { ok: true, problems: [], bindings: [], clamped: [] };
    assert.deepEqual(checkAnswer(200, valid), { kind: 'check', check: valid });
    const invalid = { ok: false, stage: 'invalid', problems: [{ file: 'config.yaml', code: 'schema', pointer: '/name', message: 'required' }], bindings: [], clamped: [] };
    assert.deepEqual(checkAnswer(200, invalid), { kind: 'check', check: invalid });
  });

  it("reports the runner's own refusal of the request as a problem", () => {
    assert.deepEqual(checkAnswer(413, { error: 'requests are limited to 256 KB' }), { kind: 'request', message: 'requests are limited to 256 KB' });
    assert.deepEqual(checkAnswer(400, { error: 'entry must name one of the files' }), { kind: 'request', message: 'entry must name one of the files' });
  });

  // Regression: while the runner was away every example showed "1 validation error: the runner answered 502".
  it('treats the runner being away as unreachable, not a validation error', () => {
    for (const status of [500, 502, 503, 504]) assert.deepEqual(checkAnswer(status, {}), { kind: 'unreachable' }, `status ${status}`);
    assert.deepEqual(checkAnswer(503, { error: 'the playground is full right now' }), { kind: 'unreachable' });
    // A proxy's or static server's page is not the runner's JSON, whatever its status.
    assert.deepEqual(checkAnswer(404, {}), { kind: 'unreachable' });
    assert.deepEqual(checkAnswer(200, {}), { kind: 'unreachable' });
  });
});
