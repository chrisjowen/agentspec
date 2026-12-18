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
  const dir = mkdtempSync(join(tmpdir(), 'crewcompose-mlops-test-'));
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

export interface Request {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: any;
}

/** A fake fetch: records each request and answers from `route` (status, JSON body). */
export function fakeFetch(route: (request: Request) => [number, unknown]) {
  const requests: Request[] = [];
  const fetch: typeof globalThis.fetch = (async (input: string | URL | globalThis.Request, init: RequestInit = {}) => {
    const request: Request = {
      method: init.method ?? 'GET',
      url: String(input),
      headers: Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])),
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    };
    requests.push(request);
    const [status, body] = route(request);
    return new Response(body === undefined ? '' : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof globalThis.fetch;
  return { fetch, requests };
}
