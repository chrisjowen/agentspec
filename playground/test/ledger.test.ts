import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { Ledger, utcDay } from '../src/ledger.ts';
import { chooseModel, priceOf, findModel } from '../src/models.ts';

describe('Ledger', () => {
  it('closes once the day spends its cap', () => {
    const ledger = new Ledger({ capUsd: 1 });
    assert.ok(ledger.open);
    ledger.record(0.6);
    assert.ok(ledger.open);
    ledger.record(0.4);
    assert.equal(ledger.open, false);
    assert.equal(ledger.spentUsd, 1);
  });

  it('ignores zero, negative and non-numeric costs', () => {
    const ledger = new Ledger({ capUsd: 1 });
    ledger.record(0);
    ledger.record(-5);
    ledger.record(Number.NaN);
    assert.equal(ledger.spentUsd, 0);
  });

  it('reopens on the next UTC day', () => {
    let now = Date.parse('2026-12-16T23:59:00Z');
    const ledger = new Ledger({ capUsd: 1, now: () => now });
    ledger.record(2);
    assert.equal(ledger.open, false);
    now = Date.parse('2026-12-17T00:00:01Z');
    assert.ok(ledger.open);
    assert.equal(ledger.spentUsd, 0);
  });

  it("keeps today's spend across a restart, but not yesterday's", () => {
    const path = join(mkdtempSync(join(tmpdir(), 'ledger-')), 'nested/spend.json');
    let now = Date.parse('2026-12-16T10:00:00Z');
    new Ledger({ capUsd: 10, path, now: () => now }).record(3.5);
    assert.equal(new Ledger({ capUsd: 10, path, now: () => now }).spentUsd, 3.5);
    now = Date.parse('2026-12-17T10:00:00Z');
    assert.equal(new Ledger({ capUsd: 10, path, now: () => now }).spentUsd, 0);
  });

  it('names days in UTC', () => {
    assert.equal(utcDay(Date.parse('2026-12-16T23:30:00-05:00')), '2026-12-17');
  });
});

describe('models', () => {
  it('prices calls per million tokens', () => {
    assert.equal(priceOf(findModel('anthropic/claude-haiku-5.5')!, 1_000_000, 1_000_000), 0.6);
  });

  it('follows model.prefer, skipping families a harness cannot serve', () => {
    const choice = chooseModel({ prefer: ['gpt-5', 'claude-haiku'] }, 'claude-agent-sdk', undefined);
    assert.ok(typeof choice !== 'string');
    assert.equal(choice.model.id, 'anthropic/claude-haiku-5.5');
    const pi = chooseModel({ prefer: ['gpt-5', 'claude-haiku'] }, 'pi', undefined);
    assert.ok(typeof pi !== 'string');
    assert.equal(pi.model.id, 'openai/gpt-5-mini');
  });

  it('refuses a non-Claude model on the Claude Agent SDK, and models it does not offer', () => {
    assert.match(String(chooseModel(undefined, 'claude-agent-sdk', 'openai/gpt-5-mini')), /Claude models only/);
    assert.match(String(chooseModel({ prefer: ['gpt-5'] }, 'claude-agent-sdk', undefined)), /none of model.prefer/);
    assert.match(String(chooseModel(undefined, 'pi', 'openai/o1-pro')), /not offered/);
  });

  it('uses the default model when the agent states no preference', () => {
    const choice = chooseModel(undefined, 'deepagents', undefined);
    assert.ok(typeof choice !== 'string');
    assert.equal(choice.family, 'default');
  });
});
