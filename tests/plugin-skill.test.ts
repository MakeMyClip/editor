import { readdirSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { assert, describe, expect, it } from 'vitest';
import marketplace from '../.claude-plugin/marketplace.json';
import pkg from '../package.json';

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

  it('declares a versioned Antigravity plugin with the same name', () => {
    const manifest = new URL('../.antigravity-plugin/plugin.json', import.meta.url);
    expect(JSON.parse(readFileSync(manifest, 'utf8'))).toMatchObject({
      name: plugin.name,
      version: expect.stringMatching(/^\d+\.\d+\.\d+$/),
    });
  });
});
