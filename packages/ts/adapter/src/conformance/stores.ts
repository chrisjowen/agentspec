import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SessionStoreError, type SessionStore, type TurnRecord } from '../sessions/types.ts';

/** How a store under test is made: `open` returns the store, `reopen` the same data seen by a fresh instance (a restart). */
export interface SessionStoreTarget {
  name: string;
  open(): Promise<SessionStore> | SessionStore;
  /** A new store instance over the same data, for durable stores; omit for stores that are not durable. */
  reopen?: (() => Promise<SessionStore> | SessionStore) | undefined;
}

/** A turn record for tests. */
export function turnRecord(index: number, extra: Partial<TurnRecord> = {}): TurnRecord {
  return {
    version: 1,
    index,
    at: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    input: `input ${index}`,
    status: 'ok',
    output: `output ${index}`,
    ended: false,
    toolCalls: [],
    events: [],
    ...extra,
  };
}

const rejectsWith = (code: string) => (error: unknown) => error instanceof SessionStoreError && error.code === code;

/**
 * Register the SessionStore conformance cases for one store: the same cases every store (the
 * memory and file stores here, and any optional backend package) must pass.
 */
export function runSessionStoreConformance(target: SessionStoreTarget): void {
  describe(`${target.name} session store conformance`, () => {
    it('creates a session and loads it with its turns in order', async () => {
      const store = await target.open();
      const created = await store.create({ agent: 'desk', params: { tier: 'pro' }, identity: { user: 'u1' }, agentHash: 'sha256-a' });
      assert.equal(created.version, 1);
      assert.equal(created.turns, 0);
      assert.equal(created.status, 'active');
      await store.appendTurn(created.id, created.generation, turnRecord(0));
      await store.appendTurn(created.id, created.generation, turnRecord(1));
      const loaded = await store.load(created.id);
      assert.ok(loaded);
      assert.deepEqual(loaded.turns, [turnRecord(0), turnRecord(1)]);
      assert.equal(loaded.session.turns, 2);
      assert.equal(loaded.session.updatedAt, turnRecord(1).at);
      assert.deepEqual(loaded.session.params, { tier: 'pro' });
      assert.deepEqual(loaded.session.identity, { user: 'u1' });
      assert.equal(loaded.session.agentHash, 'sha256-a');
    });

    it('keeps a given id, and refuses a second session with it', async () => {
      const store = await target.open();
      const created = await store.create({ id: 'fixed id/1', agent: 'desk', params: {} });
      assert.equal(created.id, 'fixed id/1');
      await assert.rejects(store.create({ id: 'fixed id/1', agent: 'other', params: {} }), rejectsWith('conflict'));
    });

    it('creates only one of two sessions given the same id at once, by different agents', async () => {
      const store = await target.open();
      const results = await Promise.allSettled(['alpha', 'beta'].map((agent) => store.create({ id: 'raced', agent, params: {} })));
      const created = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
      assert.equal(created.length, 1, 'exactly one create succeeds');
      assert.ok(results.some((r) => r.status === 'rejected' && rejectsWith('conflict')(r.reason)), 'the other is a conflict');
      await store.appendTurn('raced', created[0]!.generation, turnRecord(0));
      assert.equal((await store.load('raced'))!.session.agent, created[0]!.agent);
      assert.deepEqual((await store.list()).filter((s) => s.id === 'raced').map((s) => s.agent), [created[0]!.agent]);
    });

    it('appends idempotently by turn index and refuses a turn out of order', async () => {
      const store = await target.open();
      const { id, generation } = await store.create({ agent: 'desk', params: {} });
      await store.appendTurn(id, generation, turnRecord(0));
      await store.appendTurn(id, generation, turnRecord(0));
      await assert.rejects(store.appendTurn(id, generation, turnRecord(0, { output: 'different' })), rejectsWith('conflict'));
      await assert.rejects(store.appendTurn(id, generation, turnRecord(2)), rejectsWith('conflict'));
      assert.equal((await store.load(id))!.turns.length, 1);
    });

    it('takes a retried turn with its object members in another order as the same turn, but not reordered array items', async () => {
      const store = await target.open();
      const { id, generation } = await store.create({ agent: 'desk', params: {} });
      const call = { tool: 'look', args: { query: 'q', options: { limit: 2, tags: ['a', 'b'] } }, verdict: 'allow' as const };
      await store.appendTurn(id, generation, turnRecord(0, { toolCalls: [call] }));
      const reordered = Object.fromEntries(Object.entries(turnRecord(0)).reverse()) as unknown as TurnRecord;
      reordered.toolCalls = [{ verdict: 'allow', args: { options: { tags: ['a', 'b'], limit: 2 }, query: 'q' }, tool: 'look' }];
      await store.appendTurn(id, generation, reordered);
      reordered.toolCalls = [{ ...call, args: { ...call.args, options: { limit: 2, tags: ['b', 'a'] } } }];
      await assert.rejects(store.appendTurn(id, generation, reordered), rejectsWith('conflict'));
      assert.equal((await store.load(id))!.turns.length, 1);
    });

    it('refuses a turn for an unknown session and loads nothing for one', async () => {
      const store = await target.open();
      await assert.rejects(store.appendTurn('nope', 'g1', turnRecord(0)), rejectsWith('not-found'));
      assert.equal(await store.load('nope'), undefined);
    });

    it('refuses a turn whose generation predates a delete and re-create under the same id, even at turn 0', async () => {
      const store = await target.open();
      const first = await store.create({ id: 'reused-gen', agent: 'desk', params: {} });
      await store.delete('reused-gen');
      const second = await store.create({ id: 'reused-gen', agent: 'desk', params: {} });
      assert.notEqual(first.generation, second.generation);
      await assert.rejects(store.appendTurn('reused-gen', first.generation, turnRecord(0)), rejectsWith('not-found'));
      await store.appendTurn('reused-gen', second.generation, turnRecord(0));
      assert.equal((await store.load('reused-gen'))!.turns.length, 1);
    });

    it('marks a session ended by its last turn', async () => {
      const store = await target.open();
      const { id, generation } = await store.create({ agent: 'desk', params: {} });
      await store.appendTurn(id, generation, turnRecord(0, { ended: true }));
      assert.equal((await store.load(id))!.session.status, 'ended');
    });

    it('lists sessions newest first, by agent, before a time and up to a limit', async () => {
      const store = await target.open();
      const a = await store.create({ agent: 'alpha', params: {} });
      const b = await store.create({ agent: 'beta', params: {} });
      const c = await store.create({ agent: 'alpha', params: {} });
      await store.appendTurn(a.id, a.generation, turnRecord(0, { at: '2026-01-01T00:00:03.000Z' }));
      await store.appendTurn(b.id, b.generation, turnRecord(0, { at: '2026-01-01T00:00:02.000Z' }));
      await store.appendTurn(c.id, c.generation, turnRecord(0, { at: '2026-01-01T00:00:01.000Z' }));
      const ids = (await store.list()).map((s) => s.id);
      assert.deepEqual(ids.filter((id) => [a.id, b.id, c.id].includes(id)), [a.id, b.id, c.id]);
      assert.deepEqual((await store.list({ agent: 'alpha' })).map((s) => s.id), [a.id, c.id]);
      assert.deepEqual((await store.list({ agent: 'alpha', before: '2026-01-01T00:00:02.000Z' })).map((s) => s.id), [c.id]);
      assert.equal((await store.list({ limit: 1 })).length, 1);
    });

    it('deletes a session for good, and deleting an unknown one does nothing', async () => {
      const store = await target.open();
      const { id, generation } = await store.create({ agent: 'desk', params: {} });
      await store.appendTurn(id, generation, turnRecord(0));
      await store.delete(id);
      await store.delete(id);
      assert.equal(await store.load(id), undefined);
      assert.ok(!(await store.list()).some((s) => s.id === id));
      // A deleted id is free again, for any agent.
      await store.create({ id: 'reused', agent: 'desk', params: {} });
      await store.delete('reused');
      await store.create({ id: 'reused', agent: 'other', params: {} });
      assert.equal((await store.load('reused'))!.session.agent, 'other');
    });

    it('keeps turns in order when they are appended at once', async () => {
      const store = await target.open();
      const { id, generation } = await store.create({ agent: 'desk', params: {} });
      const results = await Promise.allSettled([0, 1, 2, 3].map((i) => store.appendTurn(id, generation, turnRecord(i))));
      const stored = (await store.load(id))!.turns;
      assert.deepEqual(stored.map((t) => t.index), stored.map((_, i) => i), 'stored turns are contiguous');
      assert.ok(results.filter((r) => r.status === 'fulfilled').length === stored.length);
    });

    const reopen = target.reopen;
    if (reopen) {
      it('is durable: a reopened store sees every session and turn', async () => {
        const store = await target.open();
        assert.equal(store.durable, true);
        const { id, generation } = await store.create({ agent: 'desk', params: { a: 1 } });
        await store.appendTurn(id, generation, turnRecord(0));
        const again = await reopen();
        const loaded = await again.load(id);
        assert.ok(loaded);
        assert.deepEqual(loaded.turns, [turnRecord(0)]);
        await again.appendTurn(id, generation, turnRecord(1));
        assert.equal((await store.load(id))!.turns.length, 2);
      });
    }
  });
}
