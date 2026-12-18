import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { checkLocale } from './catalogue.ts';
import { HARNESSES, isHarness } from './harness.ts';
import { MODELS } from './models.ts';
import { uploadedParts } from './media.ts';
import { LIMITS, RequestError } from './sandbox.ts';
import type { Playground, RunRequest, StreamEvent } from './session.ts';

const PREFIX = '/api/playground';

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

async function readJson(req: IncomingMessage, limit: number = LIMITS.bodyBytes): Promise<Record<string, unknown>> {
  const tooLarge = () => new RequestError(limit >= 1024 * 1024 ? `requests are limited to ${Math.round(limit / (1024 * 1024))} MB` : `requests are limited to ${limit / 1024} KB`, 413);
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > limit) throw tooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw tooLarge();
    chunks.push(chunk as Buffer);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch {
    throw new RequestError('the body must be a JSON object');
  }
}

function runRequest(body: Record<string, unknown>): RunRequest {
  if (!isHarness(body.harness)) throw new RequestError(`harness must be one of ${HARNESSES.join(', ')}`);
  if (body.model !== undefined && body.model !== null && typeof body.model !== 'string') throw new RequestError('model must be a string');
  const locale = checkLocale(body.locale);
  return {
    files: body.files,
    entry: body.entry,
    harness: body.harness,
    ...(typeof body.model === 'string' && body.model !== '' ? { model: body.model } : {}),
    ...(locale !== undefined ? { locale } : {}),
  };
}

/**
 * The playground's HTTP API, under /api/playground. Same origin as the site, so no CORS.
 *
 *   GET    /status                          whether runs are open, today's spend and the cap, the models
 *   POST   /check                           validate and bind a file set; nothing runs. The answer
 *                                           carries the entry's `catalogue` (title, tags, starter prompts)
 *   POST   /sessions                        open a session (422 with the problems when it cannot run)
 *   POST   /sessions/:id/turns              run one turn, `{ text, parts? }` or `{ starter: id | index }`
 *                                           (a starter prompt, sent as an ordinary user turn with its
 *                                           params); the response streams NDJSON events
 *   POST   /sessions/:id/approvals/:ask     answer a guard's ask
 *   DELETE /sessions/:id                    close a session (also POST /sessions/:id/close, for sendBeacon)
 */
export function playgroundServer(playground: Playground, options: { live: boolean }): Server {
  return createServer((req, res) => {
    handle(playground, options, req, res).catch((error: unknown) => {
      if (res.headersSent) return void res.end();
      if (error instanceof RequestError) return send(res, error.status, { error: error.message });
      console.error(error);
      send(res, 500, { error: 'the playground hit an internal error' });
    });
  });
}

async function handle(playground: Playground, options: { live: boolean }, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const path = (req.url ?? '/').split('?')[0]!;
  if (path === '/healthz') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    return void res.end('ok\n');
  }
  if (!path.startsWith(`${PREFIX}/`)) return send(res, 404, { error: 'not found' });
  const parts = path.slice(PREFIX.length + 1).split('/');
  const method = req.method ?? 'GET';
  const ledger = playground.ledger;

  if (method === 'GET' && path === `${PREFIX}/status`) {
    return send(res, 200, {
      live: options.live && ledger.open,
      configured: options.live,
      spentUsd: Math.round(ledger.spentUsd * 10_000) / 10_000,
      capUsd: ledger.capUsd,
      models: MODELS,
      harnesses: HARNESSES,
      limits: { messageChars: LIMITS.messageChars, files: LIMITS.files, fileBytes: LIMITS.fileBytes, turnsPerSession: LIMITS.turnsPerSession, searchesPerTurn: LIMITS.searchesPerTurn, crew: LIMITS.crew, media: LIMITS.media },
    });
  }
  if (method === 'POST' && path === `${PREFIX}/check`) {
    return send(res, 200, await playground.check(runRequest(await readJson(req))));
  }
  if (method === 'POST' && path === `${PREFIX}/sessions`) {
    if (!options.live) throw new RequestError('live runs are not configured on this server', 503);
    if (!ledger.open) throw new RequestError("the playground has spent today's budget; it reopens at 00:00 UTC", 402);
    const { session, check } = await playground.create(runRequest(await readJson(req)));
    if (!session) return send(res, 422, check);
    return send(res, 201, { id: session.id, ...check });
  }

  if (parts[0] !== 'sessions' || !parts[1]) return send(res, 404, { error: 'not found' });
  const session = playground.get(parts[1]);
  if (!session) return send(res, 404, { error: 'no such session (sessions close after 15 idle minutes)' });

  // DELETE, or POST .../close from navigator.sendBeacon when the page goes away.
  if ((method === 'DELETE' && parts.length === 2) || (method === 'POST' && parts.length === 3 && parts[2] === 'close')) {
    await playground.close(session.id);
    return send(res, 200, { closed: true });
  }
  if (method === 'POST' && parts.length === 4 && parts[2] === 'approvals') {
    const body = await readJson(req);
    if (typeof body.approve !== 'boolean') throw new RequestError('approve must be true or false');
    if (!session.answer(parts[3]!, body.approve)) return send(res, 404, { error: 'that question is no longer waiting' });
    return send(res, 200, { answered: true });
  }
  if (method === 'POST' && parts.length === 3 && parts[2] === 'turns') {
    // Claimed synchronously, before buffering the (up to 17 MB) body: a request that cannot run yet is
    // refused without being read, and nothing else can claim this session or the server-wide cap while
    // this request's body is still arriving.
    playground.reserveTurn(session);
    try {
      const body = await readJson(req, LIMITS.turnBodyBytes);
      // A starter prompt is an ordinary user turn: its prompt is the text, and its params (if any)
      // are the agent's params, validated when the agent's session starts.
      const starter = body.starter !== undefined ? session.starter(body.starter) : undefined;
      const text = starter ? starter.prompt : (body.text ?? '');
      if (typeof text !== 'string') throw new RequestError('text must be a string');
      // Attached files are checked against the upload limits here, before the agent runs.
      const files = uploadedParts(body.parts);
      let started = false;
      const heartbeat = setInterval(() => started && res.write('{"type":"ping"}\n'), 15_000);
      const emit = (event: StreamEvent) => {
        if (!started) {
          started = true;
          res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
        }
        if (!res.writableEnded) res.write(`${JSON.stringify(event)}\n`);
      };
      try {
        await session.turn(text, emit, { params: starter?.params, files });
      } finally {
        clearInterval(heartbeat);
      }
      if (started) res.end();
    } finally {
      playground.releaseTurn(session);
    }
    return;
  }
  send(res, 404, { error: 'not found' });
}
