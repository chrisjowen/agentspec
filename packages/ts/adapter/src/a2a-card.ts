import type { LocalizedString, ResolvedAgent } from './types.ts';

/** An A2A agent card (the fields agent/v1 §3.1.3 maps onto), as served at `/.well-known/agent-card.json`. */
export interface AgentCard {
  protocolVersion: string;
  name: string;
  description: string;
  url: string;
  version: string;
  provider?: { organization: string; url: string };
  iconUrl?: string;
  documentationUrl?: string;
  capabilities: { streaming: boolean };
  defaultInputModes: string[];
  defaultOutputModes: string[];
  skills: { id: string; name: string; description: string; tags: string[]; examples?: string[] }[];
}

export interface AgentCardOptions {
  /** Where the agent is served (the card's `url`). */
  url: string;
  /** The URL the runtime serves a `file:` icon at. An `https://` icon is used as it is; without this a `file:` icon is left out. */
  iconUrl?: string | undefined;
  /** The locale to present localised strings in (default: the metadata's `default_locale`). */
  locale?: string | undefined;
  /** Whether the runtime streams answers (default false). */
  streaming?: boolean | undefined;
}

/** A localised catalogue string in one locale: that locale when the map has it, else the default. */
export function localize(value: LocalizedString | undefined, locale: string | undefined, defaultLocale = 'en'): string | undefined {
  if (value === undefined || typeof value === 'string') return value;
  return (locale !== undefined ? value[locale] : undefined) ?? value[defaultLocale];
}

/**
 * The A2A agent card for an agent, from its identity and catalogue metadata (agent/v1 §3.1.3):
 * `title` → `name`, `description`, `owner` → `provider`, `icon` → `iconUrl`, `links.docs` →
 * `documentationUrl`, and one skill whose `tags` and `examples` are the tags and starter prompts.
 */
export function agentCard(agent: ResolvedAgent, options: AgentCardOptions): AgentCard {
  const metadata = agent.metadata ?? {};
  const defaultLocale = metadata.default_locale ?? 'en';
  const locale = options.locale ?? defaultLocale;
  const name = localize(metadata.title, locale, defaultLocale) ?? agent.name;
  const description = agent.description ?? name;
  const icon = metadata.icon?.startsWith('https://') ? metadata.icon : options.iconUrl;
  const examples = (metadata.starter_prompts ?? []).flatMap((s) => localize(s.prompt, locale, defaultLocale) ?? []);
  return {
    protocolVersion: '0.3.0',
    name,
    description,
    url: options.url,
    version: agent.version ?? '0.0.0',
    ...(metadata.owner ? { provider: { organization: metadata.owner.name, url: metadata.owner.url ?? '' } } : {}),
    ...(icon !== undefined ? { iconUrl: icon } : {}),
    ...(metadata.links?.docs !== undefined ? { documentationUrl: metadata.links.docs } : {}),
    capabilities: { streaming: options.streaming ?? false },
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: [{ id: agent.name, name, description, tags: metadata.tags ?? [], ...(examples.length > 0 ? { examples } : {}) }],
  };
}
