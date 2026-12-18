import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { referenceAdapter, runCrewConformance } from '@crewcompose/adapter/conformance';
import { parseVote, tally } from '../src/index.ts';

describe('crew votes', () => {
  it('reads the first option named in a reply, first line first', () => {
    assert.equal(parseVote('Approve.\nI would not reject it.', ['approve', 'reject']), 'approve');
    assert.equal(parseVote('My vote: reject', ['approve', 'reject']), 'reject');
    assert.equal(parseVote('I abstain.', ['approve', 'reject']), undefined);
    assert.equal(parseVote('needs-changes', ['changes', 'needs-changes']), 'needs-changes');
  });

  it('tallies by method', () => {
    const options = ['approve', 'changes', 'reject'];
    assert.deepEqual(tally({ a: 'approve', b: 'approve', c: 'reject' }, 'majority', options), { winner: 'approve', leading: ['approve'] });
    assert.deepEqual(tally({ a: 'approve', b: 'changes', c: 'reject', d: null }, 'majority', options), { leading: ['approve', 'changes', 'reject'] });
    assert.deepEqual(tally({ a: 'approve', b: 'approve', c: 'reject', d: 'changes', e: 'reject', f: 'approve' }, 'majority', options), { leading: ['approve'] });
    assert.deepEqual(tally({ a: 'approve', b: 'approve', c: 'reject', d: 'changes', e: 'reject', f: 'approve' }, 'plurality', options), { winner: 'approve', leading: ['approve'] });
    assert.deepEqual(tally({ a: 'approve', b: 'approve', c: null }, 'unanimous', options), { leading: ['approve'] });
  });
});

runCrewConformance({ name: 'reference', adapter: referenceAdapter, patterns: ['committee@1'] });
