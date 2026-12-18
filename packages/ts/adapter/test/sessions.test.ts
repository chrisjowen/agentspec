import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, readdir, rm, rmdir, stat, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { runSessionStoreConformance, turnRecord } from '../src/conformance/stores.ts';
import { referenceAdapter, referenceCapabilities } from '../src/conformance/reference.ts';
import { ScriptedModel } from '../src/conformance/scripted.ts';
import type { HarnessAdapter } from '../src/adapter.ts';
import { createAgent } from '../src/runtime.ts';
import { FileSessionStore, fileName, LOCK_REFRESH_MS, LOCK_STALE_MS, withLock } from '../src/sessions/file.ts';
import { MemorySessionStore } from '../src/sessions/memory.ts';
import { tempDir } from './helpers.ts';

runSessionStoreConformance({ name: 'memory', open: () => new MemorySessionStore() });

const fileDir = { current: '' };

/** Take `<file>.lock` as another writer would: its directory, holding that writer's token. */
async function holdLock(file: string, token = 'another-writer'): Promise<string> {
  await mkdir(`${file}.lock`);
  await writeFile(join(`${file}.lock`, token), '');
  return join(`${file}.lock`, token);
}

/** Release a lock taken with {@link holdLock} as its holder does: a waiter may already have renamed its own lock into place. */
async function releaseLock(token: string): Promise<void> {
  await rm(token, { force: true });
  await rmdir(dirname(token)).catch(() => {});
}
runSessionStoreConformance({
  name: 'file',
  open: () => {
    fileDir.current = tempDir({});
    return new FileSessionStore(fileDir.current);
  },
  reopen: () => new FileSessionStore(fileDir.current),
});

describe('FileSessionStore', () => {
  it('lays sessions out as <dir>/<agent>/<id>.jsonl, one line per turn', async () => {
    const dir = tempDir({});
    const store = new FileSessionStore(dir);
    const { id, generation } = await store.create({ id: 's1', agent: 'desk', params: {} });
    await store.appendTurn(id, generation, turnRecord(0));
    const lines = readFileSync(join(dir, 'desk', 's1.jsonl'), 'utf8').trimEnd().split('\n');
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[0]!).id, 's1');
    assert.equal(JSON.parse(lines[1]!).index, 0);
    assert.equal(readFileSync(join(dir, '@ids', 's1'), 'utf8'), 'desk');
  });

  it('keeps session ids that differ only in case in different files, each loading its own turns', async () => {
    const dir = tempDir({});
    const store = new FileSessionStore(dir);
    const upper = await store.create({ id: 'Abc', agent: 'desk', params: {} });
    const lower = await store.create({ id: 'abc', agent: 'desk', params: {} });
    await store.appendTurn('Abc', upper.generation, turnRecord(0, { input: 'upper' }));
    await store.appendTurn('abc', lower.generation, turnRecord(0, { input: 'lower' }));
    assert.notEqual(fileName('Abc').toLowerCase(), fileName('abc').toLowerCase());
    assert.deepEqual(
      readdirSync(join(dir, 'desk')).filter((name) => name.endsWith('.jsonl')).sort(),
      [`${fileName('Abc')}.jsonl`, 'abc.jsonl'].sort(),
    );
    assert.equal((await store.load('Abc'))!.turns[0]!.input, 'upper');
    assert.equal((await store.load('abc'))!.turns[0]!.input, 'lower');
  });

  it('reserves an id across agents: a session file no reservation names is not found by it', async () => {
    const dir = tempDir({});
    const store = new FileSessionStore(dir);
    const created = await store.create({ id: 's1', agent: 'desk', params: {} });
    await mkdir(join(dir, 'other'));
    writeFileSync(join(dir, 'other', 's1.jsonl'), `${JSON.stringify({ version: 1, id: 's1', agent: 'other', params: {}, createdAt: '2026-01-01T00:00:00.000Z' })}\n`);
    await store.appendTurn('s1', created.generation, turnRecord(0));
    assert.equal((await store.load('s1'))!.session.agent, 'desk');
    await store.delete('s1');
    assert.equal(await store.load('s1'), undefined);
    assert.equal(existsSync(join(dir, 'other', 's1.jsonl')), true);
  });

  it('ignores a torn last line, and the next turn replaces it', async () => {
    const dir = tempDir({});
    const store = new FileSessionStore(dir);
    const { id, generation } = await store.create({ id: 's1', agent: 'desk', params: {} });
    await store.appendTurn(id, generation, turnRecord(0));
    appendFileSync(join(dir, 'desk', 's1.jsonl'), '{"version":1,"index":1,"inp');
    assert.equal((await store.load(id))!.turns.length, 1);
    await store.appendTurn(id, generation, turnRecord(1));
    assert.deepEqual((await store.load(id))!.turns, [turnRecord(0), turnRecord(1)]);
  });

  it('reports a damaged line in the middle as corrupt', async () => {
    const dir = tempDir({});
    const store = new FileSessionStore(dir);
    await store.create({ id: 's1', agent: 'desk', params: {} });
    const file = join(dir, 'desk', 's1.jsonl');
    writeFileSync(file, `${readFileSync(file, 'utf8')}not json\n`);
    await assert.rejects(store.load('s1'), { name: 'SessionStoreError', code: 'corrupt' });
  });

  it('recovers the complete turns when a torn last line stops part-way through a character', async () => {
    const dir = tempDir({});
    const store = new FileSessionStore(dir);
    const { id, generation } = await store.create({ id: 's1', agent: 'desk', params: {} });
    await store.appendTurn(id, generation, turnRecord(0, { input: 'café' }));
    const torn = Buffer.from('{"version":1,"index":1,"input":"café', 'utf8');
    appendFileSync(join(dir, 'desk', 's1.jsonl'), torn.subarray(0, torn.length - 1));
    assert.deepEqual((await store.load(id))!.turns, [turnRecord(0, { input: 'café' })]);
    await store.appendTurn(id, generation, turnRecord(1));
    assert.deepEqual((await store.load(id))!.turns, [turnRecord(0, { input: 'café' }), turnRecord(1)]);
  });

  it('reports a complete line that is not UTF-8 as corrupt', async () => {
    const dir = tempDir({});
    const store = new FileSessionStore(dir);
    await store.create({ id: 's1', agent: 'desk', params: {} });
    appendFileSync(join(dir, 'desk', 's1.jsonl'), Buffer.from([...Buffer.from('{"input":"caf'), 0xff, ...Buffer.from('"}\n')]));
    await assert.rejects(store.load('s1'), { name: 'SessionStoreError', code: 'corrupt' });
  });

  it('delete waits for the lock appendTurn holds, so a write in flight cannot be deleted out from under it', async () => {
    const dir = tempDir({});
    const store = new FileSessionStore(dir);
    const { id } = await store.create({ id: 's1', agent: 'desk', params: {} });
    const file = join(dir, 'desk', 's1.jsonl');
    const held = await holdLock(file);
    let done = false;
    const deleting = store.delete(id).then(() => {
      done = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(done, false);
    assert.equal(existsSync(file), true);
    await releaseLock(held);
    await deleting;
    assert.equal(done, true);
    assert.equal(existsSync(file), false);
  });

  it('create waits for the lock another writer holds on the session file before writing it', async () => {
    const dir = tempDir({});
    const store = new FileSessionStore(dir);
    const file = join(dir, 'desk', 's1.jsonl');
    await mkdir(join(dir, 'desk'), { recursive: true });
    const held = await holdLock(file);
    let done = false;
    const creating = store.create({ id: 's1', agent: 'desk', params: {} }).then(() => {
      done = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(done, false);
    assert.equal(existsSync(file), false);
    await releaseLock(held);
    await creating;
    assert.equal(done, true);
    assert.equal(existsSync(file), true);
  });

  it('appendTurn does not recreate a session file deleted while it waited for the lock', async () => {
    const dir = tempDir({});
    const store = new FileSessionStore(dir);
    const { id, generation } = await store.create({ id: 's1', agent: 'desk', params: {} });
    const file = join(dir, 'desk', 's1.jsonl');
    const held = await holdLock(file);
    const appending = store.appendTurn(id, generation, turnRecord(0));
    await new Promise((resolve) => setTimeout(resolve, 50));
    await rm(file);
    await releaseLock(held);
    await assert.rejects(appending, { name: 'SessionStoreError', code: 'not-found' });
    assert.equal(existsSync(file), false);
  });

  it('rejects an append whose generation predates a delete and re-create that happened while it waited for the lock', async () => {
    const dir = tempDir({});
    const store = new FileSessionStore(dir);
    const first = await store.create({ id: 's1', agent: 'desk', params: {} });
    const file = join(dir, 'desk', 's1.jsonl');
    const held = await holdLock(file);
    const appending = store.appendTurn('s1', first.generation, turnRecord(0));
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Simulate a concurrent delete() and create() for the same id finishing while appendTurn still waits for the lock.
    await rm(file);
    await rm(join(dir, '@ids', 's1'));
    await writeFile(join(dir, '@ids', 's1'), 'desk', { flag: 'wx' });
    const second = { ...first, generation: 'regenerated', createdAt: '2026-01-02T00:00:00.000Z' };
    writeFileSync(file, `${JSON.stringify({ version: 1, id: 's1', agent: 'desk', params: {}, generation: second.generation, createdAt: second.createdAt })}\n`);
    await releaseLock(held);
    await assert.rejects(appending, { name: 'SessionStoreError', code: 'not-found' });
    const loaded = await store.load('s1');
    assert.equal(loaded!.session.generation, second.generation);
    assert.equal(loaded!.turns.length, 0);
  });

  it('withLock lets exactly one of many waiters reclaim a stale lock, and never two hold it at once', async () => {
    const dir = tempDir({});
    const file = join(dir, 's1.jsonl');
    const stale = new Date(Date.now() - LOCK_STALE_MS - 5_000);
    await utimes(await holdLock(file, 'crashed-writer'), stale, stale);
    let inside = 0;
    let most = 0;
    const order: number[] = [];
    await Promise.all(
      [0, 1, 2, 3, 4].map((i) =>
        withLock(file, async () => {
          most = Math.max(most, ++inside);
          await new Promise((resolve) => setTimeout(resolve, 20));
          order.push(i);
          inside--;
        }),
      ),
    );
    assert.equal(most, 1, 'only one writer holds the lock at a time');
    assert.equal(order.length, 5);
    assert.equal(existsSync(`${file}.lock`), false, 'the last holder released the lock');
    assert.deepEqual((await readdir(dir)).sort(), [], 'no staged lock is left behind');
  });

  it(
    "withLock renews the lock's mtime while a long critical section runs, and releases it only if it still carries its own token",
    async () => {
      const dir = tempDir({});
      const file = join(dir, 's1.jsonl');
      const lock = `${file}.lock`;
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const holding = withLock(file, () => held);
      await new Promise((resolve) => setTimeout(resolve, 50));
      const [owner] = await readdir(lock);
      assert.ok(owner);
      const mtimeBefore = (await stat(join(lock, owner))).mtimeMs;
      await new Promise((resolve) => setTimeout(resolve, LOCK_REFRESH_MS + 500));
      assert.deepEqual(await readdir(lock), [owner], 'the owner token must not change across a renewal');
      assert.ok((await stat(join(lock, owner))).mtimeMs > mtimeBefore, "expected the lock's token to be touched while still held");

      // Simulate another writer having reclaimed the lock (e.g. after judging it stale) while this call still thinks it holds it.
      await rm(lock, { recursive: true });
      await holdLock(file);
      release();
      await holding;
      assert.deepEqual(await readdir(lock), ['another-writer'], 'release must not remove a lock that another writer now holds');
    },
  );
});

describe('resuming sessions', () => {
  const config = 'spec: agent/v1\nname: desk\nprompt: Be helpful.\n';

  it('puts the transcript in the prompt for a harness that cannot be seeded', async () => {
    const dir = tempDir({ 'config.yaml': config });
    const sessions = new FileSessionStore(join(dir, 'sessions'));
    const model = new ScriptedModel();
    const emulated: HarnessAdapter = {
      ...referenceAdapter(model),
      capabilities: { ...referenceCapabilities, 'sessions.resume': { support: 'emulated', note: 'In the prompt.' } },
    };
    const plans: { prompt: string; history: number }[] = [];
    const watching: HarnessAdapter = {
      ...emulated,
      createSession: (plan) => {
        plans.push({ prompt: plan.prompt, history: plan.history.length });
        return emulated.createSession(plan);
      },
    };
    const first = await createAgent(join(dir, 'config.yaml'), { adapter: watching, sessions });
    model.push([{ text: 'Hello Ada.' }]);
    const session = await first.startSession();
    await session.turn('My name is Ada.');
    await session.close();

    const second = await createAgent(join(dir, 'config.yaml'), { adapter: watching, sessions: new FileSessionStore(join(dir, 'sessions')) });
    const resumed = await second.resumeSession(session.id);
    assert.equal(resumed.resumed, true);
    assert.equal(plans[1]!.history, 0);
    assert.match(plans[1]!.prompt, /## Conversation so far[\s\S]*User: My name is Ada\.\n\nAssistant: Hello Ada\./);
  });

  it('refuses a harness that cannot resume, a session of another agent and a different identity', async () => {
    const dir = tempDir({ 'config.yaml': config, 'other.yaml': config.replace('desk', 'other') });
    const sessions = new MemorySessionStore();
    const model = new ScriptedModel();
    const agent = await createAgent(join(dir, 'config.yaml'), { adapter: referenceAdapter(model), sessions });
    const session = await agent.startSession({ identity: { user: 'u1' } });
    await session.close();
    await assert.rejects(agent.resumeSession(session.id, { identity: { user: 'u2' } }), { name: 'SessionResumeError' });
    const other = await createAgent(join(dir, 'other.yaml'), { adapter: referenceAdapter(model), sessions });
    await assert.rejects(other.resumeSession(session.id), { name: 'SessionResumeError', message: /belongs to agent "desk"/ });
    const cannot: HarnessAdapter = { ...referenceAdapter(model), capabilities: { ...referenceCapabilities, 'sessions.resume': { support: 'unsupported', note: 'No.' } } };
    const stuck = await createAgent(join(dir, 'config.yaml'), { adapter: cannot, sessions });
    await assert.rejects(stuck.resumeSession(session.id), { name: 'UnsupportedFeatureError' });
    await assert.rejects(agent.resumeSession('missing'), { name: 'SessionStoreError', code: 'not-found' });
  });

  it('refuses to resume when only one side of the agent hash is known, fail closed like the lock hash', async () => {
    const dir = tempDir({ 'config.yaml': config });
    const sessions = new MemorySessionStore();
    const model = new ScriptedModel();
    const agent = await createAgent(join(dir, 'config.yaml'), { adapter: referenceAdapter(model), sessions });
    assert.ok(agent.definition.hash);
    const session = await agent.startSession();
    await session.close();
    const { hash: _hash, ...withoutHash } = agent.definition;
    const bare = await createAgent(withoutHash, { adapter: referenceAdapter(model), sessions });
    await assert.rejects(bare.resumeSession(session.id), { name: 'SessionResumeError', message: /agent file changed/ });
    const resumed = await bare.resumeSession(session.id, { allowChanged: true });
    assert.equal(resumed.resumed, true);
  });

  it('records tool calls, guard verdicts and the host redaction in each turn', async () => {
    const dir = tempDir({
      'config.yaml': `${config}tools:\n  echo: { type: function, description: Echo., parameters: { type: object, properties: { text: { type: string } } } }\n`,
    });
    const sessions = new MemorySessionStore();
    const model = new ScriptedModel();
    const agent = await createAgent(join(dir, 'config.yaml'), {
      adapter: referenceAdapter(model),
      sessions,
      tools: { echo: (args) => `echo: ${String(args.text)}` },
      redact: (turn) => ({ ...turn, input: turn.input.replaceAll('Ada', '[name]') }),
    });
    model.push([{ tool_calls: [{ name: 'echo', args: { text: 'hi' } }] }, { text: 'Done.' }]);
    const session = await agent.startSession();
    await session.turn('I am Ada.');
    const [turn] = (await sessions.load(session.id))!.turns;
    assert.equal(turn!.input, 'I am [name].');
    assert.deepEqual(turn!.toolCalls, [{ tool: 'echo', args: { text: 'hi' }, verdict: 'allow', result: 'echo: hi', resultVerdict: 'allow' }]);
    assert.equal(turn!.output, 'Done.');
  });

  it('stores a turn a limit refuses like a denied one, and a session a limit ended cannot be resumed', async () => {
    const dir = tempDir({ 'config.yaml': `${config}limits: { max_turns: 1, on_exceeded: end_session }\n` });
    const sessions = new MemorySessionStore();
    const model = new ScriptedModel();
    const agent = await createAgent(join(dir, 'config.yaml'), { adapter: referenceAdapter(model), sessions });
    model.push([{ text: 'One.', usage: { cost_usd: 0.25 } }]);
    const session = await agent.startSession();
    assert.equal((await session.turn('first')).status, 'ok');
    const refused = await session.turn('second');
    assert.equal(refused.status, 'limit-exceeded');
    assert.equal(refused.ended, true);
    await session.close();
    const stored = (await sessions.load(session.id))!;
    assert.deepEqual(
      stored.turns.map((t) => [t.status, t.reason, t.ended, t.costUsd]),
      [
        ['ok', undefined, false, 0.25],
        ['limit-exceeded', 'limit-exceeded: max_turns', true, undefined],
      ],
    );
    assert.equal(stored.turns[0]!.counters?.costUsd, 0.25);
    assert.equal(stored.session.status, 'ended');
    await assert.rejects(agent.resumeSession(session.id), { name: 'SessionResumeError', message: /has ended/ });
  });

  it('resumes a session with its stored counters, so a budget is not reset', async () => {
    const dir = tempDir({ 'config.yaml': `${config}limits: { max_turns: 2 }\n` });
    const sessions = new MemorySessionStore();
    const model = new ScriptedModel();
    const agent = await createAgent(join(dir, 'config.yaml'), { adapter: referenceAdapter(model), sessions });
    model.push([{ text: 'One.' }, { text: 'Two.' }]);
    const session = await agent.startSession();
    await session.turn('first');
    await session.close();
    const resumed = await agent.resumeSession(session.id);
    assert.equal(resumed.counters.turns, 1);
    assert.equal((await resumed.turn('second')).status, 'ok');
    const third = await resumed.turn('third');
    assert.equal(third.status === 'limit-exceeded' ? third.limit : third.status, 'max_turns');
  });
});
