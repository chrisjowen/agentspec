import type { ExtensionApplier, GateDecision, GateRequest, GuardResult, HandlerRegistry, PolicyEvent, Verdict } from '@crewcompose/adapter';

/** The handler name agent and crew files use. */
export const KEST_HANDLER = 'kest';

/** Where `crewcompose-kest serve` listens unless told otherwise. */
export const DEFAULT_KEST_URL = 'http://127.0.0.1:8787';

/** How to get the sidecar and Kest, for error messages. Kest is PolyForm Shield 1.0.0 and never bundled. */
export const KEST_INSTALL = 'pip install "crewcompose-kest[kest]" (Kest itself is licensed under PolyForm Shield 1.0.0 and is installed separately), then run: crewcompose-kest serve --bind <your crew or agent file>';

export const KEST_DESCRIPTION =
  'Kest (optional; Kest itself is installed separately). As a guard, checks the event against a Rego or Cedar policy; as a hook, signs the event into the session\'s Kest lineage; as a crew/v2 gate decider, checks the gate.';

/**
 * JSON Schema of a kest entry's `with:`, the same as the Python package's (and examples/handlers.yaml's).
 * Guards read `policy`, `engine` and `on_deny`; hooks read `classification`, `add_taints`, `remove_taints`
 * and `origin`; gates read `policy`, `engine` and `on_allow` from the gate's own `with:`.
 */
export const KEST_WITH_SCHEMA = {
  type: 'object',
  properties: {
    policy: { type: 'string', pattern: '^file:', description: 'The Rego or Cedar policy, as a file: reference.' },
    engine: { enum: ['rego', 'cedar'], description: "Defaults to the policy file's extension." },
    on_deny: { enum: ['deny', 'ask'], description: 'What a denial becomes (guards). Default deny.' },
    on_allow: { enum: ['ask', 'approve'], description: 'What an allow becomes (gates). Default ask: the next decider decides.' },
    classification: { enum: ['system', 'data', 'critic', 'snapshot', 'sanitizer'], description: "The recorded entry's Kest classification (hooks)." },
    add_taints: { type: 'array', items: { type: 'string', minLength: 1 } },
    remove_taints: { type: 'array', items: { type: 'string', minLength: 1 } },
    origin: { type: 'string', minLength: 1, description: 'Where the result came from, as a Kest origin (hooks).' },
  },
  additionalProperties: false,
} as const;

/** The sidecar could not be reached, or refused a request. A kest guard that hits this denies. */
export class KestSidecarError extends Error {
  readonly status: number | undefined;
  constructor(message: string, status?: number, options?: ErrorOptions) {
    super(message, options);
    this.name = 'KestSidecarError';
    this.status = status;
  }
}

export interface KestClientOptions {
  /** The sidecar's base URL. Default `http://127.0.0.1:8787`. */
  url?: string | undefined;
  /** Per-request timeout in milliseconds. Default 10 000. */
  timeoutMs?: number | undefined;
  fetch?: typeof fetch | undefined;
}

/** A lineage as the sidecar holds it. */
export interface KestLineage {
  key: string;
  /** Signed entries (JWS compact strings), oldest first. */
  entries: string[];
  /** SHA-256 of the newest entry, `0` for an empty lineage. */
  chain_tip: string;
  trust_score: number;
  taints: string[];
}

/** JSON for the sidecar: bigints become strings, and an object met a second time is cut, so a cycle cannot break the call. */
function serialise(body: unknown): string {
  const seen = new WeakSet<object>();
  return JSON.stringify(body, (_key, value: unknown) => {
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'object' && value !== null) {
      if (seen.has(value)) return '[Circular]';
      seen.add(value);
    }
    return value;
  });
}

/** Talks to `crewcompose-kest serve`, the Python sidecar that runs Kest. */
export class KestClient {
  readonly url: string;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;

  constructor(options: KestClientOptions = {}) {
    this.url = (options.url ?? DEFAULT_KEST_URL).replace(/\/+$/, '');
    this.#timeoutMs = options.timeoutMs ?? 10_000;
    this.#fetch = options.fetch ?? fetch;
  }

  async #call<T>(path: string, body?: unknown): Promise<T> {
    let response: Response;
    try {
      response = await this.#fetch(`${this.url}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        ...(body === undefined ? {} : { body: serialise(body) }),
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (error) {
      const cause = error instanceof Error ? (error.cause instanceof Error ? error.cause.message : error.message) : String(error);
      throw new KestSidecarError(`the Kest sidecar at ${this.url} is not reachable (${cause}). Install and start it: ${KEST_INSTALL}`, undefined, { cause: error });
    }
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new KestSidecarError(`the Kest sidecar at ${this.url} answered ${response.status} with something that is not JSON`, response.status);
    }
    if (!response.ok) {
      const message = typeof parsed === 'object' && parsed !== null && 'error' in parsed ? String((parsed as { error: unknown }).error) : `status ${response.status}`;
      throw new KestSidecarError(`Kest sidecar: ${message}`, response.status);
    }
    return parsed as T;
  }

  /** The kest guard: evaluate the entry's policy on the event. */
  async guard(event: PolicyEvent, config: Record<string, unknown>): Promise<{ verdict: Verdict; reason?: string }> {
    return this.#call('/v1/guard', { event, config });
  }

  /** The kest hook: sign the event into its lineage. */
  async hook(event: PolicyEvent & { verdict?: Verdict }, config: Record<string, unknown>): Promise<{ entry: string; chain_tip: string }> {
    return this.#call('/v1/hook', { event, config });
  }

  /** The kest gate decider: evaluate the gate's `with.policy`. */
  async gate(request: GateRequest, config: Record<string, unknown> = {}): Promise<GateDecision> {
    return this.#call('/v1/gate', { request, config });
  }

  async health(): Promise<{ ok: boolean; principal: string; kest: string }> {
    return this.#call('/healthz');
  }

  /** A lineage: a crew run's (keyed by its run id), a session's, or a crew/v2 workflow instance's (`<workflow>/<key>`). */
  async lineage(key: string): Promise<KestLineage> {
    return this.#call(`/v1/lineage/${encodeURIComponent(key)}`);
  }

  /** Verify a lineage's Merkle links and signatures. */
  async verify(key: string): Promise<{ ok: true; entries: number } | { ok: false; error: string }> {
    return this.#call(`/v1/lineage/${encodeURIComponent(key)}/verify`);
  }

  /** The lineage as OpenTelemetry baggage entries and a W3C `baggage` header value, for a request to a remote agent. */
  async baggage(key: string): Promise<{ baggage: Record<string, string>; header: string }> {
    return this.#call(`/v1/lineage/${encodeURIComponent(key)}/baggage`);
  }

  /** Continue a lineage that arrived as baggage: the next entries for `key` chain to its tip. */
  async adopt(key: string, baggage: Record<string, string>): Promise<{ entries: number }> {
    return this.#call(`/v1/lineage/${encodeURIComponent(key)}/adopt`, { baggage });
  }

  /** This host's verification key, for whoever checks its lineages elsewhere. */
  async publicKey(): Promise<{ principal: string; pem: string | null }> {
    return this.#call('/v1/public-key');
  }
}

/**
 * Register the `kest` guard, hook and crew/v2 gate decider on `registry`, served by the sidecar. A guard
 * whose call fails (the sidecar is down, the policy does not load) throws, and the adapter denies:
 * checks fail closed (agent/v1 §7.4). Returns the client, for lineage queries.
 */
export function registerKest(registry: HandlerRegistry, client: KestClient | KestClientOptions = {}): KestClient {
  const kest = client instanceof KestClient ? client : new KestClient(client);
  const options = { description: KEST_DESCRIPTION, schema: KEST_WITH_SCHEMA as unknown as Record<string, unknown> };
  registry.guard(KEST_HANDLER, (event, config): Promise<GuardResult> => kest.guard(event, config), options);
  registry.hook(KEST_HANDLER, async (event, config) => {
    await kest.hook(event, config);
  });
  registry.gate(KEST_HANDLER, (request, config) => kest.gate(request, config));
  return kest;
}

/** The applier for the `kest` extension block: it adds nothing to the prompt (the sidecar reads the settings). */
export const kestApplier: ExtensionApplier = () => ({});
