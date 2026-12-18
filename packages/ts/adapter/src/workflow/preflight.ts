import { envSecrets, type Missing, type Needs } from '../preflight.ts';
import type { EnvironmentNeed, SecretNeed } from '../types.ts';
import type { ResolvedCrewV2, WorkflowSpec } from './types.ts';

const SECRET = /\$\{secret:([A-Z][A-Z0-9_]*)\}/g;
const ENV = /\$\{env:([A-Z][A-Z0-9_]*)\}/g;

/** The secrets and environment values a crew's options supply. */
export function needsFor(options: { secrets?: Needs['secrets'] | undefined; environment?: Needs['environment'] | undefined }): Needs {
  return { secrets: options.secrets ?? envSecrets, environment: options.environment ?? ((name) => process.env[name]) };
}

/** Every step in a workflow: its stages, their `until` steps, its gates' `then` and its `finally`. */
function steps(value: unknown, out: { kind: string; target: string }[] = []): { kind: string; target: string }[] {
  if (Array.isArray(value)) for (const item of value) steps(item, out);
  else if (typeof value === 'object' && value !== null) {
    const step = value as Record<string, unknown>;
    if (typeof step.kind === 'string' && typeof step.target === 'string') out.push({ kind: step.kind, target: step.target });
    for (const item of Object.values(step)) steps(item, out);
  }
  return out;
}

/** The commands a workflow's steps can run: its `command:` steps, and the commands of the members and templates its agent steps reach. */
export function workflowCommands(crew: ResolvedCrewV2, workflow: WorkflowSpec): string[] {
  const names = new Set<string>();
  for (const step of steps(workflow)) {
    if (step.kind === 'command') names.add(step.target);
    else if (step.kind === 'agent') for (const c of crew.memberCommands[step.target] ?? []) names.add(c);
    else if (step.kind === 'template') for (const c of crew.templates.find((t) => t.name === step.target)?.commands ?? []) names.add(c);
  }
  return [...names].filter((name) => Object.hasOwn(crew.commands, name)).sort();
}

/**
 * Pre-flight for one workflow instance (crew/v2 §14): every secret and environment value the
 * commands its steps can run use, so an instance that would fail at its last stage fails
 * before its first.
 */
export function instanceMissing(crew: ResolvedCrewV2, workflow: WorkflowSpec, needs: Needs): Missing[] {
  const missing = new Map<string, Missing>();
  for (const name of workflowCommands(crew, workflow)) {
    for (const value of Object.values(crew.commands[name]!.env)) {
      for (const [kind, pattern] of [['secret', SECRET], ['environment', ENV]] as const) {
        for (const match of value.matchAll(pattern)) {
          const key = match[1]!;
          const have = kind === 'secret' ? needs.secrets(key) : (needs.environment(key) ?? crew.environment[key]?.default);
          if (have !== undefined) continue;
          const entry = missing.get(`${kind}\0${key}`) ?? { name: key, kind, users: [] };
          if (!entry.users.includes(`commands.${name}`)) entry.users.push(`commands.${name}`);
          missing.set(`${kind}\0${key}`, entry);
        }
      }
    }
  }
  return [...missing.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** The crew file's own needs that are not only its commands' (remote members, handlers): resolved when the crew starts. */
export function crewWideNeeds(crew: ResolvedCrewV2): { secrets: Record<string, SecretNeed>; environment: Record<string, EnvironmentNeed> } {
  const wide = <T extends { users: string[] }>(entries: Record<string, T>) =>
    Object.fromEntries(Object.entries(entries).filter(([, e]) => e.users.length === 0 || e.users.some((u) => !u.startsWith('commands.'))));
  return { secrets: wide(crew.secrets), environment: wide(crew.environment) };
}
