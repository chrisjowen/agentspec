import type { Lock } from 'crewcompose';
import { BindingError } from './errors.ts';
import type { PolicyObserver, PolicyTrace } from './policy.ts';
import type { ResolvedAgent } from './types.ts';

/** Looks up a secret by name. Returns undefined when the secret is not available. */
type Secrets = (name: string) => string | undefined;

/** What an instrumentation is shown of an agent (each sub-agent and crew member too) or a crew when it is bound. */
export interface InstrumentedTarget {
  kind: 'agent' | 'crew';
  name: string;
  version?: string;
  /** The extension blocks the file carries, by key (`otel`, `mlops`, ...). */
  blocks: Record<string, unknown>;
  /** The resolved agent, for agents. */
  agent?: ResolvedAgent;
  /** The lock the file's references were held to, if any. */
  lock?: Lock;
  /** The host's secrets: where endpoints and credentials come from. */
  secrets: Secrets;
}

/**
 * Telemetry or run tracking attached to every agent and crew a host binds. `bind` sees each
 * agent and crew once, may refuse it by throwing (a missing credential, an unknown exporter),
 * and returns the observer for the events of its sessions, or nothing to stay out of it.
 */
export interface Instrumentation {
  readonly name: string;
  bind(target: InstrumentedTarget): PolicyObserver | undefined;
}

/** The bundled default extensions whose packages are loaded on demand, by block key. */
export const INSTRUMENTATION_PACKAGES = { otel: '@crewcompose/otel', mlops: '@crewcompose/mlops' } as const;

/** Environment variables that configure an OTLP endpoint (the OpenTelemetry SDK's own). */
const OTLP_ENDPOINT_VARS = [
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
  'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT',
  'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT',
] as const;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Every agent's extension blocks: the agent's, then each sub-agent's, depth first. */
export function agentBlocks(agent: ResolvedAgent): Record<string, unknown>[] {
  const blocks: Record<string, unknown>[] = [Object.assign({}, ...agent.extensions.map((e) => e.blocks))];
  for (const tool of agent.tools) if (tool.kind === 'agent') blocks.push(...agentBlocks(tool.agent));
  return blocks;
}

/** Whether OpenTelemetry has somewhere to send: an OTLP endpoint in the environment or an `otel` block's `endpoint`. */
export function otelWanted(blocks: Record<string, unknown>[], env: NodeJS.ProcessEnv = process.env): boolean {
  if (String(env.OTEL_SDK_DISABLED ?? '').toLowerCase() === 'true') return false;
  if (OTLP_ENDPOINT_VARS.some((name) => (env[name] ?? '') !== '')) return true;
  return blocks.some((b) => isObject(b.otel) && typeof b.otel.endpoint === 'string' && b.otel.endpoint !== '');
}

const loaded = new Map<string, Promise<Instrumentation | undefined>>();
let warned = false;

async function load(name: string): Promise<Instrumentation | undefined> {
  let pending = loaded.get(name);
  if (!pending) {
    pending = (async () => {
      try {
        const module = (await import(name)) as { instrumentation?: () => Instrumentation };
        if (typeof module.instrumentation !== 'function') throw new BindingError(`${name} does not export instrumentation()`);
        return module.instrumentation();
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if ((code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') && String((error as Error).message).includes(name)) return undefined;
        throw error;
      }
    })();
    loaded.set(name, pending);
  }
  return pending;
}

/**
 * The instrumentation a host gets without asking, for agents and crews whose extension blocks
 * are `blocks`: OpenTelemetry (`@crewcompose/otel`) whenever an endpoint is configured, and run
 * tracking (`@crewcompose/mlops`) whenever a file declares an `mlops` block. A file that asks for
 * either when its package is not installed fails to bind; an endpoint in the environment alone
 * only warns.
 */
export async function defaultInstrumentation(blocks: Record<string, unknown>[], env: NodeJS.ProcessEnv = process.env): Promise<Instrumentation[]> {
  const found: Instrumentation[] = [];
  if (otelWanted(blocks, env)) {
    const otel = await load(INSTRUMENTATION_PACKAGES.otel);
    if (otel) found.push(otel);
    else if (blocks.some((b) => isObject(b.otel))) throw new BindingError(`an otel block names an endpoint, and ${INSTRUMENTATION_PACKAGES.otel} is not installed`);
    else if (!warned) {
      warned = true;
      process.emitWarning(`an OTLP endpoint is configured, and ${INSTRUMENTATION_PACKAGES.otel} is not installed: agent telemetry is off`);
    }
  }
  if (blocks.some((b) => b.mlops !== undefined)) {
    const mlops = await load(INSTRUMENTATION_PACKAGES.mlops);
    if (!mlops) throw new BindingError(`an mlops block asks for run tracking, and ${INSTRUMENTATION_PACKAGES.mlops} is not installed`);
    found.push(mlops);
  }
  return found;
}

/** The host's choice when it gave one (`false` for none), else {@link defaultInstrumentation}. */
export async function resolveInstrumentation(
  chosen: Instrumentation[] | false | undefined,
  blocks: Record<string, unknown>[],
): Promise<Instrumentation[]> {
  if (chosen === false) return [];
  return chosen ?? defaultInstrumentation(blocks);
}

/** One observer that calls each of `observers` in turn; one that throws never stops the others. */
export function composeObservers(...observers: (PolicyObserver | undefined)[]): PolicyObserver | undefined {
  const present = observers.filter((o): o is PolicyObserver => o !== undefined);
  if (present.length <= 1) return present[0];
  return (trace: PolicyTrace) => {
    for (const observer of present) {
      try {
        observer(trace);
      } catch {
        // An observer never changes the outcome.
      }
    }
  };
}

/** Bind every instrumentation to one target and compose their observers. */
export function bindInstrumentation(instrumentation: readonly Instrumentation[], target: InstrumentedTarget): PolicyObserver | undefined {
  return composeObservers(...instrumentation.map((i) => i.bind(target)));
}
