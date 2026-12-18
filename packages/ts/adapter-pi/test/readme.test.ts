import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { capabilityTable, crewCapabilityTable } from '@crewcompose/adapter';
import { capabilities, crewCapabilities } from '../src/index.ts';

const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');

it('the README carries the current capability matrix', () => {
  const section = /<!-- capabilities:start -->\n([\s\S]*?)\n<!-- capabilities:end -->/.exec(readme)?.[1];
  assert.equal(section, capabilityTable(capabilities), 'regenerate the README matrix with capabilityTable(capabilities)');
});

it('the README carries the current crew capabilities', () => {
  const section = /<!-- crew-capabilities:start -->\n([\s\S]*?)\n<!-- crew-capabilities:end -->/.exec(readme)?.[1];
  assert.equal(section, crewCapabilityTable(crewCapabilities), 'regenerate the README table with crewCapabilityTable(crewCapabilities)');
});
