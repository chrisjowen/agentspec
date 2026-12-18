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
      await store.appendTurn(created.id, turnRecord(0));
      await store.appendTurn(created.id, turnRecord(1));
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

    it('appends idempotently by turn index and refuses a turn out of order', async () => {
      const store = await target.open();
      const { id } = await store.create({ agent: 'desk', params: {} });
      await store.appendTurn(id, turnRecord(0));
      await store.appendTurn(id, turnRecord(0));
      await assert.rejects(store.appendTurn(id, turnRecord(0, { output: 'different' })), rejectsWith('conflict'));
      await assert.rejects(store.appendTurn(id, turnRecord(2)), rejectsWith('conflict'));
      assert.equal((await store.load(id))!.turns.length, 1);
    });

    it('refuses a turn for an unknown session and loads nothing for one', async () => {
      const store = await target.open();
      await assert.rejects(store.appendTurn('nope', turnRecord(0)), rejectsWith('not-found'));
      assert.equal(await store.load('nope'), undefined);
    });

    it('marks a session ended by its last turn', async () => {
      const store = await target.open();
      const { id } = await store.create({ agent: 'desk', params: {} });
      await store.appendTurn(id, turnRecord(0, { ended: true }));
      assert.equal((await store.load(id))!.session.status, 'ended');
    });

    it('lists sessions newest first, by agent, before a time and up to a limit', async () => {
      const store = await target.open();
      const a = await store.create({ agent: 'alpha', params: {} });
      const b = await store.create({ agent: 'beta', params: {} });
      const c = await store.create({ agent: 'alpha', params: {} });
      await store.appendTurn(a.id, turnRecord(0, { at: '2026-01-01T00:00:03.000Z' }));
      await store.appendTurn(b.id, turnRecord(0, { at: '2026-01-01T00:00:02.000Z' }));
      await store.appendTurn(c.id, turnRecord(0, { at: '2026-01-01T00:00:01.000Z' }));
      const ids = (await store.list()).map((s) => s.id);
      assert.deepEqual(ids.filter((id) => [a.id, b.id, c.id].includes(id)), [a.id, b.id, c.id]);
      assert.deepEqual((await store.list({ agent: 'alpha' })).map((s) => s.id), [a.id, c.id]);
      assert.deepEqual((await store.list({ agent: 'alpha', before: '2026-01-01T00:00:02.000Z' })).map((s) => s.id), [c.id]);
      assert.equal((await store.list({ limit: 1 })).length, 1);
    });

    it('deletes a session for good, and deleting an unknown one does nothing', async () => {
      const store = await target.open();
      const { id } = await store.create({ agent: 'desk', params: {} });
      await store.appendTurn(id, turnRecord(0));
      await store.delete(id);
      await store.delete(id);
      assert.equal(await store.load(id), undefined);
      assert.ok(!(await store.list()).some((s) => s.id === id));
    });

    it('keeps turns in order when they are appended at once', async () => {
      const store = await target.open();
      const { id } = await store.create({ agent: 'desk', params: {} });
      const results = await Promise.allSettled([0, 1, 2, 3].map((i) => store.appendTurn(id, turnRecord(i))));
      const stored = (await store.load(id))!.turns;
      assert.deepEqual(stored.map((t) => t.index), stored.map((_, i) => i), 'stored turns are contiguous');
      assert.ok(results.filter((r) => r.status === 'fulfilled').length === stored.length);
    });

    const reopen = target.reopen;
    if (reopen) {
      it('is durable: a reopened store sees every session and turn', async () => {
        const store = await target.open();
        assert.equal(store.durable, true);
        const { id } = await store.create({ agent: 'desk', params: { a: 1 } });
        await store.appendTurn(id, turnRecord(0));
        const again = await reopen();
        const loaded = await again.load(id);
        assert.ok(loaded);
        assert.deepEqual(loaded.turns, [turnRecord(0)]);
        await again.appendTurn(id, turnRecord(1));
        assert.equal((await store.load(id))!.turns.length, 2);
      });
    }
  });
}
