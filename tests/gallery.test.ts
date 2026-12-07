import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  buildGallery,
  GALLERY,
  GALLERY_DIR,
  GALLERY_PAGE,
  type GalleryEntry,
  galleryLabelFont,
  galleryScene,
  planGallery,
  shellArg,
} from '../scripts/gallery.js';
import * as fonts from '../src/ffmpeg/font.js';
import * as ffmpeg from '../src/ffmpeg/run.js';
import * as captions from '../src/timeline/captions.js';
import { CaptionStyleNameSchema } from '../src/timeline/captions.js';
import { pictureClips } from '../src/timeline/compile.js';
import { type Clip, clipEndSec, zoomAt } from '../src/timeline/composition.js';
import { PRESET_CATALOG } from '../src/timeline/presets.js';
import { RECIPE_CATALOG } from '../src/timeline/recipes.js';
import { NoTranscriptError } from '../src/timeline/transcript.js';

// CI can exercise the shot plans without rendering the committed stills.
const CATALOG = [
  ...new Set([
    ...PRESET_CATALOG.map((p) => p.name),
    ...CaptionStyleNameSchema.options,
    ...RECIPE_CATALOG.map((r) => r.name),
  ]),
].sort();

// Entries whose look changes as the edit plays: zooms, caption styles and recipes.
const ANIMATED = [
  'punch-in',
  'push-in',
  'pull-back',
  ...CaptionStyleNameSchema.options,
  ...RECIPE_CATALOG.map((r) => r.name),
].sort();

function entry(name: string): GalleryEntry {
  const example = GALLERY.find((item) => item.name === name);
  if (!example) throw new Error(`No gallery entry for ${name}.`);
  return example;
}

const scene = (): ReturnType<typeof galleryScene> => galleryScene(GALLERY_DIR, async () => null);
const active = (clips: readonly Clip[], atSec: number): Clip | undefined =>
  clips.find((clip) => atSec >= clip.startSec && atSec < clipEndSec(clip));

describe('example gallery', () => {
  it('has exactly one entry for every preset, caption style and recipe', () => {
    expect(GALLERY.map((e) => e.name).sort()).toEqual(CATALOG);
  });

  it('has a JPEG file for each entry and none left over', async () => {
    const stills = (await readdir(GALLERY_DIR, { withFileTypes: true })).filter((file) =>
      file.name.endsWith('.jpg'),
    );
    expect(stills.map((file) => file.name).sort()).toEqual(CATALOG.map((name) => `${name}.jpg`));
    await Promise.all(
      stills.map(async (file) => {
        expect(file.isFile(), file.name).toBe(true);
        const jpg = await readFile(join(GALLERY_DIR, file.name));
        expect([...jpg.subarray(0, 3)], file.name).toEqual([0xff, 0xd8, 0xff]);
        expect([...jpg.subarray(-2)], file.name).toEqual([0xff, 0xd9]);
      }),
    );
  });

  it('links every still from docs/gallery.md', async () => {
    const page = (await readFile(GALLERY_PAGE, 'utf8')).replaceAll('\r\n', '\n');
    const linked = [...page.matchAll(/^!\[[\w-]+\]\(gallery\/([\w-]+)\.jpg\)$/gm)].map((m) => m[1]);
    expect(linked.sort(), 'Run pnpm gallery to write docs/gallery.md again.').toEqual(CATALOG);
  });

  it('has an animated WebP for each animated entry and none left over', async () => {
    const clips = (await readdir(GALLERY_DIR)).filter((file) => file.endsWith('.webp'));
    expect(clips.sort()).toEqual(ANIMATED.map((name) => `${name}.webp`));
    await Promise.all(
      clips.map(async (file) => {
        const webp = await readFile(join(GALLERY_DIR, file));
        expect(webp.subarray(0, 4).toString('latin1'), file).toBe('RIFF');
        expect(webp.subarray(8, 12).toString('latin1'), file).toBe('WEBP');
        expect(webp.includes('ANIM'), `${file} is not animated`).toBe(true);
      }),
    );
  });

  it('links every clip from docs/gallery.md, under its still', async () => {
    const page = (await readFile(GALLERY_PAGE, 'utf8')).replaceAll('\r\n', '\n');
    const linked = [
      ...page.matchAll(
        /^!\[([\w-]+)\]\(gallery\/\1\.jpg\)\n\n!\[\1 playing\]\(gallery\/\1\.webp\)$/gm,
      ),
    ].map((m) => m[1]);
    expect(linked.sort(), 'Run pnpm gallery to write docs/gallery.md again.').toEqual(ANIMATED);
  });

  it('plans a stretch to play for exactly the animated entries, inside the edit', async () => {
    expect(
      GALLERY.filter((e) => e.isAnimated)
        .map((e) => e.name)
        .sort(),
    ).toEqual(ANIMATED);
    for (const example of GALLERY) {
      const { moving } = await example.shoot(scene());
      if (!example.isAnimated) {
        expect(moving, example.name).toBeUndefined();
        continue;
      }
      expect(moving?.fromSec, example.name).toBeGreaterThanOrEqual(0);
      if (moving?.toSec !== undefined) {
        expect(moving.toSec - moving.fromSec, example.name).toBeGreaterThan(1);
        const end = Math.max(...moving.doc.tracks.flatMap((t) => t.clips.map(clipEndSec)));
        expect(moving.toSec, example.name).toBeLessThanOrEqual(end);
      }
    }
  });

  it.each([
    { names: ['name-tag', 'end-card'], encoders: '', needsWebp: false },
    { names: ['name-tag', 'punch-in'], encoders: ' V..... libwebp  WebP\n', needsWebp: true },
    { names: [], encoders: ' V....D libwebp_anim  WebP animation\n', needsWebp: true },
  ])(
    'checks animated WebP support for the selected entries ($names)',
    async ({ names, encoders, needsWebp }) => {
      const filters = vi.spyOn(ffmpeg, 'listFilters').mockResolvedValue(new Set(['drawtext']));
      const run = vi.spyOn(ffmpeg, 'runFfmpeg').mockResolvedValue({
        stdout: encoders,
        stderr: '',
        durationMs: 0,
      });
      const font = vi.spyOn(fonts, 'familyFontFile').mockImplementation(() => {
        throw new Error('Reached font lookup before rendering');
      });
      onTestFinished(() => {
        filters.mockRestore();
        run.mockRestore();
        font.mockRestore();
      });

      await expect(buildGallery(names)).rejects.toThrow(
        needsWebp && !encoders.includes('libwebp_anim')
          ? 'no libwebp_anim encoder'
          : 'Reached font lookup before rendering',
      );
      expect(run.mock.calls).toEqual(needsWebp ? [[['-hide_banner', '-encoders']]] : []);
    },
  );

  it('quotes literal card text for the documented shell commands', () => {
    expect(shellArg('@alexrivera')).toBe('@alexrivera');
    expect(shellArg('#1 & $100')).toBe("'#1 & $100'");
    expect(shellArg("Alex's `notes`")).toBe("'Alex'\\''s `notes`'");
    expect(shellArg('')).toBe("''");
  });

  it('rejects a fallback weight for the labels even for a text-free zoom preset', () => {
    const file = vi.spyOn(fonts, 'familyFontFile').mockReturnValue('Montserrat-Regular.ttf');
    const notes = vi
      .spyOn(fonts, 'fontFamilyNotes')
      .mockReturnValue(['No Montserrat file at weight 700.']);
    onTestFinished(() => {
      file.mockRestore();
      notes.mockRestore();
    });
    expect(galleryLabelFont).toThrow('No Montserrat file at weight 700.');
    expect(notes).toHaveBeenCalledWith({ family: 'Montserrat', weight: 700 }, []);
  });

  it("shows the standalone name tag during the host's first line, with captions underneath", async () => {
    const example = entry('name-tag');
    const { rows } = await example.shoot(scene());
    const [tag, withCaptions] = rows[0]?.frames ?? [];
    expect(tag?.atSec).toBeGreaterThan(0.3 + 1 / 30);
    expect(tag?.atSec).toBeLessThan(2.6 - 1 / 30);
    expect(tag?.atSec).toBe(withCaptions?.atSec);
    expect(tag?.doc.tracks.map((track) => track.id)).toEqual(['v0', 'cards']);
    expect(withCaptions?.doc.tracks.map((track) => track.id)).toEqual(['v0', 'captions', 'cards']);
    expect(example.commands[0]).toBe('clip timeline captions --style bold-yellow');
  });

  it('plans each hook by itself, then with captions and a name tag, measured or estimated', async () => {
    // Without Montserrat (as on CI) planning notes the fallback font; only
    // layout warnings matter here.
    const notes = vi.spyOn(fonts, 'fontFamilyNotes').mockReturnValue([]);
    onTestFinished(() => notes.mockRestore());
    for (const isEstimated of [false, true]) {
      const widths = isEstimated
        ? vi.spyOn(captions, 'captionFonts').mockReturnValue(() => undefined)
        : undefined;
      try {
        // planGallery throws if a hook, its captions or the tag warns.
        const plans = await planGallery([entry('hook-title'), entry('hook-card')], scene());
        for (const plan of plans) {
          const [hook, together] = plan.rows[0]?.frames ?? [];
          expect(hook?.doc.tracks.map((track) => track.id)).toEqual(['v0', 'hooks']);
          expect(together?.doc.tracks.map((track) => track.id)).toEqual([
            'v0',
            'captions',
            'hooks',
            'cards',
          ]);
          expect(hook?.atSec).toBe(together?.atSec);
        }
      } finally {
        widths?.mockRestore();
      }
    }
  });

  it('shows the last shot before the end card and a frame inside the card', async () => {
    const { rows } = await entry('end-card').shoot(scene());
    const [lastShot, endCard] = rows[0]?.frames ?? [];
    expect(lastShot?.label).toBe('last shot');
    expect(lastShot?.atSec).toBeLessThan(12);
    expect(endCard?.atSec).toBeGreaterThan(12);
    expect(endCard?.atSec).toBeLessThan(15);
  });

  it('shows the same one-word caption during its pop and after it settles', async () => {
    const { rows } = await entry('one-word').shoot(scene());
    const [popping, settled] = rows[0]?.frames ?? [];
    if (!popping || !settled) throw new Error('The pop needs two frames.');
    const captions = popping.doc.tracks.find((track) => track.id === 'captions')?.clips ?? [];
    const cue = active(captions, popping.atSec);
    expect(cue).toMatchObject({ kind: 'text', text: 'editing', style: { pop: true } });
    if (cue?.kind !== 'text') throw new Error('The pop needs a caption cue.');
    const firstFrame = Math.ceil(popping.atSec * popping.doc.fps) / popping.doc.fps;
    expect(firstFrame).toBeLessThan(cue.startSec + 0.1);
    expect(settled.atSec).toBeGreaterThanOrEqual(cue.startSec + 0.1);
    expect(active(captions, settled.atSec)?.id).toBe(cue.id);
  });

  it.each([
    ['push-in', 'zooming in', 'in'],
    ['pull-back', 'zooming out', 'out'],
    ['talking-head', 'push-in continues', 'in'],
    ['explainer', 'pull-back continues', 'out'],
  ])('shows a moving zoom in %s', async (name, label, direction) => {
    const { rows } = await entry(name).shoot(scene());
    const frames = rows.flatMap((row) => row.frames);
    const index = frames.findIndex((frame) => frame.label === label);
    const earlier = frames[index - 1];
    const later = frames[index];
    if (!earlier || !later) throw new Error(`No pair of frames showing ${label}.`);
    const clip = active(later.doc.tracks[0]?.clips ?? [], later.atSec);
    if (clip?.kind !== 'media' || !clip.transform?.motion) {
      throw new Error('The frame needs a moving zoom.');
    }
    const { scale, motion } = clip.transform;
    const sourceTime = (atSec: number): number => atSec - clip.startSec + clip.sourceInSec;
    const start = sourceTime(earlier.atSec);
    const end = sourceTime(later.atSec);
    expect(start).toBeGreaterThan(motion.fromSec);
    expect(end).toBeLessThan(motion.toSec);
    expect(earlier.atSec - clip.startSec).toBeGreaterThan(1 / later.doc.fps);
    expect(clipEndSec(clip) - later.atSec).toBeGreaterThan(1 / later.doc.fps);
    const delta = zoomAt(scale, motion, end) - zoomAt(scale, motion, start);
    expect(direction === 'in' ? delta : -delta).toBeGreaterThan(0.05);
  });

  it('labels each split frame with the visible speaker and the tone playing away from its edges', async () => {
    const { rows, warnings } = await entry('split-edit').shoot(scene());
    expect(warnings).toEqual([]);
    expect(rows.map((row) => row.frames.map((frame) => frame.label))).toEqual([
      ['picture A, sound A', 'picture B, sound A', 'picture B, sound B'],
      ['picture A, sound A', 'picture A, sound B', 'picture B, sound B'],
    ]);
    for (const [rowIndex, row] of rows.entries()) {
      for (const [frameIndex, frame] of row.frames.entries()) {
        const clips = frame.doc.tracks[0]?.clips ?? [];
        const sound = active(clips, frame.atSec);
        const picture = active(pictureClips(clips), frame.atSec);
        const [, pictureLabel, soundLabel] = /picture (A|B), sound (A|B)/.exec(frame.label) ?? [];
        expect(picture?.id).toBe(pictureLabel === 'A' ? 'host' : 'guest');
        expect(sound?.id).toBe(soundLabel === 'A' ? 'host' : 'guest');
        if (sound?.kind !== 'media') throw new Error('The split-edit frame needs sound.');
        const source = frame.atSec - sound.startSec + sound.sourceInSec;
        const [from, to] =
          sound.id === 'host'
            ? [3.1, 6.2]
            : rowIndex === 1 && frameIndex === 2
              ? [4.3, 6.6]
              : [2.4, 3.8];
        expect(source).toBeGreaterThan(from + 0.05);
        expect(source).toBeLessThan(to - 0.05);
      }
    }
  });

  it('stops on a split-edit fallback note even when an earlier entry can be planned', async () => {
    const noTranscript = {
      ...scene(),
      transcript: async () => {
        throw new NoTranscriptError('Test fixture has no transcript');
      },
    };
    await expect(
      planGallery([entry('punch-in'), entry('split-edit')], noTranscript),
    ).rejects.toThrow(/split-edit warned[\s\S]*has no transcript/);
  });
});
