import { readFileSync } from 'node:fs';
import { Ajv2020, type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';

function loadSchema(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(new URL(`../schema/${file}`, import.meta.url), 'utf8')) as Record<string, unknown>;
}

/** The agent/v1 JSON Schema (schema/agent.schema.json). */
export const agentSchema = loadSchema('agent.schema.json');
/** The extension/v1 manifest JSON Schema (schema/extension.schema.json). */
export const extensionSchema = loadSchema('extension.schema.json');
/** The handlers/v1 catalogue JSON Schema (schema/handlers.schema.json). */
export const handlersSchema = loadSchema('handlers.schema.json');
/** The crew/v1 JSON Schema (schema/crew.schema.json). */
export const crewSchema = loadSchema('crew.schema.json');
/** The pattern/v1 manifest JSON Schema (schema/pattern.schema.json). */
export const patternSchema = loadSchema('pattern.schema.json');
/** The crew/v2 JSON Schema (schema/crew-v2.schema.json). */
export const crewV2Schema = loadSchema('crew-v2.schema.json');
/** The knowledge/v1 manifest JSON Schema (schema/knowledge.schema.json). */
export const knowledgeSchema = loadSchema('knowledge.schema.json');
/** The evals/v1 JSON Schema (schema/evals.schema.json). */
export const evalsSchema = loadSchema('evals.schema.json');
/** The eval-report/v1 JSON Schema (schema/eval-report.schema.json). */
export const evalReportSchema = loadSchema('eval-report.schema.json');
/** The ui-library/v1 manifest JSON Schema (schema/ui-library.schema.json), for ui@1 component libraries. */
export const uiLibrarySchema = loadSchema('ui-library.schema.json');

/** A fresh Ajv instance configured the way the reference validator uses JSON Schema. */
export function createAjv(): Ajv2020 {
  return new Ajv2020({ allErrors: true, strict: false, validateFormats: false });
}

const ajv = createAjv();
export const validateAgentSchema: ValidateFunction = ajv.compile(agentSchema);
export const validateExtensionSchema: ValidateFunction = ajv.compile(extensionSchema);
export const validateHandlersSchema: ValidateFunction = ajv.compile(handlersSchema);
export const validateCrewSchema: ValidateFunction = ajv.compile(crewSchema);
export const validatePatternSchema: ValidateFunction = ajv.compile(patternSchema);
export const validateCrewV2Schema: ValidateFunction = ajv.compile(crewV2Schema);
export const validateKnowledgeSchema: ValidateFunction = ajv.compile(knowledgeSchema);
export const validateEvalsSchema: ValidateFunction = ajv.compile(evalsSchema);
export const validateEvalReportSchema: ValidateFunction = ajv.compile(evalReportSchema);
export const validateUiLibrarySchema: ValidateFunction = ajv.compile(uiLibrarySchema);

/** Compile a third-party schema (extension block, pattern block or handler `with:`) in its own Ajv instance. */
export function compileForeignSchema(schema: unknown): ValidateFunction {
  return createAjv().compile(schema as Record<string, unknown>);
}

export interface SchemaIssue {
  pointer: string;
  message: string;
  keyword: string;
  schemaPath: string;
}

/**
 * Turn Ajv errors into readable issues: unknown keys point at the key itself, and
 * the summary errors Ajv adds for `if`/`then` branches are dropped.
 */
export function schemaIssues(errors: readonly ErrorObject[] | null | undefined): SchemaIssue[] {
  const issues: SchemaIssue[] = [];
  for (const error of errors ?? []) {
    if (error.keyword === 'if') continue;
    let ptr = error.instancePath;
    let message = error.message ?? 'is invalid';
    if (error.keyword === 'additionalProperties') {
      const key = String((error.params as { additionalProperty: string }).additionalProperty);
      ptr = `${ptr}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`;
      message = `unknown key "${key}"`;
    } else if (error.keyword === 'enum') {
      message = `must be one of ${(error.params as { allowedValues: unknown[] }).allowedValues.map((v) => JSON.stringify(v)).join(', ')}`;
    } else if (error.keyword === 'const') {
      message = `must be ${JSON.stringify((error.params as { allowedValue: unknown }).allowedValue)}`;
    }
    issues.push({ pointer: ptr, message, keyword: error.keyword, schemaPath: error.schemaPath });
  }
  const seen = new Set<string>();
  return issues.filter((issue) => {
    const key = `${issue.pointer}\0${issue.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
