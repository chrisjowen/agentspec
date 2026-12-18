import type { PatternInfo } from './crew.ts';
import { isObject, type ReferenceSite } from './locations.ts';

/**
 * Every value at a JSON Pointer into `value`. A `*` segment stands for every item of a list
 * or every value of a mapping, so `/branches/*\/member` reaches each branch's member.
 */
export function pointerValues(value: unknown, path: string): { pointer: string; value: unknown }[] {
  let found: { pointer: string; value: unknown }[] = [{ pointer: '', value }];
  const segments = path.startsWith('/') ? path.slice(1).split('/') : [path];
  for (const segment of segments) {
    const next: typeof found = [];
    for (const at of found) {
      if (segment === '*') {
        if (Array.isArray(at.value)) at.value.forEach((item, i) => next.push({ pointer: `${at.pointer}/${i}`, value: item }));
        else if (isObject(at.value)) for (const [key, item] of Object.entries(at.value)) next.push({ pointer: `${at.pointer}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`, value: item });
      } else if (isObject(at.value) && Object.hasOwn(at.value, segment)) {
        next.push({ pointer: `${at.pointer}/${segment}`, value: at.value[segment] });
      }
    }
    found = next;
  }
  return found;
}

/**
 * A pattern written inside another pattern's block (composition): a mapping with a `pattern`
 * reference and the nested pattern's own block, at one of the outer manifest's `pattern_fields`.
 */
export interface NestedPattern {
  /** JSON Pointer of the nested spec within the crew document. */
  pointer: string;
  spec: Record<string, unknown>;
}

/** Whether a value at a `pattern_fields` pointer is a nested pattern (a string there names a member instead). */
export function isNestedSpec(value: unknown): value is Record<string, unknown> {
  return isObject(value) && 'pattern' in value;
}

/** The nested pattern specs in a pattern's block, by the pattern's `pattern_fields`; `at` is the block's pointer. */
export function nestedSpecs(info: Pick<PatternInfo, 'patternFields'>, block: unknown, at: string): NestedPattern[] {
  const out: NestedPattern[] = [];
  for (const field of info.patternFields ?? []) {
    for (const found of pointerValues(block, field)) {
      if (isNestedSpec(found.value)) out.push({ pointer: `${at}${found.pointer}`, spec: found.value });
    }
  }
  return out;
}

/** The reference site of a nested spec's `pattern`, for locking. */
export function nestedSite(nested: NestedPattern): ReferenceSite {
  return { pointer: `${nested.pointer}/pattern`, raw: nested.spec.pattern, options: { kind: 'pattern', allowBare: true } };
}
