import type { ValidateFunction } from 'ajv/dist/2020.js';
import { compileForeignSchema, schemaIssues, validateHandlersSchema, type SchemaIssue } from './schemas.ts';
import { isObject } from './locations.ts';

/** Where a handler may be used: hooks, guards, (crew/v2) gate deciders, (evals/v1) judges, and memory and knowledge providers. */
export type HandlerKind = 'hook' | 'guard' | 'gate' | 'judge' | 'memory' | 'knowledge';

/** What a runtime publishes about one registered handler. */
export interface HandlerInfo {
  description?: string;
  /** Where the handler may be used; hooks and guards when omitted. */
  kinds?: HandlerKind[];
  /** JSON Schema for the entry's `with:` value. */
  schema?: unknown;
  /** Secret names the handler's implementation needs (agent/v1 §10.1). */
  secrets?: string[];
}

/** The handler names a runtime registers, keyed by name. */
export type HandlerCatalog = Record<string, HandlerInfo>;

/** Read a handlers/v1 document (schema/handlers.schema.json). */
export function parseHandlerCatalog(doc: unknown): { catalog: HandlerCatalog; issues: [] } | { catalog: undefined; issues: SchemaIssue[] } {
  if (!validateHandlersSchema(doc)) return { catalog: undefined, issues: schemaIssues(validateHandlersSchema.errors) };
  const handlers = (isObject(doc) ? doc.handlers : {}) as HandlerCatalog;
  return { catalog: handlers, issues: [] };
}

const compiled = new WeakMap<HandlerInfo, ValidateFunction>();

/** The compiled `with:` validator of a handler, if it publishes a schema. */
export function handlerWithValidator(info: HandlerInfo): ValidateFunction | undefined {
  if (info.schema === undefined) return undefined;
  let validate = compiled.get(info);
  if (!validate) {
    validate = compileForeignSchema(info.schema);
    compiled.set(info, validate);
  }
  return validate;
}
