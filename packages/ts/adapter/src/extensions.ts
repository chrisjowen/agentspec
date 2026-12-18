/**
 * Extensions describe; the runtime decides what to do with a block. An applier is
 * the host's decision for one block key: today, text to add to the system prompt.
 */
export interface ExtensionEffect {
  /** Appended to the system prompt, after a blank line. */
  prompt?: string;
}

export type ExtensionApplier = (block: unknown, context: { params: Record<string, unknown> }) => ExtensionEffect;

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Applier for the sample `persona@1` extension: describes the character in the prompt. */
export const personaApplier: ExtensionApplier = (block) => {
  if (!isObject(block)) return {};
  const lines = [`You speak as ${String(block.name)}.`];
  if (typeof block.tone === 'string') lines.push(`Tone: ${block.tone}.`);
  if (Array.isArray(block.traits) && block.traits.length > 0) lines.push(`Traits: ${block.traits.map(String).join('; ')}.`);
  if (typeof block.locale === 'string') lines.push(`Speak ${block.locale}.`);
  if (typeof block.greeting === 'string') lines.push(`Greet a new conversation with: "${block.greeting}"`);
  return { prompt: lines.join('\n') };
};

/** Applier for the sample `emoji@1` extension. */
export const emojiApplier: ExtensionApplier = (block) => {
  if (!isObject(block)) return {};
  const style = typeof block.style === 'string' ? block.style : 'sparse';
  const lines = [
    style === 'none' ? 'Do not use emoji.' : style === 'expressive' ? 'Use emoji freely.' : 'Use emoji sparingly.',
  ];
  if (Array.isArray(block.palette) && block.palette.length > 0) lines.push(`Prefer these emoji: ${block.palette.join(' ')}.`);
  if (Array.isArray(block.avoid) && block.avoid.length > 0) lines.push(`Never use: ${block.avoid.join(' ')}.`);
  if (typeof block.max_per_message === 'number') lines.push(`At most ${block.max_per_message} emoji per message.`);
  return { prompt: lines.join('\n') };
};

/**
 * Applier for the bundled `otel@1` and `mlops@1` extensions. Their blocks configure the
 * instrumentation (see instrumentation.ts) and add nothing to the prompt.
 */
export const instrumentationApplier: ExtensionApplier = () => ({});

/**
 * Applier for `ui@1`: the runtime itself carries the block, through `output: { kind: ui }`
 * (the library's tree schema, the allow-list, the fallback and the size limit), so it adds nothing to the prompt.
 */
export const uiApplier: ExtensionApplier = () => ({});

/** Appliers for the extensions this repository ships, keyed by block. */
export const defaultExtensionAppliers: Record<string, ExtensionApplier> = {
  persona: personaApplier,
  emoji: emojiApplier,
  otel: instrumentationApplier,
  mlops: instrumentationApplier,
  ui: uiApplier,
};
