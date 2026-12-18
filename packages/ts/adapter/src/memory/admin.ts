import { randomUUID } from 'node:crypto';
import { fillDeep } from '../bindings.ts';
import type { HandlerRegistry } from '../handlers.ts';
import { Policy, type Approver, type HookFailure, type PolicyObserver } from '../policy.ts';
import type { EnvironmentResolver, SecretResolver } from '../preflight.ts';
import type { ResolvedAgent } from '../types.ts';
import { recallable } from './sources.ts';
import type { Identity, MemoryItem, MemoryRequest } from './types.ts';

/** The identities `memories` and `forget` act on: a user, a tenant, a crew run or one session. */
export type MemoryOwner = Identity & { session?: string };

/** What the administrative memory API needs from the agent it acts for. */
export interface MemoryAdmin {
  agent: ResolvedAgent;
  handlers: HandlerRegistry;
  secrets: SecretResolver;
  environment: EnvironmentResolver;
  approve?: Approver | undefined;
  onHookError?: ((failure: HookFailure) => void) | undefined;
  observe?: PolicyObserver | undefined;
  /** The clock memory retention is checked against. */
  now: Date;
}

/**
 * Every item the agent's memories hold for an owner, by memory. A recall like any other: only
 * items within the memory's retention, `after_recall` runs per memory, and a denied memory's
 * items are withheld.
 */
export async function ownerMemories(admin: MemoryAdmin, owner: MemoryOwner): Promise<Record<string, MemoryItem[]>> {
  const out: Record<string, MemoryItem[]> = {};
  const policy = adminPolicy(admin);
  for (const [name, request] of owned(admin, owner)) {
    const items = recallable(name, request.provider, request.request, await admin.handlers.getMemory(request.provider)!.list(request.request), admin.now);
    const decision = await policy.evaluate('after_recall', { items: items.map((item) => item.text), scope: request.request.scope.scope }, { memory: name });
    out[name] = decision.verdict === 'allow' ? items : [];
  }
  return out;
}

/**
 * Delete everything the agent's memories hold for an owner, or one memory's. Returns the count
 * deleted, by memory. `on_memory_forget` runs hooks only, so nothing here can be blocked or altered.
 */
export async function forgetOwner(admin: MemoryAdmin, owner: MemoryOwner, only?: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  const policy = adminPolicy(admin);
  for (const [name, request] of owned(admin, owner)) {
    if (only !== undefined && only !== name) continue;
    const count = await admin.handlers.getMemory(request.provider)!.forget(request.request);
    out[name] = count;
    await policy.evaluate('on_memory_forget', { scope: request.request.scope.scope, ids: 'all', count }, { memory: name });
  }
  return out;
}

/** A policy for the administrative memory API, which runs outside any one session. */
function adminPolicy(admin: MemoryAdmin): Policy {
  return new Policy(admin.agent, { id: randomUUID(), agent: admin.agent.name, params: {} }, {
    handlers: admin.handlers,
    approve: admin.approve,
    onHookError: admin.onHookError,
    observe: admin.observe,
  });
}

/** The memories whose scope the owner names (user, tenant, crew or session), with the request that reaches them. */
function owned(admin: MemoryAdmin, owner: MemoryOwner): [string, { provider: string; request: MemoryRequest }][] {
  const agent = admin.agent;
  return agent.memory.flatMap((memory) => {
    const id = memory.scope === 'agent' ? undefined : owner[memory.scope];
    if (id === undefined || id === '') return [];
    const request: MemoryRequest = {
      memory: memory.name,
      agent: agent.name,
      scope: { scope: memory.scope, id },
      config: fillDeep(memory.with, { secrets: admin.secrets, environment: admin.environment }, `memory "${memory.name}"`, agent.environment),
    };
    if (memory.retentionMs !== undefined) request.retentionMs = memory.retentionMs;
    return [[memory.name, { provider: memory.provider, request }]];
  });
}
