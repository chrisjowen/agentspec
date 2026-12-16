import { appendFile, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { InstanceRecord, WorkflowEvent } from './types.ts';

/**
 * Where workflow instances are kept. The runtime checkpoints an instance (`save`) after
 * every stage and every gate decision, and appends each thing that happens to the
 * instance's event log, so a restarted crew resumes every unfinished instance where it
 * stopped. Implement it over any store (a database, Temporal's history); the file store
 * here is the reference.
 */
export interface StateStore {
  /** Whether instances survive a restart. A crew with `state.durable: true` refuses a store that is not. */
  readonly durable: boolean;
  load(workflow: string, key: string): Promise<InstanceRecord | undefined>;
  /** Write the instance's checkpoint, replacing the previous one atomically. */
  save(record: InstanceRecord): Promise<void>;
  /** Every instance, or those of one workflow. */
  list(workflow?: string): Promise<InstanceRecord[]>;
  append(workflow: string, key: string, event: WorkflowEvent): Promise<void>;
  events(workflow: string, key: string): Promise<WorkflowEvent[]>;
}

/** Keeps instances in memory: for tests, and for crews that do not ask for durable state. */
export class MemoryStateStore implements StateStore {
  readonly durable = false;
  readonly #records = new Map<string, InstanceRecord>();
  readonly #events = new Map<string, WorkflowEvent[]>();

  async load(workflow: string, key: string): Promise<InstanceRecord | undefined> {
    const record = this.#records.get(`${workflow}\0${key}`);
    return record ? structuredClone(record) : undefined;
  }

  async save(record: InstanceRecord): Promise<void> {
    this.#records.set(`${record.workflow}\0${record.key}`, structuredClone(record));
  }

  async list(workflow?: string): Promise<InstanceRecord[]> {
    return [...this.#records.values()].filter((r) => workflow === undefined || r.workflow === workflow).map((r) => structuredClone(r));
  }

  async append(workflow: string, key: string, event: WorkflowEvent): Promise<void> {
    const id = `${workflow}\0${key}`;
    this.#events.set(id, [...(this.#events.get(id) ?? []), event]);
  }

  async events(workflow: string, key: string): Promise<WorkflowEvent[]> {
    return [...(this.#events.get(`${workflow}\0${key}`) ?? [])];
  }
}

/**
 * Keeps each instance as a JSON checkpoint (`<dir>/<workflow>/<key>.json`, replaced by an
 * atomic rename) and a JSON Lines event log beside it (`<key>.events.jsonl`). Keys are
 * percent-encoded, so any key makes one file name.
 */
export class FileStateStore implements StateStore {
  readonly durable = true;
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  #file(workflow: string, key: string, suffix: string): string {
    return join(this.dir, workflow, `${encodeURIComponent(key)}${suffix}`);
  }

  async load(workflow: string, key: string): Promise<InstanceRecord | undefined> {
    try {
      return JSON.parse(await readFile(this.#file(workflow, key, '.json'), 'utf8')) as InstanceRecord;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  async save(record: InstanceRecord): Promise<void> {
    const file = this.#file(record.workflow, record.key, '.json');
    await mkdir(join(this.dir, record.workflow), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    await writeFile(temp, `${JSON.stringify(record, null, 2)}\n`);
    await rename(temp, file);
  }

  async list(workflow?: string): Promise<InstanceRecord[]> {
    let workflows: string[];
    try {
      workflows = workflow === undefined ? await readdir(this.dir) : [workflow];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const records: InstanceRecord[] = [];
    for (const name of workflows.sort()) {
      let files: string[];
      try {
        files = await readdir(join(this.dir, name));
      } catch {
        continue;
      }
      for (const file of files.sort()) {
        if (!file.endsWith('.json')) continue;
        records.push(JSON.parse(await readFile(join(this.dir, name, file), 'utf8')) as InstanceRecord);
      }
    }
    return records;
  }

  async append(workflow: string, key: string, event: WorkflowEvent): Promise<void> {
    await mkdir(join(this.dir, workflow), { recursive: true });
    await appendFile(this.#file(workflow, key, '.events.jsonl'), `${JSON.stringify(event)}\n`);
  }

  async events(workflow: string, key: string): Promise<WorkflowEvent[]> {
    try {
      const text = await readFile(this.#file(workflow, key, '.events.jsonl'), 'utf8');
      return text
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as WorkflowEvent);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }
}
