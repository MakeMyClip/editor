import { describe, expect, it } from 'vitest';
import { type Composition, emptyComposition } from '../src/timeline/composition.js';
import {
  applyOps,
  type CompositionOp,
  mediaClip,
  textClip,
  videoTrack,
} from '../src/timeline/ops.js';
import { ReframeError } from '../src/timeline/reframe.js';
import type { MediaId, MediaRef } from '../src/timeline/schema.js';
import {
  planTarget,
  TARGET_CATALOG,
  TargetNameSchema,
  targetEntry,
  targetFit,
} from '../src/timeline/targets.js';
import { lowerVerb, type VerbContext } from '../src/timeline/verbs.js';

const A = 'm_aaaaaaaaaaaa' as MediaId;
const B = 'm_bbbbbbbbbbbb' as MediaId;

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

  it('sets YouTube to 1920x1080 showing the whole picture, at the recorded frame rate', () => {
    const portrait = doc({ width: 1080, height: 1920, fit: 'cover' });
    const plan = planTarget(portrait, { target: 'youtube' }, rates({ [A]: 59.94 }));
    expect(plan.ops).toEqual([
      { op: 'setCanvas', width: 1920, height: 1080, fit: 'contain', fps: 59.94 },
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

  it('keeps the canvas rate and warns when sources were recorded at different rates', () => {
    const plan = planTarget(doc({}, [A, B]), { target: 'youtube' }, rates({ [A]: 30, [B]: 60 }));
    expect(plan.canvas.fps).toBe(30);
    expect(plan.ops.some((op) => op.op === 'setCanvas' && op.fps !== undefined)).toBe(false);
    expect(plan.warnings).toEqual([
      'The sources were recorded at 30, 60 fps; YouTube asks for the recorded frame rate, so the canvas stays at 30 fps.',
    ]);
  });

  it('keeps the canvas rate when no source reports one', () => {
    expect(planTarget(doc({ fps: 24 }), { target: 'youtube' }, noRates).canvas.fps).toBe(24);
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

  it('warns that text placed for another canvas keeps its size and placement', () => {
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
      '2 text clips were made for the 1920x1080 canvas and keep that size and placement on 1080x1920. Make the captions again, and place titles and cards again.',
    ]);
    // Same canvas: nothing moved under the text.
    expect(planTarget(captioned, { target: 'youtube' }, noRates).warnings).toEqual([]);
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
      const at = planTarget(doc({}, [A], limitSec), { target }, noRates).warnings;
      expect(at.length).toBeLessThanOrEqual(1);
      expect(at.some((w) => w.endsWith(warning.split('; ')[1] ?? ''))).toBe(false);
      expect(planTarget(doc({}, [A], overSec), { target }, noRates).warnings).toEqual([warning]);
    },
  );
});

describe('targetFit', () => {
  it('crops vertical targets to fill and shows the whole picture on YouTube', () => {
    expect(targetFit('tiktok')).toBe('cover');
    expect(targetFit('reels')).toBe('cover');
    expect(targetFit('shorts')).toBe('cover');
    expect(targetFit('youtube')).toBe('contain');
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
  });
});
