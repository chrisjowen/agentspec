#!/usr/bin/env node
// Every TypeScript and Python source file in the repository stays under 500 lines: split a
// file by responsibility before it grows past the limit. Checks the files git tracks (and any
// new ones not ignored), so generated and installed files are left alone.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The repository root, wherever the script is run from. */
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const LIMIT = 500;
const patterns = ['*.ts', '*.tsx', '*.mts', '*.cts', '*.py'];
const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--', ...patterns], { cwd: ROOT, encoding: 'utf8' })
  .split('\n')
  .filter(Boolean);

const over = [];
for (const file of files) {
  let text;
  try {
    text = readFileSync(join(ROOT, file), 'utf8');
  } catch {
    continue; // deleted in the working tree
  }
  const lines = text.length === 0 ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
  if (lines >= LIMIT) over.push(`${file}: ${lines} lines`);
}
if (over.length > 0) {
  console.error(`These files have ${LIMIT} lines or more; split them by responsibility:\n${over.map((o) => `  ${o}`).join('\n')}`);
  process.exit(1);
}
console.log(`${files.length} TypeScript and Python files, all under ${LIMIT} lines.`);
