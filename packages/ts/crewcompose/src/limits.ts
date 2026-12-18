import { parse as parseYamlValue } from 'yaml';
import { contentFile } from './content.ts';
import type { DiagnosticCode } from './diagnostics.ts';
import { isObject, pointer } from './locations.ts';
import { resolvePinned } from './lock.ts';
import { parseReference } from './reference.ts';
import type { ValidateOptions } from './validate.ts';

/** The numeric caps of an agent/v1 `limits` block (§7.5), with `tokens.*` flattened. */
export const LIMIT_CAPS = ['max_turns', 'max_steps', 'max_tool_calls', 'tokens.input', 'tokens.output', 'tokens.total', 'timeout', 'turn_timeout', 'budget_usd'] as const;
export type LimitCap = (typeof LIMIT_CAPS)[number];

/** `200k` → 200000, `1m` → 1000000; integers pass through. NaN when malformed. */
export function tokenCount(value: unknown): number {
  if (typeof value === 'number') return value;
  const match = typeof value === 'string' ? /^([1-9][0-9]*)([kKmM]?)$/.exec(value) : null;
  if (!match) return Number.NaN;
  const unit = match[2]!.toLowerCase();
  return Number(match[1]) * (unit === 'k' ? 1_000 : unit === 'm' ? 1_000_000 : 1);
}

/** `30s` → 30000; `500ms`, `15m` and `2h` likewise. NaN when malformed. */
export function durationMs(value: unknown): number {
  const match = typeof value === 'string' ? /^([1-9][0-9]*)(ms|s|m|h)$/.exec(value) : null;
  if (!match) return Number.NaN;
  return Number(match[1]) * { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 }[match[2] as 'ms' | 's' | 'm' | 'h'];
}

/** The caps a `limits` block (or an `overrides.limits`) declares, as numbers: durations in ms, tokens as counts. */
export function limitCaps(limits: unknown): Map<LimitCap, number> {
  const caps = new Map<LimitCap, number>();
  if (!isObject(limits)) return caps;
  for (const cap of LIMIT_CAPS) {
    const [key, sub] = cap.split('.') as [string, string | undefined];
    const raw = sub === undefined ? limits[key] : isObject(limits[key]) ? limits[key][sub] : undefined;
    if (raw === undefined) continue;
    const value = key === 'tokens' ? tokenCount(raw) : key === 'timeout' || key === 'turn_timeout' ? durationMs(raw) : typeof raw === 'number' ? raw : Number.NaN;
    if (!Number.isNaN(value)) caps.set(cap, value);
  }
  return caps;
}

/** The `overrides.limits` caps above the agent's own: a crew may only tighten an agent's limits. */
export function widenedLimits(agentLimits: unknown, overrides: unknown): { cap: LimitCap; message: string }[] {
  const own = limitCaps(agentLimits);
  const widened: { cap: LimitCap; message: string }[] = [];
  for (const [cap, value] of limitCaps(overrides)) {
    const limit = own.get(cap);
    if (limit !== undefined && value > limit) {
      widened.push({ cap, message: `${cap} would raise the agent's own limit; a crew can only tighten an agent's limits` });
    }
  }
  return widened;
}

type Add = (code: DiagnosticCode, ptr: string, message: string) => void;

/**
 * Check each local member's and template's `overrides.limits` against its agent file's
 * `limits` (`limit-widened`). Agent files that cannot be read here are checked when the
 * runtime loads the crew; a reference that does not resolve is reported elsewhere.
 */
export async function checkLimitOverrides(sections: Record<string, unknown>, options: ValidateOptions, add: Add): Promise<void> {
  if (options.baseDir === undefined) return;
  for (const [section, entries] of Object.entries(sections)) {
    if (!isObject(entries)) continue;
    for (const [name, entry] of Object.entries(entries)) {
      if (!isObject(entry) || typeof entry.agent !== 'string' || !isObject(entry.overrides) || !isObject(entry.overrides.limits)) continue;
      const agentLimits = await readAgentLimits(entry.agent, options);
      if (agentLimits === undefined) continue;
      for (const { cap, message } of widenedLimits(agentLimits, entry.overrides.limits)) {
        add('limit-widened', pointer([section, name, 'overrides', 'limits', ...cap.split('.')]), message);
      }
    }
  }
}

async function readAgentLimits(raw: string, options: ValidateOptions): Promise<unknown> {
  const parsed = parseReference(raw, { kind: 'agent' });
  if (!parsed.ok) return undefined;
  try {
    const resolved = await resolvePinned(parsed.ref, { baseDir: options.baseDir!, registry: options.registry }, options.lock, { pinFiles: true });
    const data = contentFile(resolved.content, 'config.yaml');
    if (!data) return undefined;
    const doc: unknown = parseYamlValue(new TextDecoder().decode(data));
    return isObject(doc) ? (doc.limits ?? null) : undefined;
  } catch {
    return undefined;
  }
}
