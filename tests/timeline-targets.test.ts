import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runTimeline } from '../src/cli-timeline.js';
import { checkExportable } from '../src/timeline/compile.js';
import { type Composition, emptyComposition } from '../src/timeline/composition.js';
import {
  readComposition,
  redoDocOp,
  resetComposition,
  undoLastDocOp,
} from '../src/timeline/document-store.js';
import {
  applyOps,
  type CompositionOp,
  colorClip,
  mediaClip,
  textClip,
  videoTrack,
} from '../src/timeline/ops.js';
import { ReframeError } from '../src/timeline/reframe.js';
import type { MediaId, MediaRef } from '../src/timeline/schema.js';
import {
  planTarget,
  recordedFrameRate,
  TARGET_CATALOG,
  TargetNameSchema,
  targetEntry,
  targetFit,
} from '../src/timeline/targets.js';
import { lowerVerb, type VerbContext } from '../src/timeline/verbs.js';

const A = 'm_aaaaaaaaaaaa' as MediaId;
const B = 'm_bbbbbbbbbbbb' as MediaId;
const C = 'm_cccccccccccc' as MediaId;

/** A doc with one media clip per source, back to back on v0, `sec` long each. */
function doc(
  canvas: Partial<Composition> = {},
  sources: MediaId[] = [A],
  sec = 10,
  extra: CompositionOp[] = [],
): Composition {
  return applyOps(emptyComposition(canvas), [
    { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
    ...sources.map(
      (mediaId, i): CompositionOp => ({
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: `c${i}`, mediaId, sourceOutSec: sec, startSec: i * sec }),
      }),
    ),
    ...extra,
  ]);
}

const rates =
  (byMedia: Partial<Record<MediaId, number>>) =>
  (mediaId: MediaId): number | undefined =>
    byMedia[mediaId];
const noRates = rates({});

describe('planTarget', () => {
  it('sets a vertical target: 1080x1920 cropped to fill, -14 LUFS, frame rate kept for TikTok', () => {
    const plan = planTarget(doc(), { target: 'tiktok' }, rates({ [A]: 60 }));
    expect(plan.ops).toEqual([
      { op: 'setCanvas', width: 1080, height: 1920, fit: 'cover' },
      { op: 'setLoudness', targetLufs: -14 },
    ]);
    expect(plan.canvas).toEqual({ width: 1080, height: 1920, fps: 30, fit: 'cover' });
    expect(plan.loudness).toEqual({ targetLufs: -14 });
    expect(plan.warnings).toEqual([]);
  });

  it('sets YouTube to 1920x1080 with blurred fill, at the recorded frame rate', () => {
    const portrait = doc({ width: 1080, height: 1920, fit: 'cover' });
    const plan = planTarget(portrait, { target: 'youtube' }, rates({ [A]: 59.94 }));
    expect(plan.ops).toEqual([
      { op: 'setCanvas', width: 1920, height: 1080, fit: 'blur', fps: 59.94 },
      { op: 'setLoudness', targetLufs: -14 },
    ]);
    expect(plan.canvas.fps).toBe(59.94);
  });

  it('adds the frame rate on its own when the canvas already matches', () => {
    const plan = planTarget(
      doc({ width: 1080, height: 1920, fit: 'cover' }),
      { target: 'shorts' },
      rates({ [A]: 25 }),
    );
    expect(plan.ops).toEqual([
      { op: 'setCanvas', fps: 25 },
      { op: 'setLoudness', targetLufs: -14 },
    ]);
  });

  it("snaps a phone's variable recorded rate to whole frames and keeps NTSC rates", () => {
    const shorts = (fps: number): number =>
      planTarget(doc(), { target: 'shorts' }, rates({ [A]: fps })).canvas.fps;
    expect(shorts(29.98)).toBe(30);
    expect(shorts(29.97)).toBe(29.97);
    expect(shorts(23.98)).toBe(23.976);
    expect(shorts(60)).toBe(60);
  });

  it('keeps a constant fractional rate that is not a standard one', () => {
    const shorts = (fps: number): number =>
      planTarget(doc(), { target: 'shorts' }, rates({ [A]: fps })).canvas.fps;
    expect(shorts(12.5)).toBe(12.5);
    expect(shorts(14.99)).toBe(15);
  });

  it('keeps a positive recorded rate that would round to zero', () => {
    const plan = planTarget(doc({}, [A], 3600), { target: 'youtube' }, rates({ [A]: 0.0004 }));
    expect(plan.canvas.fps).toBe(0.0004);
  });

  it('tells 12.5 and 13 fps sources apart', () => {
    const plan = planTarget(doc({}, [A, B]), { target: 'shorts' }, rates({ [A]: 12.5, [B]: 13 }));
    expect(plan.canvas.fps).toBe(30);
    expect(plan.warnings).toEqual([expect.stringContaining('recorded at 12.5, 13 fps')]);
  });

  it('keeps the canvas rate and warns when sources were recorded at different rates', () => {
    const plan = planTarget(doc({}, [A, B]), { target: 'youtube' }, rates({ [A]: 30, [B]: 60 }));
    expect(plan.canvas.fps).toBe(30);
    expect(plan.ops.some((op) => op.op === 'setCanvas' && op.fps !== undefined)).toBe(false);
    expect(plan.warnings).toEqual([
      'The sources were recorded at 30, 60 fps; YouTube asks for the recorded frame rate, so the canvas stays at 30 fps.',
    ]);
  });

  it('keeps the canvas rate when no source reports one', () => {
    const plan = planTarget(doc({ fps: 24 }), { target: 'youtube' }, noRates);
    expect(plan.canvas.fps).toBe(24);
    expect(plan.warnings).toEqual([expect.stringMatching(/recorded frame rate is unknown/)]);
  });

  it('keeps the canvas rate when only some sources report a recorded rate', () => {
    const plan = planTarget(doc({}, [A, B]), { target: 'shorts' }, rates({ [A]: 60 }));
    expect(plan.canvas.fps).toBe(30);
    expect(plan.warnings).toEqual([expect.stringMatching(/recorded frame rate is unknown/)]);
  });

  it('reports an unknown source rate alongside conflicting known rates', () => {
    const plan = planTarget(doc({}, [A, B, C]), { target: 'youtube' }, rates({ [A]: 24, [B]: 60 }));
    expect(plan.canvas.fps).toBe(30);
    expect(plan.warnings).toEqual([
      expect.stringMatching(/recorded at 24, 60 fps.*recorded frame rate is unknown/),
    ]);
  });

  it('counts a video the probe found no rate for as unknown', () => {
    const plan = planTarget(doc({}, [A, B]), { target: 'shorts' }, rates({ [A]: 60, [B]: 0 }));
    expect(plan.canvas.fps).toBe(30);
    expect(plan.warnings).toEqual([expect.stringMatching(/recorded frame rate is unknown/)]);
  });

  it('omits the recorded-rate warning when there is no media', () => {
    expect(planTarget(emptyComposition(), { target: 'youtube' }, noRates).warnings).toEqual([]);
  });

  it('raises Reels to 30 fps but keeps 29.97 and faster rates', () => {
    const reels = (fps: number): number =>
      planTarget(doc({ fps }), { target: 'reels' }, noRates).canvas.fps;
    expect(reels(24)).toBe(30);
    expect(reels(25)).toBe(30);
    expect(reels(29.97)).toBe(29.97);
    expect(reels(60)).toBe(60);
  });

  it('plans nothing when the timeline already matches', () => {
    const ready = doc({ width: 1080, height: 1920, fit: 'cover' }, [A], 10, [
      { op: 'setLoudness', targetLufs: -14 },
    ]);
    const plan = planTarget(ready, { target: 'tiktok' }, rates({ [A]: 60 }));
    expect(plan.ops).toEqual([]);
    expect(plan.warnings).toEqual([]);
  });

  it('positions every media clip with x', () => {
    const plan = planTarget(doc({}, [A, B]), { target: 'reels', x: 0.3 }, noRates);
    expect(plan.clipIds).toEqual(['c0', 'c1']);
    expect(plan.ops).toContainEqual({
      op: 'setTransform',
      clipId: 'c0',
      transform: { x: 0.3 },
    });
  });

  it('refuses x outside 0..1', () => {
    expect(() => planTarget(doc(), { target: 'tiktok', x: 2 }, noRates)).toThrow(ReframeError);
  });

  it('refuses YouTube where a clip with a zoom move would stop filling the frame', () => {
    const moving = doc({ fit: 'cover' }, [A], 10, [
      {
        op: 'setTransform',
        clipId: 'c0',
        transform: { scale: 1, motion: { scale: 1.2, fromSec: 0, toSec: 2 } },
      },
    ]);
    expect(() => planTarget(moving, { target: 'youtube' }, noRates)).toThrow(ReframeError);
  });

  it('warns that text retains its styling and may be misplaced on a resized canvas', () => {
    const captioned = doc({}, [A], 10, [
      { op: 'addTrack', track: videoTrack({ id: 'captions' }) },
      {
        op: 'addClip',
        trackId: 'captions',
        clip: textClip({ id: 't1', text: 'Hi', durationSec: 1, startSec: 0 }),
      },
      {
        op: 'addClip',
        trackId: 'captions',
        clip: textClip({ id: 't2', text: 'there', durationSec: 1, startSec: 1 }),
      },
    ]);
    expect(planTarget(captioned, { target: 'tiktok' }, noRates).warnings).toEqual([
      '2 text clips keep their font sizes and positioning settings when the canvas changes from 1920x1080 to 1080x1920. Regenerate captions and check the placement of titles and cards.',
    ]);
    // Same canvas: nothing moved under the text.
    expect(planTarget(captioned, { target: 'youtube' }, rates({ [A]: 30 })).warnings).toEqual([]);
  });

  it.each([
    [200, 2, []],
    [100, 0.5, [expect.stringContaining('3:20')]],
  ] as const)('checks played length for a %ds clip at %sx speed', (sec, factor, warnings) => {
    const sped = doc({}, [A], sec, [
      { op: 'addEffect', clipId: 'c0', effect: { type: 'speed', factor } },
    ]);
    expect(planTarget(sped, { target: 'shorts' }, rates({ [A]: 30 })).warnings).toEqual(warnings);
  });

  it('subtracts an active transition and ignores a dangling one in the length check', () => {
    const blended = doc({}, [A, B], 90.5, [
      {
        op: 'addTransition',
        trackId: 'v0',
        transition: { afterClipId: 'c0', kind: 'fade', durationSec: 2 },
      },
      {
        op: 'addTransition',
        trackId: 'v0',
        transition: { afterClipId: 'c1', kind: 'fade', durationSec: 2 },
      },
    ]);
    const recorded = rates({ [A]: 30, [B]: 30 });
    expect(planTarget(blended, { target: 'shorts' }, recorded).warnings).toEqual([]);
    const dangling = applyOps(blended, [
      { op: 'removeTransition', trackId: 'v0', afterClipId: 'c0' },
    ]);
    expect(planTarget(dangling, { target: 'shorts' }, recorded).warnings).toEqual([
      expect.stringContaining('3:01'),
    ]);
  });

  it('does not count a caption that ends past the last frame as extra video', () => {
    const overlay = doc({ width: 1080, height: 1920, fit: 'cover' }, [A], 180, [
      { op: 'addTrack', track: videoTrack({ id: 'captions' }) },
      {
        op: 'addClip',
        trackId: 'captions',
        clip: textClip({ id: 'tail', text: 'Bye', durationSec: 1, startSec: 179.5 }),
      },
    ]);
    expect(planTarget(overlay, { target: 'shorts' }, rates({ [A]: 30 })).warnings).toEqual([]);
  });

  it('says the timeline is just over the limit when rounding hides the excess', () => {
    const plan = planTarget(doc({}, [A], 180.25), { target: 'shorts' }, rates({ [A]: 30 }));
    expect(plan.warnings).toEqual([expect.stringContaining('runs just over 3:00')]);
  });

  it('warns when frame rounding puts an NTSC export past the limit', () => {
    const plan = planTarget(
      doc({ fps: 29.97 }, [A, B], 90),
      { target: 'shorts' },
      rates({ [A]: 29.97, [B]: 29.97 }),
    );
    expect(plan.canvas.fps).toBe(29.97);
    expect(plan.warnings).toEqual([expect.stringContaining('runs just over 3:00')]);
  });

  it('warns when the sound runs past the limit though the picture rounds down to it', () => {
    const plan = planTarget(doc({}, [A], 180.015), { target: 'shorts' }, rates({ [A]: 30 }));
    expect(plan.warnings).toEqual([expect.stringContaining('runs just over 3:00')]);
  });

  it('does not warn when fractional source trims sum to exactly three minutes', () => {
    const atLimit = doc({}, [A], 0.4, [
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({
          id: 'c1',
          mediaId: A,
          sourceInSec: 0.7,
          sourceOutSec: 180.3,
          startSec: 0.4,
        }),
      },
    ]);
    expect(planTarget(atLimit, { target: 'shorts' }, rates({ [A]: 30 })).warnings).toEqual([]);
  });

  it('keeps the frame rate when the target rate would make a split edit too short to export', () => {
    const split = doc({ fps: 60 }, [A], 10, [
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'c1', mediaId: A, sourceOutSec: 0.52, startSec: 10 }),
      },
      { op: 'setSplitEdit', clipId: 'c1', pictureOffsetSec: 0.5 },
    ]);
    const media = new Map([[A, { path: '/a.mp4', hasAudio: false, durationSec: 11 }]]);
    expect(checkExportable(split, media, '/').exportable).toBe(true);

    const plan = planTarget(split, { target: 'youtube' }, rates({ [A]: 24 }));
    expect(plan.canvas.fps).toBe(60);
    expect(plan.ops.some((op) => op.op === 'setCanvas' && op.fps !== undefined)).toBe(false);
    expect(checkExportable(applyOps(split, plan.ops), media, '/').exportable).toBe(true);
    expect(plan.warnings).toEqual([
      'At 24 fps, clip "c1" would last less than one frame, so the canvas stays at 60 fps. Shorten the split edits next to it and set the target again.',
    ]);
  });

  it.each([
    ['a 20 ms card', 0.02, []],
    ['a 12 ms card that export rounds up to a frame at 60 fps', 0.012, []],
    [
      'a 60 ms clip played at 3x',
      0.06,
      [{ op: 'addEffect', clipId: 'flash', effect: { type: 'speed', factor: 3 } }],
    ],
  ] as const)('keeps the frame rate when %s would last under a frame', (_, sec, effects) => {
    const flash =
      effects.length > 0
        ? mediaClip({ id: 'flash', mediaId: A, sourceOutSec: sec, startSec: 10 })
        : colorClip({ id: 'flash', durationSec: sec, startSec: 10 });
    const card = doc({ fps: 60 }, [A], 10, [
      { op: 'addClip', trackId: 'v0', clip: flash },
      ...effects,
    ]);
    const plan = planTarget(card, { target: 'shorts' }, rates({ [A]: 24 }));
    expect(plan.canvas.fps).toBe(60);
    expect(plan.ops.some((op) => op.op === 'setCanvas' && op.fps !== undefined)).toBe(false);
    expect(plan.warnings).toEqual([
      'At 24 fps, clip "flash" would last less than one frame, so the canvas stays at 60 fps. Lengthen or remove it and set the target again.',
    ]);
  });

  it('keeps the frame rate when a caption would fall between frames', () => {
    const captioned = doc({ width: 1080, height: 1920, fit: 'cover', fps: 60 }, [A], 10, [
      { op: 'addTrack', track: videoTrack({ id: 'captions' }) },
      {
        op: 'addClip',
        trackId: 'captions',
        clip: textClip({ id: 'cue', text: 'Go', durationSec: 0.017, startSec: 1.983 }),
      },
    ]);
    const plan = planTarget(captioned, { target: 'shorts' }, rates({ [A]: 24 }));
    expect(plan.canvas.fps).toBe(60);
    expect(plan.warnings).toEqual([
      expect.stringContaining('clip "cue" would last less than one frame'),
    ]);
  });

  it('checks split-edit pictures even when the document has multiple picture tracks', () => {
    const split = doc({ fps: 60 }, [A], 10, [
      { op: 'addTrack', track: videoTrack({ id: 'v1' }) },
      {
        op: 'addClip',
        trackId: 'v1',
        clip: mediaClip({ id: 'v1-first', mediaId: A, sourceOutSec: 10, startSec: 0 }),
      },
      {
        op: 'addClip',
        trackId: 'v1',
        clip: mediaClip({ id: 'v1-tail', mediaId: A, sourceOutSec: 0.52, startSec: 10 }),
      },
      { op: 'setSplitEdit', clipId: 'v1-tail', pictureOffsetSec: 0.5 },
    ]);
    const plan = planTarget(split, { target: 'youtube' }, rates({ [A]: 24 }));
    expect(plan.canvas.fps).toBe(60);
    expect(plan.warnings).toEqual([
      expect.stringContaining('clip "v1-tail" would last less than one frame'),
    ]);
  });

  it('keeps the frame rate when a caption over a sped-up clip would fall between frames', () => {
    const fast = doc({ width: 1080, height: 1920, fit: 'cover', fps: 60 }, [A], 10, [
      { op: 'addEffect', clipId: 'c0', effect: { type: 'speed', factor: 2 } },
      { op: 'addTrack', track: videoTrack({ id: 'captions' }) },
      {
        op: 'addClip',
        trackId: 'captions',
        clip: textClip({ id: 'cue', text: 'Go', durationSec: 0.05, startSec: 0.1 }),
      },
    ]);
    const plan = planTarget(fast, { target: 'shorts' }, rates({ [A]: 24 }));
    expect(plan.canvas.fps).toBe(60);
    expect(plan.warnings).toEqual([
      expect.stringContaining('clip "cue" would last less than one frame'),
    ]);
  });

  it('names an earlier short caption ahead of a later short card', () => {
    const captioned = doc({ width: 1080, height: 1920, fit: 'cover', fps: 60 }, [A], 10, [
      { op: 'addTrack', track: videoTrack({ id: 'captions' }) },
      {
        op: 'addClip',
        trackId: 'captions',
        clip: textClip({ id: 'cue', text: 'Go', durationSec: 0.02, startSec: 1 }),
      },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: colorClip({ id: 'card', durationSec: 0.02, startSec: 10 }),
      },
    ]);
    expect(planTarget(captioned, { target: 'shorts' }, rates({ [A]: 24 })).warnings).toEqual([
      expect.stringContaining('clip "cue" would last less than one frame'),
    ]);
  });

  it('suggests lengthening a short clip when its split edit already extends the picture', () => {
    const split = doc({ fps: 60 }, [A], 0.02, [
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'next', mediaId: A, sourceOutSec: 1, startSec: 0.02 }),
      },
      { op: 'setSplitEdit', clipId: 'next', pictureOffsetSec: 0.01 },
    ]);
    expect(planTarget(split, { target: 'youtube' }, rates({ [A]: 24 })).warnings).toEqual([
      expect.stringMatching(/clip "c0".*Lengthen or remove it/),
    ]);
  });

  it('keeps the conservative guard and accurately describes a one-frame card', () => {
    const card = doc({ fps: 60 }, [A], 10, [
      {
        op: 'addClip',
        trackId: 'v0',
        clip: colorClip({ id: 'card', durationSec: 1 / 25, startSec: 10 }),
      },
    ]);
    const plan = planTarget(card, { target: 'youtube' }, rates({ [A]: 25 }));
    expect(plan.canvas.fps).toBe(60);
    expect(plan.warnings).toEqual([
      expect.stringContaining('clip "card" would last about one frame'),
    ]);
  });

  it('lowers the frame rate when every clip lasts at least a frame at it', () => {
    const plan = planTarget(
      doc({ fps: 60 }, [A, B]),
      { target: 'shorts' },
      rates({ [A]: 24, [B]: 24 }),
    );
    expect(plan.canvas.fps).toBe(24);
    expect(plan.warnings).toEqual([]);
  });

  it.each([
    [
      'tiktok',
      60 * 60,
      61 * 60,
      'The timeline runs 1:01:00; TikTok takes uploads up to 60 minutes.',
    ],
    [
      'shorts',
      180,
      181,
      'The timeline runs 3:01; YouTube counts square and vertical videos up to 3 minutes as Shorts.',
    ],
    [
      'youtube',
      15 * 60,
      16 * 60,
      'The timeline runs 16:00; YouTube takes videos over 15 minutes from verified accounts only.',
    ],
    [
      'youtube',
      12 * 3600,
      13 * 3600,
      'The timeline runs 13:00:00; YouTube takes uploads up to 12 hours.',
    ],
    [
      'reels',
      180,
      4 * 60,
      'The timeline runs 4:00; Instagram does not recommend reels over 3 minutes to new audiences.',
    ],
    ['reels', 20 * 60, 21 * 60, 'The timeline runs 21:00; a reel can be up to 20 minutes.'],
  ] as const)(
    '%s: warns past %d s only, with the most severe limit broken',
    (target, limitSec, overSec, warning) => {
      const recorded = rates({ [A]: 30 });
      const at = planTarget(doc({}, [A], limitSec), { target }, recorded).warnings;
      expect(at.length).toBeLessThanOrEqual(1);
      expect(at.some((w) => w.endsWith(warning.split('; ')[1] ?? ''))).toBe(false);
      expect(planTarget(doc({}, [A], overSec), { target }, recorded).warnings).toEqual([warning]);
    },
  );
});

describe('targetFit', () => {
  it('crops vertical targets to fill and uses blurred fill on YouTube', () => {
    expect(targetFit('tiktok')).toBe('cover');
    expect(targetFit('reels')).toBe('cover');
    expect(targetFit('shorts')).toBe('cover');
    expect(targetFit('youtube')).toBe('blur');
  });
});

describe('TARGET_CATALOG', () => {
  it('lists every target, each with dated sources', () => {
    expect(TARGET_CATALOG.map((t) => t.name)).toEqual(TargetNameSchema.options);
    for (const entry of TARGET_CATALOG) {
      expect(entry.sources.length).toBeGreaterThan(0);
      for (const source of entry.sources) {
        expect(source.url).toMatch(/^https:\/\//);
        expect(source.checked).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      }
      expect(entry.limits.length).toBeGreaterThan(0);
    }
  });

  it('shows an entry without the planner rules', () => {
    const entry = targetEntry('youtube');
    expect(entry?.canvas).toEqual({ width: 1920, height: 1080 });
    expect(entry).not.toHaveProperty('lengths');
    expect(entry).not.toHaveProperty('frameRateRule');
    expect(targetEntry('vimeo')).toBeUndefined();
  });
});

describe('clip timeline target and targets', () => {
  let workspace: string;

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), 'mmc-target-'));
    vi.stubEnv('MAKEMYCLIP_WORKSPACE', workspace);
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(workspace, { recursive: true, force: true });
  });

  it('applies targets that keep or raise the canvas rate without reading the media registry', async () => {
    await resetComposition(doc({ fps: 25 }), 'cut');
    await writeFile(join(workspace, 'session.json'), '{');
    await runTimeline(['target', 'tiktok', '--timeline', 'cut']);
    expect((await readComposition('cut')).fps).toBe(25);
    await runTimeline(['target', 'reels', '--timeline', 'cut']);
    expect((await readComposition('cut')).fps).toBe(30);
  });

  it('applies a recorded-rate target to an empty timeline without reading the media registry', async () => {
    await resetComposition(emptyComposition({ fps: 25 }));
    await writeFile(join(workspace, 'session.json'), '{');
    await runTimeline(['target', 'shorts']);
    expect(await readComposition()).toMatchObject({ width: 1080, height: 1920, fps: 25 });
  });

  it.each([
    { extra: ['--y', '0.2'], error: 'Unknown target option "--y".' },
    { extra: ['--dry-rnu'], error: 'Unknown target option "--dry-rnu".' },
    { extra: ['--x'], error: '--x needs a value.' },
    { extra: ['--x', '--dry-run'], error: '--x needs a value.' },
    { extra: ['youtube'], error: 'Usage: clip timeline target' },
    { extra: ['--x', '2', '--x', '0.3'], error: '--x must be between 0 and 1.' },
    { extra: ['--timeline', 'BAD', '--timeline', 'main'], error: 'Invalid timeline id "BAD"' },
  ])('refuses extra target arguments $extra before writing', async ({ extra, error }) => {
    const before = await resetComposition(doc({ fps: 25 }));
    await expect(runTimeline(['target', 'tiktok', ...extra])).rejects.toThrow(error);
    expect(await readComposition()).toEqual(before);
  });

  it.each([
    { args: ['youtube', 'shorts'] },
    { args: ['--dry-rnu'] },
    { args: ['youtube', '--x', '0.2'] },
  ])('refuses extra targets arguments $args', async ({ args }) => {
    await expect(runTimeline(['targets', ...args])).rejects.toThrow('Usage: clip timeline targets');
  });

  it('lists a target even when a global timeline option names another timeline', async () => {
    await runTimeline(['--timeline', 'cut', 'targets', 'youtube']);
    expect(process.stdout.write).toHaveBeenCalledWith(expect.stringContaining('"name": "youtube"'));
  });

  it('dry-runs, applies, undoes and redoes a target on a named timeline', async () => {
    const before = await resetComposition(doc({ fps: 25 }), 'cut');
    await runTimeline(['target', 'reels', '--timeline', 'cut', '--x', '0.2', '--dry-run']);
    expect(await readComposition('cut')).toEqual(before);

    await runTimeline(['target', 'reels', '--timeline', 'cut', '--x', '0.2']);
    const after = await readComposition('cut');
    expect(after).toMatchObject({
      width: 1080,
      height: 1920,
      fit: 'cover',
      fps: 30,
      loudness: { targetLufs: -14 },
    });
    expect(after.tracks[0]?.clips[0]?.transform?.x).toBe(0.2);
    const undone = await undoLastDocOp('cut');
    expect(undone.undone).toBe(true);
    expect(undone.doc).toEqual({ ...before, rev: undone.doc.rev });
    const redone = await redoDocOp('cut');
    expect(redone.redone).toBe(true);
    expect(redone.doc).toEqual({ ...after, rev: redone.doc.rev });
  });
});

describe('recordedFrameRate', () => {
  const media = (codec: string, durationSec: number, fps: number): MediaRef => ({
    path: '/m',
    durationSec,
    video: { codec, width: 640, height: 360, fps },
    audio: null,
  });

  it('gives a still image no rate, so a title card leaves the footage rate alone', () => {
    const refs = new Map([
      [A, media('h264', 10, 24)],
      [B, media('png', 0, 25)],
    ]);
    expect(recordedFrameRate(refs.get(B))).toEqual({ frameSec: 0.04 });
    const plan = planTarget(doc({}, [A, B]), { target: 'shorts' }, (id) =>
      recordedFrameRate(refs.get(id)),
    );
    expect(plan.canvas.fps).toBe(24);
    expect(plan.warnings).toEqual([]);
  });

  it('leaves a looped image out of the frame-rate rule', () => {
    const refs = new Map<MediaId, MediaRef>([
      [A, { ...media('png', 0, 25), isImage: true }],
      [B, media('h264', 10, 10)],
    ]);
    expect(recordedFrameRate(refs.get(A))).toBeNull();
    const plan = planTarget(doc({ fps: 30 }, [A, B]), { target: 'shorts' }, (id) =>
      recordedFrameRate(refs.get(id)),
    );
    expect(plan.canvas.fps).toBe(10);
    expect(plan.warnings).toEqual([]);
  });

  it('keeps the canvas rate when export would drop a still image at the recorded rate', () => {
    const plan = (footageFps: number) => {
      const refs = new Map([
        [A, media('png', 0, 25)],
        [B, media('h264', 10, footageFps)],
      ]);
      return planTarget(doc({ fps: 30 }, [A, B]), { target: 'shorts' }, (id) =>
        recordedFrameRate(refs.get(id)),
      );
    };
    expect(plan(10).canvas.fps).toBe(30);
    expect(plan(10).warnings).toEqual([
      'At 10 fps, export would drop the still image in clip "c0", whose one frame lasts 0.04 s, so the canvas stays at 30 fps. Remove it and set the target again.',
    ]);
    expect(plan(15).canvas.fps).toBe(15);
    expect(plan(15).warnings).toEqual([]);
  });

  it('counts a speed effect on a still image when checking that export keeps its frame', () => {
    const refs = new Map([
      [A, media('png', 0, 25)],
      [B, media('h264', 10, 24)],
    ]);
    const speedUp = doc({ fps: 60 }, [A, B], 10, [
      { op: 'addEffect', clipId: 'c0', effect: { type: 'speed', factor: 2 } },
    ]);
    const plan = planTarget(speedUp, { target: 'shorts' }, (id) => recordedFrameRate(refs.get(id)));
    expect(plan.canvas.fps).toBe(60);
    expect(plan.warnings).toEqual([
      'At 24 fps, export would drop the still image in clip "c0", whose one frame lasts 0.04 s, so the canvas stays at 60 fps. Remove it and set the target again.',
    ]);
  });

  it.each([
    [1.5, 24, 60, 60],
    [2, 60, 120, 60],
    [2.5, 60, 120, 120],
    [0.5, 24, 60, 24],
  ] as const)(
    'keeps a still at %sx only when whole frames are left: %s fps footage on %s fps',
    (factor, footageFps, canvasFps, expected) => {
      const refs = new Map([
        [A, media('png', 0, 25)],
        [B, media('h264', 10, footageFps)],
      ]);
      const comp = doc({ fps: canvasFps }, [A, B], 10, [
        { op: 'addEffect', clipId: 'c0', effect: { type: 'speed', factor } },
      ]);
      const plan = planTarget(comp, { target: 'shorts' }, (id) => recordedFrameRate(refs.get(id)));
      expect(plan.canvas.fps).toBe(expected);
    },
  );

  it('gives no rate to other image formats or to a source one frame long', () => {
    expect(recordedFrameRate(media('jpeg2000', 0, 25))).toEqual({ frameSec: 0.04 });
    expect(recordedFrameRate(media('jpegxl', 0, 25))).toEqual({ frameSec: 0.04 });
    expect(recordedFrameRate(media('targa', 0.04, 25))).toEqual({ frameSec: 0.04 });
    expect(recordedFrameRate(media('h264', 0.04, 25))).toEqual({ frameSec: 0.04 });
    expect(recordedFrameRate(media('jpeg2000', 10, 24))).toBe(24);
    expect(recordedFrameRate(media('h264', 0.08, 25))).toBe(25);
    expect(recordedFrameRate(media('h264', 10, 0))).toBe(0);
    // FFmpeg prints durations in hundredths: one 60 fps frame reads as 0.02 s.
    expect(recordedFrameRate(media('h264', 0.02, 60))).toEqual({ frameSec: 1 / 60 });
    expect(recordedFrameRate(media('h264', 0.07, 30))).toBe(30);
  });

  it('keeps the rate of a video with no duration, and no rate for audio or a missing source', () => {
    expect(recordedFrameRate(media('vp9', 0, 0))).toBe(0);
    expect(recordedFrameRate(media('h264', 0, 30))).toBe(30);
    expect(recordedFrameRate(media('mjpeg', 12, 30))).toBe(30);
    expect(
      recordedFrameRate({ path: '/a.m4a', durationSec: 5, video: null, audio: null }),
    ).toBeNull();
    expect(recordedFrameRate(undefined)).toBeUndefined();
  });
});

describe('set_target verb', () => {
  const ref = (fps: number): MediaRef => ({
    path: '/a.mp4',
    durationSec: 10,
    video: { codec: 'h264', width: 1920, height: 1080, fps },
    audio: null,
  });

  it('reads recorded frame rates from the media registry and passes warnings on', async () => {
    const warnings: string[] = [];
    const ctx: VerbContext = {
      ingest: async () => {
        throw new Error('not used');
      },
      analyzeSilence: async () => {
        throw new Error('not used');
      },
      transcript: async () => {
        throw new Error('not used');
      },
      readTimeline: async () => {
        throw new Error('not used');
      },
      speechLevels: async () => null,
      mediaRefs: async () => new Map([[A, ref(50)]]),
      defaultTrack: 'v0',
      warn: (message) => warnings.push(message),
    };
    const ops = await lowerVerb(doc({}, [A], 200), { verb: 'set_target', target: 'shorts' }, ctx);
    expect(ops).toEqual([
      { op: 'setCanvas', width: 1080, height: 1920, fit: 'cover', fps: 50 },
      { op: 'setLoudness', targetLufs: -14 },
    ]);
    expect(warnings).toEqual([
      'The timeline runs 3:20; YouTube counts square and vertical videos up to 3 minutes as Shorts.',
    ]);

    const mediaRefs = vi.fn(async () => {
      throw new Error('the media registry is unavailable');
    });
    for (const target of ['tiktok', 'reels'] as const) {
      await expect(
        lowerVerb(doc(), { verb: 'set_target', target }, { ...ctx, mediaRefs }),
      ).resolves.toContainEqual({ op: 'setLoudness', targetLufs: -14 });
    }
    await expect(
      lowerVerb(
        emptyComposition(),
        { verb: 'set_target', target: 'shorts' },
        { ...ctx, mediaRefs },
      ),
    ).resolves.toContainEqual({ op: 'setLoudness', targetLufs: -14 });
    expect(mediaRefs).not.toHaveBeenCalled();
  });
});
