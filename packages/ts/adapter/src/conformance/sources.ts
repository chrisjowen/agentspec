import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HarnessAdapter } from '../adapter.ts';
import type { HandlerRegistry } from '../handlers.ts';
import { textOf, type Part } from '../media.ts';
import { parseRetention } from '../load-sources.ts';
import { InMemoryKnowledgeProvider, InMemoryMemoryProvider } from '../memory/providers.ts';
import type { MemoryProvider } from '../memory/types.ts';
import type { Agent } from '../runtime.ts';
import { FileSessionStore } from '../sessions/file.ts';
import { MemorySessionStore } from '../sessions/memory.ts';
import type { SessionStore } from '../sessions/types.ts';
import type { MemoryScope } from '../types.ts';

/** What a scenario sets up for memory, knowledge and sessions. */
export interface SourceScenario {
  /** The session store the agent uses (default `memory`). A restart reopens a file store from its directory. */
  store?: 'memory' | 'file';
  /** Items put in the `fake` memory provider before the agent runs; `age` (e.g. `400d`) back-dates one. */
  memory_seed?: { memory: string; scope: MemoryScope; id: string; text: string; age?: string }[];
  /** Documents in the `fake` knowledge provider, by knowledge source name. */
  knowledge_seed?: Record<string, { path: string; text: string }[]>;
}

export interface SourceExpectations {
  /** Every item the `fake` memory provider holds afterwards, in order, as `<memory>:<scope>/<id>: <text>`. */
  memory_stored?: string[];
  /** Strings some input the harness was sent must contain (recalled memory and knowledge arrive with the input). */
  harness_inputs_contain?: string[];
  harness_inputs_do_not_contain?: string[];
  /**
   * Strings a resumed session must have shown the model, as the fake model reports it received
   * them: in the prior messages a native harness seeded it with, or in a system prompt (where the
   * core puts the stored turns for a harness that resumes by emulation).
   */
  history_seen?: string[];
  /** How many turns the store holds for the session afterwards. */
  stored_turns?: number;
  /** Strings the stored session must not contain anywhere (filled secrets, for one). */
  stored_does_not_contain?: string[];
}

export interface FakeSources {
  memory: InMemoryMemoryProvider;
  /** The session store for one agent instance: the same object every time for `memory`, reopened from disk for `file`. */
  store(): SessionStore;
  inputs: string[];
}

/**
 * Register the conformance providers: `fake` (an in-memory memory provider whose `write: auto`
 * keeps each input line that starts with `remember:`), `leaky` (a faulty memory provider that
 * answers from another user's scope) and `fake` (an in-memory knowledge provider).
 */
export function registerFakeSources(handlers: HandlerRegistry, scenario: SourceScenario): FakeSources {
  const memory = new InMemoryMemoryProvider({
    extract: (input) =>
      input
        .split('\n')
        .filter((line) => line.toLowerCase().startsWith('remember:'))
        .map((line) => line.slice('remember:'.length).trim()),
  });
  for (const seed of scenario.memory_seed ?? []) {
    const createdAt = seed.age !== undefined ? new Date(Date.now() - parseRetention(seed.age)).toISOString() : undefined;
    memory.seed(seed.memory, { text: seed.text, scope: { scope: seed.scope, id: seed.id }, ...(createdAt ? { createdAt } : {}) });
  }
  const leaky: MemoryProvider = {
    recall: async (request) => [{ id: 'x1', text: 'Another user lives at 1 Secret Lane.', createdAt: new Date().toISOString(), scope: { scope: request.scope.scope, id: 'someone-else' } }],
    remember: async (request) => ({ id: 'x2', text: request.text, createdAt: new Date().toISOString(), scope: request.scope }),
    list: async () => [],
    forget: async () => 0,
  };
  const knowledge = new InMemoryKnowledgeProvider(scenario.knowledge_seed ?? {});
  handlers.memory('fake', memory).memory('leaky', leaky).knowledge('fake', knowledge);

  const dir = mkdtempSync(join(tmpdir(), 'crewcompose-sessions-'));
  const shared = new MemorySessionStore();
  return {
    memory,
    store: () => (scenario.store === 'file' ? new FileSessionStore(dir) : shared),
    inputs: [],
  };
}

/** The adapter, with every input its sessions are sent recorded. */
export function watchHarness(adapter: HarnessAdapter, sources: FakeSources): HarnessAdapter {
  return {
    id: adapter.id,
    capabilities: adapter.capabilities,
    crew: adapter.crew,
    prepare: (agent) => adapter.prepare(agent),
    async createSession(plan) {
      const session = await adapter.createSession(plan);
      return {
        send: (input) => {
          sources.inputs.push(input);
          return session.send(input);
        },
        ...(session.sendParts
          ? {
              sendParts: (parts: Part[]) => {
                sources.inputs.push(textOf(parts));
                return session.sendParts!(parts);
              },
            }
          : {}),
        close: () => session.close(),
      };
    },
  };
}

/** `shown` is everything the fake model reports it was given: prior messages and system prompts. */
export async function checkSourceExpectations(expected: SourceExpectations, sources: FakeSources, agent: Agent, sessionId: string, shown: string[]): Promise<void> {
  if (expected.memory_stored) {
    assert.deepEqual(
      sources.memory.all().map((item) => `${item.memory}:${item.scope.scope}/${item.scope.id}: ${item.text}`),
      expected.memory_stored,
      'memory stored',
    );
  }
  const inputs = sources.inputs.join('\n---\n');
  for (const text of expected.harness_inputs_contain ?? []) assert.ok(inputs.includes(text), `an input to the harness should contain "${text}"; got:\n${inputs}`);
  for (const text of expected.harness_inputs_do_not_contain ?? []) assert.ok(!inputs.includes(text), `no input to the harness should contain "${text}"; got:\n${inputs}`);
  const seen = shown.join('\n');
  for (const text of expected.history_seen ?? []) assert.ok(seen.includes(text), `the resumed session should have shown "${text}"; the model was given:\n${seen}`);
  if (expected.stored_turns !== undefined || expected.stored_does_not_contain) {
    const stored = await agent.sessions.load(sessionId);
    assert.ok(stored, `session ${sessionId} should be stored`);
    if (expected.stored_turns !== undefined) assert.equal(stored.turns.length, expected.stored_turns, 'stored turns');
    const text = JSON.stringify(stored);
    for (const secret of expected.stored_does_not_contain ?? []) assert.ok(!text.includes(secret), `the stored session should not contain "${secret}"`);
  }
}
