import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { DirectoryRegistry, parseYaml, registryChainFrom, type RegistryResolver } from 'crewcompose';
import { referenceHost } from './host.ts';
import { failures, junitXml } from './report.ts';
import { runEvals } from './run.ts';
import { EvalInputError } from './suite.ts';
import type { EvalHost } from './types.ts';

const USAGE = `crewcompose eval - run the eval suites an agent or crew file names in \`evals\` (EVALS_SPEC.md)

Usage:
  crewcompose eval <config.yaml | crew.yaml> [options]

Options:
  --adapter <reference | module>  the harness: the reference adapter on a scripted model (default), or a
                                  module whose default export returns an eval host ({ adapter, handlers, tools })
  --case <id>                     run only this case (repeatable)
  --repeat <n>                    attempts per case, over the cases' own repeat
  --model <family>[,<family>...]  model preferences for every case
  --report <file>                 write the eval-report/v1 JSON report
  --junit <file>                  write a JUnit XML report
  --json                          print the JSON report instead of the summary
  --registry <dir>                stub registry directory
  --default-registry <name>       registry for bare references
  --registries <file>             registries file (see crewcompose --help)
  -h, --help                      show this help

Exit status: 0 every case passed, 1 a case failed, 2 usage, input or validation error.
`;

class UsageError extends Error {}

function registryFrom(values: Record<string, unknown>): RegistryResolver | undefined {
  if (typeof values.registries === 'string') {
    const parsed = parseYaml(readFileSync(values.registries, 'utf8'));
    if (parsed.diagnostics.length > 0) throw new UsageError(`${values.registries}: ${parsed.diagnostics[0]!.message}`);
    return registryChainFrom(parsed.value, { baseDir: dirname(resolve(values.registries)) });
  }
  if (typeof values.registry !== 'string') return undefined;
  if (!existsSync(values.registry)) throw new UsageError(`registry directory ${values.registry} does not exist`);
  const defaultRegistry = values['default-registry'];
  return new DirectoryRegistry(resolve(values.registry), typeof defaultRegistry === 'string' ? { defaultRegistry } : {});
}

/** The eval host a `--adapter` names: the built-in reference host, or a module's default export (an eval host or a function returning one). */
export async function hostFrom(adapter: string | undefined): Promise<EvalHost> {
  if (adapter === undefined || adapter === 'reference') return referenceHost();
  const specifier = adapter.startsWith('.') || adapter.startsWith('/') ? pathToFileURL(resolve(adapter)).href : adapter;
  let module: { default?: unknown; evalHost?: unknown };
  try {
    module = (await import(specifier)) as typeof module;
  } catch (error) {
    throw new UsageError(`cannot load the eval host ${adapter}: ${(error as Error).message}`);
  }
  const exported = module.evalHost ?? module.default;
  const host = typeof exported === 'function' ? await (exported as () => unknown)() : exported;
  if (typeof host !== 'object' || host === null || !('adapter' in host)) throw new UsageError(`${adapter} does not export an eval host ({ adapter, handlers, tools })`);
  return host as EvalHost;
}

/** `crewcompose eval`: run the suites, print a summary, write the reports and return the exit status. */
export async function evalMain(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        adapter: { type: 'string' },
        case: { type: 'string', multiple: true },
        repeat: { type: 'string' },
        model: { type: 'string' },
        report: { type: 'string' },
        junit: { type: 'string' },
        json: { type: 'boolean' },
        registry: { type: 'string' },
        'default-registry': { type: 'string' },
        registries: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  try {
    if (positionals.length !== 1) throw new UsageError('eval takes exactly one agent or crew file');
    const repeat = values.repeat !== undefined ? Number(values.repeat) : undefined;
    if (repeat !== undefined && (!Number.isInteger(repeat) || repeat < 1 || repeat > 100)) throw new UsageError('--repeat must be a whole number from 1 to 100');
    const host = await hostFrom(values.adapter);
    const registry = registryFrom(values);
    const report = await runEvals(positionals[0]!, {
      host: registry ? { ...host, registry } : host,
      cases: values.case,
      repeat,
      model: values.model?.split(',').map((m) => m.trim()).filter(Boolean),
      onCase: (c) => {
        if (values.json) return;
        const tally = `${c.attempts.filter((a) => a.passed).length}/${c.attempts.length}`;
        process.stdout.write(`${c.passed ? 'ok' : 'FAIL'} ${c.id} (${tally} attempts passed${c.pass_rate < 1 ? `, ${c.pass_rate} needed` : ''})\n`);
        for (const a of c.attempts.filter((x) => !x.passed)) {
          if (a.error) process.stdout.write(`  attempt ${a.attempt}: ${a.error}\n`);
          for (const f of [...failures(a.expectations), ...(a.limits?.exceeded ?? []).map((l) => `over ${l}`)]) process.stdout.write(`  attempt ${a.attempt}: ${f}\n`);
        }
      },
    });
    if (values.report) writeFileSync(values.report, `${JSON.stringify(report, null, 2)}\n`);
    if (values.junit) writeFileSync(values.junit, junitXml(report));
    if (values.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else process.stdout.write(`${report.summary.passed}/${report.summary.cases} cases passed on ${report.adapter} (${report.summary.attempts} attempts)\n`);
    return report.summary.failed === 0 ? 0 : 1;
  } catch (error) {
    if (!(error instanceof UsageError) && !(error instanceof EvalInputError)) throw error;
    process.stderr.write(`crewcompose eval: ${error.message}\n`);
    return 2;
  }
}
