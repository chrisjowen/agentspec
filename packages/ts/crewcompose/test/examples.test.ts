import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { parse } from 'yaml';
import { parseHandlerCatalog } from '../src/handlers.ts';
import { createLock, parseLock, serializeLock } from '../src/lock.ts';
import { DirectoryRegistry } from '../src/resolver.ts';
import { validateFile } from '../src/validate.ts';
import { ROOT } from './helpers.ts';

const registry = new DirectoryRegistry(join(ROOT, 'registry'), { defaultRegistry: 'crewcompose' });
const parsedCatalog = parseHandlerCatalog(parse(readFileSync(join(ROOT, 'examples/handlers.yaml'), 'utf8')));
const handlers = parsedCatalog.catalog;

const examples = [
  'minimal',
  'reviewer',
  'persona',
  'mcp-heavy',
  'support-desk',
  'remote-tool',
  'tiered-support',
  'coder',
  'telemetry',
  'memory-desk',
  'long-researcher',
  'pr-reviewer',
  'trip-planner',
  'claims-assistant',
];

describe('examples', () => {
  it('ships a valid handler catalogue', () => {
    assert.deepEqual(parsedCatalog.issues, []);
    assert.ok(handlers);
  });

  for (const name of examples) {
    const dir = join(ROOT, 'examples', name);
    const lockPath = join(dir, 'config.lock');

    it(`${name} is valid`, async () => {
      const lock = existsSync(lockPath) ? parseLock(readFileSync(lockPath, 'utf8')) : undefined;
      const result = await validateFile(join(dir, 'config.yaml'), { registry, handlers, lock });
      assert.deepEqual(result.diagnostics, []);
      assert.equal(result.valid, true);
      assert.equal(result.handlersChecked, true);
    });

    if (existsSync(lockPath)) {
      it(`${name} config.lock is up to date`, async () => {
        const doc = parse(readFileSync(join(dir, 'config.yaml'), 'utf8'));
        const previous = parseLock(readFileSync(lockPath, 'utf8'));
        const { lock, diagnostics } = await createLock(doc, { baseDir: dir, registry, previous });
        assert.deepEqual(diagnostics, []);
        assert.equal(serializeLock(lock), readFileSync(lockPath, 'utf8'));
      });
    }
  }

  it('the reviewer sub-agent is itself a valid agent', async () => {
    const result = await validateFile(join(ROOT, 'examples/reviewer/agents/test-runner.yaml'), { handlers });
    assert.deepEqual(result.diagnostics, []);
  });

  it('the persona example loads both sample extensions', async () => {
    const lock = parseLock(readFileSync(join(ROOT, 'examples/persona/config.lock'), 'utf8'));
    const result = await validateFile(join(ROOT, 'examples/persona/config.yaml'), { registry, lock });
    assert.deepEqual(
      result.extensions.map((e) => [e.id, e.version, e.blocks]),
      [
        ['persona', '1.0.0', ['persona']],
        ['emoji', '1.0.0', ['emoji']],
      ],
    );
  });
});
