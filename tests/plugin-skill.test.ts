import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { assert, describe, expect, it } from 'vitest';
import marketplace from '../.claude-plugin/marketplace.json';
import pkg from '../package.json';

describe('MakeMyClip editor skill', () => {
  const plugin = marketplace.plugins.find(({ name }) => name === 'makemyclip-editor');
  assert.isDefined(plugin);
  const skill = posix.join(plugin.source, 'skills/editor/SKILL.md');

  it('puts the editor skill in the skills directory of the marketplace plugin', () => {
    const content = readFileSync(new URL(`../${skill}`, import.meta.url), 'utf8');
    const frontmatter = content.split(/^---\r?$/m)[1];
    expect(frontmatter).toMatch(/^name: editor$/m);
  });

  it('ships the same skill in the npm package', () => {
    expect(pkg.files).toContain(skill);
  });
});
