import { createHash } from 'node:crypto';
import { serializeLock, type Lock } from 'crewcompose';
import { SessionResumeError } from './errors.ts';
import type { Identity } from './memory/types.ts';
import type { NewSession, SessionRecord } from './sessions/types.ts';
import type { ResolvedAgent } from './types.ts';

/**
 * The record a new session of `agent` is stored with. Its retention is the agent file's own
 * `session.retention`, else `fallbackRetention` (a crew's `session.retention`, for its members).
 */
export function newSessionRecord(
  agent: ResolvedAgent,
  id: string,
  params: Record<string, unknown>,
  identity: Identity | undefined,
  fallbackRetention: string | undefined,
): NewSession {
  const retention = agent.session?.retention ?? fallbackRetention;
  return {
    id,
    agent: agent.name,
    params,
    ...(agent.hash !== undefined ? { agentHash: agent.hash } : {}),
    ...(agent.lock !== undefined ? { lockHash: lockHash(agent.lock) } : {}),
    ...(identity !== undefined ? { identity } : {}),
    ...(retention !== undefined ? { retention } : {}),
  };
}

/**
 * Refuse to resume a stored session that ended, belongs to another agent, was started for
 * another identity (when one is given), or whose agent file or lock changed since it started
 * (unless `allowChanged`).
 */
export function checkResumable(session: SessionRecord, agent: ResolvedAgent, options: { identity?: Identity | undefined; allowChanged?: boolean | undefined }): void {
  const id = session.id;
  if (session.agent !== agent.name) throw new SessionResumeError(id, `it belongs to agent "${session.agent}"`);
  if (session.status === 'ended') throw new SessionResumeError(id, 'it has ended (an after_turn guard denied, or a limit ended it)');
  if (!options.allowChanged) {
    if (session.agentHash !== agent.hash) throw new SessionResumeError(id, 'the agent file changed since it started; pass allowChanged to resume it anyway');
    const lock = agent.lock !== undefined ? lockHash(agent.lock) : undefined;
    if (session.lockHash !== lock) throw new SessionResumeError(id, 'the lock changed since it started; pass allowChanged to resume it anyway');
  }
  if (options.identity !== undefined && JSON.stringify(sorted(options.identity)) !== JSON.stringify(sorted(session.identity ?? {}))) {
    throw new SessionResumeError(id, 'the identity differs from the one it started with');
  }
}

/** The hash a session records of the lock its agent was held to. */
function lockHash(lock: Lock): string {
  return `sha256-${createHash('sha256').update(serializeLock(lock)).digest('hex')}`;
}

function sorted(identity: Identity): Record<string, string> {
  return Object.fromEntries(Object.entries(identity).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)));
}
