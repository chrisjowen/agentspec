import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { DirectoryRegistry } from 'crewcompose';
import { parse } from 'yaml';
import { referenceHost } from '../evals/host.ts';
import { runEvals } from '../evals/run.ts';
import { EvalInputError } from '../evals/suite.ts';
import type { EvalHost } from '../evals/types.ts';
import { CONFORMANCE_DIR } from './scripted.ts';

/** What an eval scenario's `expected.yaml` says the run reports. */
interface EvalExpectation {
  description: string;
  /** The agent or crew file in the scenario's directory. */
  subject: string;
  /** `input`: the run must stop before anything runs (exit 2). */
  error?: 'input';
  cases?: Record<string, { passed: boolean; attempts?: number; expectations?: boolean[]; exceeded?: string[] }>;
}

/** The eval scenario directories (conformance/evals/<nn>-<name>), in order. */
export function evalScenarioDirs(dir = join(CONFORMANCE_DIR, 'evals')): string[] {
  return readdirSync(dir)
    .filter((name) => existsSync(join(dir, name, 'expected.yaml')))
    .sort()
    .map((name) => join(dir, name));
}

/**
 * The host every eval runner provides for the scenarios: the reference adapter on a scripted
 * model, the sample handlers plus `boom-judge` (a judge that always throws), and the
 * repository's sample registry for crew patterns.
 */
export function evalConformanceHost(): EvalHost {
  const host = referenceHost();
  host.handlers!.judge('boom-judge', () => {
    throw new Error('judge exploded');
  });
  return { ...host, registry: new DirectoryRegistry(resolve(CONFORMANCE_DIR, '../registry'), { defaultRegistry: 'crewcompose' }) };
}

/** Run one eval scenario, throwing an assertion error on any mismatch with its expected.yaml. */
export async function runEvalScenario(dir: string, host: EvalHost = evalConformanceHost()): Promise<void> {
  const expected = parse(readFileSync(join(dir, 'expected.yaml'), 'utf8')) as EvalExpectation;
  const path = join(dir, expected.subject);
  if (expected.error === 'input') {
    await assert.rejects(runEvals(path, { host }), EvalInputError);
    return;
  }
  const report = await runEvals(path, { host });
  for (const [id, want] of Object.entries(expected.cases ?? {})) {
    const got = report.cases.find((c) => c.id === id);
    assert.ok(got, `case ${id} was not reported`);
    const first = got.attempts[0]!;
    const detail = JSON.stringify({ expectations: first.expectations, error: first.error, result: first.result }, null, 1);
    if (want.attempts !== undefined) assert.equal(got.attempts.length, want.attempts, `${id}: attempts`);
    if (want.expectations) assert.deepEqual(first.expectations.map((e) => e.passed), want.expectations, `${id}: expectations\n${detail}`);
    if (want.exceeded) assert.deepEqual((first.limits?.exceeded ?? []).map((e) => e.split(' ')[0]), want.exceeded, `${id}: exceeded caps`);
    assert.equal(got.passed, want.passed, `${id}: passed\n${detail}`);
  }
  assert.deepEqual(report.cases.map((c) => c.id).sort(), Object.keys(expected.cases ?? {}).sort(), 'the cases reported');
}

/** Register one node:test test per eval scenario. */
export function runEvalConformance(name = 'reference', host?: () => EvalHost): void {
  describe(`${name} eval conformance`, () => {
    for (const dir of evalScenarioDirs()) {
      it(dir.replace(/^.*\//, ''), { timeout: 60_000 }, async () => {
        await runEvalScenario(dir, host?.());
      });
    }
  });
}
