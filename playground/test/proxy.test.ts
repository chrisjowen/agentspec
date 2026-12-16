import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { Ledger } from '../src/ledger.ts';
import { findModel } from '../src/models.ts';
import { MeteringProxy, type Usage } from '../src/proxy.ts';

interface Seen {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

/** A stand-in for OpenRouter: records each request and answers with the next canned response. */
function upstream(responses: (() => Response)[]): { fetch: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const fake = async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return responses.shift()!();
  };
  return { fetch: fake as typeof fetch, seen };
}

const json = (body: unknown) => () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const sse = (events: unknown[]) => () =>
  new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });

const haiku = findModel('anthropic/claude-haiku-5.5')!;

describe('MeteringProxy', () => {
  let proxy: MeteringProxy;
  let ledger: Ledger;
  let fake: ReturnType<typeof upstream>;
  let token: string;

  before(async () => {
    ledger = new Ledger({ capUsd: 1 });
    fake = upstream([]);
    proxy = new MeteringProxy({ apiKey: 'sk-or-real', ledger, fetch: fake.fetch, maxOutputTokens: 1000, maxBodyBytes: 4096 });
    await proxy.listen();
    token = proxy.register({ model: haiku, onUsage: () => {} });
  });
  after(() => proxy.close());

  const post = (path: string, body: unknown, headers: Record<string, string> = { authorization: `Bearer ${token}` }) =>
    fetch(`${proxy.base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

  it('refuses requests without a session token', async () => {
    const res = await post('/openai/chat/completions', { model: 'x' }, { authorization: 'Bearer sk-or-guess' });
    assert.equal(res.status, 401);
    assert.equal(fake.seen.length, 0);
  });

  it('serves only the harness routes', async () => {
    assert.equal((await post('/openai/models', {})).status, 404);
    assert.equal((await fetch(`${proxy.base}/openai/chat/completions`)).status, 404);
  });

  it('swaps in the real key, keeps the model on the list and caps the output (OpenAI shape)', async () => {
    const responses = [json({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 100, cost: 0.0123 } })];
    const proxied = upstream(responses);
    const p = new MeteringProxy({ apiKey: 'sk-or-real', ledger: new Ledger({ capUsd: 1 }), fetch: proxied.fetch, maxOutputTokens: 1000 });
    await p.listen();
    const got: Usage[] = [];
    const t = p.register({ model: haiku, onUsage: (u) => got.push(u) });
    try {
      const res = await fetch(`${p.base}/openai/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'openai/o1-pro', max_tokens: 50_000, messages: [] }),
      });
      assert.equal(res.status, 200);
      const seen = proxied.seen[0]!;
      assert.equal(seen.url, 'https://openrouter.ai/api/v1/chat/completions');
      assert.equal(seen.headers.authorization, 'Bearer sk-or-real');
      assert.ok(!JSON.stringify(seen.headers).includes(t), 'the session token is not forwarded');
      assert.equal(seen.body.model, 'anthropic/claude-haiku-5.5', 'a model off the list is replaced by the session model');
      assert.equal(seen.body.max_tokens, 1000);
      assert.deepEqual(got, [{ model: 'anthropic/claude-haiku-5.5', inputTokens: 1000, outputTokens: 100, costUsd: 0.0123 }]);
    } finally {
      await p.close();
    }
  });

  it('meters an Anthropic event stream from its token counts and passes it through unchanged', async () => {
    const events = [
      { type: 'message_start', message: { usage: { input_tokens: 2000, cache_read_input_tokens: 0, output_tokens: 1 } } },
      { type: 'content_block_delta', delta: { text: 'hi' } },
      { type: 'message_delta', usage: { output_tokens: 400 } },
    ];
    const proxied = upstream([sse(events)]);
    const l = new Ledger({ capUsd: 1 });
    const p = new MeteringProxy({ apiKey: 'sk-or-real', ledger: l, fetch: proxied.fetch });
    await p.listen();
    const got: Usage[] = [];
    const t = p.register({ model: haiku, onUsage: (u) => got.push(u) });
    try {
      const res = await fetch(`${p.base}/anthropic/v1/messages`, {
        method: 'POST',
        headers: { 'x-api-key': t, 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: 'anthropic/claude-haiku-5.5', stream: true, max_tokens: 64_000, thinking: { type: 'enabled', budget_tokens: 32_000 }, messages: [] }),
      });
      const text = await res.text();
      assert.match(text, /content_block_delta/);
      const seen = proxied.seen[0]!;
      assert.equal(seen.url, 'https://openrouter.ai/api/v1/messages');
      assert.equal(seen.headers['x-api-key'], 'sk-or-real');
      assert.equal(seen.headers['anthropic-version'], '2023-06-01');
      assert.equal(seen.body.max_tokens, 8192);
      assert.deepEqual(seen.body.thinking, { type: 'enabled', budget_tokens: 6144 });
      // 2000 in at 0.10 and 400 out at 0.50 per million.
      assert.equal(got[0]!.costUsd, (2000 * 0.1 + 400 * 0.5) / 1_000_000);
      assert.equal(l.spentUsd, got[0]!.costUsd);
    } finally {
      await p.close();
    }
  });

  it('asks OpenRouter for usage in OpenAI streams', async () => {
    const proxied = upstream([sse([{ choices: [] }, { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.5 } }])]);
    const l = new Ledger({ capUsd: 1 });
    const p = new MeteringProxy({ apiKey: 'k', ledger: l, fetch: proxied.fetch });
    await p.listen();
    const t = p.register({ model: haiku, onUsage: () => {} });
    try {
      await (await fetch(`${p.base}/openai/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${t}` }, body: JSON.stringify({ model: 'openai/gpt-5-mini', stream: true, messages: [] }) })).text();
      assert.deepEqual(proxied.seen[0]!.body.stream_options, { include_usage: true });
      assert.equal(l.spentUsd, 0.5);
    } finally {
      await p.close();
    }
  });

  it('refuses every model call once the daily cap is spent', async () => {
    const proxied = upstream([]);
    const l = new Ledger({ capUsd: 1 });
    l.record(1);
    const p = new MeteringProxy({ apiKey: 'k', ledger: l, fetch: proxied.fetch });
    await p.listen();
    const t = p.register({ model: haiku, onUsage: () => {} });
    try {
      const res = await fetch(`${p.base}/anthropic/v1/messages`, { method: 'POST', headers: { 'x-api-key': t }, body: JSON.stringify({ model: 'anthropic/claude-haiku-5.5', messages: [] }) });
      assert.equal(res.status, 402);
      assert.match(((await res.json()) as { error: { message: string } }).error.message, /daily spend cap/);
      assert.equal(proxied.seen.length, 0);
    } finally {
      await p.close();
    }
  });

  it('refuses oversized and non-JSON bodies', async () => {
    assert.equal((await post('/openai/chat/completions', { messages: 'x'.repeat(5000) })).status, 413);
    const res = await fetch(`${proxy.base}/openai/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: 'not json' });
    assert.equal(res.status, 400);
  });

  it('forgets a token once its session ends', async () => {
    const t = proxy.register({ model: haiku, onUsage: () => {} });
    proxy.unregister(t);
    assert.equal((await post('/openai/chat/completions', {}, { authorization: `Bearer ${t}` })).status, 401);
  });
});
