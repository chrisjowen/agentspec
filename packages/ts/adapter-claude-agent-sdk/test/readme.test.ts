import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { capabilityTable } from '@agentspec/adapter';
import { capabilities } from '../src/index.ts';

it('the README carries the current capability matrix', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const section = /<!-- capabilities:start -->\n([\s\S]*?)\n<!-- capabilities:end -->/.exec(readme)?.[1];
  assert.equal(section, capabilityTable(capabilities), 'regenerate the README matrix with capabilityTable(capabilities)');
});
