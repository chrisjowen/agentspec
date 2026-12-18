import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ScriptedModel } from '@crewcompose/adapter/conformance';
import { DeepAgentsAdapter } from '@crewcompose/adapter-deepagents';
import { ScriptedChatModel } from '@crewcompose/adapter-deepagents/testing';
import { DirectoryRegistry } from 'crewcompose';
import { catalogue, checkLocale, findStarter } from '../src/catalogue.ts';
import type { AdapterFactory } from '../src/harness.ts';
import { Ledger } from '../src/ledger.ts';
import { MeteringProxy } from '../src/proxy.ts';
import { RequestError } from '../src/sandbox.ts';
import { playgroundServer } from '../src/server.ts';
import { Playground, type StreamEvent } from '../src/session.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const example = (dir: string, files: string[]) => Object.fromEntries(files.map((f) => [f, readFileSync(join(ROOT, 'examples', dir, f), 'utf8')]));
const SUPPORT = example('support-desk', ['config.yaml', 'skills/refund-policy/SKILL.md', 'icon.svg', 'evals/refunds.yaml']);
const RESEARCH = example('research-crew', ['crew.yaml', 'agents/lead.yaml', 'agents/researcher.yaml', 'agents/writer.yaml']);

/** An agent whose one param has no default: it runs only when something supplies it. */
const SHOP = {
  'config.yaml': [
    'spec: agent/v1',
    'name: shop-helper',
    'prompt: Help with the shop.',
    'params:',
    '  store: { type: string }',
    'metadata:',
    '  title: { en: Shop Helper, fr: Assistant boutique }',
    '  tags: [shop]',
    '  maturity: experimental',
    '  icon: https://example.com/shop.png',
    '  starter_prompts:',
    '    - id: hello',
    '      label: { en: Say hello, fr: Dire bonjour }',
    '      prompt: { en: Hello there, fr: Bonjour }',
    '      params: { store: Corner Shop }',
    '    - label: What do you sell?',
    '      prompt: What do you sell?',
    '',
  ].join('\n'),
};

let proxy: MeteringProxy;
let script = new ScriptedModel();
const scripted: AdapterFactory = () => new DeepAgentsAdapter({ model: new ScriptedChatModel(script), onNotice: () => {} });

function playground(): Playground {
  return new Playground({
    proxy,
    ledger: new Ledger({ capUsd: 10 }),
    registry: new DirectoryRegistry(join(ROOT, 'registry'), { defaultRegistry: 'crewcompose' }),
    handlersPath: join(ROOT, 'examples/handlers.yaml'),
    adapters: scripted,
    workRoot: mkdtempSync(join(tmpdir(), 'playground-test-')),
  });
}

before(async () => {
  proxy = new MeteringProxy({ apiKey: 'unused', ledger: new Ledger({ capUsd: 10 }) });
  await proxy.listen();
});
after(() => proxy.close());

describe('catalogue', () => {
  it('falls back to the name, with no tags or starter prompts, when there is no metadata', () => {
    assert.deepEqual(catalogue({ name: 'a' }, undefined, 'config.yaml'), { name: 'a', title: 'a', locale: 'en', tags: [], starterPrompts: [] });
  });

  it('localises the title and starter prompts, falling back to default_locale', () => {
    const metadata = {
      default_locale: 'de',
      title: { de: 'Laden', fr: 'Boutique' },
      starter_prompts: [{ id: 'hi', label: { de: 'Hallo', fr: 'Salut' }, prompt: 'Hallo!' }],
    };
    const de = catalogue({ name: 'shop' }, metadata, 'config.yaml');
    assert.equal(de.title, 'Laden');
    assert.equal(de.locale, 'de');
    assert.deepEqual(de.starterPrompts, [{ index: 0, id: 'hi', label: 'Hallo', prompt: 'Hallo!' }]);
    const fr = catalogue({ name: 'shop' }, metadata, 'config.yaml', 'fr');
    assert.equal(fr.title, 'Boutique');
    assert.equal(fr.starterPrompts[0]!.label, 'Salut');
    assert.equal(catalogue({ name: 'shop' }, metadata, 'config.yaml', 'ja').title, 'Laden');
  });

  it('passes an https icon through and places a file: icon in the file set, fetching neither', () => {
    assert.deepEqual(catalogue({ name: 'a' }, { icon: 'https://example.com/a.png' }, 'config.yaml').icon, { url: 'https://example.com/a.png' });
    assert.deepEqual(catalogue({ name: 'a' }, { icon: 'file:./icon.svg' }, 'config.yaml').icon, { file: 'icon.svg' });
    assert.deepEqual(catalogue({ name: 'a' }, { icon: 'file:../art/a.svg' }, 'agents/a.yaml').icon, { file: 'art/a.svg' });
  });

  it('finds a starter prompt by id or index, and refuses any other', () => {
    const view = catalogue({ name: 'a' }, { starter_prompts: [{ label: 'One', prompt: '1' }, { id: 'two', label: 'Two', prompt: '2' }] }, 'config.yaml');
    assert.equal(findStarter(view, 0).prompt, '1');
    assert.equal(findStarter(view, 'two').prompt, '2');
    assert.throws(() => findStarter(view, 'three'), RequestError);
    assert.throws(() => findStarter(view, { id: 'two' }), RequestError);
    assert.throws(() => findStarter(undefined, 0), RequestError);
  });

  it('checks a requested locale', () => {
    assert.equal(checkLocale('pt-BR'), 'pt-BR');
    assert.equal(checkLocale(undefined), undefined);
    assert.throws(() => checkLocale('<script>'), RequestError);
  });
});

describe('check answers with the catalogue', () => {
  it("gives the support desk's title, tags, maturity, icon and starter prompts", async () => {
    const result = await playground().check({ files: SUPPORT, entry: 'config.yaml', harness: 'deepagents' });
    assert.ok(result.ok, JSON.stringify(result.problems));
    const c = result.catalogue!;
    assert.equal(c.title, 'Support Desk');
    assert.equal(c.name, 'support-desk');
    assert.deepEqual(c.tags, ['support', 'e-commerce', 'refunds']);
    assert.equal(c.maturity, 'beta');
    assert.deepEqual(c.icon, { file: 'icon.svg' });
    assert.deepEqual(c.starterPrompts.map((s) => [s.id, s.label]), [['where-is-my-order', 'Where is my order?'], ['damaged-delivery', 'Damaged delivery']]);
    assert.deepEqual(c.starterPrompts[1]!.params, { store: 'Acme Outfitters' });
  });

  it("uses the requested locale, and a crew's metadata", async () => {
    const shop = await playground().check({ files: SHOP, entry: 'config.yaml', harness: 'deepagents', locale: 'fr' });
    assert.ok(shop.ok, JSON.stringify(shop.problems));
    assert.equal(shop.catalogue!.title, 'Assistant boutique');
    assert.deepEqual(shop.catalogue!.icon, { url: 'https://example.com/shop.png' });

    const crew = { ...RESEARCH, 'crew.yaml': `${RESEARCH['crew.yaml']}\nmetadata:\n  title: Research Desk\n  starter_prompts:\n    - label: Tides\n      prompt: Why are there two tides a day?\n` };
    const result = await playground().check({ files: crew, entry: 'crew.yaml', harness: 'deepagents' });
    assert.ok(result.ok, JSON.stringify(result.problems));
    assert.equal(result.catalogue!.title, 'Research Desk');
    assert.deepEqual(result.catalogue!.starterPrompts, [{ index: 0, label: 'Tides', prompt: 'Why are there two tides a day?' }]);
  });

  it('takes a file: SVG icon in the file set, and refuses one that is not safe to render', async () => {
    const unsafe = { ...SUPPORT, 'icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>' };
    const result = await playground().check({ files: unsafe, entry: 'config.yaml', harness: 'deepagents' });
    assert.equal(result.stage, 'invalid');
    assert.ok(result.problems.some((p) => p.code === 'metadata-icon' && p.pointer === '/metadata/icon'), JSON.stringify(result.problems));
  });

  it('shows the name when a file has no metadata', async () => {
    const result = await playground().check({ files: { 'config.yaml': 'spec: agent/v1\nname: plain\nprompt: hi\n' }, entry: 'config.yaml', harness: 'deepagents' });
    assert.deepEqual(result.catalogue, { name: 'plain', title: 'plain', locale: 'en', tags: [], starterPrompts: [] });
  });
});

describe('starter prompts', () => {
  /** The runner's HTTP API on a loopback port, for one test. */
  async function serve(pg: Playground) {
    const server = playgroundServer(pg, { live: true });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/playground`;
    const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const turn = async (id: string, body: unknown) => {
      const res = await post(`/sessions/${id}/turns`, body);
      const text = await res.text();
      return { status: res.status, events: res.status === 200 ? (text.trim().split('\n').map((line) => JSON.parse(line)) as StreamEvent[]) : [], body: text };
    };
    return { post, turn, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
  }

  it('sends a starter prompt as an ordinary user turn, with its params when the session starts', async () => {
    script = new ScriptedModel();
    script.push([{ text: 'Welcome to Corner Shop.' }, { text: 'Hats.' }]);
    const pg = playground();
    const api = await serve(pg);
    try {
      const created = await api.post('/sessions', { files: SHOP, entry: 'config.yaml', harness: 'deepagents' });
      assert.equal(created.status, 201);
      const session = (await created.json()) as { id: string; catalogue: { title: string } };
      assert.equal(session.catalogue.title, 'Shop Helper');

      const first = await api.turn(session.id, { starter: 'hello' });
      assert.equal(first.status, 200, first.body);
      const start = first.events.find((e) => e.type === 'event' && e.name === 'on_session_start');
      // A new session: on_session_start says it was not resumed (SPEC.md §7.1).
      assert.deepEqual(start && start.type === 'event' && start.data, { params: { store: 'Corner Shop' }, resumed: false });
      // before_turn (and so every guard on it) sees the starter's prompt like any input.
      const turn = first.events.find((e) => e.type === 'event' && e.name === 'before_turn');
      assert.deepEqual(turn && turn.type === 'event' && turn.data, { input: 'Hello there' });
      const reply = first.events.find((e) => e.type === 'reply');
      assert.deepEqual(reply && reply.type === 'reply' && [reply.status, reply.text], ['ok', 'Welcome to Corner Shop.']);

      // A starter without params is just its text, at any point in the session.
      const second = await api.turn(session.id, { starter: 1 });
      const input = second.events.find((e) => e.type === 'event' && e.name === 'before_turn');
      assert.deepEqual(input && input.type === 'event' && input.data, { input: 'What do you sell?' });

      // Params apply only when the session starts; a later starter with params is refused, not run without them.
      const late = await api.turn(session.id, { starter: 'hello' });
      assert.equal(late.status, 409);
      assert.match(late.body, /start a new session/);
      assert.equal((await api.turn(session.id, { starter: 'nope' })).status, 400);
    } finally {
      await api.close();
      await pg.closeAll();
    }
  });

  it('never skips params validation: typed text alone cannot start an agent with a required param', async () => {
    script = new ScriptedModel();
    const pg = playground();
    try {
      const { session } = await pg.create({ files: SHOP, entry: 'config.yaml', harness: 'deepagents' });
      const events: StreamEvent[] = [];
      await pg.turn(session!, 'hi', (e) => {
        events.push(e);
      });
      const error = events.find((e) => e.type === 'error');
      assert.ok(error && error.type === 'error' && /invalid params/.test(error.message), JSON.stringify(events));
      assert.equal(events.find((e) => e.type === 'reply'), undefined);
    } finally {
      await pg.closeAll();
    }
  });

  it("runs a crew's starter prompt as the run's input", async () => {
    script = new ScriptedModel();
    const crew = { ...RESEARCH, 'crew.yaml': `${RESEARCH['crew.yaml']}\nmetadata:\n  starter_prompts:\n    - id: pii\n      label: Email me\n      prompt: Email me at someone@example.com\n` };
    const pg = playground();
    try {
      const { session } = await pg.create({ files: crew, entry: 'crew.yaml', harness: 'deepagents' });
      const starter = session!.starter('pii');
      const events: StreamEvent[] = [];
      await pg.turn(session!, starter.prompt, (e) => {
        events.push(e);
      }, { params: starter.params });
      // The crew guard sees the starter's text, as it would a typed message.
      const denied = events.find((e) => e.type === 'event' && e.name === 'before_message');
      assert.ok(denied && denied.type === 'event' && denied.decision.verdict === 'deny', JSON.stringify(events));
    } finally {
      await pg.closeAll();
    }
  });
});
