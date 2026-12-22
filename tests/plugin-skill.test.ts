import { globSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, relative, resolve } from 'node:path';
import { assert, describe, expect, it, onTestFinished } from 'vitest';
import marketplace from '../.claude-plugin/marketplace.json';
import pluginManifest from '../.claude-plugin/plugin.json';
import pkg from '../package.json';
import directoryManifest from '../plugins/makemyclip-editor/.claude-plugin/plugin.json';
import { copyPluginSkill } from '../scripts/copy-plugin-skill.js';

function readTree(root: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory() && entry.name !== '.DS_Store')
      .map((entry) => {
        const path = join(entry.parentPath, entry.name);
        const content = entry.isSymbolicLink() ? 'symbolic link' : readFileSync(path, 'latin1');
        return [relative(root, path), content];
      }),
  );
}

describe('MakeMyClip editor skill', () => {
  const plugin = marketplace.plugins.find(({ name }) => name === 'makemyclip-editor');
  assert.isDefined(plugin);
  const directory = posix.join(plugin.source, 'skills/editor');
  const root = new URL(`../${directory}/`, import.meta.url);
  const content = readFileSync(new URL('SKILL.md', root), 'utf8');

  it('puts the editor skill in the skills directory of the marketplace plugin', () => {
    const frontmatter = content.split(/^---\r?$/m)[1];
    expect(frontmatter).toMatch(/^name: editor$/m);
  });

  it('keeps the entire skill body within the Antigravity loader limit', () => {
    const body = content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim();
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(24_000);
  });

  it('links every bundled reference from the entry point', () => {
    const links = Array.from(content.matchAll(/\]\(references\/([^)]+)\)/g), (match) => match[1]);
    expect(links.length).toBeGreaterThan(0);
    expect([...new Set(links)].sort()).toEqual(readdirSync(new URL('references/', root)).sort());
  });

  it('ships the whole skill directory in the npm package', () => {
    expect(pkg.files).toContain(directory);
  });

  it('keeps the plugin directory copy of the skill in step', () => {
    const expected = mkdtempSync(join(tmpdir(), 'plugin-skill-'));
    onTestFinished(() => rmSync(expected, { recursive: true }));
    copyPluginSkill(join(expected, 'video-editor'));
    const copy = resolve(import.meta.dirname, '../plugins/makemyclip-editor/skills');
    expect(readTree(copy), 'Edit skills/editor, then run pnpm plugin:copy').toEqual(
      readTree(expected),
    );
  });

  it('gives every skill in the repo its own name', () => {
    const files = globSync('{skills,plugins/*/skills}/*/SKILL.md');
    const names = files.map((path) => /^name: (.+)$/m.exec(readFileSync(path, 'utf8'))?.[1]);
    expect(names.sort()).toEqual(['editor', 'video-editor']);
  });

  it('describes the plugin directory copy like the marketplace plugin', () => {
    expect(directoryManifest).toMatchObject(pluginManifest);
  });

  it('declares a versioned Antigravity plugin with the same name', () => {
    const manifest = new URL('../.antigravity-plugin/plugin.json', import.meta.url);
    expect(JSON.parse(readFileSync(manifest, 'utf8'))).toMatchObject({
      name: plugin.name,
      version: expect.stringMatching(/^\d+\.\d+\.\d+$/),
    });
  });
});
