import type { CrewCapability, Lock, OutcomeKind, PatternInfo } from 'crewcompose';
import type { ModelSwitch } from '../fallback.ts';
import type { LimitCap } from '../limits.ts';
import type { EnvironmentNeed, HandlerEntry, RemoteSpec, ResolvedAgent, SecretNeed, SessionPolicy, WorkspaceSpec } from '../types.ts';
import type { UiEvent } from '../ui.ts';

/**
 * What a member's harness (or remote agent) can do for a crew. Patterns read these to
 * choose a native path or to refuse a crew at load time; nothing degrades silently.
 *
 * `delegate_usage_reporting` (optional; not one of `crewcompose`'s `CrewCapability` rows) is
 * whether the harness can attribute a native sub-agent's own usage separately from the
 * lead's total turn. Absent or `false`: a native delegate's own usage is unknown, and a
 * member with its own `limits` cannot be delegated natively (CREW_SPEC.md §12).
 */
export type CrewCapabilities = Record<CrewCapability, boolean> & { delegate_usage_reporting?: boolean };

/** No crew capabilities at all. */
export const NO_CREW_CAPABILITIES: CrewCapabilities = {
  native_subagents: false,
  parallel_sessions: false,
  structured_output: false,
  streaming: false,
  cost_reporting: false,
};

/** Something attached to a message: a name, a media type and the content (text, or base64 for binary data). */
export interface Attachment {
  name: string;
  mediaType: string;
  content: string;
}

/**
 * One message between crew parties. Every message passes through the coordinator, which
 * runs the crew's guards and hooks on it, records it in the transcript and enforces the limits.
 */
export interface Envelope {
  id: string;
  /** A member name, `coordinator` or `user`. */
  from: string;
  /** A member name, `coordinator` or `user`. */
  to: string;
  /** `crew`: members may be shown it in their transcript. `private`: only its sender and recipient. */
  visibility: 'crew' | 'private';
  /** The pattern's round, when it has rounds. */
  round?: number;
  content: string;
  attachments: Attachment[];
  /** The message this one answers. */
  replyTo?: string;
  /** Model switches the answering member's session made for this answer (agent/v1 §5.6). */
  switches?: ModelSwitch[];
  /** A native delegate's own usage, informational only (§12): `null` when the harness cannot attribute it. */
  reportedCostUsd?: number | null;
}

/** A member's answer to one message. `attachments` are the file parts of its answer. */
export type MemberReply =
  /** `output` is the member's validated structured output (its declared `output`, or a remote agent's data part); `ui` its ui@1 tree; `attachments` the file parts of its answer. */
  | { status: 'ok'; text: string; costUsd?: number; output?: unknown; ui?: UiEvent; attachments?: Attachment[]; switches?: ModelSwitch[]; reportedCostUsd?: number | null }
  /**
   * The crew's or the member's own guards stopped the message or its answer, the answer did
   * not match its declared output, one of the member's limits ended its turn (agent/v1 §7.5),
   * or its model failed past fallback (§5.6). `costUsd` and `reportedCostUsd` carry real spend
   * the member made before withholding its answer, the same as on an `ok` reply.
   */
  | { status: 'denied' | 'withheld' | 'limit-exceeded' | 'failed'; reason: string; costUsd?: number; reportedCostUsd?: number | null };

/**
 * What a member session streams while it answers: text as it comes, then the typed `output`
 * and the `ui` tree (ui@1) when the answer has them, then the reply.
 */
export type SessionEvent =
  | { type: 'delta'; text: string }
  | { type: 'output'; output: unknown }
  | UiEvent
  | { type: 'reply'; reply: MemberReply };

/**
 * The session handle: one running conversation with a member, local (an agent on a
 * harness) or remote (an A2A, MCP or HTTP agent). Patterns see only this.
 */
export interface MemberSession {
  readonly member: string;
  /** Deliver one message and wait for the answer. */
  send(message: Envelope, signal?: AbortSignal): Promise<MemberReply>;
  /** Deliver one message and stream the answer. Without streaming this yields only the final reply. */
  stream(message: Envelope, signal?: AbortSignal): AsyncIterable<SessionEvent>;
  /** End the session. */
  stop(): Promise<void>;
}

/** The crew-side settings of a member. */
export interface MemberOverrides {
  promptAppend?: string;
  /** `overrides.limits`: tighter caps for the member's sessions. */
  limits?: Partial<Record<LimitCap, number>>;
  visibility: 'transcript' | 'own' | 'none';
  /** Narrows the member's workspace for this crew (crew/v1 §4); intersected with the agent's own. */
  workspace?: WorkspaceSpec;
}

interface MemberBase {
  name: string;
  role?: string;
  /** What the member is for, as the lead and the other members see it. */
  description: string;
  overrides: MemberOverrides;
}

/** A member that is an agent/v1 file, run on a harness adapter. */
export interface LocalMemberSpec extends MemberBase {
  kind: 'local';
  /** The `agent:` reference as written. */
  ref: string;
  agent: ResolvedAgent;
  params: Record<string, unknown>;
}

/** A member someone else runs. */
export interface RemoteMemberSpec extends MemberBase {
  kind: 'remote';
  remote: RemoteSpec;
}

export type MemberSpec = LocalMemberSpec | RemoteMemberSpec;

export interface OutcomeSpec {
  by: OutcomeKind;
  /** For `judge:<member>`. */
  judge?: string;
  reportBy?: string;
}

export interface LimitsSpec {
  maxRounds?: number;
  maxMessages?: number;
  timeoutMs?: number;
  budgetUsd?: number;
}

/** A crew/v1 file after validation and resolution: the pattern's manifest read, every local member loaded and held to its lock. */
export interface ResolvedCrew {
  path?: string;
  name: string;
  version?: string;
  description?: string;
  pattern: PatternInfo;
  /** The pattern's block (`undefined` when the crew has none). */
  block: unknown;
  /** In declaration order. */
  members: MemberSpec[];
  outcome: OutcomeSpec;
  limits: LimitsSpec;
  /** The crew's `session:` block: whether its members' sessions must be kept in a durable store. */
  session?: SessionPolicy;
  hooks: Record<string, HandlerEntry[]>;
  guards: Record<string, HandlerEntry[]>;
  /** The patterns nested in the pattern's block (composition), by reference as written. */
  nested?: Record<string, PatternInfo>;
  /** The crew events hooks and guards may use: the core ones plus the patterns'. */
  events: string[];
  /** True when the crew file declares its secrets (agent/v1 §10.1). */
  secretsDeclared: boolean;
  /** The secrets and environment values the crew file itself uses (crew/v1 §13). */
  secrets: Record<string, SecretNeed>;
  environment: Record<string, EnvironmentNeed>;
  lock?: Lock;
}
