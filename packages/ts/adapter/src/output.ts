import { compileForeignSchema } from 'crewcompose';
import type { ValidateFunction } from 'ajv/dist/2020.js';
import type { BoundTool, HarnessSession, HarnessTurn } from './adapter.ts';
import type { Support } from './capabilities.ts';
import type { Part } from './media.ts';
import type { Policy } from './policy.ts';
import { textTool } from './tools.ts';
import type { JsonSchema, OutputSpec } from './types.ts';
import { libraryGuide, treeComponents, treeFallback, uiProblems, type UiEvent } from './ui.ts';

/** The tool the runtime generates when a harness has no native structured output (`output.*: emulated`). */
export const RESPOND_TOOL = 'respond';

/** What an adapter is told about the agent's declared output (§5.4). */
export interface OutputPlan {
  kind: 'json' | 'ui';
  /** The JSON Schema every answer's value must match: the agent's, or the ui library's tree schema. */
  schema: JsonSchema;
  /** Whether every answer must carry the value. */
  require: boolean;
  /**
   * True when the runtime emulates the output: it has added the `respond` tool to the plan's
   * tools and told the model to use it. False when the adapter declared native support and
   * returns the value itself, as `HarnessTurn.output`.
   */
  emulated: boolean;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const compiled = new WeakMap<OutputSpec, ValidateFunction>();

/** The JSON Schema an answer's value must match. */
export function valueSchema(spec: OutputSpec): JsonSchema {
  return spec.kind === 'json' ? spec.schema : spec.library.manifest.schema;
}

function validator(spec: OutputSpec): ValidateFunction {
  let validate = compiled.get(spec);
  if (!validate) compiled.set(spec, (validate = compileForeignSchema(valueSchema(spec))));
  return validate;
}

/** Why a value does not match the declared output; empty when it does. The runtime always validates, whatever the harness claims. */
export function outputErrors(spec: OutputSpec, value: unknown): string[] {
  const validate = validator(spec);
  if (!validate(value)) return (validate.errors ?? []).map((e) => `${e.instancePath || '/'}: ${e.message ?? 'is invalid'}`);
  return spec.kind === 'ui' ? uiProblems(spec, value) : [];
}

/** How deep local `$ref`s are inlined in the emulated tool's schema before the rest is left open. */
const INLINE_DEPTH = 4;

/**
 * A schema with its local `$ref`s (`#/$defs/...`, `#/definitions/...`) inlined, so harnesses
 * whose tool schemas cannot follow references (or recursion) still show the model the shape.
 * Past {@link INLINE_DEPTH} a reference becomes `{}`: the runtime validates against the full schema anyway.
 */
export function inlineRefs(schema: JsonSchema, root: JsonSchema = schema, depth = 0): JsonSchema {
  const walk = (value: unknown, level: number): unknown => {
    if (Array.isArray(value)) return value.map((v) => walk(v, level));
    if (!isObject(value)) return value;
    const ref = typeof value.$ref === 'string' ? /^#\/(\$defs|definitions)\/([^/]+)$/.exec(value.$ref) : null;
    if (ref) {
      const target = (root[ref[1]!] as Record<string, unknown> | undefined)?.[ref[2]!.replaceAll('~1', '/').replaceAll('~0', '~')];
      const { $ref: _, ...siblings } = value;
      if (level >= INLINE_DEPTH || !isObject(target)) return walk(siblings, level);
      return { ...(walk(target, level + 1) as JsonSchema), ...(walk(siblings, level) as JsonSchema) };
    }
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) if (key !== '$defs' && key !== 'definitions' && key !== '$schema' && key !== '$id') out[key] = walk(v, level);
    return out;
  };
  return walk(schema, depth) as JsonSchema;
}

/** The emulated tool's parameters: the schema (references inlined) when it describes an object, else the value under `value`. */
function respondParameters(spec: OutputSpec): { parameters: JsonSchema; wrapped: boolean } {
  const schema = inlineRefs(valueSchema(spec));
  // A ui tree is always an object node; say so for harnesses whose tools need an object schema.
  if (schema.type === 'object' || spec.kind === 'ui') return { parameters: { ...schema, type: 'object' }, wrapped: false };
  return { parameters: { type: 'object', properties: { value: schema }, required: ['value'] }, wrapped: true };
}

/** Holds the value the `respond` tool received during one turn. */
export class OutputSlot {
  #value: unknown;
  #set = false;

  put(value: unknown): void {
    this.#value = value;
    this.#set = true;
  }

  /** The value given since the last take, if any. */
  take(): unknown {
    const value = this.#set ? this.#value : undefined;
    this.#value = undefined;
    this.#set = false;
    return value;
  }
}

/** A session's declared output: the spec, how it is produced, and the slot the emulated tool fills. */
export interface SessionOutput {
  spec: OutputSpec;
  plan: OutputPlan;
  slot: OutputSlot;
  /** The emulated `respond` tool, when there is one. */
  tool?: BoundTool;
  /** Added to the system prompt for the emulated path. */
  prompt?: string;
}

/** How a session produces its declared output on a harness whose capability for the kind is `support`. */
export function sessionOutput(spec: OutputSpec, support: Support): SessionOutput {
  const emulated = support !== 'native';
  const slot = new OutputSlot();
  const plan: OutputPlan = { kind: spec.kind, schema: valueSchema(spec), require: spec.require, emulated };
  if (!emulated) return { spec, plan, slot };
  const { parameters, wrapped } = respondParameters(spec);
  const tool: BoundTool = textTool({
    name: RESPOND_TOOL,
    description: spec.kind === 'ui' ? 'Give your answer as a UI component tree. Its arguments are the root node.' : 'Give your answer. Its arguments are the answer, matching the declared schema.',
    parameters,
    kind: 'function',
    invoke: async (args) => {
      slot.put(wrapped ? args.value : args);
      return 'Answer recorded.';
    },
  });
  const how = wrapped ? `with the answer in its \`value\` argument` : 'with the answer as its arguments';
  const lines = [`Give every answer by calling the \`${RESPOND_TOOL}\` tool once, ${how}; it must match the tool's schema. Then reply with a short plain-text summary.`];
  if (spec.kind === 'ui') lines.push(`The answer is a UI component tree. ${libraryGuide(spec.library.manifest)}`, 'A component the library\'s schema accepts but that is not listed is allowed too.');
  if (!spec.require) lines.push(`When there is nothing to show, you may answer in plain text without calling \`${RESPOND_TOOL}\`.`);
  return { spec, plan, slot, tool, prompt: lines.join('\n') };
}

/** The message that asks the model again after an answer did not validate. */
export function retryMessage(output: SessionOutput, errors: string[]): string {
  const how = output.plan.emulated ? ` by calling the \`${RESPOND_TOOL}\` tool` : '';
  return [`Your answer did not match the declared output:`, ...errors.map((e) => `- ${e}`), `Answer again${how}, fixing these problems.`].join('\n');
}

export interface Produced {
  /** The harness's final text. */
  text: string;
  value: unknown;
  /** Empty when `value` is valid (or absent and not required). */
  errors: string[];
  costUsd?: number;
  /** The accepted turn's message parts, when it has files (agent/v1 §5.5). */
  parts?: Part[];
}

/**
 * Run the declared output's check over a turn: take the value (the harness's own, or what the
 * emulated tool received), validate it, and ask again with the errors up to `retries` times.
 */
export async function produce(output: SessionOutput, harness: HarnessSession, first: HarnessTurn): Promise<Produced> {
  let turn = first;
  let cost = first.costUsd;
  for (let attempt = 0; ; attempt++) {
    const value = turn.output !== undefined ? turn.output : output.slot.take();
    const errors = value === undefined ? (output.spec.require ? ['no answer was given in the declared output'] : []) : outputErrors(output.spec, value);
    if (errors.length === 0 || attempt >= output.spec.retries) {
      return { text: turn.text, value, errors, ...(turn.parts !== undefined ? { parts: turn.parts } : {}), ...(cost !== undefined ? { costUsd: cost } : {}) };
    }
    turn = await harness.send(retryMessage(output, errors));
    if (turn.costUsd !== undefined) cost = (cost ?? 0) + turn.costUsd;
  }
}

/** A valid answer, ready for `before_response`: its text, its value and, for kind ui, its `ui` event (unless after_ui withheld it). */
export interface Answer {
  text: string;
  output?: unknown;
  ui?: UiEvent;
  /** Why an after_ui guard withheld the tree; the user gets the text fallback instead. */
  uiWithheld?: string;
}

function textAt(value: unknown, pointer: string): string | undefined {
  let current = value;
  const segments = pointer === '' ? [] : pointer.slice(1).split('/').map((p) => p.replaceAll('~1', '/').replaceAll('~0', '~'));
  for (const segment of segments) {
    if (Array.isArray(current)) current = current[Number(segment)];
    else if (isObject(current)) current = current[segment];
    else return undefined;
  }
  return typeof current === 'string' ? current : undefined;
}

/** Shape a validated value into the answer: its text, and for a ui tree the `after_ui` guards and the `ui` event. */
export async function answer(spec: OutputSpec, produced: Produced, policy: Policy, input: string, id: string): Promise<Answer> {
  const own = produced.text.trim();
  if (produced.value === undefined) return { text: produced.text };
  if (spec.kind === 'json') {
    const text = (spec.text !== undefined ? textAt(produced.value, spec.text) : undefined) ?? (own || JSON.stringify(produced.value));
    return { text, output: produced.value };
  }
  const library = spec.library.manifest;
  const fallback = spec.fallback === 'omit' ? undefined : treeFallback(library, produced.value);
  const text = own || fallback || '';
  const ui: UiEvent = {
    type: 'ui',
    id,
    library: spec.library.url,
    payload: produced.value,
    ...(fallback !== undefined ? { fallback, fallbackType: spec.fallback === 'markdown' ? 'text/markdown' : 'text/plain' } : {}),
  };
  const decision = await policy.evaluate('after_ui', { input, ui, response: text }, { component: treeComponents(library, produced.value) });
  if (decision.verdict === 'deny') return { text: fallback && own ? `${own}\n\n${fallback}` : text, uiWithheld: decision.reason ?? 'withheld' };
  return { text, output: produced.value, ui };
}
