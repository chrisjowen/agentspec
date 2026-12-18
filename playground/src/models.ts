import type { ModelPreferences } from '@crewcompose/adapter';

/** One OpenRouter model the playground serves, with its price in USD per million tokens. */
export interface PlaygroundModel {
  id: string;
  label: string;
  /** Only Claude models run on the Claude Agent SDK. */
  claude: boolean;
  input: number;
  output: number;
  contextWindow: number;
}

/**
 * The models the playground serves. The metering proxy sends nothing else to OpenRouter:
 * a request for any other model is answered with the session's own model.
 */
export const MODELS: readonly PlaygroundModel[] = [
  { id: 'anthropic/claude-haiku-5.5', label: 'Claude Haiku 5.5', claude: true, input: 0.1, output: 0.5, contextWindow: 1_000_000 },
  { id: 'anthropic/claude-haiku-4.5', label: 'Claude Haiku 4.5', claude: true, input: 1, output: 5, contextWindow: 200_000 },
  { id: 'anthropic/claude-sonnet-5.5', label: 'Claude Sonnet 5.5', claude: true, input: 2, output: 10, contextWindow: 1_000_000 },
  { id: 'openai/gpt-5-mini', label: 'GPT-5 mini', claude: false, input: 0.25, output: 2, contextWindow: 400_000 },
  { id: 'google/gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash Lite', claude: false, input: 0.25, output: 1.5, contextWindow: 1_048_576 },
  { id: 'deepseek/deepseek-v4-flash', label: 'DeepSeek V4 Flash', claude: false, input: 0.09, output: 0.18, contextWindow: 1_048_576 },
];

export const DEFAULT_MODEL = MODELS[0]!;

/** The model a `model.prefer` family runs on in the playground. */
export const FAMILIES: Readonly<Record<string, string>> = {
  'claude-haiku': 'anthropic/claude-haiku-5.5',
  'claude-sonnet': 'anthropic/claude-sonnet-5.5',
  'claude-opus': 'anthropic/claude-sonnet-5.5',
  'gpt-5': 'openai/gpt-5-mini',
  'gpt-5-mini': 'openai/gpt-5-mini',
  gemini: 'google/gemini-3.1-flash-lite',
  'gemini-flash': 'google/gemini-3.1-flash-lite',
  deepseek: 'deepseek/deepseek-v4-flash',
};

export function findModel(id: string): PlaygroundModel | undefined {
  return MODELS.find((m) => m.id === id);
}

/** What one call cost, from its token counts. */
export function priceOf(model: PlaygroundModel, inputTokens: number, outputTokens: number): number {
  return (inputTokens * model.input + outputTokens * model.output) / 1_000_000;
}

export interface ModelChoice {
  model: PlaygroundModel;
  /** The family it was chosen for, or `picked` when the visitor chose the model. */
  family: string;
}

/**
 * Choose the model one agent runs on: the visitor's pick, else the first `model.prefer`
 * family the playground (and, on the Claude Agent SDK, Claude Code) can serve, else the
 * default. Returns a refusal message when nothing fits, as the adapters' BindingError would.
 */
export function chooseModel(prefs: ModelPreferences | undefined, harness: string, picked: string | undefined): ModelChoice | string {
  const claudeOnly = harness === 'claude-agent-sdk';
  if (picked) {
    const model = findModel(picked);
    if (!model) return `model "${picked}" is not offered in the playground`;
    if (claudeOnly && !model.claude) return `${model.label} cannot run on the Claude Agent SDK, which serves Claude models only`;
    return { model, family: 'picked' };
  }
  const prefer = prefs?.prefer ?? [];
  for (const family of prefer) {
    const model = findModel(FAMILIES[family] ?? '');
    if (model && (!claudeOnly || model.claude)) return { model, family };
  }
  if (prefer.length > 0) return `none of model.prefer (${prefer.join(', ')}) can be served${claudeOnly ? ' by the Claude Agent SDK' : ''} in the playground`;
  return { model: DEFAULT_MODEL, family: 'default' };
}
