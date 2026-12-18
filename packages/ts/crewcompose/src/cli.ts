#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { Diagnostic } from './diagnostics.ts';
import { parseHandlerCatalog, type HandlerCatalog } from './handlers.ts';
import { createLock, parseLock, serializeLock, type Lock } from './lock.ts';
import { registryChainFrom } from './registry-chain.ts';
import { DirectoryRegistry, type RegistryResolver } from './resolver.ts';
import { effectiveSet, type EffectiveEntry } from './secret-set.ts';
import { validateDocument, validateFile, type ValidationResult } from './validate.ts';
import { parseYaml } from './yaml.ts';

const USAGE = `crewcompose - validate agent/v1, crew/v1, crew/v2 and evals/v1 files, resolve their references and run their evals

Usage:
  crewcompose validate <config.yaml | crew.yaml | evals.yaml>... [options]
  crewcompose lock <config.yaml | crew.yaml> [options] [--check | --update] [--evals]
  crewcompose eval <config.yaml | crew.yaml> [eval options]   (needs @crewcompose/adapter; see crewcompose eval --help)
  crewcompose secrets <config.yaml | crew.yaml> [options]   the secrets and environment to provision

Options:
  --registry <dir>          stub registry directory (<kind>/<registry>/<name>/<version>/)
  --default-registry <name> registry for bare references such as persona@1 or committee@1
  --registries <file>       registries file mapping registry names to directories and remote
                            registries (tokens named as secrets, read from the environment)
  --handlers <file>         handlers/v1 catalogue of the runtime's hook/guard handlers
  --json                    print results as JSON (validate, secrets)
  --check                   fail if the lock file is missing or out of date (lock)
  --update                  re-resolve registry references to the newest matching versions (lock)
  --evals                   lock the file's eval suites into <base>.evals.lock instead of its parts (lock)
  -h, --help                show this help

Exit status: 0 valid, 1 invalid, 2 usage or input error.
`;

class UsageError extends Error {}

interface Options {
  registry?: string | undefined;
  'default-registry'?: string | undefined;
  registries?: string | undefined;
  handlers?: string | undefined;
  json?: boolean | undefined;
  check?: boolean | undefined;
  update?: boolean | undefined;
  evals?: boolean | undefined;
  help?: boolean | undefined;
}

function registryFrom(options: Options): RegistryResolver | undefined {
  if (options.registries !== undefined) {
    if (options.registry !== undefined || options['default-registry'] !== undefined) {
      throw new UsageError('--registries replaces --registry and --default-registry (set `default:` in the registries file)');
    }
    const parsed = parseYaml(readText(options.registries));
    if (parsed.diagnostics.length > 0) throw new UsageError(`${options.registries}: ${parsed.diagnostics[0]!.message}`);
    try {
      return registryChainFrom(parsed.value, { baseDir: dirname(resolve(options.registries)) });
    } catch (error) {
      throw new UsageError(`${options.registries}: ${(error as Error).message}`);
    }
  }
  if (options.registry === undefined) {
    if (options['default-registry'] !== undefined) throw new UsageError('--default-registry needs --registry');
    return undefined;
  }
  const root = resolve(options.registry);
  if (!existsSync(root)) throw new UsageError(`registry directory ${options.registry} does not exist`);
  const defaultRegistry = options['default-registry'];
  return new DirectoryRegistry(root, defaultRegistry !== undefined ? { defaultRegistry } : {});
}

function handlersFrom(options: Options): HandlerCatalog | undefined {
  if (options.handlers === undefined) return undefined;
  const parsed = parseYaml(readText(options.handlers));
  if (parsed.diagnostics.length > 0) throw new UsageError(`${options.handlers}: ${parsed.diagnostics[0]!.message}`);
  const { catalog, issues } = parseHandlerCatalog(parsed.value);
  if (!catalog) throw new UsageError(`${options.handlers}: ${issues.map((i) => `${i.pointer || '/'} ${i.message}`).join('; ')}`);
  return catalog;
}

function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    throw new UsageError(`cannot read ${path}: ${(error as Error).message}`);
  }
}

/**
 * The lock file sits next to its file and shares its name: config.yaml locks into config.lock, crew.yaml into crew.lock.
 * The eval lock of its `evals` suites is config.evals.lock.
 */
function lockPathFor(configPath: string, evals = false): string {
  const absolute = resolve(configPath);
  return join(dirname(absolute), `${basename(absolute, extname(absolute))}${evals ? '.evals' : ''}.lock`);
}

function readLock(configPath: string, evals = false): Lock | undefined {
  const path = lockPathFor(configPath, evals);
  if (!existsSync(path)) return undefined;
  try {
    return parseLock(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new UsageError(`${path}: ${(error as Error).message}`);
  }
}

function formatDiagnostic(file: string, d: Diagnostic): string {
  const at = d.line !== undefined ? `${file}:${d.line}:${d.column ?? 1}` : file;
  return `${at}: error [${d.code}] ${d.pointer || '/'}: ${d.message}`;
}

async function runValidate(files: string[], options: Options): Promise<number> {
  if (files.length === 0) throw new UsageError('validate needs at least one config file');
  const registry = registryFrom(options);
  const handlers = handlersFrom(options);
  const results: { file: string; result: ValidationResult }[] = [];
  for (const file of files) {
    readText(file);
    results.push({ file, result: await validateFile(file, { registry, handlers, lock: readLock(file), evalsLock: readLock(file, true) }) });
  }

  if (options.json) {
    process.stdout.write(`${JSON.stringify(results.map(({ file, result }) => ({ file, ...result })), null, 2)}\n`);
  } else {
    for (const { file, result } of results) {
      if (result.valid) process.stdout.write(`ok ${file}\n`);
      for (const d of result.diagnostics) process.stdout.write(`${formatDiagnostic(file, d)}\n`);
      const derived = Object.keys(result.declarations?.secrets ?? {});
      if (result.declarations && !result.declarations.declared && derived.length > 0) {
        process.stdout.write(`note: ${file} does not declare its secrets; derived from its placeholders: ${derived.sort().join(', ')}\n`);
      }
    }
    if (!handlers) process.stdout.write('note: handler names were not checked; pass --handlers to check them\n');
  }
  return results.every(({ result }) => result.valid) ? 0 : 1;
}

async function runLock(files: string[], options: Options): Promise<number> {
  if (files.length !== 1) throw new UsageError('lock takes exactly one config file');
  if (options.check && options.update) throw new UsageError('--check and --update cannot be combined');
  const file = files[0]!;
  const registry = registryFrom(options);
  const evals = options.evals ?? false;
  const previous = readLock(file, evals);

  const parsed = parseYaml(readText(file));
  if (parsed.diagnostics.length > 0) {
    for (const d of parsed.diagnostics) process.stderr.write(`${formatDiagnostic(file, d)}\n`);
    return 1;
  }
  const baseDir = dirname(resolve(file));
  const validation = await validateDocument(parsed.value, { baseDir, registry, handlers: handlersFrom(options) });
  const { lock, diagnostics } = await createLock(parsed.value, { baseDir, registry, previous, update: options.update ?? false, evals });
  const problems = [...validation.diagnostics, ...diagnostics].map((d) => {
    const pos = parsed.locate(d.pointer);
    return pos ? { ...d, line: pos.line, column: pos.column } : d;
  });
  if (problems.length > 0) {
    for (const d of problems) process.stderr.write(`${formatDiagnostic(file, d)}\n`);
    return 1;
  }

  const text = serializeLock(lock);
  const lockPath = lockPathFor(file, evals);
  if (options.check) {
    const current = existsSync(lockPath) ? readFileSync(lockPath, 'utf8') : undefined;
    if (current !== text) {
      process.stderr.write(`${lockPath} is ${current === undefined ? 'missing' : 'out of date'}; run crewcompose lock ${file}\n`);
      return 1;
    }
    process.stdout.write(`ok ${lockPath}\n`);
    return 0;
  }
  writeFileSync(lockPath, text);
  process.stdout.write(`wrote ${lockPath} (${Object.keys(lock.references).length} references)\n`);
  return 0;
}

/**
 * `crewcompose eval` runs a file's eval suites (EVALS_SPEC.md §8). Running agents needs the harness
 * adapter core, so the validator only loads it when asked, keeping its own dependencies light.
 */
async function runEval(argv: string[]): Promise<number> {
  const module = '@crewcompose/adapter/evals';
  let evals: { evalMain(argv: string[]): Promise<number> };
  try {
    evals = (await import(module)) as typeof evals;
  } catch (error) {
    process.stderr.write(`crewcompose: eval needs the @crewcompose/adapter package (${(error as Error).message})\n`);
    return 2;
  }
  return evals.evalMain(argv);
}

function formatEntries(title: string, entries: Record<string, EffectiveEntry>, secret: boolean): string[] {
  const names = Object.keys(entries).sort();
  if (names.length === 0) return [`${title}: none`];
  return [
    `${title}:`,
    ...names.map((name) => {
      const e = entries[name]!;
      const need = secret ? (e.optional ? 'optional' : 'required') : e.default !== undefined ? `default ${JSON.stringify(e.default)}` : e.optional ? 'optional' : 'required';
      return `  ${name}  ${need}${e.users.length > 0 ? `  used by ${e.users.join(', ')}` : ''}`;
    }),
  ];
}

async function runSecrets(files: string[], options: Options): Promise<number> {
  if (files.length !== 1) throw new UsageError('secrets takes exactly one config file');
  const file = files[0]!;
  readText(file);
  const set = await effectiveSet(file, { registry: registryFrom(options), handlers: handlersFrom(options), lock: readLock(file) });
  if (options.json) {
    process.stdout.write(`${JSON.stringify({ file, ...set }, null, 2)}\n`);
  } else {
    const lines = [...formatEntries('secrets', set.secrets, true), ...formatEntries('environment', set.environment, false)];
    if (!set.declared) lines.push('note: secrets are undeclared in at least one file; the set above is derived from its placeholders');
    for (const d of set.diagnostics) lines.push(formatDiagnostic(file, d));
    process.stdout.write(`${lines.join('\n')}\n`);
  }
  return set.diagnostics.length === 0 ? 0 : 1;
}

async function main(argv: string[]): Promise<number> {
  if (argv[0] === 'eval') return runEval(argv.slice(1));
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        registry: { type: 'string' },
        'default-registry': { type: 'string' },
        registries: { type: 'string' },
        handlers: { type: 'string' },
        json: { type: 'boolean' },
        check: { type: 'boolean' },
        update: { type: 'boolean' },
        evals: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [command, ...files] = positionals;
  if (values.help || command === undefined) {
    (values.help ? process.stdout : process.stderr).write(USAGE);
    return values.help ? 0 : 2;
  }
  try {
    if (command === 'validate') return await runValidate(files, values);
    if (command === 'lock') return await runLock(files, values);
    if (command === 'secrets') return await runSecrets(files, values);
    throw new UsageError(`unknown command "${command}"`);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    process.stderr.write(`crewcompose: ${error.message}\n`);
    return 2;
  }
}

process.exitCode = await main(process.argv.slice(2));
