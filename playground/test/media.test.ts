import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { referenceAdapter, ScriptedModel } from '@crewcompose/adapter/conformance';
import { DirectoryRegistry } from 'crewcompose';
import { HARNESSES, liveAdapter, type AdapterFactory } from '../src/harness.ts';
import { DEFAULT_MODEL } from '../src/models.ts';
import { Ledger } from '../src/ledger.ts';
import { replyParts, turnInput, uploadedParts } from '../src/media.ts';
import { MeteringProxy } from '../src/proxy.ts';
import { LIMITS, RequestError } from '../src/sandbox.ts';
import { playgroundServer } from '../src/server.ts';
import { Playground, type StreamEvent } from '../src/session.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const read = (path: string) => readFileSync(join(ROOT, 'examples', path), 'utf8');
const CLAIMS = { 'config.yaml': read('claims-assistant/config.yaml') };
const SUPPORT = {
  'config.yaml': read('support-desk/config.yaml'),
  'skills/refund-policy/SKILL.md': read('support-desk/skills/refund-policy/SKILL.md'),
  'icon.svg': read('support-desk/icon.svg'),
};
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const file = (bytes: Buffer, media_type = 'image/png', name = 'bumper.png') => ({ type: 'file', media_type, data: bytes.toString('base64'), name });

let proxy: MeteringProxy;
let script: ScriptedModel;

function playground(adapters: AdapterFactory = () => referenceAdapter(script)): Playground {
  return new Playground({
    proxy,
    ledger: new Ledger({ capUsd: 10 }),
    registry: new DirectoryRegistry(join(ROOT, 'registry'), { defaultRegistry: 'crewcompose' }),
    handlersPath: join(ROOT, 'examples/handlers.yaml'),
    // By default the reference harness, which carries every modality, so the core's io rules decide.
    adapters,
    workRoot: mkdtempSync(join(tmpdir(), 'playground-media-')),
  });
}

before(async () => {
  proxy = new MeteringProxy({ apiKey: 'unused', ledger: new Ledger({ capUsd: 10 }) });
  await proxy.listen();
});
after(() => proxy.close());

describe('upload limits', () => {
  it('turns wire parts into file parts with bytes', () => {
    const [part] = uploadedParts([file(PNG, 'IMAGE/PNG')]);
    assert.deepEqual(part, { type: 'file', media_type: 'image/png', data: new Uint8Array(PNG), name: 'bumper.png' });
    assert.deepEqual(uploadedParts(undefined), []);
  });

  it('refuses more files, bigger files and more bytes than the playground carries', () => {
    const { parts, partBytes } = LIMITS.media;
    assert.throws(() => uploadedParts(Array.from({ length: parts + 1 }, () => file(PNG))), /at most 4 files/);
    assert.throws(() => uploadedParts([file(Buffer.alloc(partBytes + 1))]), /"bumper.png" is over 5 MB/);
    const four = Buffer.alloc(4_000_000);
    assert.throws(() => uploadedParts([file(four), file(four), file(four), file(four)]), /over 12 MB together/);
    assert.equal(uploadedParts([file(four), file(four), file(four)]).length, 3);
  });

  it('refuses URL parts, text parts, bad media types and bad base64', () => {
    assert.throws(() => uploadedParts([{ type: 'file', media_type: 'image/png', url: 'https://example.com/a.png' }]), /does not fetch URLs/);
    assert.throws(() => uploadedParts([{ type: 'text', text: 'hi' }]), /only file parts/);
    assert.throws(() => uploadedParts([{ ...file(PNG), media_type: 'png' }]), /media_type must be/);
    assert.throws(() => uploadedParts([{ ...file(PNG), data: 'not base64!' }]), /not valid base64/);
    assert.throws(() => uploadedParts('x'), RequestError);
  });

  it('keeps a text-only turn a string, and a text-only reply without parts', () => {
    assert.equal(turnInput('hello', []), 'hello');
    const [image] = uploadedParts([file(PNG)]);
    assert.deepEqual(turnInput('look', [image!]), [{ type: 'text', text: 'look' }, image]);
    assert.deepEqual(turnInput('  ', [image!]), [image]);
    assert.deepEqual(replyParts([{ type: 'text', text: 'hi' }]), {});
    assert.deepEqual(replyParts([{ type: 'text', text: 'hi' }, image!]).parts?.[1], { type: 'file', media_type: 'image/png', data: PNG.toString('base64'), name: 'bumper.png' });
  });
});

describe('turns with media', () => {
  const turn = async (pg: Playground, files: Record<string, string>, text: string, parts: unknown[] = []) => {
    const { session, check } = await pg.create({ files, entry: 'config.yaml', harness: 'deepagents' });
    assert.ok(session, JSON.stringify(check));
    const events: StreamEvent[] = [];
    await pg.turn(session, text, (e) => events.push(e), { files: uploadedParts(parts) });
    const reply = events.find((e) => e.type === 'reply');
    assert.ok(reply && reply.type === 'reply', JSON.stringify(events));
    return { reply, events };
  };

  it('passes the files to the agent and streams the media it returns', async () => {
    script = new ScriptedModel();
    const audio = Buffer.from('ID3').toString('base64');
    script.push([{ parts: [{ type: 'text', text: 'Covered.' }, { type: 'file', media_type: 'audio/mpeg', data: audio, name: 'answer.mp3' }] }]);
    const pg = playground();
    const { reply, events } = await turn(pg, CLAIMS, 'Is this covered?', [file(PNG, 'image/jpeg', 'bumper.jpg')]);
    assert.deepEqual(script.media, ['image/jpeg']);
    assert.equal(reply.text, 'Covered.');
    assert.deepEqual(reply.parts, [{ type: 'text', text: 'Covered.' }, { type: 'file', media_type: 'audio/mpeg', data: audio, name: 'answer.mp3' }]);
    // Guards and hooks see the file's type, size and name, never its bytes.
    const beforeTurn = events.find((e) => e.type === 'event' && e.name === 'before_turn');
    assert.ok(beforeTurn && beforeTurn.type === 'event');
    assert.deepEqual(beforeTurn.data, { input: 'Is this covered?', parts: [{ type: 'file', media_type: 'image/jpeg', size: 4, name: 'bumper.jpg' }] });
    await pg.closeAll();
  });

  it('streams a text-only reply exactly as before', async () => {
    script = new ScriptedModel();
    script.push([{ text: 'Send me a photo.' }]);
    const pg = playground();
    const { reply } = await turn(pg, CLAIMS, 'hello');
    assert.deepEqual(Object.keys(reply).sort(), ['at', 'ended', 'status', 'text', 'type']);
    await pg.closeAll();
  });

  it("shows a part outside the agent's io as a refusal, before the harness sees it", async () => {
    script = new ScriptedModel();
    const pg = playground();
    const { reply, events } = await turn(pg, SUPPORT, 'what is this?', [file(PNG)]);
    assert.equal(reply.status, 'refused');
    assert.equal(reply.event, 'io');
    assert.match(reply.reason ?? '', /image\/png \(bumper.png\) is image, which it does not accept/);
    assert.equal(script.calls, 0);
    assert.ok(!events.some((e) => e.type === 'error'));
    await pg.closeAll();
  });

  it('withholds a response with media outside io.output', async () => {
    script = new ScriptedModel();
    script.push([{ parts: [{ type: 'file', media_type: 'video/mp4', data: PNG.toString('base64') }] }]);
    const pg = playground();
    const { reply } = await turn(pg, CLAIMS, 'show me a video');
    assert.deepEqual([reply.status, reply.event], ['withheld', 'io']);
    await pg.closeAll();
  });
});

describe('checks', () => {
  it("refuses the media agent exactly where a harness's matrix lacks one of its io flags", async () => {
    const pg = playground(liveAdapter);
    const needed = ['io.input.image', 'io.input.audio', 'io.output.audio'] as const;
    for (const harness of HARNESSES) {
      const caps = liveAdapter(harness, { proxy: 'http://127.0.0.1:1', token: 'check-only', model: DEFAULT_MODEL, workDir: tmpdir() }).capabilities;
      const missing = needed.filter((part) => (caps[part]?.support ?? 'unsupported') === 'unsupported');
      const check = await pg.check({ files: CLAIMS, entry: 'config.yaml', harness });
      assert.equal(check.ok, missing.length === 0, `${harness}: ${JSON.stringify(check.problems)}`);
      if (!check.ok) assert.deepEqual(check.problems.map((p) => p.message.match(/UnsupportedFeatureError: (\S+):/)?.[1]).sort(), [...missing].sort());
    }
  });
});

describe('the turn route', () => {
  it('refuses files over the limits before the agent runs, and carries them otherwise', async () => {
    script = new ScriptedModel();
    script.push([{ text: 'A dented bumper.' }]);
    const pg = playground();
    const server = playgroundServer(pg, { live: true });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/playground`;
    const { session } = await pg.create({ files: CLAIMS, entry: 'config.yaml', harness: 'deepagents' });
    const post = (body: unknown) => fetch(`${base}/sessions/${session!.id}/turns`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    try {
      const tooMany = await post({ text: 'look', parts: Array.from({ length: 5 }, () => file(PNG)) });
      assert.equal(tooMany.status, 400);
      assert.match(((await tooMany.json()) as { error: string }).error, /at most 4 files/);
      const url = await post({ text: 'look', parts: [{ type: 'file', media_type: 'image/png', url: 'https://example.com/a.png' }] });
      assert.equal(url.status, 400);
      assert.equal(script.calls, 0);

      const ok = await post({ text: '', parts: [file(PNG)] });
      assert.equal(ok.status, 200);
      const lines = (await ok.text()).trim().split('\n').map((l) => JSON.parse(l) as StreamEvent);
      assert.ok(lines.some((e) => e.type === 'reply' && e.text === 'A dented bumper.'));
      assert.deepEqual(script.media, ['image/png']);
    } finally {
      server.close();
      await pg.closeAll();
    }
  });

  it('releases the reservation after a refused body, so the next turn on the same session can run', async () => {
    script = new ScriptedModel();
    script.push([{ text: 'ok now' }]);
    const pg = playground();
    const server = playgroundServer(pg, { live: true });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/playground`;
    const { session } = await pg.create({ files: CLAIMS, entry: 'config.yaml', harness: 'deepagents' });
    const post = (body: unknown) => fetch(`${base}/sessions/${session!.id}/turns`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    try {
      const refused = await post({ text: 'look', parts: Array.from({ length: 5 }, () => file(PNG)) });
      assert.equal(refused.status, 400);
      assert.equal(session!.busy, false, 'the refused body must release the reservation it claimed');
      const ok = await post({ text: 'hello' });
      assert.equal(ok.status, 200);
      const lines = (await ok.text()).trim().split('\n').map((l) => JSON.parse(l) as StreamEvent);
      assert.ok(lines.some((e) => e.type === 'reply' && e.text === 'ok now'), JSON.stringify(lines));
    } finally {
      server.close();
      await pg.closeAll();
    }
  });

  it("reserves a turn before reading its body, so a second request to the same session is refused while the first's body is still arriving", async () => {
    script = new ScriptedModel();
    script.push([{ text: 'answered' }]);
    const pg = playground();
    const server = playgroundServer(pg, { live: true });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/playground`;
    const { session } = await pg.create({ files: CLAIMS, entry: 'config.yaml', harness: 'deepagents' });
    try {
      const payload = JSON.stringify({ text: 'hello' });
      let release: () => void = () => {};
      const hold = new Promise<void>((resolve) => (release = resolve));
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(new TextEncoder().encode(payload.slice(0, 5)));
          await hold;
          controller.enqueue(new TextEncoder().encode(payload.slice(5)));
          controller.close();
        },
      });
      const first = fetch(`${base}/sessions/${session!.id}/turns`, { method: 'POST', headers: { 'content-type': 'application/json' }, body, duplex: 'half' } as RequestInit);
      const deadline = Date.now() + 2000;
      while (!session!.busy && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 1));
      assert.ok(session!.busy, 'the first request should reserve the session before its body finishes arriving');
      const second = await fetch(`${base}/sessions/${session!.id}/turns`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: payload });
      assert.equal(second.status, 409);
      release();
      assert.equal((await first).status, 200);
      assert.equal(session!.busy, false);
    } finally {
      server.close();
      await pg.closeAll();
    }
  });
});
