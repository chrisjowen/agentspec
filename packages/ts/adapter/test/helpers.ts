import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DirectoryRegistry, parseHandlerCatalog, parseYaml, type HandlerCatalog } from 'crewcompose';

/** The repository root, which holds the shared examples and registry. */
export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../..');

export const registry = new DirectoryRegistry(join(ROOT, 'registry'), { defaultRegistry: 'crewcompose' });

export function exampleHandlers(): HandlerCatalog {
  const { catalog } = parseHandlerCatalog(parseYaml(readFileSync(join(ROOT, 'examples/handlers.yaml'), 'utf8')).value);
  return catalog!;
}

/** A temporary directory populated with the given files (path → text). */
export function tempDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'crewcompose-adapter-test-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}
