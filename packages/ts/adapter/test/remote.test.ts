import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { stringify } from 'yaml';
import { ScriptedModel, startFakeRemote, type FakeRemote } from '../src/conformance/index.ts';
import { connectRemote, RemoteAgentError, taskArgument, type McpToolClient, type RemoteEvent } from '../src/remote.ts';
import { createAgent } from '../src/runtime.ts';
import { referenceAdapter } from './reference-adapter.ts';

describe('remote agents', () => {
  let remote: FakeRemote;
  before(async () => {
    remote = await startFakeRemote();
  });
  after(() => remote.stop());

  it('reads the A2A card and its capabilities, and keeps the conversation', async () => {
    const connection = await connectRemote({ protocol: 'a2a', card: `${remote.url}/.well-known/agent-card.json`, bearer: 'tok', headers: {} });
    assert.equal(connection.name, 'fake-research');
    assert.equal(connection.capabilities.streaming, true);
    const first = await connection.send('Widgets?');
    assert.match(first.text, /^Remote findings on "Widgets\?"/);
    assert.ok(first.contextId);
    await connection.send('And gadgets?', { contextId: first.contextId });
    const received = await remote.received();
    assert.deepEqual(received.slice(-2).map((r) => [r.method, r.auth, r.contextId]), [
      ['message/send', 'Bearer tok', first.contextId],
      ['message/send', 'Bearer tok', first.contextId],
    ]);
  });

  it('streams an A2A reply in chunks', async () => {
    const connection = await connectRemote({ protocol: 'a2a', card: `${remote.url}/.well-known/agent-card.json`, headers: {} });
    const deltas: string[] = [];
    let final = '';
    for await (const event of connection.stream('Stream it')) {
      if (event.type === 'delta') deltas.push(event.text);
      else final = event.reply.text;
    }
    assert.equal(deltas.length, 2);
    assert.equal(deltas.join(''), final);
    assert.match(final, /Stream it/);
  });

  it('keeps a present null data part as structured output while streaming an A2A reply', async () => {
    const events = [
      { jsonrpc: '2.0', id: 1, result: { kind: 'status-update', taskId: 't1', contextId: 'c1', status: { state: 'working' }, final: false } },
      { jsonrpc: '2.0', id: 1, result: { kind: 'artifact-update', taskId: 't1', contextId: 'c1', artifact: { artifactId: 'answer', parts: [{ kind: 'data', data: null }] }, append: false } },
      { jsonrpc: '2.0', id: 1, result: { kind: 'status-update', taskId: 't1', contextId: 'c1', status: { state: 'completed' }, final: true } },
    ];
    const sse = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');
    const connection = await connectRemote(
      { protocol: 'a2a', card: 'https://example.invalid/card.json', headers: {} },
      {
        fetch: async (input: RequestInfo | URL) =>
          String(input).endsWith('/card.json')
            ? new Response(JSON.stringify({ url: '/a2a', capabilities: { streaming: true } }), { headers: { 'content-type': 'application/json' } })
            : new Response(sse, { headers: { 'content-type': 'text/event-stream' } }),
      },
    );
    let done: RemoteEvent | undefined;
    for await (const event of connection.stream('null please')) if (event.type === 'done') done = event;
    assert.ok(done?.type === 'done');
    assert.equal(done.reply.output, null);
  });

  it('fails at connect time when the card cannot be read', async () => {
    await assert.rejects(connectRemote({ protocol: 'a2a', card: `${remote.url}/nope.json`, headers: {} }), RemoteAgentError);
  });

  it('posts JSON to a plain HTTP agent', async () => {
    const connection = await connectRemote({ protocol: 'http', url: `${remote.url}/http`, headers: { 'X-Team': 'a' } });
    const reply = await connection.send('Plain HTTP');
    assert.match(reply.text, /Plain HTTP/);
    assert.ok(reply.contextId);
  });

  it('treats a present null "output" from a plain HTTP agent as its structured output, not an error', async () => {
    const connection = await connectRemote(
      { protocol: 'http', url: 'https://example.invalid/http', headers: {} },
      { fetch: async () => new Response(JSON.stringify({ output: null }), { headers: { 'content-type': 'application/json' } }) },
    );
    const reply = await connection.send('null please');
    assert.equal(reply.text, 'null');
    assert.equal(reply.output, null);
  });

  it('still refuses a plain HTTP agent that answers JSON with no "output" key at all', async () => {
    const connection = await connectRemote(
      { protocol: 'http', url: 'https://example.invalid/http', headers: {} },
      { fetch: async () => new Response(JSON.stringify({ status: 'ok' }), { headers: { 'content-type': 'application/json' } }) },
    );
    await assert.rejects(connection.send('no output'), /answered JSON without an "output"/);
  });

  it('calls one MCP tool with the task in its argument', async () => {
    const calls: unknown[] = [];
    const client: McpToolClient = {
      listTools: async () => [{ name: 'research', description: 'Researches.', inputSchema: { type: 'object', properties: { topic: { type: 'string' }, depth: { type: 'integer' } }, required: ['topic'] } }],
      callTool: async (name, args) => {
        calls.push([name, args]);
        return { text: 'researched', isError: false };
      },
      close: async () => {},
    };
    const connection = await connectRemote({ protocol: 'mcp', url: 'https://mcp.example.com', tool: 'research', headers: {} }, { mcp: async () => client });
    assert.equal(connection.description, 'Researches.');
    assert.equal((await connection.send('widgets')).text, 'researched');
    assert.deepEqual(calls, [['research', { topic: 'widgets' }]]);
    await assert.rejects(connectRemote({ protocol: 'mcp', url: 'https://mcp.example.com', tool: 'other', headers: {} }, { mcp: async () => client }), /has no tool "other"/);
  });

  it('picks the argument an MCP tool takes its task in', () => {
    assert.equal(taskArgument({ properties: { q: { type: 'string' } }, required: ['q'] }), 'q');
    assert.equal(taskArgument({ properties: { prompt: { type: 'string' }, n: { type: 'integer' } } }), 'prompt');
    assert.equal(taskArgument({ properties: { a: { type: 'string' }, b: { type: 'string' } }, required: ['a', 'b'] }), undefined);
  });

  it('binds a remote agent tool in an agent/v1 file, refusing a missing secret at load time', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'crewcompose-remote-tool-'));
    writeFileSync(
      join(dir, 'config.yaml'),
      stringify({
        spec: 'agent/v1',
        name: 'remote-tool',
        prompt: 'x',
        tools: { research: { type: 'agent', description: 'Research.', remote: { protocol: 'a2a', card: `${remote.url}/.well-known/agent-card.json`, auth: { bearer: '${secret:NOPE}' } } } },
      }),
    );
    await assert.rejects(createAgent(join(dir, 'config.yaml'), { adapter: referenceAdapter(new ScriptedModel()), secrets: () => undefined }), /missing secrets NOPE/);
  });
});
