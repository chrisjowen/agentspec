/**
 * The remote adapter: one client for agents someone else runs, over A2A, MCP or plain
 * HTTP. A crew treats a remote member exactly like a local one (both are reached
 * through a member session), and an agent/v1 `type: agent` tool with `remote:` calls
 * one directly. Only the boundary is ours: what is sent, the auth header, the timeout.
 * The remote agent's prompt, tools and guards belong to its owner.
 */
import { randomUUID } from 'node:crypto';
import type { CrewCapabilities } from './crew/types.ts';
import { MediaError } from './errors.ts';
import { decodeBase64, fileParts, normaliseInput, partsFromJson, partsToJson, textOf, type FilePart, type Part, type TurnInput, type WirePart } from './media.ts';
import type { RemoteSpec } from './types.ts';

/** A remote agent failed, timed out or answered with something we cannot read. */
export class RemoteAgentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RemoteAgentError';
  }
}

/** A connected MCP tool: what the remote adapter needs from an MCP client. */
export interface McpToolClient {
  listTools(): Promise<{ name: string; description?: string; inputSchema?: Record<string, unknown> }[]>;
  /** `files` are the result's image, audio and embedded resource content, as file parts. */
  callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ text: string; isError: boolean; files?: FilePart[] }>;
  close(): Promise<void>;
}

export interface RemoteOptions {
  /** The fetch used for A2A and HTTP (default: the global fetch). */
  fetch?: typeof fetch;
  /** Opens an MCP client for an `mcp` remote (default: the MCP SDK's Streamable HTTP client). */
  mcp?: (url: string, headers: Record<string, string>) => Promise<McpToolClient>;
}

export interface RemoteReply {
  text: string;
  /** Structured output: the last A2A `DataPart`, or a non-string HTTP `output`. */
  output?: unknown;
  /** The whole reply as message parts, when it has files (A2A file parts, HTTP `parts`); `text` is its text parts joined. */
  parts?: Part[];
  /** The conversation the remote agent keeps (A2A `contextId`, HTTP `context_id`); send it back to continue. */
  contextId?: string;
}

export type RemoteEvent = { type: 'delta'; text: string } | { type: 'done'; reply: RemoteReply };

export interface CallOptions {
  contextId?: string | undefined;
  signal?: AbortSignal | undefined;
}

/** A connection to one remote agent. */
export interface RemoteConnection {
  readonly protocol: RemoteSpec['protocol'];
  /** What the remote side supports, read from it where the protocol says (the A2A agent card). */
  readonly capabilities: CrewCapabilities;
  /** The remote agent's own name and description, when the protocol publishes them. */
  readonly name?: string;
  readonly description?: string;
  /** Send a message: text, or message parts with files (A2A file parts, HTTP `parts`; an MCP remote takes text only). */
  send(input: TurnInput, options?: CallOptions): Promise<RemoteReply>;
  /** Stream the reply. Without streaming on the remote side this yields only the final `done`. */
  stream(input: TurnInput, options?: CallOptions): AsyncIterable<RemoteEvent>;
  close(): Promise<void>;
}

const NONE: CrewCapabilities = { native_subagents: false, parallel_sessions: false, structured_output: false, streaming: false, cost_reporting: false };

/** Headers for every request: the spec's headers plus the bearer token. Secrets must already be filled. */
function headersOf(spec: RemoteSpec): Record<string, string> {
  return { ...spec.headers, ...(spec.bearer !== undefined ? { Authorization: `Bearer ${spec.bearer}` } : {}) };
}

function withTimeout(spec: RemoteSpec, signal: AbortSignal | undefined): AbortSignal | undefined {
  const signals = [signal, spec.timeoutMs !== undefined ? AbortSignal.timeout(spec.timeoutMs) : undefined].filter((s): s is AbortSignal => s !== undefined);
  return signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);
}

/** Connect to a remote agent. For A2A this fetches and checks the agent card, so a bad endpoint fails at load time. */
export async function connectRemote(spec: RemoteSpec, options: RemoteOptions = {}): Promise<RemoteConnection> {
  if (spec.protocol === 'a2a') return A2AConnection.connect(spec, options);
  if (spec.protocol === 'mcp') return McpConnection.connect(spec, options);
  return new HttpConnection(spec, options);
}

// ------------------------------------------------------------------------- A2A

type Json = Record<string, any>;

/** The text of A2A parts: text parts as-is, data parts as JSON. */
function partsText(parts: unknown): string {
  if (!Array.isArray(parts)) return '';
  return parts
    .map((p: Json) => (typeof p?.text === 'string' ? p.text : p?.kind === 'data' || p?.data !== undefined ? JSON.stringify(p.data) : ''))
    .filter((t) => t !== '')
    .join('\n');
}

/** The structured output of A2A parts: the last data part's data. */
function partsData(parts: unknown): unknown {
  if (!Array.isArray(parts)) return undefined;
  return parts.filter((p: Json) => p?.kind === 'data' || (p?.data !== undefined && typeof p?.text !== 'string')).at(-1)?.data;
}

/** The file parts of A2A parts: `{ kind: 'file', file: { bytes | uri, mimeType, name } }`. Invalid base64 refuses the reply. */
function partsFiles(parts: unknown): FilePart[] {
  if (!Array.isArray(parts)) return [];
  return parts
    .filter((p: Json) => p?.kind === 'file' && (typeof p.file?.bytes === 'string' || typeof p.file?.uri === 'string'))
    .map((p: Json): FilePart => {
      const mediaType = typeof p.file.mimeType === 'string' ? p.file.mimeType : 'application/octet-stream';
      const name = typeof p.file.name === 'string' ? { name: p.file.name } : {};
      if (typeof p.file.bytes !== 'string') return { type: 'file', media_type: mediaType, url: p.file.uri, ...name };
      const data = decodeBase64(p.file.bytes);
      if (!data) throw new MediaError([`the remote agent's A2A file part "${mediaType}" has invalid base64 bytes`]);
      return { type: 'file', media_type: mediaType, data, ...name };
    });
}

/** A reply's parts: its text, then its files; none when it has no files. */
function replyParts(text: string, files: FilePart[]): { parts?: Part[] } {
  return files.length > 0 ? { parts: [{ type: 'text', text }, ...files] } : {};
}

/** Message parts as A2A parts. */
function a2aParts(input: TurnInput): Json[] {
  return normaliseInput(input).map((p) =>
    p.type === 'text'
      ? { kind: 'text', text: p.text }
      : { kind: 'file', file: { mimeType: p.media_type, ...(p.data ? { bytes: Buffer.from(p.data).toString('base64') } : { uri: p.url }), ...(p.name !== undefined ? { name: p.name } : {}) } },
  );
}

const TERMINAL = new Set(['completed', 'failed', 'canceled', 'rejected', 'input-required', 'auth-required', 'unknown']);

/** The reply text of an A2A `Message` or `Task` result. */
function resultText(result: Json): { text: string; files: FilePart[]; output?: unknown; state?: string; contextId?: string; taskId?: string } {
  if (result.kind === 'message' || (result.role !== undefined && result.parts !== undefined)) {
    const output = partsData(result.parts);
    return { text: partsText(result.parts), files: partsFiles(result.parts), ...(output !== undefined ? { output } : {}), ...(result.contextId ? { contextId: result.contextId } : {}) };
  }
  const list: Json[] = Array.isArray(result.artifacts) ? result.artifacts : [];
  const artifacts = list.map((a: Json) => partsText(a.parts)).filter(Boolean).join('\n');
  const status = partsText(result.status?.message?.parts);
  const output = Array.isArray(result.artifacts) ? result.artifacts.map((a: Json) => partsData(a.parts)).filter((d: unknown) => d !== undefined).at(-1) : undefined;
  return {
    text: artifacts || status,
    ...(output !== undefined ? { output } : {}),
    files: list.length > 0 ? list.flatMap((a: Json) => partsFiles(a.parts)) : partsFiles(result.status?.message?.parts),
    state: result.status?.state,
    ...(result.contextId ? { contextId: result.contextId } : {}),
    ...(result.id ? { taskId: result.id } : {}),
  };
}

class A2AConnection implements RemoteConnection {
  readonly protocol = 'a2a' as const;
  readonly capabilities: CrewCapabilities;
  readonly name?: string;
  readonly description?: string;
  readonly #spec: RemoteSpec;
  readonly #fetch: typeof fetch;
  readonly #endpoint: string;
  #ids = 0;

  private constructor(spec: RemoteSpec, fetchImpl: typeof fetch, card: Json) {
    this.#spec = spec;
    this.#fetch = fetchImpl;
    this.#endpoint = new URL(String(card.url), spec.card).toString();
    const outputs: unknown[] = Array.isArray(card.defaultOutputModes) ? card.defaultOutputModes : [];
    this.capabilities = { ...NONE, streaming: card.capabilities?.streaming === true, structured_output: outputs.includes('application/json') };
    if (typeof card.name === 'string') this.name = card.name;
    if (typeof card.description === 'string') this.description = card.description;
  }

  static async connect(spec: RemoteSpec, options: RemoteOptions): Promise<A2AConnection> {
    const fetchImpl = options.fetch ?? fetch;
    let card: Json;
    try {
      const response = await fetchImpl(spec.card!, { headers: { Accept: 'application/json', ...headersOf(spec) }, signal: withTimeout(spec, undefined) ?? null });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      card = (await response.json()) as Json;
    } catch (error) {
      throw new RemoteAgentError(`cannot read the A2A agent card at ${spec.card}: ${(error as Error).message}`);
    }
    if (typeof card?.url !== 'string') throw new RemoteAgentError(`the A2A agent card at ${spec.card} has no url`);
    return new A2AConnection(spec, fetchImpl, card);
  }

  #message(input: TurnInput, contextId: string | undefined): Json {
    return { kind: 'message', role: 'user', messageId: randomUUID(), parts: a2aParts(input), ...(contextId ? { contextId } : {}) };
  }

  async #rpc(method: string, params: Json, signal: AbortSignal | undefined, accept = 'application/json'): Promise<Response> {
    const response = await this.#fetch(this.#endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: accept, ...headersOf(this.#spec) },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++this.#ids, method, params }),
      signal: withTimeout(this.#spec, signal) ?? null,
    });
    if (!response.ok) throw new RemoteAgentError(`A2A ${method} to ${this.#endpoint} failed: HTTP ${response.status}`);
    return response;
  }

  async #call(method: string, params: Json, signal: AbortSignal | undefined): Promise<Json> {
    const body = (await (await this.#rpc(method, params, signal)).json()) as Json;
    if (body.error) throw new RemoteAgentError(`A2A ${method} failed: ${body.error.message ?? JSON.stringify(body.error)}`);
    return body.result as Json;
  }

  async send(input: TurnInput, options: CallOptions = {}): Promise<RemoteReply> {
    let result = await this.#call('message/send', { message: this.#message(input, options.contextId), configuration: { blocking: true, acceptedOutputModes: ['text/plain', 'application/json'] } }, options.signal);
    let read = resultText(result);
    // A server may answer before the task finishes; poll it to the end.
    for (let i = 0; read.state !== undefined && !TERMINAL.has(read.state) && read.taskId; i++) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(2_000, 100 * 2 ** i)));
      result = await this.#call('tasks/get', { id: read.taskId }, options.signal);
      read = resultText(result);
    }
    if (read.state === 'failed' || read.state === 'rejected' || read.state === 'canceled') {
      throw new RemoteAgentError(`the remote agent's task ${read.state}${read.text ? `: ${read.text}` : ''}`);
    }
    return { text: read.text, ...replyParts(read.text, read.files), ...(read.output !== undefined ? { output: read.output } : {}), ...(read.contextId ? { contextId: read.contextId } : {}) };
  }

  async *stream(input: TurnInput, options: CallOptions = {}): AsyncIterable<RemoteEvent> {
    if (!this.capabilities.streaming) {
      yield { type: 'done', reply: await this.send(input, options) };
      return;
    }
    const response = await this.#rpc('message/stream', { message: this.#message(input, options.contextId) }, options.signal, 'text/event-stream');
    const artifacts = new Map<string, string>();
    let output: unknown;
    const files: FilePart[] = [];
    let contextId: string | undefined;
    let status = '';
    let state: string | undefined;
    for await (const data of sseData(response)) {
      const body = JSON.parse(data) as Json;
      if (body.error) throw new RemoteAgentError(`A2A message/stream failed: ${body.error.message ?? JSON.stringify(body.error)}`);
      const event = body.result as Json;
      if (event?.contextId) contextId = event.contextId;
      if (event?.kind === 'artifact-update') {
        const id = String(event.artifact?.artifactId ?? '');
        const chunk = partsText(event.artifact?.parts);
        const next = partsData(event.artifact?.parts);
        output = next !== undefined ? next : output;
        files.push(...partsFiles(event.artifact?.parts));
        artifacts.set(id, (event.append ? (artifacts.get(id) ?? '') : '') + chunk);
        if (chunk) yield { type: 'delta', text: chunk };
      } else if (event?.kind === 'status-update') {
        state = event.status?.state;
        const message = partsText(event.status?.message?.parts);
        if (message) status = message;
      } else if (event?.kind === 'message' || event?.kind === 'task') {
        const read = resultText(event);
        output = read.output !== undefined ? read.output : output;
        state = read.state ?? state;
        if (read.text) status = read.text;
      }
    }
    if (state === 'failed' || state === 'rejected' || state === 'canceled') throw new RemoteAgentError(`the remote agent's task ${state}${status ? `: ${status}` : ''}`);
    const textOut = artifacts.size > 0 ? [...artifacts.values()].join('\n') : status;
    yield { type: 'done', reply: { text: textOut, ...replyParts(textOut, files), ...(output !== undefined ? { output } : {}), ...(contextId ? { contextId } : {}) } };
  }

  async close(): Promise<void> {}
}

/** The `data:` payloads of a server-sent event stream. */
async function* sseData(response: Response): AsyncIterable<string> {
  if (!response.body) return;
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let index: number;
    while ((index = buffer.search(/\r?\n\r?\n/)) >= 0) {
      const event = buffer.slice(0, index);
      buffer = buffer.slice(index).replace(/^\r?\n\r?\n/, '');
      const data = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n');
      if (data) yield data;
    }
  }
}

// ------------------------------------------------------------------------- MCP

/** The argument names a remote agent's MCP tool is most likely to take its task in. */
const TASK_ARGUMENTS = ['prompt', 'input', 'task', 'query', 'question', 'message', 'text'];

/** Which argument of an MCP tool takes the task: its only required string, or a conventional name. */
export function taskArgument(schema: Record<string, unknown> | undefined): string | undefined {
  const properties = (schema?.properties ?? {}) as Record<string, { type?: unknown }>;
  const required = Array.isArray(schema?.required) ? (schema.required as string[]) : [];
  const strings = Object.keys(properties).filter((k) => properties[k]?.type === 'string' || properties[k]?.type === undefined);
  const requiredStrings = required.filter((k) => strings.includes(k));
  if (requiredStrings.length === 1) return requiredStrings[0];
  if (required.length > 1) return undefined;
  return TASK_ARGUMENTS.find((name) => strings.includes(name)) ?? (strings.length === 1 ? strings[0] : undefined);
}

async function sdkMcpClient(url: string, headers: Record<string, string>): Promise<McpToolClient> {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const client = new Client({ name: 'crewcompose', version: '0.1.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
  return {
    async listTools() {
      return (await client.listTools()).tools.map((t) => ({ name: t.name, ...(t.description ? { description: t.description } : {}), inputSchema: t.inputSchema as Record<string, unknown> }));
    },
    async callTool(name, args, signal) {
      const result = await client.callTool({ name, arguments: args }, undefined, signal ? { signal } : {});
      const content = (result.content ?? []) as Json[];
      const files = mcpFiles(content);
      return {
        text: content.filter((c) => c.type === 'text').map((c) => c.text ?? '').join('\n'),
        isError: result.isError === true,
        ...(files.length > 0 ? { files } : {}),
      };
    },
    close: () => client.close(),
  };
}

/** MCP image, audio and embedded blob resource content as file parts. Invalid base64 refuses the result. */
export function mcpFiles(content: readonly Json[]): FilePart[] {
  const files: FilePart[] = [];
  for (const c of content) {
    if ((c.type === 'image' || c.type === 'audio') && typeof c.data === 'string') {
      const data = decodeBase64(c.data);
      if (!data) throw new MediaError([`the MCP tool's ${c.type} content has invalid base64 data`]);
      files.push({ type: 'file', media_type: String(c.mimeType ?? 'application/octet-stream'), data });
    } else if (c.type === 'resource' && typeof c.resource?.blob === 'string') {
      const data = decodeBase64(c.resource.blob);
      if (!data) throw new MediaError([`the MCP tool's resource content has an invalid base64 blob`]);
      files.push({ type: 'file', media_type: String(c.resource.mimeType ?? 'application/octet-stream'), data, name: String(c.resource.uri ?? '') });
    }
  }
  return files;
}

class McpConnection implements RemoteConnection {
  readonly protocol = 'mcp' as const;
  readonly capabilities = NONE;
  readonly description?: string;
  readonly #spec: RemoteSpec;
  readonly #client: McpToolClient;
  readonly #argument: string;

  private constructor(spec: RemoteSpec, client: McpToolClient, argument: string, description: string | undefined) {
    this.#spec = spec;
    this.#client = client;
    this.#argument = argument;
    if (description !== undefined) this.description = description;
  }

  static async connect(spec: RemoteSpec, options: RemoteOptions): Promise<McpConnection> {
    let client: McpToolClient;
    try {
      client = await (options.mcp ?? sdkMcpClient)(spec.url!, headersOf(spec));
    } catch (error) {
      throw new RemoteAgentError(`cannot connect to the MCP server at ${spec.url}: ${(error as Error).message}`);
    }
    const tools = await client.listTools();
    const tool = tools.find((t) => t.name === spec.tool);
    if (!tool) {
      await client.close();
      throw new RemoteAgentError(`the MCP server at ${spec.url} has no tool "${spec.tool}" (it has ${tools.map((t) => t.name).join(', ') || 'none'})`);
    }
    const argument = taskArgument(tool.inputSchema);
    if (argument === undefined) {
      await client.close();
      throw new RemoteAgentError(`cannot tell which argument of the MCP tool "${spec.tool}" takes the task; it needs one required string argument or one named ${TASK_ARGUMENTS.join(', ')}`);
    }
    return new McpConnection(spec, client, argument, tool.description);
  }

  async send(input: TurnInput, options: CallOptions = {}): Promise<RemoteReply> {
    const parts = normaliseInput(input);
    if (fileParts(parts).length > 0) throw new RemoteAgentError(`the MCP tool "${this.#spec.tool}" takes text only; it cannot be sent files`);
    const result = await this.#client.callTool(this.#spec.tool!, { [this.#argument]: textOf(parts) }, withTimeout(this.#spec, options.signal));
    if (result.isError) throw new RemoteAgentError(`the MCP tool "${this.#spec.tool}" failed: ${result.text}`);
    return { text: result.text, ...replyParts(result.text, result.files ?? []) };
  }

  async *stream(input: TurnInput, options: CallOptions = {}): AsyncIterable<RemoteEvent> {
    yield { type: 'done', reply: await this.send(input, options) };
  }

  close(): Promise<void> {
    return this.#client.close();
  }
}

// ------------------------------------------------------------------------- HTTP

/**
 * The generic fallback: POST `{ "input": <text>, "context_id": <id or null>, "parts"?: [<file parts>] }`
 * as JSON and read `{ "output": <text>, "context_id"?: <id>, "parts"?: [<file parts>] }`, or a
 * plain-text body. File parts are in their JSON form (base64 `data`, or `url`).
 */
class HttpConnection implements RemoteConnection {
  readonly protocol = 'http' as const;
  readonly capabilities = NONE;
  readonly #spec: RemoteSpec;
  readonly #fetch: typeof fetch;

  constructor(spec: RemoteSpec, options: RemoteOptions) {
    this.#spec = spec;
    this.#fetch = options.fetch ?? fetch;
  }

  async send(input: TurnInput, options: CallOptions = {}): Promise<RemoteReply> {
    const parts = normaliseInput(input);
    const text = textOf(parts);
    const files = fileParts(parts);
    let response: Response;
    try {
      response = await this.#fetch(this.#spec.url!, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/plain', ...headersOf(this.#spec) },
        body: JSON.stringify({ input: text, context_id: options.contextId ?? null, ...(files.length > 0 ? { parts: partsToJson(files) } : {}) }),
        signal: withTimeout(this.#spec, options.signal) ?? null,
      });
    } catch (error) {
      throw new RemoteAgentError(`the remote agent at ${this.#spec.url} did not answer: ${(error as Error).message}`);
    }
    if (!response.ok) throw new RemoteAgentError(`the remote agent at ${this.#spec.url} answered HTTP ${response.status}`);
    const body = await response.text();
    if (!(response.headers.get('content-type') ?? '').includes('json')) return { text: body };
    const json = JSON.parse(body) as Json;
    if (!Object.hasOwn(json, 'output')) throw new RemoteAgentError(`the remote agent at ${this.#spec.url} answered JSON without an "output"`);
    // A JSON value other than a string is the remote agent's structured output.
    const structured = typeof json.output === 'string' ? {} : { output: json.output as unknown };
    const textOut = typeof json.output === 'string' ? json.output : JSON.stringify(json.output);
    const returned = Array.isArray(json.parts) ? fileParts(partsFromJson(json.parts as WirePart[])) : [];
    return { text: textOut, ...replyParts(textOut, returned), ...structured, ...(typeof json.context_id === 'string' ? { contextId: json.context_id } : {}) };
  }

  async *stream(input: TurnInput, options: CallOptions = {}): AsyncIterable<RemoteEvent> {
    yield { type: 'done', reply: await this.send(input, options) };
  }

  async close(): Promise<void> {}
}
