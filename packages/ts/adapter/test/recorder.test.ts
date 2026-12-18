import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { PolicyTrace } from '../src/policy.ts';
import { TurnRecorder } from '../src/sessions/recorder.ts';

const session = { id: 's1', agent: 'desk', params: {} };

function trace(name: string, tool: string, data: Record<string, unknown>): PolicyTrace {
  return { event: { name, tool, data, session }, guards: [], decision: { verdict: 'allow', asked: false }, hooks: [] };
}

describe('TurnRecorder', () => {
  it('matches an after_tool_call to its before_tool_call by args, not just by arrival order, for concurrent calls to one tool', () => {
    const recorder = new TurnRecorder();
    recorder.observe(trace('before_tool_call', 'search', { args: { q: 'a' } }));
    recorder.observe(trace('before_tool_call', 'search', { args: { q: 'b' } }));
    // Call "a" started first but finishes first too, while "b" is still pending.
    recorder.observe(trace('after_tool_call', 'search', { args: { q: 'a' }, result: 'result-a' }));
    recorder.observe(trace('after_tool_call', 'search', { args: { q: 'b' }, result: 'result-b' }));
    const { toolCalls } = recorder.take();
    assert.deepEqual(
      toolCalls.map((c) => ({ args: c.args, result: c.result })),
      [
        { args: { q: 'a' }, result: 'result-a' },
        { args: { q: 'b' }, result: 'result-b' },
      ],
    );
  });
});
