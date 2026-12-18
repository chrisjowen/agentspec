import type { Diagnostic } from 'crewcompose';

/** The agent file is invalid, or a reference could not be resolved: nothing is loaded. */
export class AgentLoadError extends Error {
  readonly file: string | undefined;
  readonly diagnostics: Diagnostic[];
  constructor(file: string | undefined, diagnostics: Diagnostic[]) {
    const where = file ?? 'agent';
    const lines = diagnostics.map((d) => {
      const at = d.line !== undefined ? `${where}:${d.line}:${d.column ?? 1}` : where;
      return `${at}: [${d.code}] ${d.pointer || '/'}: ${d.message}`;
    });
    super(`cannot load ${where}:\n${lines.join('\n')}`);
    this.name = 'AgentLoadError';
    this.file = file;
    this.diagnostics = diagnostics;
  }
}

/** One part of an agent that a harness cannot carry. */
export interface UnsupportedIssue {
  /** Capability key, e.g. `mcp.remote` or `guards.ask`. */
  part: string;
  /** JSON Pointer into the agent document. */
  pointer: string;
  message: string;
  /** A stable code for the refusal, e.g. `limit-unsupported`. */
  code?: string;
}

/**
 * The agent uses parts this harness cannot map. Adapters raise this instead of
 * dropping parts silently; it lists every problem at once.
 */
export class UnsupportedFeatureError extends Error {
  readonly harness: string;
  readonly issues: UnsupportedIssue[];
  /** `subject` names what cannot run: an agent by default, or a crew. */
  constructor(harness: string, issues: UnsupportedIssue[], subject = 'this agent') {
    super(`${harness} cannot run ${subject}:\n${issues.map((i) => `- ${i.code ? `[${i.code}] ` : ''}${i.part} at ${i.pointer || '/'}: ${i.message}`).join('\n')}`);
    this.name = 'UnsupportedFeatureError';
    this.harness = harness;
    this.issues = issues;
  }
}

/** The host did not supply something the agent needs: a tool implementation, a handler, a secret or a model. */
export class BindingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BindingError';
  }
}

/** Supplied params do not satisfy the agent's `params` schemas. */
export class ParamsError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`invalid params:\n${problems.map((p) => `- ${p}`).join('\n')}`);
    this.name = 'ParamsError';
    this.problems = problems;
  }
}

/** A guard denied an event that stops the session from starting or continuing. */
export class SessionDeniedError extends Error {
  readonly event: string;
  readonly reason: string | undefined;
  constructor(event: string, reason: string | undefined) {
    super(`${event} was denied${reason ? `: ${reason}` : ''}`);
    this.name = 'SessionDeniedError';
    this.event = event;
    this.reason = reason;
  }
}

/** A memory was asked for outside its scope: the identity it needs is missing, or a provider answered from another scope. */
export class MemoryScopeError extends Error {
  readonly memory: string;
  constructor(memory: string, message: string) {
    super(`memory "${memory}": ${message}`);
    this.name = 'MemoryScopeError';
    this.memory = memory;
  }
}

/** A stored session cannot be resumed: it ended, it belongs to another agent, or the agent file or lock changed since. */
export class SessionResumeError extends Error {
  readonly sessionId: string;
  constructor(sessionId: string, message: string) {
    super(`cannot resume session ${sessionId}: ${message}`);
    this.name = 'SessionResumeError';
    this.sessionId = sessionId;
  }
}

/** A crew run hit one of its `limits`: the timeout. (Message and budget limits deny messages instead.) */
export class CrewLimitError extends Error {
  readonly limit: 'timeout';
  constructor(limit: 'timeout', message: string) {
    super(message);
    this.name = 'CrewLimitError';
    this.limit = limit;
  }
}

/**
 * A message part is outside what the agent's `io` declares (agent/v1 §5.5), or cannot be
 * carried: a turn's input, a tool result, or a URL part with no host to fetch it.
 * Nothing is sent; media is never dropped silently.
 */
export class MediaError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(problems.length === 1 ? problems[0]! : `media refused:\n${problems.map((p) => `- ${p}`).join('\n')}`);
    this.name = 'MediaError';
    this.problems = problems;
  }
}
