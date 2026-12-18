import type { HarnessAdapter, ToolImplementation } from '../adapter.ts';
import { createCrew, type CrewResult } from '../crew/runtime.ts';
import type { MemberSpec, ResolvedCrew } from '../crew/types.ts';
import type { HandlerRegistry } from '../handlers.ts';
import type { ResolvedAgent } from '../types.ts';
import { CommandDeniedError, CommandFailedError, commandArgv, runCommand, type CommandResult } from '../workflow/command.ts';
import { createWorkflowCrew } from '../workflow/create.ts';
import type { InstanceRecord, ResolvedCrewV2 } from '../workflow/types.ts';
import { answer, HumanScript, isLive, memberDoubleAdapter } from './doubles.ts';
import { Recorder } from './record.ts';
import { evalDefinition, isLimitError, outputOf, toolDoubles, zeroUsage } from './run-agent.ts';
import type { AttemptOutcome, EvalCase, EvalHost } from './types.ts';

/** A stand-in agent for a crew member answered by a double: it has nothing a harness must carry. */
function stubAgent(name: string): ResolvedAgent {
  return {
    name,
    prompt: `(eval double for ${name})`,
    io: { input: { text: true }, output: { text: true } },
    params: {},
    tools: [],
    mcp: [],
    skills: [],
    hooks: {},
    guards: {},
    extensions: [],
    memory: [],
    knowledge: [],
    events: [],
    secretsDeclared: false,
    secrets: {},
    environment: {},
  };
}

/** Members with the case's model preferences, doubled members replaced by stand-ins answered by their doubles. */
function evalMembers(members: MemberSpec[], c: EvalCase, adapters: Record<string, HarnessAdapter>): MemberSpec[] {
  return members.map((member): MemberSpec => {
    const double = c.fixtures.members?.[member.name];
    if (double !== undefined && !isLive(double)) {
      adapters[member.name] = memberDoubleAdapter(member.name, double);
      if (member.kind === 'local') return { ...member, agent: stubAgent(member.name) };
      const { remote: _remote, ...rest } = member;
      return { ...rest, kind: 'local', ref: 'eval-double', agent: stubAgent(member.name), params: {} };
    }
    return member.kind === 'local' ? { ...member, agent: evalDefinition(member.agent, c) } : member;
  });
}

/** Doubles for every local member's tools. */
function memberToolDoubles(agents: ResolvedAgent[], c: EvalCase): Record<string, ToolImplementation> {
  const doubles: Record<string, ToolImplementation> = {};
  for (const agent of agents) toolDoubles(agent, c.fixtures, doubles);
  return doubles;
}

function outcomeOf(recorder: Recorder, result: Record<string, unknown>, usd: number, error: unknown): AttemptOutcome {
  const usage = { ...zeroUsage(), cost_usd: usd };
  const message = error instanceof Error ? `${error.name}: ${error.message}` : undefined;
  return {
    result: { ...result, tool_calls: recorder.toolCalls, usage, ...(message !== undefined ? { error: message } : {}) },
    transcript: recorder.transcript,
    toolCalls: recorder.toolCalls,
    usage,
    turns: 1,
    model: {},
    limitStopped: isLimitError(error),
    ...(message !== undefined ? { error: message } : {}),
  };
}

/** Run one attempt of a crew/v1 case: one run with the case's input (EVALS_SPEC.md §4). */
export async function runCrewAttempt(crew: ResolvedCrew, c: EvalCase, host: EvalHost, handlers: HandlerRegistry, adapter: HarnessAdapter): Promise<AttemptOutcome> {
  const recorder = new Recorder();
  const human = new HumanScript(c.fixtures.human);
  const adapters: Record<string, HarnessAdapter> = {};
  const members = evalMembers(crew.members, c, adapters);
  const local = members.flatMap((m) => (m.kind === 'local' ? [m.agent] : []));
  recorder.turn(c.input);
  let run: CrewResult | undefined;
  let failure: unknown;
  let bound: Awaited<ReturnType<typeof createCrew>> | undefined;
  try {
    bound = await createCrew(
      { ...crew, members },
      {
        adapter,
        adapters,
        handlers,
        tools: host.tools,
        doubles: memberToolDoubles(local, c),
        approve: human.approve,
        human: human.channel,
        secrets: (name) => c.fixtures.secrets?.[name] ?? host.secrets?.(name),
        extensions: host.extensions,
        ignoreExtensions: host.ignoreExtensions,
        observe: recorder.observe,
        patterns: host.patterns,
        remote: host.remote,
      },
    );
    run = await bound.run(typeof c.input === 'string' ? c.input : JSON.stringify(c.input));
    recorder.response({ status: run.status, text: run.text, ...(run.decision !== undefined ? { decision: run.decision } : {}) });
  } catch (error) {
    failure = error;
    recorder.note('error', { message: (error as Error).message ?? String(error) });
  } finally {
    await bound?.close();
  }
  const output = outputOf(run?.text);
  const rounds = Math.max(0, ...(run?.transcript ?? []).map((m) => m.round ?? 0));
  return outcomeOf(
    recorder,
    {
      status: run ? run.status : 'error',
      ...(run ? { text: run.text } : {}),
      ...(output !== undefined ? { output } : {}),
      ...(run?.decision !== undefined ? { decision: run.decision } : {}),
      ...(run?.votes !== undefined ? { votes: run.votes } : {}),
      ...(run?.outputs !== undefined ? { outputs: run.outputs } : {}),
      rounds,
      messages: (run?.transcript ?? []).map((m) => ({ from: m.from, to: m.to, content: m.content, ...(m.round !== undefined ? { round: m.round } : {}) })),
      denied_messages: recorder.deniedMessages,
    },
    run?.costUsd ?? 0,
    failure,
  );
}

/**
 * A command runner answering from the case's command doubles; `live: true` runs the real program.
 * The command's `before_command` and `after_command` guards still run: only the process is doubled.
 */
function commandRunner(c: EvalCase): typeof runCommand {
  return async (command, options) => {
    const double = c.fixtures.commands?.[command.name];
    if (isLive(double)) return runCommand(command, options);
    const argv = commandArgv(command, { ...options.scope, args: options.args });
    const subject = { ...options.subject, command: [command.run, ...argv].join(' ') };
    const data = { ...options.data, command: command.name, program: command.run, args: argv, cwd: options.baseDir };
    const before = await options.policy.evaluate('before_command', data, subject);
    if (before.verdict === 'deny') throw new CommandDeniedError('before_command', `command "${command.name}" was refused: ${before.reason ?? 'denied'}`);
    if (double === undefined) throw new CommandFailedError(`no double for command "${command.name}"`);
    const result = answer(double, { args: options.args }, `command "${command.name}"`);
    if (result.kind !== 'returns') throw new CommandFailedError(result.kind === 'fails' ? result.message : `command "${command.name}" has a conditional live double`);
    const after = await options.policy.evaluate('after_command', { ...data, exit: 0, value: result.value }, subject);
    if (after.verdict === 'deny') throw new CommandDeniedError('after_command', `the result of command "${command.name}" was withheld: ${after.reason ?? 'denied'}`);
    const value: CommandResult = { command: command.name, argv, cwd: options.baseDir, exit: 0, stdout: '', stderr: '', value: result.value, durationMs: 0, attempts: 1 };
    return value;
  };
}

/** Run one attempt of a crew/v2 case: one workflow instance started with the case's input (EVALS_SPEC.md §4). */
export async function runWorkflowAttempt(crew: ResolvedCrewV2, c: EvalCase, host: EvalHost, handlers: HandlerRegistry, adapter: HarnessAdapter): Promise<AttemptOutcome> {
  const recorder = new Recorder();
  const human = new HumanScript(c.fixtures.human);
  const adapters: Record<string, HarnessAdapter> = {};
  const members = evalMembers(crew.members, c, adapters);
  const templates = crew.templates.map((t) => ({ ...t, agent: evalDefinition(t.agent, c) }));
  const local = [...members.flatMap((m) => (m.kind === 'local' ? [m.agent] : [])), ...templates.map((t) => t.agent)];
  const workflow = c.workflow ?? Object.keys(crew.workflows)[0]!;
  // A gate stage is not logged as a stage start; its gate's decision marks it.
  const gateStages = new Map((crew.workflows[workflow]?.stages ?? []).flatMap((st) => (st.kind === 'gate' ? [[st.target, st.id] as const] : [])));
  const stages: string[] = [];
  recorder.turn(c.input);
  let record: InstanceRecord | undefined;
  let failure: unknown;
  let bound: Awaited<ReturnType<typeof createWorkflowCrew>> | undefined;
  try {
    bound = await createWorkflowCrew(
      { ...crew, members, templates },
      {
        adapter: (context) => (context.kind === 'member' ? adapters[context.name] : undefined) ?? adapter,
        handlers,
        tools: host.tools,
        doubles: memberToolDoubles(local, c),
        approve: human.approve,
        human: human.channel,
        secrets: (name) => c.fixtures.secrets?.[name] ?? host.secrets?.(name),
        params: c.params,
        runCommand: commandRunner(c),
        extensions: host.extensions,
        ignoreExtensions: host.ignoreExtensions,
        observe: recorder.observe,
        onEvent: (event) => {
          if (event.workflow === workflow && event.type === 'stage_start' && typeof event.stage === 'string') stages.push(event.stage);
          if (event.workflow === workflow && event.type === 'gate' && gateStages.has(String(event.gate))) stages.push(gateStages.get(String(event.gate))!);
          if (['stage_start', 'stage_end', 'gate', 'command', 'command_failed', 'workflow_end'].includes(event.type)) recorder.note('workflow', { ...event });
        },
        patterns: host.workflowPatterns,
        registry: host.registry,
      },
    );
    record = await bound.run(workflow, c.input);
    recorder.response({ status: record.status, ...(record.output !== undefined ? { output: record.output } : {}) });
  } catch (error) {
    failure = error;
    recorder.note('error', { message: (error as Error).message ?? String(error) });
  } finally {
    await bound?.stop();
  }
  return outcomeOf(
    recorder,
    {
      status: record?.status ?? 'error',
      workflow,
      ...(record ? { key: record.key, bindings: record.bindings, gates: record.gates } : {}),
      ...(record?.output !== undefined ? { output: record.output } : {}),
      ...(typeof record?.output === 'string' ? { text: record.output } : {}),
      ...(record?.error !== undefined ? { instance_error: record.error } : {}),
      stages,
    },
    record?.costUsd ?? 0,
    failure,
  );
}
