#!/usr/bin/env node
// A fake remote agent for the crew conformance scenarios: an A2A server (agent card,
// JSON-RPC message/send and message/stream over SSE) and a plain HTTP agent endpoint.
// No dependencies, so every language's tests can spawn it. It listens on 127.0.0.1 on
// a free port and prints `ready <base url>` on stdout.
//
//   GET  /.well-known/agent-card.json   the agent card (streaming: true)
//   POST /a2a                           A2A JSON-RPC: message/send, message/stream, tasks/get
//   POST /http                          { input, context_id } -> { output, context_id }
//   GET  /_received                     what the server was sent: [{ method, text, auth, contextId }]
//
// Every answer is `Remote findings on "<the message's first line>": <reply>`, with <reply>
// from $A2A_REPLY or a fixed sentence. A message that mentions "picture" is also answered
// with a 4-byte PNG: an A2A file part, or `parts` in the HTTP reply. The file parts a
// message carries are recorded as `files: [<mimeType>]`.
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

const REPLY = process.env.A2A_REPLY ?? 'the market grew 12% in 2026.';
const received = [];
let base = '';

const answer = (text) => `Remote findings on "${String(text).split('\n')[0].slice(0, 80)}": ${REPLY}`;
const textOf = (message) => (message?.parts ?? []).filter((p) => typeof p.text === 'string').map((p) => p.text).join('\n');
const filesOf = (message) => (message?.parts ?? []).filter((p) => p.kind === 'file').map((p) => p.file?.mimeType ?? '');
const PNG = 'iVBORw==';
const pictured = (text) => String(text).includes('picture');

function card() {
  return {
    protocolVersion: '0.3.0',
    name: 'fake-research',
    description: 'Deep research on a topic (a conformance fixture).',
    url: `${base}/a2a`,
    preferredTransport: 'JSONRPC',
    version: '1.0.0',
    capabilities: { streaming: true },
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: [{ id: 'research', name: 'Research', description: 'Researches a topic.', tags: ['research'] }],
  };
}

function task(text, contextId) {
  return {
    kind: 'task',
    id: randomUUID(),
    contextId,
    status: { state: 'completed' },
    artifacts: [
      {
        artifactId: 'answer',
        parts: [{ kind: 'text', text: answer(text) }, ...(pictured(text) ? [{ kind: 'file', file: { bytes: PNG, mimeType: 'image/png', name: 'remote.png' } }] : [])],
      },
    ],
  };
}

function readBody(request) {
  return new Promise((resolve) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => resolve(body));
  });
}

const server = createServer(async (request, response) => {
  const auth = request.headers.authorization ?? null;
  const json = (status, value) => {
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(value));
  };
  if (request.method === 'GET' && request.url === '/.well-known/agent-card.json') return json(200, card());
  if (request.method === 'GET' && request.url === '/_received') return json(200, received);
  if (request.method !== 'POST') return json(404, { error: 'not found' });

  const body = JSON.parse((await readBody(request)) || '{}');
  if (request.url === '/http') {
    const contextId = body.context_id ?? randomUUID();
    received.push({ method: 'http', text: String(body.input ?? ''), auth, contextId, files: (body.parts ?? []).filter((p) => p.type === 'file').map((p) => p.media_type) });
    const parts = pictured(body.input ?? '') ? [{ type: 'file', media_type: 'image/png', data: PNG, name: 'remote.png' }] : undefined;
    return json(200, { output: answer(body.input ?? ''), context_id: contextId, ...(parts ? { parts } : {}) });
  }
  if (request.url !== '/a2a') return json(404, { error: 'not found' });

  const { id, method, params } = body;
  if (method === 'message/send') {
    const contextId = params?.message?.contextId ?? randomUUID();
    const text = textOf(params?.message);
    received.push({ method, text, auth, contextId, files: filesOf(params?.message) });
    return json(200, { jsonrpc: '2.0', id, result: task(text, contextId) });
  }
  if (method === 'message/stream') {
    const contextId = params?.message?.contextId ?? randomUUID();
    const text = textOf(params?.message);
    received.push({ method, text, auth, contextId, files: filesOf(params?.message) });
    const full = answer(text);
    const cut = Math.floor(full.length / 2);
    const taskId = randomUUID();
    const events = [
      { kind: 'status-update', taskId, contextId, status: { state: 'working' }, final: false },
      { kind: 'artifact-update', taskId, contextId, artifact: { artifactId: 'answer', parts: [{ kind: 'text', text: full.slice(0, cut) }] }, append: false },
      { kind: 'artifact-update', taskId, contextId, artifact: { artifactId: 'answer', parts: [{ kind: 'text', text: full.slice(cut) }, ...(pictured(text) ? [{ kind: 'file', file: { bytes: PNG, mimeType: 'image/png', name: 'remote.png' } }] : [])] }, append: true, lastChunk: true },
      { kind: 'status-update', taskId, contextId, status: { state: 'completed' }, final: true },
    ];
    response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    for (const event of events) response.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id, result: event })}\n\n`);
    return response.end();
  }
  return json(200, { jsonrpc: '2.0', id, error: { code: -32601, message: `method ${method} not found` } });
});

server.listen(0, '127.0.0.1', () => {
  base = `http://127.0.0.1:${server.address().port}`;
  process.stdout.write(`ready ${base}\n`);
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
