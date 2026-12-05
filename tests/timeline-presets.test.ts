import { describe, expect, it } from 'vitest';
import {
  type Composition,
  emptyComposition,
  findClip,
  type MediaClip,
} from '../src/timeline/composition.js';
import { applyOps, type CompositionOp, mediaClip, videoTrack } from '../src/timeline/ops.js';
import type { SpeechLevels } from '../src/timeline/pauses.js';
import {
  PRESET_CATALOG,
  PresetError,
  PresetNameSchema,
  planPreset,
} from '../src/timeline/presets.js';
import type { MediaId } from '../src/timeline/schema.js';
import type { SpeechLevelsLookup } from '../src/timeline/shorts.js';

const A = 'm_aaaaaaaaaaaa' as MediaId;
const B = 'm_bbbbbbbbbbbb' as MediaId;

function timeline(
  clips: Array<Parameters<typeof mediaClip>[0]>,
  canvas: Partial<Composition> = {},
): Composition {
  return applyOps(emptyComposition(canvas), [
    { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
    ...clips.map(
      (clip): CompositionOp => ({ op: 'addClip', trackId: 'v0', clip: mediaClip(clip) }),
    ),
  ]);
}

/** One 10 s clip of source A from its start. */
const oneShot = (canvas: Partial<Composition> = {}): Composition =>
  timeline([{ id: 'a', mediaId: A, sourceOutSec: 10, startSec: 0 }], canvas);

/** Audio that is speech (-20 dB) except for the given quiet stretches, in source seconds. */
function levelsWith(...pauses: Array<[number, number]>): SpeechLevelsLookup {
  return async (_comp, _clipId, aroundSec): Promise<SpeechLevels> => {
    const fromSec = Math.max(0, aroundSec - 1.5);
    const frames = Math.round((aroundSec + 1 - fromSec) / 0.01);
    const db = Array.from({ length: frames }, (_, i) => {
      const sec = fromSec + i * 0.01;
      return pauses.some(([s, e]) => sec >= s && sec < e) ? -70 : -20;
    });
    return { fromSec, frameSec: 0.01, db };
  };
}

const ids = (): (() => string) => {
  let n = 0;
  return () => `new${++n}`;
};

function clipsOf(comp: Composition): MediaClip[] {
  return (comp.tracks[0]?.clips ?? []) as MediaClip[];
}

describe('preset catalog', () => {
  it('lists every ready preset with its know-how and a default zoom', () => {
    const ready = PRESET_CATALOG.filter((p) => p.status === 'ready');
    expect(ready.map((p) => p.name)).toEqual(PresetNameSchema.options);
    for (const entry of ready) {
      expect(entry.when.length).toBeGreaterThan(20);
      expect(entry.rule.length).toBeGreaterThan(20);
      expect(entry.defaults.scale).toBeGreaterThan(1);
    }
  });

  it('holds split edits as a planned entry that the verbs do not accept', () => {
    expect(PRESET_CATALOG.find((p) => p.name === 'split-edit')?.status).toBe('planned');
    expect(PresetNameSchema.safeParse('split-edit').success).toBe(false);
  });
});

describe('planPreset — punch-in', () => {
  it('cuts in the pauses at both edges and zooms the piece between', async () => {
    const comp = oneShot();
    const plan = await planPreset(
      comp,
      { preset: 'punch-in', fromSec: 3, toSec: 6 },
      levelsWith([2.7, 2.9], [6.2, 6.4]),
      ids(),
    );
    expect(plan.fromSec).toBe(2.8);
    expect(plan.toSec).toBe(6.3);
    expect(plan.cuts).toEqual([2.8, 6.3]);
    expect(plan.warnings).toEqual([]);
    const doc = applyOps(comp, plan.ops);
    expect(clipsOf(doc).map((c) => [c.id, c.startSec, c.transform?.scale ?? 1])).toEqual([
      ['a', 0, 1],
      ['new1', 2.8, 1.3],
      ['new2', 6.3, 1],
    ]);
    expect(plan.clipIds).toEqual(['new1']);
  });

  it('picks the longest pause in reach, not the nearest', async () => {
    const plan = await planPreset(
      oneShot(),
      { preset: 'punch-in', fromSec: 3, toSec: 6 },
      levelsWith([2.98, 3.08], [3.2, 3.5]),
      ids(),
    );
    expect(plan.fromSec).toBe(3.35);
  });

  it('cuts at the time given, with a warning, where no pause is in reach', async () => {
    const plan = await planPreset(
      oneShot(),
      { preset: 'punch-in', fromSec: 3, toSec: 6, scale: 1.25 },
      levelsWith(),
      ids(),
    );
    expect(plan.cuts).toEqual([3, 6]);
    expect(plan.warnings).toHaveLength(2);
    expect(plan.warnings[0]).toMatch(/No pause within 0.5 s of 3.00 s/);
    expect(applyOps(oneShot(), plan.ops).tracks[0]?.clips[1]?.transform?.scale).toBe(1.25);
  });

  it('cuts silent footage at the times given, with no warning', async () => {
    const plan = await planPreset(
      oneShot(),
      { preset: 'punch-in', fromSec: 3, toSec: 6 },
      async () => null,
      ids(),
    );
    expect(plan.cuts).toEqual([3, 6]);
    expect(plan.warnings).toEqual([]);
  });

  it('uses a cut already within 0.2 s instead of leaving a sliver', async () => {
    const comp = timeline([
      { id: 'a', mediaId: A, sourceOutSec: 3, startSec: 0 },
      { id: 'b', mediaId: A, sourceInSec: 3.5, sourceOutSec: 9, startSec: 3 },
    ]);
    const plan = await planPreset(
      comp,
      { preset: 'punch-in', fromSec: 3.1, toSec: 8.4 },
      undefined,
      ids(),
    );
    expect(plan.ops).toEqual([{ op: 'setTransform', clipId: 'b', transform: { scale: 1.3 } }]);
  });
});

describe('planPreset — push-in and pull-back', () => {
  it('push-in moves the zoom over the range and cuts back to wide at its end', async () => {
    const comp = timeline(
      [{ id: 'a', mediaId: A, sourceInSec: 20, sourceOutSec: 30, startSec: 0 }],
      { fit: 'cover' },
    );
    const plan = await planPreset(
      comp,
      { preset: 'push-in', fromSec: 2, toSec: 7 },
      undefined,
      ids(),
    );
    expect(plan.cuts).toEqual([7]);
    const doc = applyOps(comp, plan.ops);
    const [first, after] = clipsOf(doc);
    // The move sits in source seconds: from 22 s to 27 s of the footage.
    expect(first?.transform).toMatchObject({
      scale: 1,
      motion: { scale: 1.15, fromSec: 22, toSec: 27 },
    });
    expect(after?.transform).toBeUndefined();
    expect(plan.warnings).toEqual([]);
  });

  it('pull-back cuts in tight and zooms back out to the current framing', async () => {
    const comp = oneShot({ fit: 'cover' });
    const plan = await planPreset(
      comp,
      { preset: 'pull-back', fromSec: 4, toSec: 7 },
      undefined,
      ids(),
    );
    expect(plan.cuts).toEqual([4]);
    const doc = applyOps(comp, plan.ops);
    expect(findClip(doc, 'a')?.clip.transform).toBeUndefined();
    expect(findClip(doc, 'new1')?.clip.transform).toMatchObject({
      scale: 1.4,
      motion: { scale: 1, fromSec: 4, toSec: 7 },
    });
  });

  it('sets a contain clip to cover for a moving zoom, and says so', async () => {
    const plan = await planPreset(
      oneShot(),
      { preset: 'push-in', fromSec: 1, toSec: 5 },
      undefined,
      ids(),
    );
    expect(applyOps(oneShot(), plan.ops).tracks[0]?.clips[0]?.transform?.fit).toBe('cover');
    expect(plan.warnings[0]).toMatch(/fit cover/);
  });

  it('keeps one move across the pieces of a silence cut', async () => {
    const comp = timeline(
      [
        { id: 'p1', mediaId: A, sourceInSec: 0, sourceOutSec: 2, startSec: 0 },
        { id: 'p2', mediaId: A, sourceInSec: 3, sourceOutSec: 5, startSec: 2 },
        { id: 'p3', mediaId: A, sourceInSec: 6, sourceOutSec: 9, startSec: 4 },
      ],
      { fit: 'cover' },
    );
    const plan = await planPreset(
      comp,
      { preset: 'push-in', fromSec: 1, toSec: 6 },
      undefined,
      ids(),
    );
    const doc = applyOps(comp, plan.ops);
    const motion = { scale: 1.15, fromSec: 1, toSec: 8 };
    expect(clipsOf(doc).map((c) => [c.id, c.transform?.motion])).toEqual([
      ['p1', motion],
      ['p2', motion],
      ['p3', motion],
      ['new1', undefined],
    ]);
  });
});

describe('planPreset — one after another', () => {
  it('holds the rest of a clip still after an earlier move, so the next preset applies', async () => {
    // A pull-back over 0–2.6 s leaves its move on the whole clip, holding the
    // wide end after 2.6 s.
    const comp = oneShot({ fit: 'cover' });
    const pull = await planPreset(
      comp,
      { preset: 'pull-back', fromSec: 0, toSec: 2.6 },
      undefined,
      ids(),
    );
    const pulled = applyOps(comp, pull.ops);
    expect(clipsOf(pulled)).toHaveLength(1);
    const punch = await planPreset(
      pulled,
      { preset: 'punch-in', fromSec: 4, toSec: 6 },
      undefined,
      ids(),
    );
    const doc = applyOps(pulled, punch.ops);
    expect(clipsOf(doc).map((c) => [c.id, c.transform?.scale, c.transform?.motion])).toEqual([
      ['a', 1.4, { scale: 1, fromSec: 0, toSec: 2.6 }],
      ['new1', 1.3, undefined],
      ['new2', 1, undefined],
    ]);
  });
});

describe('planPreset — refusals', () => {
  const refuses = async (
    comp: Composition,
    request: Parameters<typeof planPreset>[1],
    pattern: RegExp,
  ): Promise<void> => {
    await expect(planPreset(comp, request)).rejects.toThrow(PresetError);
    await expect(planPreset(comp, request)).rejects.toThrow(pattern);
  };

  it('refuses a range across two sources, a gap, or past the picture', async () => {
    const two = timeline([
      { id: 'a', mediaId: A, sourceOutSec: 4, startSec: 0 },
      { id: 'b', mediaId: B, sourceOutSec: 4, startSec: 4 },
    ]);
    await refuses(
      two,
      { preset: 'punch-in', fromSec: 2, toSec: 6 },
      /another clip source at 4.00 s/,
    );
    const gap = timeline([
      { id: 'a', mediaId: A, sourceOutSec: 4, startSec: 0 },
      { id: 'b', mediaId: A, sourceInSec: 5, sourceOutSec: 8, startSec: 5 },
    ]);
    await refuses(gap, { preset: 'punch-in', fromSec: 2, toSec: 6 }, /gap at 4.00 s/);
    await refuses(
      oneShot(),
      { preset: 'punch-in', fromSec: 8, toSec: 12 },
      /picture ends at 10.00 s/,
    );
  });

  it('refuses a source played out of order', async () => {
    const reordered = timeline([
      { id: 'a', mediaId: A, sourceInSec: 5, sourceOutSec: 8, startSec: 0 },
      { id: 'b', mediaId: A, sourceInSec: 0, sourceOutSec: 3, startSec: 3 },
    ]);
    await refuses(reordered, { preset: 'push-in', fromSec: 1, toSec: 5 }, /out of order at 3.00 s/);
  });

  it('refuses a short range, and a zoom that is not tighter', async () => {
    await refuses(oneShot(), { preset: 'punch-in', fromSec: 2, toSec: 2.3 }, /at least 0.5 s/);
    await refuses(oneShot(), { preset: 'punch-in', fromSec: 2, toSec: 5, scale: 1 }, /above 1/);
    const zoomed = applyOps(oneShot(), [
      { op: 'setTransform', clipId: 'a', transform: { scale: 1.5 } },
    ]);
    await refuses(zoomed, { preset: 'push-in', fromSec: 2, toSec: 5 }, /already at zoom 1.5/);
  });

  it('refuses a range over an earlier move', async () => {
    const moving = applyOps(oneShot({ fit: 'cover' }), [
      {
        op: 'setTransform',
        clipId: 'a',
        transform: { motion: { scale: 1.2, fromSec: 0, toSec: 2 } },
      },
    ]);
    await refuses(moving, { preset: 'punch-in', fromSec: 1, toSec: 3 }, /overlaps the zoom move/);
  });

  it('refuses pieces framed differently', async () => {
    const comp = applyOps(
      timeline([
        { id: 'a', mediaId: A, sourceOutSec: 3, startSec: 0 },
        { id: 'b', mediaId: A, sourceInSec: 3, sourceOutSec: 6, startSec: 3 },
      ]),
      [{ op: 'setTransform', clipId: 'b', transform: { x: 0.3 } }],
    );
    await refuses(comp, { preset: 'push-in', fromSec: 1, toSec: 5 }, /framed differently/);
  });
});
