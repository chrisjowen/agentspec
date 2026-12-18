import type { GateDecision, GateRequest } from './handlers.ts';
import type { Verdict } from './workflow/types.ts';

/** A gate put to a person: its request, and the verdicts they may give. */
export interface HumanRequest extends GateRequest {
  verdicts: Verdict[];
}

/**
 * How the host reaches a person: for a crew/v2 `human` gate decider, and for the human@1
 * pattern. `ask` may take hours; after a restart the runtime asks again with the same
 * `request.id`, so a channel that persists its questions answers a repeated id from what it
 * already has.
 */
export interface HumanChannel {
  ask(request: HumanRequest, signal: AbortSignal): Promise<GateDecision>;
}
