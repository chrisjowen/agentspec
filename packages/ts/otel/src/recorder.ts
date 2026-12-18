import { ROOT_CONTEXT, SeverityNumber, SpanKind, SpanStatusCode, trace, type Context, type Logger, type Span, type Tracer } from '@opentelemetry/api';
import type { InstrumentedTarget, PolicyObserver, PolicyTrace, SessionParent, TokenUsage } from '@crewcompose/adapter';
import { attrs, type Instruments } from './instruments.ts';

/** A span still open, with what finds it again. */
interface Scope {
  kind: 'tool' | 'message' | 'workflow' | 'stage' | 'command';
  span: Span;
  started: number;
  keys: Record<string, string | undefined>;
}

interface Turn {
  span: Span;
  chat?: Span;
  started: number;
  responded?: number;
}

/** An agent session or a crew run with an open span. */
interface Open {
  span: Span;
  turn?: Turn;
  scopes: Scope[];
}

/**
 * The spans every recorder of one instrumentation shares, by session or crew run id, so a crew
 * member's session nests under its crew run and a sub-agent's under the tool call that started it.
 */
export class SpanBook {
  readonly open = new Map<string, Open>();

  /** The context a session or crew run started from `parent` begins in. */
  parentContext(parent: SessionParent | undefined): Context {
    const open = parent ? this.open.get(parent.id) : undefined;
    if (!open) return ROOT_CONTEXT;
    const tool = parent?.tool !== undefined ? newest(open.scopes, 'tool', { tool: parent.tool }) : undefined;
    return trace.setSpan(ROOT_CONTEXT, tool?.span ?? open.turn?.span ?? open.span);
  }
}

function newest(scopes: Scope[], kind: Scope['kind'], keys: Record<string, string | undefined>): Scope | undefined {
  for (let i = scopes.length - 1; i >= 0; i--) {
    const scope = scopes[i]!;
    if (scope.kind === kind && Object.entries(keys).every(([k, v]) => v === undefined || scope.keys[k] === v)) return scope;
  }
  return undefined;
}

function take(scopes: Scope[], scope: Scope | undefined): Scope | undefined {
  if (scope) scopes.splice(scopes.indexOf(scope), 1);
  return scope;
}

const now = () => performance.timeOrigin + performance.now();
const str = (value: unknown) => (typeof value === 'string' ? value : value === undefined ? undefined : JSON.stringify(value));
const text = (content: unknown) => JSON.stringify([{ type: 'text', content: String(content ?? '') }]);

export interface RecorderOptions {
  target: InstrumentedTarget;
  book: SpanBook;
  tracer: Tracer;
  logger: Logger;
  instruments: Instruments;
  captureContent: boolean;
}

/** The observer that turns one agent's (or crew's) evaluated events into spans, metrics and logs. */
export function recorder(options: RecorderOptions): PolicyObserver {
  const { target, book, tracer, logger, instruments: m, captureContent } = options;
  const prefer = target.agent?.model?.prefer;
  const requestModel = prefer?.[0];
  const agentAttrs = target.kind === 'agent' ? attrs({ 'gen_ai.agent.name': target.name, 'gen_ai.agent.version': target.version }) : attrs({ 'crewcompose.crew.name': target.name });

  const start = (name: string, parent: Context, attributes: ReturnType<typeof attrs>, kind = SpanKind.INTERNAL, at = now()) =>
    tracer.startSpan(name, { kind, startTime: at, attributes }, parent);
  const within = (span: Span) => trace.setSpan(ROOT_CONTEXT, span);

  /** Child spans for each guard that judged the event, and the event's verdict on `span`. */
  function judge(t: PolicyTrace, span: Span): void {
    const at = now();
    for (const guard of t.guards) {
      const child = start(`guard ${guard.handler}`, within(span), attrs({ 'crewcompose.guard.handler': guard.handler, 'crewcompose.event': t.event.name, 'crewcompose.guard.verdict': guard.verdict, 'crewcompose.guard.reason': captureContent ? guard.reason : undefined }), SpanKind.INTERNAL, at);
      if (guard.verdict === 'error') child.setStatus({ code: SpanStatusCode.ERROR, ...(captureContent && guard.reason !== undefined ? { message: guard.reason } : {}) });
      child.end(at);
      m.guardChecks.add(1, { 'crewcompose.guard.handler': guard.handler, 'crewcompose.event': t.event.name, 'crewcompose.guard.verdict': guard.verdict });
    }
    const denier = t.guards.find((g) => g.verdict === 'deny' || g.verdict === 'error');
    if (denier) m.guardDenials.add(1, { 'crewcompose.guard.handler': denier.handler, 'crewcompose.event': t.event.name });
    if (t.approval) span.setAttribute(`crewcompose.${t.event.name}.approved`, t.approval.approved);
    if (t.decision.verdict === 'deny') {
      span.setAttribute(`crewcompose.${t.event.name}.verdict`, 'deny');
      if (captureContent && t.decision.reason !== undefined) span.setAttribute(`crewcompose.${t.event.name}.reason`, t.decision.reason);
    }
    const failed = t.hooks.filter((h) => !h.ok);
    if (failed.length > 0) span.setAttribute('crewcompose.hook.failures', failed.map((h) => `${t.event.name}:${h.handler}`));
  }

  /** One log record per event, in the context of the span it belongs to. */
  function log(t: PolicyTrace, span: Span | undefined): void {
    const e = t.event;
    const failed = t.guards.some((g) => g.verdict === 'error') || t.hooks.some((h) => !h.ok);
    const denied = t.decision.verdict === 'deny';
    logger.emit({
      eventName: `crewcompose.${e.name}`,
      severityNumber: failed ? SeverityNumber.ERROR : denied ? SeverityNumber.WARN : SeverityNumber.INFO,
      severityText: failed ? 'ERROR' : denied ? 'WARN' : 'INFO',
      body: `${e.name}${denied ? ` denied${captureContent && t.decision.reason !== undefined ? `: ${t.decision.reason}` : ''}` : ''}`,
      ...(span ? { context: within(span) } : {}),
      attributes: {
        ...agentAttrs,
        ...attrs({
          'crewcompose.event': e.name,
          'crewcompose.session.id': e.session.id,
          'crewcompose.verdict': t.decision.verdict,
          'crewcompose.reason': captureContent ? t.decision.reason : undefined,
          'gen_ai.tool.name': e.tool,
          'crewcompose.mcp.server': e.mcp,
          'crewcompose.message.from': e.from,
          'crewcompose.message.to': e.to,
          'crewcompose.workflow': e.workflow,
          'crewcompose.stage': e.stage,
          'crewcompose.guards': t.guards.map((g) => `${g.handler}=${g.verdict}`),
          'crewcompose.hooks.failed': t.hooks.filter((h) => !h.ok).map((h) => (captureContent ? `${h.handler}: ${h.error ?? ''}` : h.handler)),
          'crewcompose.hooks.failed.count': t.hooks.filter((h) => !h.ok).length || undefined,
          'crewcompose.data': captureContent ? str(e.data) : undefined,
        }),
      },
    });
  }

  function endTurn(open: Open, at = now()): void {
    const turn = open.turn;
    if (!turn) return;
    turn.chat?.end(turn.responded ?? at);
    turn.span.end(at);
    m.turnDuration.record((at - turn.started) / 1000, { ...agentAttrs });
    delete open.turn;
  }

  function closeAll(open: Open, at: number): void {
    endTurn(open, at);
    for (const scope of open.scopes.splice(0).reverse()) scope.span.end(at);
  }

  function usage(span: Span, used: TokenUsage | undefined, costUsd: unknown): void {
    if (used?.model !== undefined) span.setAttribute('gen_ai.response.model', used.model);
    if (used?.inputTokens !== undefined) span.setAttribute('gen_ai.usage.input_tokens', used.inputTokens);
    if (used?.outputTokens !== undefined) span.setAttribute('gen_ai.usage.output_tokens', used.outputTokens);
    if (typeof costUsd === 'number') span.setAttribute('crewcompose.cost.usd', costUsd);
  }

  /** The span a crew event nests under: its stage, else its workflow, else the run. */
  function crewParent(open: Open, workflow?: string, stage?: string, key?: string): Span {
    return (stage !== undefined ? newest(open.scopes, 'stage', { workflow, stage, key }) : undefined)?.span
      ?? (workflow !== undefined ? newest(open.scopes, 'workflow', { workflow, key }) : undefined)?.span
      ?? open.span;
  }

  return (t: PolicyTrace) => {
    const e = t.event;
    const id = e.session.id;
    const data = e.data;
    const at = now();
    let open = book.open.get(id);
    let span: Span | undefined;

    switch (e.name) {
      case 'on_session_start':
      case 'on_crew_start': {
        const crew = e.name === 'on_crew_start';
        span = start(crew ? `crew ${target.name}` : `session ${target.name}`, book.parentContext(e.session.parent), {
          ...agentAttrs,
          ...attrs({ 'gen_ai.conversation.id': crew ? undefined : id, 'crewcompose.session.id': id, 'crewcompose.model.prefer': prefer }),
        });
        m.sessions.add(1, { ...agentAttrs });
        judge(t, span);
        if (t.decision.verdict === 'deny') span.end(at);
        else book.open.set(id, { span, scopes: [] });
        break;
      }
      case 'on_session_end':
      case 'on_crew_end': {
        if (!open) break;
        span = open.span;
        judge(t, span);
        for (const key of ['reason', 'status', 'decision'] as const) if (typeof data[key] === 'string') span.setAttribute(`crewcompose.${key}`, data[key]);
        if (data.status === 'failed') span.setStatus({ code: SpanStatusCode.ERROR });
        closeAll(open, at);
        span.end(at);
        book.open.delete(id);
        break;
      }
      case 'before_turn': {
        if (!open) book.open.set(id, (open = { span: start(`session ${target.name}`, book.parentContext(e.session.parent), { ...agentAttrs, 'crewcompose.session.id': id }), scopes: [] }));
        endTurn(open, at);
        span = start(`invoke_agent ${target.name}`, within(open.span), {
          ...agentAttrs,
          ...attrs({ 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.conversation.id': id, 'gen_ai.request.model': requestModel, 'gen_ai.input.messages': captureContent ? JSON.stringify([{ role: 'user', parts: JSON.parse(text(data.input)) }]) : undefined }),
        });
        judge(t, span);
        if (t.decision.verdict === 'deny') {
          span.end(at);
          break;
        }
        const chat = start(`chat ${requestModel ?? target.name}`, within(span), attrs({ 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': requestModel }), SpanKind.CLIENT);
        open.turn = { span, chat, started: at };
        break;
      }
      case 'before_response': {
        span = open?.turn?.span;
        if (!open?.turn || !span) break;
        open.turn.responded = at;
        judge(t, span);
        if (captureContent) open.turn.chat?.setAttribute('gen_ai.output.messages', JSON.stringify([{ role: 'assistant', parts: JSON.parse(text(data.response)), finish_reason: 'stop' }]));
        break;
      }
      case 'after_turn': {
        const turn = open?.turn;
        span = turn?.span;
        if (!open || !turn || !span) break;
        const used = data.usage as TokenUsage | undefined;
        const model = used?.model ?? requestModel;
        const responded = turn.responded ?? at;
        judge(t, span);
        usage(span, used, data.costUsd);
        if (turn.chat) {
          usage(turn.chat, used, data.costUsd);
          if (used?.model !== undefined) turn.chat.updateName(`chat ${used.model}`);
          const metricAttrs = attrs({ 'gen_ai.operation.name': 'chat', 'gen_ai.request.model': requestModel, 'gen_ai.response.model': used?.model });
          m.operationDuration.record((responded - turn.started) / 1000, metricAttrs);
          if (used?.inputTokens !== undefined) m.tokenUsage.record(used.inputTokens, { ...metricAttrs, 'gen_ai.token.type': 'input' });
          if (used?.outputTokens !== undefined) m.tokenUsage.record(used.outputTokens, { ...metricAttrs, 'gen_ai.token.type': 'output' });
        }
        if (typeof data.costUsd === 'number') m.cost.add(data.costUsd, attrs({ ...(agentAttrs as Record<string, string>), 'gen_ai.response.model': model }));
        endTurn(open, at);
        break;
      }
      case 'before_tool_call': {
        const parent = open?.turn?.span ?? open?.span;
        span = start(`execute_tool ${e.tool ?? 'tool'}`, parent ? within(parent) : ROOT_CONTEXT, attrs({
          'gen_ai.operation.name': 'execute_tool',
          'gen_ai.tool.name': e.tool,
          'gen_ai.tool.type': e.mcp !== undefined ? 'extension' : 'function',
          'crewcompose.mcp.server': e.mcp,
          'gen_ai.tool.call.arguments': captureContent ? str(data.args) : undefined,
        }));
        judge(t, span);
        if (t.decision.verdict === 'deny' || !open) span.end(at);
        else open.scopes.push({ kind: 'tool', span, started: at, keys: { tool: e.tool, mcp: e.mcp } });
        break;
      }
      case 'after_tool_call': {
        const scope = open ? take(open.scopes, newest(open.scopes, 'tool', { tool: e.tool, mcp: e.mcp })) : undefined;
        span = scope?.span ?? start(`execute_tool ${e.tool ?? 'tool'}`, ROOT_CONTEXT, attrs({ 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': e.tool }));
        judge(t, span);
        if (data.isError === true) span.setStatus({ code: SpanStatusCode.ERROR, message: String(data.result ?? '').slice(0, 200) });
        if (captureContent) span.setAttribute('gen_ai.tool.call.result', str(data.result) ?? '');
        span.end(at);
        m.toolDuration.record((at - (scope?.started ?? at)) / 1000, attrs({ 'gen_ai.tool.name': e.tool, error: data.isError === true }));
        break;
      }
      case 'before_message':
      case 'on_workflow_start':
      case 'on_stage_start':
      case 'before_command': {
        if (!open) break;
        const key = typeof data.key === 'string' ? data.key : undefined;
        const kind = ({ before_message: 'message', on_workflow_start: 'workflow', on_stage_start: 'stage', before_command: 'command' } as const)[e.name];
        const program = e.command?.split(' ')[0];
        const name = kind === 'message' ? `message ${e.from} -> ${e.to}` : kind === 'command' ? `command ${program}` : `${kind} ${kind === 'stage' ? e.stage : e.workflow}`;
        span = start(name, within(kind === 'workflow' ? open.span : crewParent(open, e.workflow, kind === 'stage' ? undefined : e.stage, key)), attrs({
          'crewcompose.message.from': e.from,
          'crewcompose.message.to': e.to,
          'crewcompose.workflow': e.workflow,
          'crewcompose.workflow.key': key,
          'crewcompose.stage': e.stage,
          'crewcompose.command': captureContent ? e.command : program,
          'crewcompose.message.content': captureContent ? str((data.message as { content?: unknown } | undefined)?.content ?? data.content) : undefined,
        }));
        judge(t, span);
        if (t.decision.verdict === 'deny') span.end(at);
        else open.scopes.push({ kind, span, started: at, keys: { from: e.from, to: e.to, workflow: e.workflow, stage: e.stage, key, command: e.command } });
        break;
      }
      case 'after_message':
      case 'on_workflow_end':
      case 'on_stage_end':
      case 'after_command': {
        if (!open) break;
        const key = typeof data.key === 'string' ? data.key : undefined;
        const found =
          e.name === 'after_message' ? newest(open.scopes, 'message', { from: e.to, to: e.from })
          : e.name === 'on_workflow_end' ? newest(open.scopes, 'workflow', { workflow: e.workflow, key })
          : e.name === 'on_stage_end' ? newest(open.scopes, 'stage', { workflow: e.workflow, stage: e.stage, key })
          : newest(open.scopes, 'command', { command: e.command });
        span = take(open.scopes, found)?.span;
        if (!span) break;
        judge(t, span);
        if (typeof data.status === 'string') span.setAttribute('crewcompose.status', data.status);
        if (data.status === 'failed' || (typeof data.exit === 'number' && data.exit !== 0)) span.setStatus({ code: SpanStatusCode.ERROR, ...(typeof data.error === 'string' ? { message: data.error } : {}) });
        if (e.name === 'on_workflow_end') for (const scope of open.scopes.filter((s) => s.keys.workflow === e.workflow && s.keys.key === key)) take(open.scopes, scope)?.span.end(at);
        span.end(at);
        break;
      }
      default: {
        // A round, a vote, a gate, a trigger or an extension's event: a point in time under whatever is open.
        const parent = open ? (open.turn?.span ?? crewParent(open, e.workflow, e.stage)) : undefined;
        span = start(`event ${e.name}`, parent ? within(parent) : ROOT_CONTEXT, attrs({ 'crewcompose.event': e.name, 'crewcompose.workflow': e.workflow, 'crewcompose.stage': e.stage, 'crewcompose.gate': e.gate, 'crewcompose.trigger': e.trigger, 'crewcompose.round': typeof data.round === 'number' ? data.round : undefined }));
        judge(t, span);
        span.end(at);
      }
    }
    log(t, span ?? open?.span);
  };
}
