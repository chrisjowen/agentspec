import { renderText, type UiLibraryManifest } from 'crewcompose';
import { globMatch } from './policy.ts';
import type { UiOutputSpec } from './types.ts';

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The `ui` event (ui@1): one validated component tree, passed to the host unchanged next to
 * its text fallback. Adapters and the runtime never rewrite, drop or re-encode `payload`.
 */
export interface UiEvent {
  type: 'ui';
  /** Unique within the session. */
  id: string;
  /** The library at its exact resolved version, e.g. `ui-lib://crewcompose/openui@1.0.0`. */
  library: string;
  /** The tree, exactly as the model produced it and the library's schema accepted it. */
  payload: unknown;
  /** What a host that cannot render UI shows. Absent with `fallback: omit`. */
  fallback?: string;
  /** `text/plain`, or `text/markdown` with `fallback: markdown`. */
  fallbackType?: 'text/plain' | 'text/markdown';
}

/** Each node of a tree with its component name, in walk order (a node, then its children), by the library's walk rules. */
export function walkTree(library: UiLibraryManifest, tree: unknown, visit: (node: Json, component: string | undefined) => void): void {
  const field = library.tree?.component ?? 'component';
  const places = library.tree?.children ?? ['children'];
  const each = (value: unknown) => {
    for (const item of Array.isArray(value) ? value : [value]) if (isObject(item)) node(item);
  };
  const node = (n: Json) => {
    visit(n, typeof n[field] === 'string' ? n[field] : undefined);
    for (const place of places) {
      if (place.endsWith('/*')) {
        const map = n[place.slice(0, -2)];
        if (isObject(map)) for (const value of Object.values(map)) each(value);
      } else {
        each(n[place]);
      }
    }
  };
  each(tree);
}

/** Every component a tree uses, in walk order, repeats included. */
export function treeComponents(library: UiLibraryManifest, tree: unknown): string[] {
  const out: string[] = [];
  walkTree(library, tree, (_node, component) => {
    if (component !== undefined) out.push(component);
  });
  return out;
}

/**
 * The tree as text: each node's catalogue `fallback` template (`{{props.title}}` reads the
 * node's own fields) on its own line, children after their parent. A node without a
 * template, or whose template reads a missing field, adds no line of its own.
 */
export function treeFallback(library: UiLibraryManifest, tree: unknown): string {
  const lines: string[] = [];
  walkTree(library, tree, (node, component) => {
    const template = component !== undefined ? library.components?.[component]?.fallback : undefined;
    if (template === undefined) return;
    try {
      const line = renderText(template, node).trim();
      if (line) lines.push(line);
    } catch {
      // A template that reads a field this node lacks gives no line.
    }
  });
  return lines.join('\n');
}

/** Problems with a tree beyond the library's schema: the `ui.components` allow-list and the size limit. */
export function uiProblems(spec: UiOutputSpec, tree: unknown): string[] {
  const problems: string[] = [];
  const bytes = new TextEncoder().encode(JSON.stringify(tree)).length;
  if (bytes > spec.maxBytes) problems.push(`the tree is ${bytes} bytes; ui.max_bytes allows ${spec.maxBytes}`);
  if (spec.components) {
    const allowed = spec.components;
    const denied = [...new Set(treeComponents(spec.library.manifest, tree).filter((c) => !allowed.some((glob) => globMatch(glob, c))))];
    if (denied.length > 0) problems.push(`component${denied.length > 1 ? 's' : ''} ${denied.map((c) => `"${c}"`).join(', ')} not in ui.components (${allowed.join(', ')})`);
  }
  return problems;
}

/** What the model is told about a library: its components and what each is for. */
export function libraryGuide(library: UiLibraryManifest): string {
  const entries = Object.entries(library.components ?? {});
  const lines = entries.map(([name, c]) => `- ${name}${c.description ? `: ${c.description}` : ''}`);
  const intro = `Components of the ${library.id} library${library.description ? ` (${library.description.trim()})` : ''}:`;
  return entries.length > 0 ? [intro, ...lines].join('\n') : `Use components of the ${library.id} library.`;
}
