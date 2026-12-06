import { readdir, readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { GALLERY, GALLERY_DIR, GALLERY_PAGE } from '../scripts/gallery.js';
import { CaptionStyleNameSchema } from '../src/timeline/captions.js';
import { PRESET_CATALOG } from '../src/timeline/presets.js';
import { RECIPE_CATALOG } from '../src/timeline/recipes.js';

// The stills are made locally by `pnpm gallery` (CI's FFmpeg can't draw text),
// so this only checks that every catalog entry has one and the page links it.
const CATALOG = [
  ...new Set([
    ...PRESET_CATALOG.map((p) => p.name),
    ...CaptionStyleNameSchema.options,
    ...RECIPE_CATALOG.map((r) => r.name),
  ]),
].sort();

const missingFrom = (have: string[]): string[] => CATALOG.filter((name) => !have.includes(name));
const notIn = (have: string[]): string[] => have.filter((name) => !CATALOG.includes(name));

describe('example gallery', () => {
  it('has an entry for every preset, caption style and recipe', () => {
    const entries = GALLERY.map((e) => e.name);
    const missing = missingFrom(entries);
    expect(
      missing,
      `Add a gallery entry for ${missing.join(', ')} to scripts/gallery.ts, then run pnpm gallery ${missing.join(' ')}.`,
    ).toEqual([]);
    expect(notIn(entries), 'A gallery entry names nothing in the catalogs.').toEqual([]);
  });

  it('has a still for every entry and none left over', async () => {
    const stills = (await readdir(GALLERY_DIR))
      .filter((file) => file.endsWith('.jpg'))
      .map((file) => file.slice(0, -'.jpg'.length));
    const missing = missingFrom(stills);
    expect(missing, `Run pnpm gallery ${missing.join(' ')} to make the missing stills.`).toEqual(
      [],
    );
    const stale = notIn(stills);
    expect(stale, `Delete docs/gallery/${stale.join('.jpg, ')}.jpg: no entry shows it.`).toEqual(
      [],
    );
  });

  it('links each still once from docs/gallery.md', async () => {
    const page = await readFile(GALLERY_PAGE, 'utf8');
    const linked = [...page.matchAll(/\]\(gallery\/([\w-]+)\.jpg\)/g)].map((m) => m[1] ?? '');
    expect(linked.sort(), 'Run pnpm gallery to write docs/gallery.md again.').toEqual(CATALOG);
  });
});
