import { isObject, pointer } from './locations.ts';

export interface SecretFinding {
  code: 'literal-secret' | 'invalid-secret-placeholder' | 'schema';
  pointer: string;
  message: string;
}

/** `${secret:NAME}`; NAME is upper-case letters, digits and underscores. */
const PLACEHOLDER = /\$\{secret:([^}]*)\}/g;
/** `${env:NAME}`, a non-secret value declared under `environment`. */
const ENV_PLACEHOLDER = /\$\{env:([^}]*)\}/g;
/** Any `${...}` that is neither kind of placeholder. */
const OTHER_PLACEHOLDER = /\$\{(?!secret:|env:)[^}]*\}/;
const SECRET_NAME = /^[A-Z][A-Z0-9_]*$/;

/** Header/env keys whose values are credentials. */
const SENSITIVE_KEY = /(authorization|(?:^|[-_])auth(?:$|[-_])|token|secret|password|passwd|api[-_]?key|apikey|credential|private[-_]?key|cookie|session)/i;
/** Authentication scheme words allowed around a placeholder, e.g. `Bearer ${secret:X}`. */
const AUTH_SCHEMES = /\b(bearer|basic|token|digest)\b/gi;
/** A `${...}` that is not a secret placeholder. */
const UNRESOLVED = /\$\{(?!secret:)[^}]*\}/;

/** Provider-settings keys that name where a provider lives: an endpoint, a host or a connection string. */
const ENDPOINT_KEY = /(endpoint|url|dsn|connection|hostname|(?:^|[-_])(?:uri|host|conn)(?:$|[-_]))/i;
/** A URL with a scheme: `https://…`, `postgres://…`, `mongodb+srv://…`. */
const SCHEME_URL = /\b[a-z][a-z0-9+.-]*:\/\//i;
const ENDPOINT_MESSAGE = 'provider settings must not name an endpoint or connection string; the runtime binds the provider';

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

const isCrew = (doc: unknown): boolean => isObject(doc) && (doc.spec === 'crew/v1' || doc.spec === 'crew/v2');

/** The document's spec with its article, for messages: "an agent/v1", "a crew/v1" or "a crew/v2". */
const SPEC_OF = (doc: unknown): string => (isObject(doc) && isCrew(doc) ? `a ${String(doc.spec)}` : 'an agent/v1');

/** Every remote agent in an agent document (`tools.<name>.remote`) or a crew document (`members.<name>.remote`). */
function remoteAgents(doc: unknown): { path: string[]; remote: Record<string, unknown> }[] {
  const out: { path: string[]; remote: Record<string, unknown> }[] = [];
  if (!isObject(doc)) return out;
  const section = isCrew(doc) ? 'members' : 'tools';
  const entries = doc[section];
  if (!isObject(entries)) return out;
  for (const [name, entry] of Object.entries(entries)) {
    if (isObject(entry) && isObject(entry.remote)) out.push({ path: [section, name, 'remote'], remote: entry.remote });
  }
  return out;
}

/** The string maps whose values must keep credentials in placeholders: MCP `headers` and `env`, remote agents' `headers` and crew/v2 commands' `env`. */
function credentialMaps(doc: unknown): { path: string[]; field: string; map: Record<string, unknown> }[] {
  const out: { path: string[]; field: string; map: Record<string, unknown> }[] = [];
  if (!isObject(doc)) return out;
  if (doc.spec === 'crew/v2' && isObject(doc.commands)) {
    for (const [name, command] of Object.entries(doc.commands)) {
      if (isObject(command) && isObject(command.env)) out.push({ path: ['commands', name], field: 'env', map: command.env });
    }
  }
  if (!isCrew(doc) && isObject(doc.mcp)) {
    for (const [server, def] of Object.entries(doc.mcp)) {
      if (!isObject(def)) continue;
      for (const field of ['headers', 'env']) {
        const map = def[field];
        if (isObject(map)) out.push({ path: ['mcp', server], field, map });
      }
    }
  }
  for (const { path, remote } of remoteAgents(doc)) {
    if (isObject(remote.headers)) out.push({ path, field: 'headers', map: remote.headers });
  }
  return out;
}

/**
 * Memory and knowledge provider settings (`memory.<name>.with`, `knowledge.<name>.with`), at any depth.
 * A key naming an endpoint, host or connection string, or a string holding a URL with a scheme, is a
 * `schema` error: the runtime binds the provider. A string under a credential-like key must be
 * `${secret:NAME}` placeholders only (never `${env:NAME}`); any `${...}` that is neither
 * `${secret:NAME}` nor `${env:NAME}` is an error.
 */
function checkProviderSettings(doc: unknown, findings: SecretFinding[]): void {
  if (!isObject(doc) || isCrew(doc)) return;
  for (const block of ['memory', 'knowledge']) {
    const sources = doc[block];
    if (!isObject(sources)) continue;
    for (const [name, source] of Object.entries(sources)) {
      if (isObject(source) && isObject(source.with)) walkSettings(doc, source.with, [block, name, 'with'], '', findings);
    }
  }
}

/** `key` is the nearest enclosing object key; array items inherit their array's key. */
function walkSettings(doc: unknown, value: unknown, path: (string | number)[], key: string, findings: SecretFinding[]): void {
  if (Array.isArray(value)) {
    value.forEach((item, i) => walkSettings(doc, item, [...path, i], key, findings));
    return;
  }
  if (isObject(value)) {
    for (const [k, item] of Object.entries(value)) {
      if (ENDPOINT_KEY.test(k)) findings.push({ code: 'schema', pointer: pointer([...path, k]), message: ENDPOINT_MESSAGE });
      else walkSettings(doc, item, [...path, k], k, findings);
    }
    return;
  }
  if (typeof value !== 'string') return;
  const ptr = pointer(path);
  const unresolved = OTHER_PLACEHOLDER.exec(value);
  if (unresolved) {
    findings.push({
      code: 'invalid-secret-placeholder',
      pointer: ptr,
      message: `"${unresolved[0]}" is not ${SPEC_OF(doc)} placeholder; secrets are written \${secret:NAME} and environment values \${env:NAME}`,
    });
  } else if (SCHEME_URL.test(value)) {
    findings.push({ code: 'schema', pointer: ptr, message: ENDPOINT_MESSAGE });
  } else if (SENSITIVE_KEY.test(key) && /\$\{env:/.test(value)) {
    findings.push({ code: 'invalid-secret-placeholder', pointer: ptr, message: `with value for "${key}" is a credential; use \${secret:NAME}, not \${env:NAME}` });
  } else if (SENSITIVE_KEY.test(key) && value.replaceAll(PLACEHOLDER, '').replaceAll(ENV_PLACEHOLDER, '').replaceAll(AUTH_SCHEMES, '').trim() !== '') {
    if (!findings.some((f) => f.pointer === ptr)) {
      findings.push({ code: 'literal-secret', pointer: ptr, message: `with value for "${key}" holds a literal credential; use \${secret:NAME}` });
    }
  }
}

/** crew/v2 pointers where a secret or environment placeholder is allowed to resolve: a command's `env`, and a remote member's `auth.bearer` or `headers`. */
function allowedSecretPointers(doc: unknown): Set<string> {
  const allowed = new Set<string>();
  for (const { path, field, map } of credentialMaps(doc)) {
    for (const key of Object.keys(map)) allowed.add(pointer([...path, field, key]));
  }
  for (const { path, remote } of remoteAgents(doc)) {
    if (isObject(remote.auth) && typeof remote.auth.bearer === 'string') allowed.add(pointer([...path, 'auth', 'bearer']));
  }
  return allowed;
}

/**
 * Find literal secrets and malformed `${secret:...}` placeholders.
 * Every string in the document is checked for well-known credential shapes; the
 * values of MCP `headers` and `env` maps and of remote agents' `headers` must also keep
 * credentials in placeholders, and a remote agent's `auth.bearer` must be placeholders only.
 * Memory and knowledge `with:` settings carry no endpoints or connection strings and keep credentials in
 * placeholders at any depth (`checkProviderSettings`). In a crew/v2 file, a well-formed placeholder is only resolved in a command's `env` and a
 * remote member's `auth`/`headers` (§14); elsewhere (args, cwd, a gate's `with`/`question`,
 * a step's `with`) it would run or render as the literal, unresolved text.
 */
export function findSecrets(doc: unknown): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const isCrewV2 = isObject(doc) && doc.spec === 'crew/v2';
  const allowed = isCrewV2 ? allowedSecretPointers(doc) : undefined;
  visitStrings(doc, [], (value, path) => {
    const ptr = pointer(path);
    for (const match of value.matchAll(ENV_PLACEHOLDER)) {
      if (!SECRET_NAME.test(match[1] ?? '')) {
        findings.push({
          code: 'invalid-secret-placeholder',
          pointer: ptr,
          message: `environment placeholder "${match[0]}" must name a value as \${env:NAME} (NAME is A-Z, 0-9 and _)`,
        });
      } else if (allowed && !allowed.has(ptr)) {
        findings.push({
          code: 'invalid-secret-placeholder',
          pointer: ptr,
          message: `environment placeholder "${match[0]}" may only appear in a command's env or a remote member's auth/headers`,
        });
      }
    }
    for (const match of value.matchAll(PLACEHOLDER)) {
      if (!SECRET_NAME.test(match[1] ?? '')) {
        findings.push({
          code: 'invalid-secret-placeholder',
          pointer: ptr,
          message: `secret placeholder "${match[0]}" must name a secret as \${secret:NAME} (NAME is A-Z, 0-9 and _)`,
        });
      } else if (allowed && !allowed.has(ptr)) {
        findings.push({
          code: 'invalid-secret-placeholder',
          pointer: ptr,
          message: `secret placeholder "${match[0]}" may only appear in a command's env or a remote member's auth/headers`,
        });
      }
    }
    for (const { name, pattern } of TOKEN_PATTERNS) {
      if (pattern.test(value.replaceAll(PLACEHOLDER, '').replaceAll(ENV_PLACEHOLDER, ''))) {
        findings.push({ code: 'literal-secret', pointer: ptr, message: `looks like a literal ${name}; use \${secret:NAME}` });
        break;
      }
    }
  });

  for (const { path, field, map } of credentialMaps(doc)) {
    for (const [key, value] of Object.entries(map)) {
      if (typeof value !== 'string') continue;
      const ptr = pointer([...path, field, key]);
      const unresolved = OTHER_PLACEHOLDER.exec(value);
      if (unresolved) {
        findings.push({
          code: 'invalid-secret-placeholder',
          pointer: ptr,
          message: `"${unresolved[0]}" is not ${SPEC_OF(doc)} placeholder; secrets are written \${secret:NAME} and environment values \${env:NAME}`,
        });
        continue;
      }
      if (SENSITIVE_KEY.test(key) && /\$\{env:/.test(value)) {
        findings.push({ code: 'invalid-secret-placeholder', pointer: ptr, message: `${field} value for "${key}" is a credential; use \${secret:NAME}, not \${env:NAME}` });
        continue;
      }
      const literal = value.replaceAll(PLACEHOLDER, '').replaceAll(ENV_PLACEHOLDER, '').replaceAll(AUTH_SCHEMES, '').trim();
      if (SENSITIVE_KEY.test(key) && literal !== '' && !findings.some((f) => f.pointer === ptr)) {
        findings.push({
          code: 'literal-secret',
          pointer: ptr,
          message: `${field} value for "${key}" holds a literal credential; use \${secret:NAME}`,
        });
      }
    }
  }

  checkProviderSettings(doc, findings);

  // A remote agent's bearer token is a credential through and through: placeholders only.
  for (const { path, remote } of remoteAgents(doc)) {
    const auth = remote.auth;
    if (!isObject(auth) || typeof auth.bearer !== 'string') continue;
    const ptr = pointer([...path, 'auth', 'bearer']);
    const unresolved = UNRESOLVED.exec(auth.bearer);
    if (unresolved) {
      findings.push({
        code: 'invalid-secret-placeholder',
        pointer: ptr,
        message: `"${unresolved[0]}" is not ${SPEC_OF(doc)} placeholder; secrets are written \${secret:NAME}`,
      });
    } else if (auth.bearer.replaceAll(PLACEHOLDER, '').trim() !== '' && !findings.some((f) => f.pointer === ptr)) {
      findings.push({ code: 'literal-secret', pointer: ptr, message: 'auth.bearer holds a literal credential; use ${secret:NAME}' });
    }
  }
  return findings;
}

function visitStrings(value: unknown, path: (string | number)[], visit: (value: string, path: (string | number)[]) => void): void {
  if (typeof value === 'string') visit(value, path);
  else if (Array.isArray(value)) value.forEach((item, i) => visitStrings(item, [...path, i], visit));
  else if (isObject(value)) for (const [key, item] of Object.entries(value)) visitStrings(item, [...path, key], visit);
}
