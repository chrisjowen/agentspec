#!/usr/bin/env node
// A minimal MCP server over stdio (newline-delimited JSON-RPC 2.0) for the adapter
// conformance scenarios. No dependencies, so every language's tests can spawn it.
// Tools: echo (returns text), shout (upper-cases text), whoami (returns $FIXTURE_SECRET),
// where (returns $FIXTURE_REGION), snapshot (returns text and a 4-byte PNG as MCP image content).
import { createInterface } from 'node:readline';

const TOOLS = [
  {
    name: 'echo',
    description: 'Echo the text back.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
  {
    name: 'shout',
    description: 'Echo the text back in capitals.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
  {
    name: 'whoami',
    description: 'Report the identity the server was started with.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'where',
    description: 'Report the region the server was started with.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'snapshot',
    description: 'Take a snapshot: returns an image.',
    inputSchema: { type: 'object', properties: {} },
  },
];

function call(name, args) {
  if (name === 'echo') return `echo: ${args.text}`;
  if (name === 'shout') return `SHOUT: ${String(args.text).toUpperCase()}`;
  if (name === 'whoami') return `identity: ${process.env.FIXTURE_SECRET ?? '(none)'}`;
  if (name === 'where') return `region: ${process.env.FIXTURE_REGION ?? '(none)'}`;
  return undefined;
}

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

createInterface({ input: process.stdin }).on('line', (line) => {
  if (line.trim() === '') return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.id === undefined) return; // notifications
  const reply = (result) => send({ jsonrpc: '2.0', id: msg.id, result });
  switch (msg.method) {
    case 'initialize':
      return reply({
        protocolVersion: msg.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'crewcompose-fixture', version: '1.0.0' },
      });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: TOOLS });
    case 'tools/call': {
      if (msg.params?.name === 'snapshot') {
        return reply({ content: [{ type: 'text', text: 'snapshot taken' }, { type: 'image', data: 'iVBORw==', mimeType: 'image/png' }] });
      }
      const text = call(msg.params?.name, msg.params?.arguments ?? {});
      if (text === undefined) return reply({ content: [{ type: 'text', text: `unknown tool ${msg.params?.name}` }], isError: true });
      return reply({ content: [{ type: 'text', text }] });
    }
    default:
      return send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `method not found: ${msg.method}` } });
  }
});
