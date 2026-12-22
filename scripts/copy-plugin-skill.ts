/** Refresh the skill in plugins/makemyclip-editor from skills/editor. */
import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(import.meta.dirname, '..');

export function copyPluginSkill(destination: string): void {
  rmSync(destination, { recursive: true, force: true });
  cpSync(join(root, 'skills/editor'), destination, {
    recursive: true,
    filter: (path) => basename(path) !== '.DS_Store',
  });

  // `npx skills` looks a moved skill up by name when it updates or restores an
  // older install, and gives up when two skills in the repo share the name.
  const entry = join(destination, 'SKILL.md');
  const source = readFileSync(entry, 'utf8');
  const renamed = source.replace(/^name: editor(\r?)$/m, `name: ${basename(destination)}$1`);
  if (renamed === source) throw new Error('skills/editor/SKILL.md is no longer named "editor".');
  writeFileSync(entry, renamed);
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  copyPluginSkill(join(root, 'plugins/makemyclip-editor/skills/video-editor'));
}
