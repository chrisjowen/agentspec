import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { HarnessAdapter } from '../src/adapter.ts';
import { ScriptedModel, startFakeRemote, type FakeRemote } from '../src/conformance/index.ts';
import { attachmentToPart, partToAttachment } from '../src/crew/attachments.ts';
import { LocalMemberSession } from '../src/crew/sessions.ts';
import { MediaError, ParamsError, UnsupportedFeatureError } from '../src/errors.ts';
import { HandlerRegistry } from '../src/handlers.ts';
import { decodeBase64, isParts, mediaMatches, modalityOf, normaliseInput, parseBytes, partsFromJson, partsToJson, resolveIo, type FilePart, type Part } from '../src/media.ts';
import { InMemoryMemoryProvider } from '../src/memory/providers.ts';
import { connectRemote, mcpFiles } from '../src/remote.ts';
import { createAgent } from '../src/runtime.ts';
import { referenceAdapter } from './reference-adapter.ts';
import { tempDir } from './helpers.ts';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
const png = (name?: string): FilePart => ({ type: 'file', media_type: 'image/png', data: PNG, ...(name ? { name } : {}) });

async function agentWith(yaml: string, model = new ScriptedModel(), adapter?: HarnessAdapter) {
  const dir = tempDir({ 'config.yaml': `spec: agent/v1\nname: media\nprompt: Be helpful.\n${yaml}` });
  return { model, agent: await createAgent(join(dir, 'config.yaml'), { adapter: adapter ?? referenceAdapter(model) }) };
}

describe('media helpers', () => {
  it('derives modalities and matches media type patterns', () => {
    assert.equal(modalityOf('image/png'), 'image');
    assert.equal(modalityOf('Audio/MPEG'), 'audio');
    assert.equal(modalityOf('video/mp4'), 'video');
    assert.equal(modalityOf('application/pdf'), 'file');
    assert.ok(mediaMatches('image/*', 'image/jpeg'));
    assert.ok(mediaMatches('text/plain', 'text/plain; charset=utf-8'));
    assert.ok(!mediaMatches('image/png', 'image/jpeg'));
    assert.ok(!mediaMatches('image/*', 'imagery/png'));
  });

  it('parses byte sizes in decimal units', () => {
    assert.equal(parseBytes(42), 42);
    assert.equal(parseBytes('512kb'), 512_000);
    assert.equal(parseBytes('10MB'), 10_000_000);
    assert.equal(parseBytes('1gb'), 1_000_000_000);
    assert.equal(parseBytes('7b'), 7);
    assert.throws(() => parseBytes('10 mb'));
  });

  it('applies io defaults: text in, text out', () => {
    assert.deepEqual(resolveIo(undefined), { input: { text: true }, output: { text: true } });
    assert.deepEqual(resolveIo({ input: { text: false, image: { types: ['image/png'], max_bytes: '1kb', max_parts: 2 }, audio: true, video: false } }), {
      input: { text: false, image: { types: ['image/png'], maxBytes: 1000, maxParts: 2 }, audio: {} },
      output: { text: true },
    });
  });

  it('round-trips the JSON form and refuses malformed parts', () => {
    const parts = [{ type: 'text' as const, text: 'hi' }, png('dot.png'), { type: 'file' as const, media_type: 'image/png', url: 'https://x.example/a.png' }];
    assert.deepEqual(partsFromJson(partsToJson(parts)), parts);
    assert.deepEqual(partsToJson([png()])[0], { type: 'file', media_type: 'image/png', data: 'iVBORw==' });
    assert.throws(() => normaliseInput([{ type: 'file', media_type: 'image/png' }]), MediaError);
    assert.throws(() => normaliseInput([{ type: 'file', media_type: 'image/png', data: PNG, url: 'https://x.example' }]), MediaError);
    assert.deepEqual(decodeBase64('iVBORw=='), PNG);
    assert.equal(decodeBase64('not base64!'), undefined);
    assert.equal(decodeBase64('iVBORw='), undefined);
    assert.equal(decodeBase64('A'.repeat(8_000_000))?.byteLength, 6_000_000);
    assert.ok(isParts([png()]));
    assert.ok(!isParts([{ type: 'file', media_type: 'image/png' }]), 'neither data nor url');
    assert.ok(!isParts([{ type: 'file', media_type: 'image/png', data: PNG, url: 'https://x.example/a.png' }]), 'both data and url');
  });

  it('refuses malformed base64 in a wire part or MCP tool content, instead of corrupting it', () => {
    assert.throws(() => partsFromJson([{ type: 'file', media_type: 'image/png', data: 'not base64!' }]), MediaError);
    assert.throws(() => mcpFiles([{ type: 'image', mimeType: 'image/png', data: 'not base64!' }]), MediaError);
    assert.throws(() => mcpFiles([{ type: 'resource', resource: { uri: 'file:///a.pdf', mimeType: 'application/pdf', blob: 'not base64!' } }]), MediaError);
    assert.deepEqual(mcpFiles([{ type: 'image', mimeType: 'image/png', data: 'iVBORw==' }]), [png()]);
  });
});

describe('media in sessions', () => {
  it('refuses to bind when the harness lacks an io row, even if its prepare does not check', async () => {
    const model = new ScriptedModel();
    const base = referenceAdapter(model);
    const { 'io.output.audio': _audio, ...older } = base.capabilities;
    const adapter: HarnessAdapter = { ...base, capabilities: older as typeof base.capabilities, prepare: () => {} };
    await assert.rejects(agentWith('io: { output: { audio: true } }\n', model, adapter), (error: unknown) => error instanceof UnsupportedFeatureError && /io\.output\.audio/.test(error.message));
  });

  it('returns ok results with parts, and text alone for text-only turns', async () => {
    const { model, agent } = await agentWith('');
    model.push([{ text: 'plain' }]);
    const { counters, ...result } = (await agent.run('hello')) as { counters: unknown };
    assert.deepEqual(result, { status: 'ok', text: 'plain', parts: [{ type: 'text', text: 'plain' }], ended: false });
    assert.ok(counters, 'every turn after the harness carries the session counters (§7.5)');
  });

  it('gives an audio-only response empty text', async () => {
    const { model, agent } = await agentWith('io: { output: { audio: true } }\n');
    model.push([{ parts: [{ type: 'file', media_type: 'audio/mpeg', data: 'SUQz' }] }]);
    const result = await agent.run('speak');
    assert.equal(result.status, 'ok');
    assert.equal(result.status === 'ok' && result.text, '');
  });

  it('accepts a file param as a file part and describes it to the prompt, never inlining it', async () => {
    const yaml = 'params:\n  doc: { type: string, contentMediaType: application/pdf, contentEncoding: base64 }\n';
    const dir = tempDir({ 'config.yaml': `spec: agent/v1\nname: media\nprompt: Read {doc}.\n${yaml}` });
    let rendered: unknown;
    const agent = await createAgent(join(dir, 'config.yaml'), { adapter: referenceAdapter(new ScriptedModel()), renderPrompt: (prompt, params) => ((rendered = params.doc), prompt) });
    const plan = agent.plan({ params: { doc: { type: 'file', media_type: 'application/pdf', data: new TextEncoder().encode('%PDF') } } });
    assert.equal(plan.params.doc, 'JVBERg==');
    assert.deepEqual(rendered, { type: 'file', media_type: 'application/pdf', size: 4 });
    assert.deepEqual(plan.policy.session.params.doc, { type: 'file', media_type: 'application/pdf', size: 4 });
    assert.throws(() => agent.plan({ params: { doc: png() } }), ParamsError);
  });

  it('puts automatic recall ahead of a media turn, keeps its file parts in order, and stores its text', async () => {
    const yaml = 'io: { input: { image: true } }\nmemory:\n  customer: { provider: mem, scope: user, read: auto }\n';
    const dir = tempDir({ 'config.yaml': `spec: agent/v1\nname: media\nprompt: Be helpful.\n${yaml}` });
    const memory = new InMemoryMemoryProvider();
    memory.seed('customer', { text: 'Prefers metric units.', scope: { scope: 'user', id: 'u1' } });
    const model = new ScriptedModel();
    const base = referenceAdapter(model);
    const sent: Part[][] = [];
    const adapter: HarnessAdapter = {
      ...base,
      async createSession(plan) {
        const session = await base.createSession(plan);
        return { ...session, sendParts: (parts: Part[]) => (sent.push(parts), session.sendParts!(parts)) };
      },
    };
    const agent = await createAgent(join(dir, 'config.yaml'), { adapter, handlers: new HandlerRegistry().memory('mem', memory) });
    const session = await agent.startSession({ identity: { user: 'u1' } });
    model.push([{ text: 'done' }]);
    assert.equal((await session.turn([{ type: 'text', text: 'Which units?' }, png('chart.png')])).status, 'ok');
    await session.close();
    assert.equal(sent.length, 1);
    const [recalled, ...rest] = sent[0]!;
    assert.ok(recalled?.type === 'text' && recalled.text.includes('Prefers metric units.'));
    assert.deepEqual(rest, [{ type: 'text', text: 'Which units?' }, png('chart.png')]);
    assert.deepEqual(model.media, ['image/png']);
    const stored = await agent.sessions.load(session.id);
    assert.equal(stored?.turns[0]?.input, 'Which units?');
  });
});

describe('crew attachments', () => {
  it('converts attachments to file parts and back', () => {
    const part = attachmentToPart({ name: 'dot.png', mediaType: 'image/png', content: 'iVBORw==' });
    assert.deepEqual(part, png('dot.png'));
    assert.deepEqual(partToAttachment(part, 0), { name: 'dot.png', mediaType: 'image/png', content: 'iVBORw==' });
    assert.deepEqual(attachmentToPart({ name: 'n.txt', mediaType: 'text/plain', content: 'hi' }).data, new TextEncoder().encode('hi'));
    assert.throws(() => attachmentToPart({ name: 'bad.png', mediaType: 'image/png', content: 'not base64!' }), MediaError);
  });

  const envelope = { id: 'm1', from: 'lead', to: 'artist', visibility: 'crew' as const, content: 'look at this', attachments: [{ name: 'dot.png', mediaType: 'image/png', content: 'iVBORw==' }] };

  it('refuses a message with a malformed base64 attachment, like other media errors', async () => {
    const { agent } = await agentWith('io: { input: { image: true } }\n');
    const member = new LocalMemberSession('artist', await agent.startSession());
    const reply = await member.send({ ...envelope, attachments: [{ name: 'bad.png', mediaType: 'image/png', content: 'not base64!' }] });
    assert.equal(reply.status, 'denied');
    assert.match(reply.status === 'denied' ? reply.reason : '', /invalid base64/);
    await member.stop();
  });

  it('delivers attachments as file parts and returns the reply files as attachments', async () => {
    const { model, agent } = await agentWith('io: { input: { image: true }, output: { image: true } }\n');
    const member = new LocalMemberSession('artist', await agent.startSession());
    model.push([{ parts: [{ type: 'text', text: 'here' }, { type: 'file', media_type: 'image/png', data: 'iVBORw==', name: 'back.png' }] }]);
    const reply = await member.send(envelope);
    assert.deepEqual(model.media, ['image/png']);
    assert.deepEqual(reply, { status: 'ok', text: 'here', attachments: [{ name: 'back.png', mediaType: 'image/png', content: 'iVBORw==' }] });
    await member.stop();
  });

  it('refuses a message whose attachment the member does not accept', async () => {
    const { model, agent } = await agentWith('');
    const member = new LocalMemberSession('artist', await agent.startSession());
    const reply = await member.send(envelope);
    assert.equal(reply.status, 'denied');
    assert.match(reply.status === 'denied' ? reply.reason : '', /image\/png/);
    assert.equal(model.calls, 0);
    await member.stop();
  });
});

describe('remote agents with media', () => {
  let remote: FakeRemote;
  before(async () => {
    remote = await startFakeRemote();
  });
  after(() => remote.stop());

  it('sends and receives A2A file parts', async () => {
    const connection = await connectRemote({ protocol: 'a2a', card: `${remote.url}/.well-known/agent-card.json`, headers: {} });
    const reply = await connection.send([{ type: 'text', text: 'a picture please' }, png('in.png')]);
    assert.deepEqual(reply.parts?.slice(1), [png('remote.png')]);
    assert.deepEqual((await remote.received()).at(-1)?.files, ['image/png']);
  });

  it('streams A2A file parts into the final reply', async () => {
    const connection = await connectRemote({ protocol: 'a2a', card: `${remote.url}/.well-known/agent-card.json`, headers: {} });
    let parts;
    for await (const event of connection.stream('Stream a picture')) if (event.type === 'done') parts = event.reply.parts;
    assert.deepEqual((parts as FilePart[] | undefined)?.slice(1), [png('remote.png')]);
  });

  it('sends and receives HTTP parts', async () => {
    const connection = await connectRemote({ protocol: 'http', url: `${remote.url}/http`, headers: {} });
    const reply = await connection.send([{ type: 'text', text: 'a picture please' }, png()]);
    assert.deepEqual(reply.parts?.slice(1), [png('remote.png')]);
    assert.deepEqual((await remote.received()).at(-1)?.files, ['image/png']);
  });

  it('refuses malformed base64 in an A2A file part, instead of corrupting it', async () => {
    const card = { url: 'http://fake/a2a', capabilities: { streaming: false }, defaultOutputModes: [] };
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    const fetchMock = (async (url: string | URL, init?: RequestInit) => {
      if (String(url).endsWith('/card')) return json(card);
      const { id } = JSON.parse(String(init?.body ?? '{}'));
      return json({ jsonrpc: '2.0', id, result: { kind: 'message', role: 'agent', parts: [{ kind: 'file', file: { bytes: 'not base64!', mimeType: 'image/png' } }] } });
    }) as typeof fetch;
    const connection = await connectRemote({ protocol: 'a2a', card: 'http://fake/card', headers: {} }, { fetch: fetchMock });
    await assert.rejects(connection.send('hi'), MediaError);
  });

  it('refuses malformed base64 in an HTTP remote reply, instead of corrupting it', async () => {
    const fetchMock = (async () =>
      new Response(JSON.stringify({ output: 'hi', parts: [{ type: 'file', media_type: 'image/png', data: 'not base64!' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    const connection = await connectRemote({ protocol: 'http', url: 'http://fake/http', headers: {} }, { fetch: fetchMock });
    await assert.rejects(connection.send('hi'), MediaError);
  });
});

describe('file params in templates and when:', () => {
  it('reads the description, never the bytes', async () => {
    const yaml = [
      'params:',
      '  photo: { type: string, contentMediaType: "image/*", contentEncoding: base64 }',
      'tools:',
      '  crop: { type: function, description: Crop., when: { path: params.photo.media_type, equals: image/png } }',
    ].join('\n');
    const dir = tempDir({ 'config.yaml': `spec: agent/v1\nname: media\nprompt: Read the {{params.photo.media_type}} ({{params.photo.size}} bytes).\n${yaml}\n` });
    const agent = await createAgent(join(dir, 'config.yaml'), { adapter: referenceAdapter(new ScriptedModel()), tools: { crop: () => 'cropped' } });
    const png = agent.plan({ params: { photo: { type: 'file', media_type: 'image/png', data: PNG } } });
    assert.equal(png.prompt, 'Read the image/png (4 bytes).');
    assert.deepEqual(png.tools.map((t) => t.name), ['crop']);
    assert.equal(png.params.photo, 'iVBORw==');
    const jpeg = agent.plan({ params: { photo: { type: 'file', media_type: 'image/jpeg', data: new Uint8Array([0xff, 0xd8, 0xff]) } } });
    assert.deepEqual(jpeg.tools.map((t) => t.name), []);
    assert.throws(() => agent.plan({ params: { photo: { type: 'file', media_type: 'image/png', data: 'iVBORw==' } } }), ParamsError, 'wire-shaped data (a string, not bytes) is refused, not re-encoded');
  });
});
