import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { runSessionStoreConformance, turnRecord } from '../src/conformance/stores.ts';
import { referenceAdapter, referenceCapabilities } from '../src/conformance/reference.ts';
import { ScriptedModel } from '../src/conformance/scripted.ts';
import type { HarnessAdapter } from '../src/adapter.ts';
import { createAgent } from '../src/runtime.ts';
import { FileSessionStore, LOCK_REFRESH_MS, withLock } from '../src/sessions/file.ts';
import { MemorySessionStore } from '../src/sessions/memory.ts';
import { tempDir } from './helpers.ts';

runSessionStoreConformance({ name: 'memory', open: () => new MemorySessionStore() });

const fileDir = { current: '' };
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
    const { id } = await store.create({ id: 's1', agent: 'desk', params: {} });
    await store.appendTurn(id, turnRecord(0));
    const lines = readFileSync(join(dir, 'desk', 's1.jsonl'), 'utf8').trimEnd().split('\n');
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[0]!).id, 's1');
    assert.equal(JSON.parse(lines[1]!).index, 0);
  });

  it('ignores a torn last line, and the next turn replaces it', async () => {
    const dir = tempDir({});
    const store = new FileSessionStore(dir);
    const { id } = await store.create({ id: 's1', agent: 'desk', params: {} });
    await store.appendTurn(id, turnRecord(0));
    appendFileSync(join(dir, 'desk', 's1.jsonl'), '{"version":1,"index":1,"inp');
    assert.equal((await store.load(id))!.turns.length, 1);
    await store.appendTurn(id, turnRecord(1));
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

  it('delete waits for the lock appendTurn holds, so a write in flight cannot be deleted out from under it', async () => {
    const dir = tempDir({});
    const store = new FileSessionStore(dir);
    const { id } = await store.create({ id: 's1', agent: 'desk', params: {} });
    const file = join(dir, 'desk', 's1.jsonl');
    const lock = `${file}.lock`;
    await (await open(lock, 'wx')).close();
    let done = false;
    const deleting = store.delete(id).then(() => {
      done = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(done, false);
    assert.equal(existsSync(file), true);
    await rm(lock);
    await deleting;
    assert.equal(done, true);
    assert.equal(existsSync(file), false);
  });

  it('appendTurn does not recreate a session file deleted while it waited for the lock', async () => {
    const dir = tempDir({});
    const store = new FileSessionStore(dir);
    const { id } = await store.create({ id: 's1', agent: 'desk', params: {} });
    const file = join(dir, 'desk', 's1.jsonl');
    const lock = `${file}.lock`;
    await (await open(lock, 'wx')).close();
    const appending = store.appendTurn(id, turnRecord(0));
    await new Promise((resolve) => setTimeout(resolve, 50));
    await rm(file);
    await rm(lock);
    await assert.rejects(appending, { name: 'SessionStoreError', code: 'not-found' });
    assert.equal(existsSync(file), false);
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
      const ownerBefore = await readFile(lock, 'utf8');
      assert.ok(ownerBefore.length > 0);
      const mtimeBefore = (await stat(lock)).mtimeMs;
      await new Promise((resolve) => setTimeout(resolve, LOCK_REFRESH_MS + 500));
      assert.equal(await readFile(lock, 'utf8'), ownerBefore, 'the owner token must not change across a renewal');
      assert.ok((await stat(lock)).mtimeMs > mtimeBefore, "expected the lock's mtime to be refreshed while still held");

      // Simulate another writer having reclaimed the lock (e.g. after judging it stale) while this call still thinks it holds it.
      await rm(lock, { force: true });
      await writeFile(lock, 'another-writer', { flag: 'wx' });
      release();
      await holding;
      assert.equal(await readFile(lock, 'utf8'), 'another-writer', 'release must not remove a lock that another writer now holds');
    },
  );
});

describe('MemorySessionStore', () => {
  it('drops the least recently updated session past maxSessions', async () => {
    const store = new MemorySessionStore({ maxSessions: 2 });
    await store.create({ id: 'a', agent: 'x', params: {} });
    await store.create({ id: 'b', agent: 'x', params: {} });
    await store.appendTurn('a', turnRecord(0));
    await store.create({ id: 'c', agent: 'x', params: {} });
    assert.deepEqual((await store.list()).map((s) => s.id).sort(), ['a', 'c']);
  });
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
});
