import { isNestedSpec, nestedSpecs } from 'crewcompose';
import type { ResolvedCrew } from './types.ts';

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The crew's pattern block as a mapping (empty when the crew has none). */
export function blockOf(crew: ResolvedCrew): Json {
  return isObject(crew.block) ? crew.block : {};
}

/** The first of `options` named as a whole word in a reply, looking at its first line first. */
export function parseChoice(text: string, options: readonly string[]): string | undefined {
  const find = (line: string) => {
    let best: { option: string; at: number } | undefined;
    for (const option of options) {
      const match = new RegExp(`(?:^|[^a-z0-9_-])${option.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z0-9_-])`, 'i').exec(line);
      if (match && (!best || match.index < best.at)) best = { option, at: match.index };
    }
    return best?.option;
  };
  return find(text.split('\n')[0] ?? '') ?? find(text);
}

/**
 * A typed choice: the `verdict` (or else `decision`) field of a member's structured output
 * (agent/v1 §5.4), when it is a string. Patterns read it before parsing the text, so a member
 * that declares an output with that field is read as typed data.
 */
export function typedChoice(output: unknown, options?: readonly string[]): string | undefined {
  if (!isObject(output)) return undefined;
  for (const field of ['verdict', 'decision']) {
    const value = output[field];
    if (typeof value === 'string' && (!options || options.some((o) => o.toLowerCase() === value.toLowerCase()))) return value;
  }
  return undefined;
}

/**
 * One piece of work in a composite pattern, as written at one of its `pattern_fields`: a
 * member's name (the member is asked directly) or a nested pattern (`{ pattern, <block> }`).
 */
export type Unit = { member: string } | { nested: Json };

/** Read a unit from a block value; undefined when it is neither a member name nor a nested pattern. */
export function unitOf(value: unknown): Unit | undefined {
  if (typeof value === 'string') return { member: value };
  return isNestedSpec(value) ? { nested: value } : undefined;
}

/** The members a unit may message: its member, or for a nested pattern every member the crew has. */
export function unitMembers(crew: ResolvedCrew, value: unknown): string[] {
  const unit = unitOf(value);
  if (!unit) return [];
  return 'member' in unit ? [unit.member] : crew.members.map((m) => m.name);
}

/**
 * The crew as a nested pattern sees it: the same members, limits and guards, with the nested
 * pattern's manifest and block in place of the outer ones. Throws when the crew's loader did not
 * resolve the nested pattern.
 */
export function viewOf(crew: ResolvedCrew, spec: Json): ResolvedCrew {
  const ref = String(spec.pattern);
  const pattern = crew.nested?.[ref];
  if (!pattern) throw new Error(`crew "${crew.name}" has no resolved nested pattern ${ref}`);
  return { ...crew, pattern, block: spec[pattern.block], outcome: { by: 'last' } };
}

/** Every pattern a crew runs, with the JSON Pointer of its block: its own, then each nested one, depth first. */
export function crewViews(crew: ResolvedCrew): { view: ResolvedCrew; pointer: string }[] {
  const out: { view: ResolvedCrew; pointer: string }[] = [];
  const walk = (view: ResolvedCrew, at: string) => {
    out.push({ view, pointer: at });
    for (const inner of nestedSpecs(view.pattern, view.block, `${at}/${view.pattern.block}`)) walk(viewOf(crew, inner.spec), inner.pointer);
  };
  walk(crew, '');
  return out;
}
