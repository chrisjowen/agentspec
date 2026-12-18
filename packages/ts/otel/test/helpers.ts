import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HarnessAdapter, TokenUsage } from '@crewcompose/adapter';
import { referenceAdapter, ScriptedModel, type ScriptStep } from '@crewcompose/adapter/conformance';
import { DirectoryRegistry } from 'crewcompose';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
export const registry = new DirectoryRegistry(join(ROOT, 'registry'), { defaultRegistry: 'crewcompose' });

/** A temporary directory populated with the given files (path → text). */
export function tempDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'crewcompose-otel-test-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

/** The reference harness over a scripted model, reporting `usage` and `costUsd` for every turn. */
export function harness(steps: ScriptStep[], usage: TokenUsage = { model: 'claude-test-1', inputTokens: 12, outputTokens: 5 }, costUsd = 0.01): HarnessAdapter {
  const model = new ScriptedModel();
  model.push(steps);
  const inner = referenceAdapter(model);
  return {
    ...inner,
    async createSession(plan) {
      const session = await inner.createSession(plan);
      return { send: async (input) => ({ ...(await session.send(input)), usage, costUsd }), close: () => session.close() };
    },
  };
}
