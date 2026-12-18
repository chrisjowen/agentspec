import assert from 'node:assert/strict';
import { it } from 'node:test';
import { referenceAdapter, runCrewConformance } from '@crewcompose/adapter/conformance';
import { meets } from '../src/index.ts';

runCrewConformance({ name: 'reference', adapter: referenceAdapter, patterns: ['loop@1'] });

it('until.says reads a typed verdict before the first line', () => {
  assert.equal(meets({ status: 'ok', answer: 'approved, mostly', output: { verdict: 'revise' } }, { says: 'approved' }), false);
  assert.equal(meets({ status: 'ok', answer: 'Approved.' }, { says: 'approved' }), true);
});
