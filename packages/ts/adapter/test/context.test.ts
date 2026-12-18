import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ContextManager, HandlerRegistry, Policy, type ContextPolicy, type TranscriptItem } from '../src/index.ts';

const session = { id: 's', agent: 'a', params: {} };

describe('ContextManager', () => {
  it('compacts a non-contiguous removable range into one summary, with the kept result after it', async () => {
    const policy: ContextPolicy = {
      strategy: 'compact',
      at: { share: 0.8 },
      keep: { firstTurns: 1, lastTurns: 1, tools: ['echo'] },
    };
    const events = new Policy({ hooks: {}, guards: {} }, session, { handlers: new HandlerRegistry() });
    const manager = new ContextManager(policy, events, {});
    const items: TranscriptItem[] = [
      { kind: 'user', text: 'The task statement.', turn: 1 },
      { kind: 'assistant', text: 'Understood.', turn: 1 },
      { kind: 'user', text: 'Second turn input.', turn: 2 },
      { kind: 'tool', text: 'echo: pinned-fact', turn: 2, tool: 'echo' },
      { kind: 'tool', text: 'add: 42', turn: 2, tool: 'add' },
      { kind: 'assistant', text: 'Second turn answer.', turn: 2 },
      { kind: 'user', text: 'Third turn input.', turn: 3 },
    ];

    const out = await manager.apply(items, 900, 1000, async () => '[the summary]');

    assert.deepEqual(
      out.map((item) => item.kind),
      ['user', 'assistant', 'summary', 'tool', 'user'],
    );
    assert.equal(out.filter((item) => item.kind === 'summary').length, 1);
    assert.equal(out[3]!.tool, 'echo');
  });
});
