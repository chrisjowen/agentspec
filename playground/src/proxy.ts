import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Ledger } from './ledger.ts';
import { findModel, priceOf, type PlaygroundModel } from './models.ts';

/** One model call, as the proxy metered it. */
export interface Usage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  /** True for a call that ran OpenRouter's web search (the `web` plugin). */
  search?: boolean;
}

/** A playground session's harnesses, as the proxy knows them: by the token they present. */
export interface ProxyClient {
  /** The model a request for anything outside the playground's list is sent to. */
  model: PlaygroundModel;
  onUsage(usage: Usage): void;
}

export interface ProxyOptions {
  /** The OpenRouter key. Only the proxy holds it; harnesses get a per-session token instead. */
  apiKey: string;
  ledger: Ledger;
  /** Default `https://openrouter.ai/api`. */
  upstream?: string | undefined;
  /** Every call's output is capped at this many tokens. Default 8192. */
  maxOutputTokens?: number | undefined;
  /** Largest request body accepted from a harness, in bytes. Default 4 MiB. */
  maxBodyBytes?: number | undefined;
  fetch?: typeof fetch | undefined;
}

/** The routes harnesses use, and where each goes on OpenRouter. */
const ROUTES: Record<string, { upstream: string; api: 'anthropic' | 'openai'; metered: boolean }> = {
  '/anthropic/v1/messages': { upstream: '/v1/messages', api: 'anthropic', metered: true },
  '/anthropic/v1/messages/count_tokens': { upstream: '/v1/messages/count_tokens', api: 'anthropic', metered: false },
  '/openai/chat/completions': { upstream: '/v1/chat/completions', api: 'openai', metered: true },
};

/** The most one web search (five results) costs on OpenRouter, for when it reports no cost. */
const WEB_SEARCH_MAX_USD = 0.02;

const FORWARDED_HEADERS = ['content-type', 'accept', 'anthropic-version', 'anthropic-beta'];

/** Token counts and any cost OpenRouter reported, gathered from a JSON body or an event stream. */
class Meter {
  inputTokens = 0;
  outputTokens = 0;
  reportedCost: number | undefined;

  take(value: unknown): void {
    if (typeof value !== 'object' || value === null) return;
    const v = value as Record<string, unknown>;
    // Anthropic: message_start carries the input usage, message_delta the running output count.
    if (v.type === 'message_start') this.take((v.message as Record<string, unknown> | undefined) ?? {});
    const usage = v.usage as Record<string, unknown> | undefined;
    if (!usage || typeof usage !== 'object') return;
    const num = (key: string) => (typeof usage[key] === 'number' ? (usage[key] as number) : undefined);
    const input = (num('input_tokens') ?? 0) + (num('cache_creation_input_tokens') ?? 0) + (num('cache_read_input_tokens') ?? 0);
    if (input > 0) this.inputTokens = input;
    if (num('prompt_tokens') !== undefined) this.inputTokens = num('prompt_tokens')!;
    const output = num('output_tokens') ?? num('completion_tokens');
    if (output !== undefined) this.outputTokens = output;
    if (num('cost') !== undefined) this.reportedCost = num('cost');
  }

  /** Feed a chunk of a server-sent event stream. */
  #pending = '';
  feed(text: string): void {
    this.#pending += text;
    let newline: number;
    while ((newline = this.#pending.indexOf('\n')) >= 0) {
      const line = this.#pending.slice(0, newline).trim();
      this.#pending = this.#pending.slice(newline + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '' || data === '[DONE]') continue;
      try {
        this.take(JSON.parse(data));
      } catch {
        // Not JSON: nothing to meter.
      }
    }
  }
}

/**
 * The only way out to OpenRouter. Harnesses point their base URL here with a per-session
 * token; the proxy swaps in the real key, keeps every call to the playground's models,
 * caps its output, refuses everything once the day's spend cap is reached, and meters
 * what each call cost.
 */
export class MeteringProxy {
  readonly #options: ProxyOptions;
  readonly #clients = new Map<string, ProxyClient>();
  #server: Server | undefined;
  #base: string | undefined;

  constructor(options: ProxyOptions) {
    this.#options = options;
  }

  /** Listen on a free loopback port; resolves to the proxy's base URL. */
  async listen(): Promise<string> {
    const server = createServer((req, res) => {
      this.#handle(req, res).catch((error: unknown) => {
        if (!res.headersSent) this.#fail(res, 502, `proxy error: ${(error as Error).message}`);
        else res.destroy();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    this.#server = server;
    this.#base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return this.#base;
  }

  get base(): string {
    if (!this.#base) throw new Error('the proxy is not listening');
    return this.#base;
  }

  /** A token for one session's harnesses. */
  register(client: ProxyClient): string {
    const token = `pg-${randomBytes(24).toString('hex')}`;
    this.#clients.set(token, client);
    return token;
  }

  unregister(token: string): void {
    this.#clients.delete(token);
  }

  async close(): Promise<void> {
    const server = this.#server;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  #fail(res: ServerResponse, status: number, message: string): void {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: status === 402 ? 'budget_exceeded' : 'invalid_request_error', message } }));
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? '').split('?')[0]!;
    const route = ROUTES[path];
    if (req.method !== 'POST' || !route) return this.#fail(res, 404, `not a playground route: ${req.method} ${path}`);

    const bearer = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization ?? ''))?.[1];
    const token = String(req.headers['x-api-key'] ?? '') || bearer || '';
    const client = this.#clients.get(token);
    if (!client) return this.#fail(res, 401, 'unknown or expired playground session');

    const limit = this.#options.maxBodyBytes ?? 4 * 1024 * 1024;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > limit) return this.#fail(res, 413, 'request too large');
      chunks.push(chunk as Buffer);
    }
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    } catch {
      return this.#fail(res, 400, 'the request body is not JSON');
    }

    if (route.metered && !this.#options.ledger.open) {
      return this.#fail(res, 402, "the playground's daily spend cap is reached; it reopens at 00:00 UTC");
    }
    const model = findModel(String(body.model ?? '')) ?? client.model;
    const search = Array.isArray(body.plugins) && body.plugins.some((p) => (p as { id?: unknown })?.id === 'web');
    body.model = model.id;
    if (route.metered) this.#clamp(body, route.api);

    const headers: Record<string, string> = { authorization: `Bearer ${this.#options.apiKey}`, 'accept-encoding': 'identity', 'http-referer': 'https://crewcompose.chrisjowen.net/playground', 'x-title': 'crewcompose playground' };
    for (const name of FORWARDED_HEADERS) {
      const value = req.headers[name];
      if (typeof value === 'string') headers[name] = value;
    }
    if (route.api === 'anthropic') headers['x-api-key'] = this.#options.apiKey;

    const abort = new AbortController();
    res.on('close', () => abort.abort());
    const upstream = await (this.#options.fetch ?? fetch)(`${this.#options.upstream ?? 'https://openrouter.ai/api'}${route.upstream}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: abort.signal,
    });

    res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' });
    const meter = new Meter();
    const streaming = (upstream.headers.get('content-type') ?? '').includes('text/event-stream');
    const decoder = new TextDecoder();
    let text = '';
    if (upstream.body) {
      for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) {
        res.write(chunk);
        const piece = decoder.decode(chunk, { stream: true });
        if (streaming) meter.feed(piece);
        else text += piece;
      }
    }
    res.end();
    if (!route.metered || !upstream.ok) return;
    if (!streaming) {
      try {
        meter.take(JSON.parse(text));
      } catch {
        // Unparseable: priced from nothing, so recorded as free below unless tokens were seen.
      }
    }
    // OpenRouter's reported cost includes any web search; without it, assume the most a search costs.
    const costUsd = meter.reportedCost ?? priceOf(model, meter.inputTokens, meter.outputTokens) + (search ? WEB_SEARCH_MAX_USD : 0);
    this.#options.ledger.record(costUsd);
    client.onUsage({ model: model.id, inputTokens: meter.inputTokens, outputTokens: meter.outputTokens, costUsd, ...(search ? { search } : {}) });
  }

  /** Cap the call's output, and keep any thinking budget inside it. */
  #clamp(body: Record<string, unknown>, api: 'anthropic' | 'openai'): void {
    const cap = this.#options.maxOutputTokens ?? 8192;
    const clamp = (key: string) => {
      const value = body[key];
      if (typeof value === 'number') body[key] = Math.min(value, cap);
    };
    if (api === 'anthropic') {
      body.max_tokens = typeof body.max_tokens === 'number' ? Math.min(body.max_tokens, cap) : cap;
      const thinking = body.thinking as { type?: string; budget_tokens?: number } | undefined;
      if (thinking?.type === 'enabled' && typeof thinking.budget_tokens === 'number' && thinking.budget_tokens >= (body.max_tokens as number)) {
        thinking.budget_tokens = Math.max(1024, (body.max_tokens as number) - 2048);
      }
    } else {
      clamp('max_tokens');
      clamp('max_completion_tokens');
      if (body.max_tokens === undefined && body.max_completion_tokens === undefined) body.max_tokens = cap;
      if (body.stream === true) body.stream_options = { ...(body.stream_options as object | undefined), include_usage: true };
      body.usage = { include: true };
    }
  }
}
