import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { webSearch } from '../src/host.ts';
import { Ledger } from '../src/ledger.ts';
import { findModel } from '../src/models.ts';
import { MeteringProxy, type Usage } from '../src/proxy.ts';

const context = { sessionId: 's', agent: 'researcher', params: {} };
const citation = (url: string, title: string, content: string) => ({ type: 'url_citation', url_citation: { url, title, content, start_index: 0, end_index: 0 } });

/** OpenRouter answering a web-plugin call: sources as url_citation annotations, and the cost. */
function openRouter(seen: Record<string, unknown>[]): typeof fetch {
  return (async (_url: string | URL | Request, init?: RequestInit) => {
    seen.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const body = {
      choices: [{ message: { content: null, annotations: [citation('https://go.dev/doc/go1compat', 'Go 1 compatibility', 'The   Go 1\npromise.'), citation('https://go.dev/doc/go1compat', 'dup', 'x'), citation('https://docs.rs/clap', 'clap', 'Argument parser.')] } }],
      usage: { prompt_tokens: 4000, completion_tokens: 16, cost: 0.0074 },
    };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

describe('search_web', () => {
  it("returns OpenRouter's web results as sources, metered to the session and the day", async () => {
    const seen: Record<string, unknown>[] = [];
    const ledger = new Ledger({ capUsd: 10 });
    const proxy = new MeteringProxy({ apiKey: 'sk-or-real', ledger, fetch: openRouter(seen) });
    await proxy.listen();
    const usages: Usage[] = [];
    const token = proxy.register({ model: findModel('anthropic/claude-haiku-5.5')!, onUsage: (u) => usages.push(u) });
    try {
      const search = webSearch(proxy.base, token, 'anthropic/claude-haiku-5.5');
      const result = await search({ q: 'go compatibility' }, context);
      assert.deepEqual(result, {
        query: 'go compatibility',
        engine: 'OpenRouter web search (Exa)',
        results: [
          { title: 'Go 1 compatibility', url: 'https://go.dev/doc/go1compat', snippet: 'The Go 1 promise.' },
          { title: 'clap', url: 'https://docs.rs/clap', snippet: 'Argument parser.' },
        ],
      });
      assert.deepEqual(seen[0]!.plugins, [{ id: 'web', engine: 'exa', max_results: 5 }]);
      assert.deepEqual(usages, [{ model: 'anthropic/claude-haiku-5.5', inputTokens: 4000, outputTokens: 16, costUsd: 0.0074, search: true }]);
      assert.equal(ledger.spentUsd, 0.0074);
    } finally {
      await proxy.close();
    }
  });

  it('stops at the per-turn limit without calling OpenRouter', async () => {
    const seen: Record<string, unknown>[] = [];
    let left = 1;
    const search = webSearch('http://unused', 't', 'm', { fetch: openRouter(seen), allow: () => (left-- > 0 ? undefined : 'no more searches this turn') });
    await search({ q: 'one' }, context);
    assert.deepEqual(await search({ q: 'two' }, context), { error: 'no more searches this turn' });
    assert.equal(seen.length, 1);
  });

  it('refuses an empty query and reports a failed search', async () => {
    const failing = (async () => new Response(JSON.stringify({ error: { message: 'cap reached' } }), { status: 402 })) as typeof fetch;
    const search = webSearch('http://unused', 't', 'm', { fetch: failing });
    assert.deepEqual(await search({ q: '  ' }, context), { error: 'give a search query in q' });
    assert.deepEqual(await search({ query: 'x' }, context), { error: 'web search failed: cap reached' });
  });
});
