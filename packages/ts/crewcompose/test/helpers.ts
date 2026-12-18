import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryRegistry } from '../src/resolver.ts';
import type { ValidationResult } from '../src/validate.ts';

/** This package's directory. */
export const PKG = join(dirname(fileURLToPath(import.meta.url)), '..');
/** The repository root, which holds the shared examples, registry and schema. */
export const ROOT = join(PKG, '../../..');

/** A temporary directory populated with the given files (path → text). */
export function tempDir(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'crewcompose-test-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

export function codes(result: ValidationResult): string[] {
  return result.diagnostics.map((d) => d.code);
}

export function at(result: ValidationResult, code: string): string[] {
  return result.diagnostics.filter((d) => d.code === code).map((d) => d.pointer);
}

/** The smallest valid agent, plus overrides; an override of `undefined` removes the key. */
export function agent(extra: Record<string, unknown> = {}): Record<string, unknown> {
  const doc: Record<string, unknown> = { spec: 'agent/v1', name: 'test-agent', prompt: 'Be helpful.', ...extra };
  return Object.fromEntries(Object.entries(doc).filter(([, value]) => value !== undefined));
}

export const personaManifest = `spec: extension/v1
id: persona
version: 1.0.0
blocks:
  persona:
    schema:
      type: object
      required: [name]
      properties:
        name: { type: string }
        tone: { type: string }
      additionalProperties: false
`;

export const moodManifest = `spec: extension/v1
id: mood
version: 2.1.0
blocks:
  mood:
    schema: { enum: [calm, chirpy] }
events:
  - name: on_mood_change
`;

/** An in-memory registry with persona@1, mood@2 and a few other parts. */
export function memoryRegistry(extra: ConstructorParameters<typeof MemoryRegistry>[0] = {}): MemoryRegistry {
  return new MemoryRegistry(
    {
      'ext://crewcompose/persona': { '1.0.0': { 'extension.yaml': personaManifest } },
      'ext://crewcompose/mood': { '2.1.0': { 'extension.yaml': moodManifest } },
      'skills://skillhub/code-review': { '1.3.0': { 'SKILL.md': 'v1.3' }, '1.4.2': { 'SKILL.md': 'v1.4.2' } },
      'prompts://crewcompose/hello': { '1.0.0': 'Say hello.' },
      ...extra,
    },
    { defaultRegistry: 'crewcompose' },
  );
}
