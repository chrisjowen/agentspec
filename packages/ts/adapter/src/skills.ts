import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { SkillSpec } from './types.ts';

/**
 * Write resolved skills to `<root>/<skill name>/...` for harnesses that load skills
 * from directories. Returns each skill's directory by name.
 */
export async function materializeSkills(skills: readonly SkillSpec[], root: string): Promise<Map<string, string>> {
  const dirs = new Map<string, string>();
  for (const skill of skills) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(skill.name)) throw new Error(`skill name "${skill.name}" cannot be used as a directory name`);
    if (dirs.has(skill.name)) throw new Error(`two skills are named "${skill.name}"`);
    const dir = join(root, skill.name);
    for (const [path, data] of skill.files) {
      const target = join(dir, path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, data);
    }
    dirs.set(skill.name, dir);
  }
  return dirs;
}
