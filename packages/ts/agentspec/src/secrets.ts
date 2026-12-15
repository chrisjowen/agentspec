import { isObject, pointer } from './locations.ts';

export interface SecretFinding {
  code: 'literal-secret' | 'invalid-secret-placeholder';
  pointer: string;
  message: string;
}

/** `${secret:NAME}`; NAME is upper-case letters, digits and underscores. */
const PLACEHOLDER = /\$\{secret:([^}]*)\}/g;
const SECRET_NAME = /^[A-Z][A-Z0-9_]*$/;

/** Header/env keys whose values are credentials. */
const SENSITIVE_KEY = /(authorization|(?:^|[-_])auth(?:$|[-_])|token|secret|password|passwd|api[-_]?key|apikey|credential|private[-_]?key|cookie|session)/i;
/** Authentication scheme words allowed around a placeholder, e.g. `Bearer ${secret:X}`. */
const AUTH_SCHEMES = /\b(bearer|basic|token|digest)\b/gi;

/** Well-known credential shapes. The message names the shape, never the value. */
const TOKEN_PATTERNS: readonly { name: string; pattern: RegExp }[] = [
  { name: 'Anthropic API key', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { name: 'OpenAI-style API key', pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/ },
  { name: 'GitHub token', pattern: /\bgh[pousr]_[A-Za-z0-9]{36,}/ },
  { name: 'GitHub fine-grained token', pattern: /\bgithub_pat_[A-Za-z0-9_]{22,}/ },
  { name: 'Slack token', pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/ },
  { name: 'AWS access key id', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: 'Google API key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: 'private key', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'JSON Web Token', pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  { name: 'credentials in a URL', pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i },
];

/**
 * Find literal secrets and malformed `${secret:...}` placeholders.
 * Every string in the document is checked for well-known credential shapes; the
 * values of MCP `headers` and `env` maps must also keep credentials in placeholders.
 */
export function findSecrets(doc: unknown): SecretFinding[] {
  const findings: SecretFinding[] = [];
  visitStrings(doc, [], (value, path) => {
    const ptr = pointer(path);
    for (const match of value.matchAll(PLACEHOLDER)) {
      if (!SECRET_NAME.test(match[1] ?? '')) {
        findings.push({
          code: 'invalid-secret-placeholder',
          pointer: ptr,
          message: `secret placeholder "${match[0]}" must name a secret as \${secret:NAME} (NAME is A-Z, 0-9 and _)`,
        });
      }
    }
    for (const { name, pattern } of TOKEN_PATTERNS) {
      if (pattern.test(value.replaceAll(PLACEHOLDER, ''))) {
        findings.push({ code: 'literal-secret', pointer: ptr, message: `looks like a literal ${name}; use \${secret:NAME}` });
        break;
      }
    }
  });

  if (isObject(doc) && isObject(doc.mcp)) {
    for (const [server, def] of Object.entries(doc.mcp)) {
      if (!isObject(def)) continue;
      for (const field of ['headers', 'env'] as const) {
        const map = def[field];
        if (!isObject(map)) continue;
        for (const [key, value] of Object.entries(map)) {
          if (typeof value !== 'string') continue;
          const ptr = pointer(['mcp', server, field, key]);
          const unresolved = /\$\{(?!secret:)[^}]*\}/.exec(value);
          if (unresolved) {
            findings.push({
              code: 'invalid-secret-placeholder',
              pointer: ptr,
              message: `"${unresolved[0]}" is not an agent/v1 placeholder; secrets are written \${secret:NAME}`,
            });
            continue;
          }
          const literal = value.replaceAll(PLACEHOLDER, '').replaceAll(AUTH_SCHEMES, '').trim();
          if (SENSITIVE_KEY.test(key) && literal !== '' && !findings.some((f) => f.pointer === ptr)) {
            findings.push({
              code: 'literal-secret',
              pointer: ptr,
              message: `${field} value for "${key}" holds a literal credential; use \${secret:NAME}`,
            });
          }
        }
      }
    }
  }
  return findings;
}

function visitStrings(value: unknown, path: (string | number)[], visit: (value: string, path: (string | number)[]) => void): void {
  if (typeof value === 'string') visit(value, path);
  else if (Array.isArray(value)) value.forEach((item, i) => visitStrings(item, [...path, i], visit));
  else if (isObject(value)) for (const [key, item] of Object.entries(value)) visitStrings(item, [...path, key], visit);
}
