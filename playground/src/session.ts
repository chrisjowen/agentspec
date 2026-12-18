/**
 * The playground service, split into cohesive modules:
 * - `session-types.ts`: the shapes shared across them (`Problem`, `CheckResult`, `RunRequest`,
 *   `StreamEvent`, `ServiceOptions`).
 * - `playground.ts`: `Playground`, which validates, sandbox-checks and binds file sets.
 * - `playground-session.ts`: `PlaygroundSession`, one visitor's open agent or crew session.
 *
 * Re-exported here so existing importers keep working.
 */
export { Playground } from './playground.ts';
export { PlaygroundSession } from './playground-session.ts';
export type { CheckResult, Problem, RunRequest, ServiceOptions, StreamEvent } from './session-types.ts';
