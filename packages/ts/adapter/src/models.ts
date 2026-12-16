import { BindingError } from './errors.ts';
import type { ModelPreferences } from './types.ts';

/** One model a harness can serve for a family named in `model.prefer`. */
export interface ModelOption<M> {
  model: M;
  /** Context window in tokens, used for `model.min_context`. */
  contextWindow?: number;
}

export interface ModelChoice<M> {
  /** The preferred family that was chosen, or `override`. */
  family: string;
  model: M;
  /** True when the host forced a model instead of honouring the preferences. */
  substituted: boolean;
}

export interface SelectModelOptions<M> {
  harness: string;
  /** A model the host forces, e.g. a fake for tests. Recorded as a substitution. */
  override?: M | undefined;
  /** Family used when the agent states no preference. */
  defaultFamily: string;
}

/**
 * Pick the first preferred family the catalogue can serve with a large enough context
 * window. Refuses (BindingError) rather than substituting an unrelated model.
 */
export function selectModel<M>(prefs: ModelPreferences | undefined, catalog: Record<string, ModelOption<M>>, options: SelectModelOptions<M>): ModelChoice<M> {
  if (options.override !== undefined) return { family: 'override', model: options.override, substituted: true };
  const families = prefs && prefs.prefer.length > 0 ? prefs.prefer : [options.defaultFamily];
  const rejected: string[] = [];
  for (const family of families) {
    const option = Object.hasOwn(catalog, family) ? catalog[family] : undefined;
    if (!option) {
      rejected.push(`${family} (not served)`);
      continue;
    }
    if (prefs?.minContext !== undefined) {
      if (option.contextWindow === undefined) {
        rejected.push(`${family} (context window unknown, min_context ${prefs.minContext})`);
        continue;
      }
      if (option.contextWindow < prefs.minContext) {
        rejected.push(`${family} (context ${option.contextWindow} < min_context ${prefs.minContext})`);
        continue;
      }
    }
    return { family, model: option.model, substituted: false };
  }
  throw new BindingError(
    `${options.harness} can serve none of the preferred models: ${rejected.join(', ')}; known families: ${Object.keys(catalog).join(', ')}`,
  );
}
