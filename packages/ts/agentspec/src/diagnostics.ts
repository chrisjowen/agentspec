export type DiagnosticCode =
  | 'yaml'
  | 'schema'
  | 'unknown-key'
  | 'prompt'
  | 'invalid-reference'
  | 'reference-kind'
  | 'file-escape'
  | 'file-not-found'
  | 'reference-unresolved'
  | 'integrity-mismatch'
  | 'extension-unresolved'
  | 'extension-invalid'
  | 'extension-conflict'
  | 'extension-block'
  | 'unknown-event'
  | 'hook-only-event'
  | 'unknown-handler'
  | 'handler-kind'
  | 'handler-with'
  | 'unknown-provider'
  | 'provider-kind'
  | 'provider-with'
  | 'literal-secret'
  | 'invalid-secret-placeholder'
  | 'io'
  | 'metadata-license'
  | 'metadata-icon'
  | 'metadata-locale'
  | 'metadata-params'
  | 'evals-invalid'
  | 'undeclared-secret'
  | 'unused-secret'
  | 'undeclared-environment'
  | 'used-by'
  | 'workspace-escape'
  | 'workspace-glob'
  | 'workspace-egress'
  | 'output-schema'
  | 'output-kind'
  | 'pattern-unresolved'
  | 'pattern-invalid'
  | 'pattern-block'
  | 'unknown-member'
  | 'member-override'
  | 'limit-widened'
  | 'unknown-step'
  | 'unknown-stage'
  | 'unknown-gate'
  | 'unknown-binding'
  | 'duplicate-name'
  | 'shell-command'
  | 'interpolation'
  | 'gate-order'
  | 'unknown-param'
  | 'condition'
  | 'required-guard';

/** One validation problem. Every diagnostic in agent/v1, crew/v1 and crew/v2 is an error: nothing loads with a warning. */
export interface Diagnostic {
  code: DiagnosticCode;
  /** JSON Pointer into the agent or crew document; '' is the document itself. */
  pointer: string;
  message: string;
  /** 1-based source position, when the document came from YAML text. */
  line?: number;
  column?: number;
}

export function sortDiagnostics(diagnostics: Diagnostic[]): Diagnostic[] {
  const seen = new Set<string>();
  return diagnostics
    .filter((d) => {
      const key = `${d.code}\0${d.pointer}\0${d.message}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => (a.line ?? 0) - (b.line ?? 0) || a.pointer.localeCompare(b.pointer) || a.code.localeCompare(b.code));
}
