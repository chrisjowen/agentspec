import { LineCounter, parseDocument, isNode } from 'yaml';
import type { Diagnostic } from './diagnostics.ts';
import { pointerPath } from './locations.ts';

export interface ParsedYaml {
  value: unknown;
  /** YAML syntax errors, including duplicate keys. */
  diagnostics: Diagnostic[];
  /** Source position of the node at a JSON Pointer, or of its nearest existing parent. */
  locate(ptr: string): { line: number; column: number } | undefined;
}

/** Parse YAML 1.2 (JSON is valid input) keeping source positions for diagnostics. */
export function parseYaml(text: string): ParsedYaml {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { lineCounter, uniqueKeys: true, prettyErrors: false });
  const diagnostics: Diagnostic[] = doc.errors.map((error) => {
    const pos = lineCounter.linePos(error.pos[0]);
    return { code: 'yaml', pointer: '', message: error.message.split('\n')[0] ?? error.message, line: pos.line, column: pos.col };
  });
  const value = diagnostics.length === 0 ? doc.toJS({ maxAliasCount: 100 }) : undefined;

  const locate = (ptr: string) => {
    const path: (string | number)[] = pointerPath(ptr).map((p) => (/^(0|[1-9][0-9]*)$/.test(p) ? Number(p) : p));
    for (let depth = path.length; depth >= 0; depth--) {
      const node = depth === 0 ? doc.contents : doc.getIn(path.slice(0, depth), true);
      if (isNode(node) && node.range) {
        const pos = lineCounter.linePos(node.range[0]);
        return { line: pos.line, column: pos.col };
      }
    }
    return undefined;
  };
  return { value, diagnostics, locate };
}
