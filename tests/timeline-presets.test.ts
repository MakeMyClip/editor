import { describe, expect, it } from 'vitest';
import { CaptionStyleNameSchema, captionLook } from '../src/timeline/captions.js';
import { checkExportable } from '../src/timeline/compile.js';
import {
  type Composition,
  emptyComposition,
  findClip,
  type MediaClip,
  zoomAt,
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
  it('lists every ready preset with its know-how, and a default zoom for the zoom moves', () => {
    const ready = PRESET_CATALOG.filter((p) => p.status === 'ready');
    expect(ready.map((p) => p.name)).toEqual(PresetNameSchema.options);
    for (const entry of ready) {
      expect(entry.when.length).toBeGreaterThan(20);
      expect(entry.rule.length).toBeGreaterThan(20);
      if (['punch-in', 'push-in', 'pull-back'].includes(entry.name)) {
        expect(entry.defaults.scale).toBeGreaterThan(1);
      }
    }
  });

  it('plans a zoom or a card by the preset asked for', async () => {
    const zoom = await planPreset(oneShot(), { preset: 'punch-in', fromSec: 1, toSec: 4 });
    const card = await planPreset(oneShot(), {
      preset: 'end-card',
      fromSec: 10,
      toSec: 13,
      name: 'Alex',
    });
    expect(zoom.ops.some((op) => op.op === 'setTransform')).toBe(true);
    expect(card.ops.some((op) => op.op === 'addClip' && op.clip.kind === 'color')).toBe(true);
  });

  it('points split edits at their own command, which the preset verbs do not accept', () => {
    const entry = PRESET_CATALOG.find((p) => p.name === 'split-edit');
    expect(entry?.status).toBe('own-command');
    expect(entry?.lowersTo).toMatch(/clip timeline split-edit <clipId> L\|J.*split_edit verb/);
    expect(entry?.defaults).toEqual({ offsetSec: 0.5 });
    expect(PresetNameSchema.safeParse('split-edit').success).toBe(false);
  });

  it('lists each caption look with its defaults, pointing at the captions command', () => {
    const vertical = emptyComposition({ width: 1080, height: 1920 });
    for (const name of CaptionStyleNameSchema.options) {
      const entry = PRESET_CATALOG.find((p) => p.name === name);
      expect(entry?.status).toBe('own-command');
      expect(entry?.lowersTo).toContain(`clip timeline captions --style ${name}`);
      const look = captionLook(name, vertical);
      expect(entry?.defaults).toMatchObject({
        maxWords: look.maxWords,
        fontSize: look.style.fontSize,
        fontWeight: look.style.fontWeight,
      });
      expect(PresetNameSchema.safeParse(name).success).toBe(false);
    }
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
    // The middle of 3.2–3.5 s, on the nearest frame at 30 fps (frame 101).
    expect(plan.fromSec).toBe(3.367);
  });

  it('puts a new cut on the canvas frame grid, so export adds no frame', async () => {
    const plan = await planPreset(
      oneShot(),
      { preset: 'punch-in', fromSec: 2.95, toSec: 6.01 },
      async () => null,
      ids(),
    );
    const splits = plan.ops.flatMap((op) => (op.op === 'splitClip' ? [op.atSec] : []));
    expect(splits.map((sec) => sec * 30)).toEqual([89, 180]);
  });

  it('keeps a cut off the frame grid rather than past the start of its shot', async () => {
    // At 2 fps the frame nearest 1.24 s is 1 s, inside the shot before.
    const comp = timeline(
      [
        { id: 'a', mediaId: B, sourceOutSec: 1.003, startSec: 0 },
        { id: 'b', mediaId: A, sourceOutSec: 8, startSec: 1.003 },
      ],
      { fps: 2 },
    );
    const plan = await planPreset(
      comp,
      { preset: 'punch-in', fromSec: 1.24, toSec: 5 },
      undefined,
      ids(),
    );
    expect(plan.ops.filter((op) => op.op === 'splitClip')).toEqual([
      { op: 'splitClip', clipId: 'b', atSec: 1.24, newClipId: 'new1' },
      { op: 'splitClip', clipId: 'new1', atSec: 5, newClipId: 'new2' },
    ]);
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

  it('uses a cut within 0.2 s of the pause it moved into', async () => {
    const comp = timeline([
      { id: 'a', mediaId: A, sourceOutSec: 3, startSec: 0 },
      { id: 'b', mediaId: A, sourceInSec: 3, sourceOutSec: 9, startSec: 3 },
    ]);
    // 3.3 s is 0.3 s from the cut at 3; the middle of its pause in clip b is 0.15 s.
    const plan = await planPreset(
      comp,
      { preset: 'punch-in', fromSec: 3.3, toSec: 8 },
      levelsWith([2.9, 3.3], [7.9, 8.1]),
      ids(),
    );
    expect(plan.fromSec).toBe(3);
    expect(plan.cuts).toEqual([8]);
  });

  it('does not reuse a cut past 0.5 s from the time asked for', async () => {
    // 0.65 s finds the pause at 0.14–0.24 s; its middle is near the clip start,
    // but that is 0.65 s from the request, so the cut stays in the pause.
    const plan = await planPreset(
      oneShot(),
      { preset: 'punch-in', fromSec: 0.65, toSec: 4 },
      levelsWith([0.14, 0.24], [3.9, 4.1]),
      ids(),
    );
    expect(plan.fromSec).toBeGreaterThan(0.15);
    expect(plan.fromSec).toBeLessThan(0.25);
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
    // Cover is pinned on the clip, so a canvas changed to contain later
    // doesn't leave the move without a frame-filling picture.
    expect(first?.transform).toMatchObject({
      fit: 'cover',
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

  it('sets only the range of a contain clip to cover, with a cut at each end, and says so', async () => {
    for (const preset of ['push-in', 'pull-back'] as const) {
      const plan = await planPreset(oneShot(), { preset, fromSec: 1, toSec: 5 }, undefined, ids());
      expect(plan.cuts, preset).toEqual([1, 5]);
      const doc = applyOps(oneShot(), plan.ops);
      expect(
        clipsOf(doc).map((c) => c.transform?.fit),
        preset,
      ).toEqual([undefined, 'cover', undefined]);
      expect(plan.warnings[0]).toMatch(/fit cover/);
    }
  });

  it('sets the range of a blurred-fill timeline to cover too, and it still exports', async () => {
    const comp = oneShot({ width: 1080, height: 1920, fit: 'blur' });
    const plan = await planPreset(
      comp,
      { preset: 'push-in', fromSec: 1, toSec: 5 },
      undefined,
      ids(),
    );
    expect(plan.cuts).toEqual([1, 5]);
    const doc = applyOps(comp, plan.ops);
    expect(clipsOf(doc).map((c) => c.transform?.fit)).toEqual([undefined, 'cover', undefined]);
    expect(plan.warnings[0]).toMatch(/fit cover.*instead of showing the whole picture/);
    const media = new Map([[A, { path: '/take.mp4', hasAudio: true, durationSec: 10 }]]);
    expect(checkExportable(doc, media, '.').exportable).toBe(true);
  });

  it('ends a move on the clip it plays in when the range ends at a cut', async () => {
    // Source 10–14 s, then another source: the move ends at source 14, not
    // at the next clip's 0.
    const comp = timeline(
      [
        { id: 'a', mediaId: A, sourceInSec: 10, sourceOutSec: 14, startSec: 0 },
        { id: 'b', mediaId: B, sourceOutSec: 4, startSec: 4 },
      ],
      { fit: 'cover' },
    );
    const plan = await planPreset(comp, { preset: 'push-in', fromSec: 1, toSec: 4 });
    expect(plan.cuts).toEqual([]);
    const doc = applyOps(comp, plan.ops);
    expect(findClip(doc, 'a')?.clip.transform?.motion).toEqual({
      scale: 1.15,
      fromSec: 11,
      toSec: 14,
    });
    expect(findClip(doc, 'b')?.clip.transform).toBeUndefined();
  });

  it('keeps fades at the ends of the clip it cuts', async () => {
    const comp = timeline([
      {
        id: 'a',
        mediaId: A,
        sourceOutSec: 10,
        startSec: 0,
        effects: [
          { type: 'fadeIn', durationSec: 0.5 },
          { type: 'volume', gain: 0.8 },
          { type: 'fadeOut', durationSec: 0.5 },
        ],
      },
    ]);
    const plan = await planPreset(
      comp,
      { preset: 'punch-in', fromSec: 3, toSec: 6 },
      undefined,
      ids(),
    );
    const doc = applyOps(comp, plan.ops);
    expect(clipsOf(doc).map((c) => c.effects.map((e) => e.type))).toEqual([
      ['fadeIn', 'volume'],
      ['volume'],
      ['volume', 'fadeOut'],
    ]);
  });

  it('carries one move across the pieces of a silence cut, over the footage kept', async () => {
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
    // Each piece's window is the range's 1–6 s shifted onto its own source
    // seconds, so the zoom follows the timeline across the 1 s each cut skips.
    const motion = (fromSec: number) => ({ scale: 1.15, fromSec, toSec: fromSec + 5 });
    expect(clipsOf(doc).map((c) => [c.id, c.transform?.motion])).toEqual([
      ['p1', motion(1)],
      ['p2', motion(2)],
      ['p3', motion(3)],
      ['new1', undefined],
    ]);
    const [p1, p2, p3] = clipsOf(doc);
    for (const [a, b] of [
      [p1, p2],
      [p2, p3],
    ] as const) {
      expect(zoomAt(1, a?.transform?.motion, a?.sourceOutSec ?? 0)).toBeCloseTo(
        zoomAt(1, b?.transform?.motion, b?.sourceInSec ?? 0),
        9,
      );
    }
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

  it('starts a push-in at the off-frame end of an earlier pull-back', async () => {
    const comp = oneShot({ fit: 'cover' });
    const pull = await planPreset(
      comp,
      { preset: 'pull-back', fromSec: 0, toSec: 3.01 },
      undefined,
      ids(),
    );
    const pulled = applyOps(comp, pull.ops);
    const push = await planPreset(
      pulled,
      { preset: 'push-in', fromSec: 3.01, toSec: 7 },
      undefined,
      ids(),
    );
    expect(push.cuts).toEqual([3.01, 7]);
  });

  it('starts a push-in right where an earlier pull-back on the clip ends', async () => {
    const comp = oneShot({ fit: 'cover' });
    const pull = await planPreset(
      comp,
      { preset: 'pull-back', fromSec: 0, toSec: 3 },
      undefined,
      ids(),
    );
    const pulled = applyOps(comp, pull.ops);
    const push = await planPreset(
      pulled,
      { preset: 'push-in', fromSec: 3, toSec: 7 },
      undefined,
      ids(),
    );
    expect(push.cuts).toEqual([3, 7]);
    const doc = applyOps(pulled, push.ops);
    expect(clipsOf(doc).map((c) => [c.id, c.transform?.scale, c.transform?.motion])).toEqual([
      ['a', 1.4, { scale: 1, fromSec: 0, toSec: 3 }],
      ['new1', 1, { scale: 1.15, fromSec: 3, toSec: 7 }],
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
    // 2.3 - 1.8 is 0.4999999999999998 in floating point, but the range asked
    // for is exactly the 0.5 s minimum, so it plans instead of refusing.
    const exact = await planPreset(oneShot(), { preset: 'punch-in', fromSec: 1.8, toSec: 2.3 });
    expect(exact.ops.some((op) => op.op === 'setTransform')).toBe(true);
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

  it('refuses a move on a range zoomed out below the frame-filling size', async () => {
    const wide = applyOps(oneShot({ fit: 'cover' }), [
      { op: 'setTransform', clipId: 'a', transform: { scale: 0.8 } },
    ]);
    for (const preset of ['push-in', 'pull-back'] as const) {
      await refuses(wide, { preset, fromSec: 2, toSec: 5 }, /zoom 0.8, wider than/);
    }
  });

  it('refuses a cut inside a fade', async () => {
    const faded = timeline([
      {
        id: 'a',
        mediaId: A,
        sourceOutSec: 10,
        startSec: 0,
        effects: [
          { type: 'fadeIn', durationSec: 2 },
          { type: 'fadeOut', durationSec: 1 },
        ],
      },
    ]);
    await refuses(
      faded,
      { preset: 'punch-in', fromSec: 1, toSec: 5 },
      /inside the 2 s fade at the start of clip "a"/,
    );
    await refuses(
      faded,
      { preset: 'punch-in', fromSec: 4, toSec: 9.5 },
      /inside the 1 s fade at the end of clip/,
    );
  });

  it.each([
    { kind: 'L', offset: -1, fromSec: 1, toSec: 2.5, safeFrom: 1, safeTo: 2 - 1 / 30 },
    { kind: 'J', offset: 1, fromSec: 3.5, toSec: 5, safeFrom: 4 + 1 / 30, safeTo: 5.5 },
  ])('refuses a preset cut inside a $kind-cut overlap', async (range) => {
    const comp = applyOps(timeline([{ id: 'a', mediaId: A, sourceOutSec: 8, startSec: 0 }]), [
      { op: 'splitClip', clipId: 'a', atSec: 3, newClipId: 'b' },
      { op: 'setSplitEdit', clipId: 'b', pictureOffsetSec: range.offset },
    ]);
    await refuses(
      comp,
      { preset: 'punch-in', fromSec: range.fromSec, toSec: range.toSec },
      new RegExp(`${range.kind}-cut into "b".*picture cut.*split-edit b none`),
    );
    const safe = await planPreset(comp, {
      preset: 'punch-in',
      fromSec: range.safeFrom,
      toSec: range.safeTo,
    });
    const media = new Map([[A, { path: '/take.mp4', hasAudio: true, durationSec: 8 }]]);
    expect(checkExportable(applyOps(comp, safe.ops), media, '.').exportable).toBe(true);
  });

  it('explains how to keep a preset edge clear of an L-cut after pause snapping', async () => {
    const comp = applyOps(oneShot(), [
      { op: 'splitClip', clipId: 'a', atSec: 3, newClipId: 'b' },
      { op: 'setSplitEdit', clipId: 'b', pictureOffsetSec: -1 },
    ]);
    const request = { preset: 'punch-in', fromSec: 0.5, toSec: 1.9667 } as const;
    const levels = levelsWith([2.3, 2.4]);
    await expect(planPreset(comp, request, levels)).rejects.toThrow(
      /L-cut into "b".*1\.9667 s or earlier.*Pause snapping can move the edge.*more than 0\.5 s earlier/,
    );

    const safe = await planPreset(comp, { ...request, toSec: 1.46 }, levels);
    expect(safe.toSec).toBe(1.467);
    const media = new Map([[A, { path: '/take.mp4', hasAudio: true, durationSec: 10 }]]);
    expect(checkExportable(applyOps(comp, safe.ops), media, '.').exportable).toBe(true);
  });

  it.each([
    {
      offset: -0.98,
      fromSec: 1,
      toSec: 2.5,
      edge: 'toSec',
      limit: '1.9667',
      frame: 59,
      side: 'earlier',
    },
    {
      offset: -0.9667,
      fromSec: 1,
      toSec: 2.5,
      edge: 'toSec',
      limit: '2.0000',
      frame: 60,
      side: 'earlier',
    },
    {
      offset: 0.98,
      fromSec: 3.5,
      toSec: 5,
      edge: 'fromSec',
      limit: '4.0333',
      frame: 121,
      side: 'later',
    },
  ] as const)('reports a frame-safe $edge for an off-grid picture cut', async (range) => {
    const comp = applyOps(oneShot(), [
      { op: 'splitClip', clipId: 'a', atSec: 3, newClipId: 'b' },
      { op: 'setSplitEdit', clipId: 'b', pictureOffsetSec: range.offset },
    ]);
    const request = { preset: 'punch-in', fromSec: range.fromSec, toSec: range.toSec } as const;
    await expect(planPreset(comp, request)).rejects.toThrow(
      `Move the range edge to ${range.limit} s or ${range.side}. The limit applies after cuts snap to frames.`,
    );
    const safe = await planPreset(comp, { ...request, [range.edge]: Number(range.limit) });
    expect(safe.ops).toContainEqual(
      expect.objectContaining({ op: 'splitClip', atSec: range.frame / 30 }),
    );
    const media = new Map([[A, { path: '/take.mp4', hasAudio: true, durationSec: 10 }]]);
    expect(checkExportable(applyOps(comp, safe.ops), media, '.').exportable).toBe(true);
  });

  it('measures a fade on a retimed clip in output seconds', async () => {
    // At 2x, timeline second 3 of the clip is 1.5 s into its 2 s fade-in.
    const fast = timeline([
      {
        id: 'a',
        mediaId: A,
        sourceOutSec: 10,
        startSec: 0,
        effects: [
          { type: 'speed', factor: 2 },
          { type: 'fadeIn', durationSec: 2 },
        ],
      },
    ]);
    await refuses(
      fast,
      { preset: 'punch-in', fromSec: 3, toSec: 6 },
      /inside the 2 s fade at the start/,
    );
  });

  it('refuses a cut that leaves a clip no longer than its transition', async () => {
    const comp = applyOps(
      timeline([
        { id: 'a', mediaId: A, sourceOutSec: 4, startSec: 0 },
        { id: 'b', mediaId: A, sourceInSec: 4, sourceOutSec: 10, startSec: 4 },
      ]),
      [
        {
          op: 'addTransition',
          trackId: 'v0',
          transition: { afterClipId: 'a', kind: 'fade', durationSec: 1 },
        },
      ],
    );
    await refuses(
      comp,
      { preset: 'punch-in', fromSec: 4.6, toSec: 8 },
      /0.60 s long, no longer than the 1 s transition into it/,
    );
  });
});
