import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { it } from 'node:test';
import { PKG, ROOT } from './helpers.ts';

it('ships the repository schemas unchanged', () => {
  const canonical = readdirSync(join(ROOT, 'schema')).filter((f) => f.endsWith('.json')).sort();
  assert.deepEqual(readdirSync(join(PKG, 'schema')).filter((f) => f.endsWith('.json')).sort(), canonical);
  for (const file of canonical) {
    assert.equal(
      readFileSync(join(PKG, 'schema', file), 'utf8'),
      readFileSync(join(ROOT, 'schema', file), 'utf8'),
      `schema/${file} differs from the repository's; copy schema/*.json into packages/ts/crewcompose/schema/`,
    );
  }
});
