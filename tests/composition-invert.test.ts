import { describe, expect, it } from 'vitest';
import { type Composition, emptyComposition, findClip } from '../src/timeline/composition.js';
import {
  applyOp,
  applyOps,
  audioTrack,
  type CompositionOp,
  CompositionOpSchema,
  invertOp,
  mediaClip,
  textClip,
  videoTrack,
} from '../src/timeline/ops.js';
import type { MediaId } from '../src/timeline/schema.js';

const M = 'm_aaaaaaaaaaaa' as MediaId;

/**
 * A document exercising the cases inverses must handle: a MIDDLE track (z-order),
 * two media clips and a text clip, and a transition after the first clip.
 */
function richDoc(): Composition {
  return applyOps(emptyComposition(), [
    { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
    { op: 'addTrack', track: videoTrack({ id: 'v1' }) },
    { op: 'addTrack', track: audioTrack({ id: 'a0' }) },
    {
      op: 'addClip',
      trackId: 'v0',
      clip: mediaClip({ id: 'c1', mediaId: M, sourceOutSec: 5, startSec: 0 }),
    },
    {
      op: 'addClip',
      trackId: 'v0',
      clip: mediaClip({ id: 'c2', mediaId: M, sourceOutSec: 4, startSec: 5 }),
    },
    {
      op: 'addClip',
      trackId: 'v1',
      clip: textClip({ id: 't1', text: 'hi', durationSec: 3, startSec: 0 }),
    },
    {
      op: 'addTransition',
      trackId: 'v0',
      transition: { afterClipId: 'c1', kind: 'fade', durationSec: 1 },
    },
  ]);
}

/** The core property: applying an op then its inverse restores the pre-state exactly. */
function expectRoundtrip(pre: Composition, op: CompositionOp): void {
  const frozen = structuredClone(pre);
  const after = applyOp(pre, op);
  const inverse = invertOp(pre, op);
  // invertOp must not mutate its input.
  expect(pre).toEqual(frozen);
  expect(applyOps(after, inverse)).toEqual(pre);
}

describe('invertOp — per-op round-trip (apply then inverse = identity)', () => {
  it('setCanvas (only overwritten fields restored)', () => {
    expectRoundtrip(richDoc(), { op: 'setCanvas', width: 1080, fps: 24 });
  });

  it('setLoudness on and off', () => {
    expectRoundtrip(richDoc(), { op: 'setLoudness', targetLufs: -14 });
    const on = applyOp(richDoc(), { op: 'setLoudness', targetLufs: -16 });
    expectRoundtrip(on, { op: 'setLoudness', targetLufs: null });
    expectRoundtrip(on, { op: 'setLoudness', targetLufs: -14 });
  });

  it('setCanvas fit', () => {
    expectRoundtrip(richDoc(), { op: 'setCanvas', width: 1080, height: 1920, fit: 'cover' });
  });

  it('addTrack (append) → removeTrack', () => {
    expectRoundtrip(richDoc(), { op: 'addTrack', track: videoTrack({ id: 'vNew' }) });
  });

  it('addTrack (at index) → removeTrack', () => {
    expectRoundtrip(richDoc(), { op: 'addTrack', track: videoTrack({ id: 'vNew' }), index: 1 });
  });

  it('removeTrack of a MIDDLE track restores it at its original z-index', () => {
    expectRoundtrip(richDoc(), { op: 'removeTrack', trackId: 'v1' });
  });

  it('removeTrack of a track carrying clips + a transition', () => {
    expectRoundtrip(richDoc(), { op: 'removeTrack', trackId: 'v0' });
  });

  it('addClip → removeClip', () => {
    expectRoundtrip(richDoc(), {
      op: 'addClip',
      trackId: 'v1',
      clip: mediaClip({ id: 'cNew', mediaId: M, sourceOutSec: 2, startSec: 8 }),
    });
  });

  it('removeClip WITH a following transition restores both', () => {
    expectRoundtrip(richDoc(), { op: 'removeClip', clipId: 'c1' });
  });

  it('removeClip without a transition', () => {
    expectRoundtrip(richDoc(), { op: 'removeClip', clipId: 'c2' });
  });

  it('moveClip (same track, startSec only)', () => {
    expectRoundtrip(richDoc(), { op: 'moveClip', clipId: 'c2', startSec: 7 });
  });

  it('updateClips moves, replaces and removes clips, with the transition after one', () => {
    const pre = richDoc();
    expectRoundtrip(pre, {
      op: 'updateClips',
      trackId: 'v0',
      remove: ['c1'],
      move: [{ clipId: 'c2', startSec: 1.25 }],
      add: [mediaClip({ id: 'c3', mediaId: M, sourceOutSec: 1, startSec: 0 })],
    });
    const replace: CompositionOp = {
      op: 'updateClips',
      trackId: 'v0',
      remove: ['c1'],
      move: [],
      add: [mediaClip({ id: 'c1', mediaId: M, sourceOutSec: 2, startSec: 3 })],
    };
    expectRoundtrip(pre, replace);
    expect(applyOp(pre, replace).tracks[0]?.transitions).toHaveLength(1);
  });

  it('updateClips refuses a clip that is not on its track and an id already taken', () => {
    const op = {
      op: 'updateClips',
      trackId: 'v0',
      remove: [],
      move: [],
      add: [],
    } satisfies CompositionOp;
    expect(() => applyOp(richDoc(), { ...op, remove: ['t1'] })).toThrow(/No clip "t1"/);
    const taken = textClip({ id: 't1', text: 'hi', durationSec: 1, startSec: 0 });
    expect(() => applyOp(richDoc(), { ...op, add: [taken] })).toThrow(/already exists/);
  });

  it('moveClip across tracks (drops + restores the source transition)', () => {
    expectRoundtrip(richDoc(), { op: 'moveClip', clipId: 'c1', toTrackId: 'v1' });
  });

  it('moveClip across tracks AND startSec', () => {
    expectRoundtrip(richDoc(), { op: 'moveClip', clipId: 'c2', startSec: 1, toTrackId: 'v1' });
  });

  it('setTrim', () => {
    expectRoundtrip(richDoc(), { op: 'setTrim', clipId: 'c1', sourceInSec: 1, sourceOutSec: 4 });
  });

  it('setDuration (text clip)', () => {
    expectRoundtrip(richDoc(), { op: 'setDuration', clipId: 't1', durationSec: 6 });
  });

  it('setText', () => {
    expectRoundtrip(richDoc(), { op: 'setText', clipId: 't1', text: 'hello' });
    expectRoundtrip(richDoc(), {
      op: 'setText',
      clipId: 't1',
      style: { fontSize: 96, color: 'yellow', background: 'black' },
    });
  });

  it('setText sets when a pop started, null takes it off, and undo restores either', () => {
    expectRoundtrip(richDoc(), { op: 'setText', clipId: 't1', popStartSec: -0.2 });
    const popped = applyOps(richDoc(), [{ op: 'setText', clipId: 't1', popStartSec: -0.2 }]);
    expect(popped.tracks.flatMap((t) => t.clips).find((c) => c.id === 't1')).toMatchObject({
      popStartSec: -0.2,
    });
    expectRoundtrip(popped, { op: 'setText', clipId: 't1', popStartSec: null });
    expect(() =>
      applyOps(richDoc(), [{ op: 'setText', clipId: 't1', popStartSec: 0.2 }]),
    ).toThrow();
  });

  it('setText marks a title or takes the mark off, and undo restores either', () => {
    const mark: CompositionOp = { op: 'setText', clipId: 't1', title: true };
    expectRoundtrip(richDoc(), mark);
    const marked = applyOps(richDoc(), [mark]);
    expect(findClip(marked, 't1')?.clip).toMatchObject({ title: true });
    expectRoundtrip(marked, { op: 'setText', clipId: 't1', title: false });
    expect(CompositionOpSchema.parse(mark)).toEqual(mark);
  });

  it('setText leaves a style field passed as undefined alone', () => {
    const doc = applyOps(richDoc(), [
      { op: 'setText', clipId: 't1', style: { fontSize: 96 } },
      { op: 'setText', clipId: 't1', style: { fontSize: undefined, anchor: 'top-center' } },
    ]);
    const clip = doc.tracks.flatMap((t) => t.clips).find((c) => c.id === 't1');
    expect(clip?.kind === 'text' && clip.style).toMatchObject({
      fontSize: 96,
      anchor: 'top-center',
    });
  });

  it('setText sets a font, null takes it off, and undo restores either', () => {
    const montserrat = { fontFamily: 'Montserrat', fontWeight: 900 };
    expectRoundtrip(richDoc(), { op: 'setText', clipId: 't1', style: montserrat });
    const styled = applyOps(richDoc(), [{ op: 'setText', clipId: 't1', style: montserrat }]);
    const cleared = {
      op: 'setText' as const,
      clipId: 't1',
      style: { fontFamily: null, fontWeight: null },
    };
    expectRoundtrip(styled, cleared);
    const clip = applyOps(styled, [cleared])
      .tracks.flatMap((t) => t.clips)
      .find((c) => c.id === 't1');
    expect(clip?.kind === 'text' && clip.style).not.toHaveProperty('fontFamily');
    expect(clip?.kind === 'text' && clip.style).not.toHaveProperty('fontWeight');
  });

  it('setText sets an outline, shadow, padding and capitals; null takes them off; undo restores them', () => {
    const look = {
      outline: { width: 6, color: 'black' },
      shadow: { x: 6, y: 6, color: 'black' },
      padding: 18,
      uppercase: true,
    };
    expectRoundtrip(richDoc(), { op: 'setText', clipId: 't1', style: look });
    const styled = applyOps(richDoc(), [{ op: 'setText', clipId: 't1', style: look }]);
    const cleared: CompositionOp = {
      op: 'setText',
      clipId: 't1',
      style: { outline: null, shadow: null, uppercase: false },
    };
    expectRoundtrip(styled, cleared);
    const clip = applyOps(styled, [cleared])
      .tracks.flatMap((t) => t.clips)
      .find((c) => c.id === 't1');
    expect(clip?.kind === 'text' && clip.style).toMatchObject({ padding: 18, uppercase: false });
    expect(clip?.kind === 'text' && clip.style).not.toHaveProperty('outline');
    expect(clip?.kind === 'text' && clip.style).not.toHaveProperty('shadow');
    // The op log stores the undo through the op schema, which must keep every field.
    const [undo] = invertOp(styled, cleared);
    expect(CompositionOpSchema.parse(undo)).toEqual(undo);
  });

  it('setText sets word timings, a highlight and a pop; new text drops the words; undo restores them', () => {
    const words = [
      { text: 'hi', startSec: 0 },
      { text: 'there', startSec: 0.4 },
    ];
    const timed: CompositionOp = {
      op: 'setText',
      clipId: 't1',
      text: 'hi there',
      words,
      style: { highlight: { color: '#FFE600' }, pop: true },
    };
    expectRoundtrip(richDoc(), timed);
    const styled = applyOps(richDoc(), [timed]);
    const t1 = (doc: Composition) => {
      const clip = doc.tracks.flatMap((t) => t.clips).find((c) => c.id === 't1');
      if (clip?.kind !== 'text') throw new Error('t1 is not text');
      return clip;
    };
    expect(t1(styled).words).toEqual(words);
    // The same text keeps its timings; a new text drops them.
    const same: CompositionOp = { op: 'setText', clipId: 't1', text: 'hi there' };
    expect(t1(applyOps(styled, [same])).words).toEqual(words);
    const retexted: CompositionOp = { op: 'setText', clipId: 't1', text: 'bye' };
    expectRoundtrip(styled, retexted);
    expect(t1(applyOps(styled, [retexted]))).not.toHaveProperty('words');
    const cleared: CompositionOp = {
      op: 'setText',
      clipId: 't1',
      words: null,
      style: { highlight: null, pop: false },
    };
    expectRoundtrip(styled, cleared);
    expect(t1(applyOps(styled, [cleared]))).not.toHaveProperty('words');
    expect(t1(applyOps(styled, [cleared])).style).not.toHaveProperty('highlight');
    // The op log stores the undo through the op schema, which must keep the words.
    for (const op of [retexted, cleared]) {
      const [undo] = invertOp(styled, op);
      expect(CompositionOpSchema.parse(undo)).toEqual(undo);
    }
  });

  it('refuses word times that go back', () => {
    const words = [
      { text: 'a', startSec: 1 },
      { text: 'b', startSec: 0.5 },
    ];
    expect(() => CompositionOpSchema.parse({ op: 'setText', clipId: 't1', words })).toThrow(
      /must not decrease/,
    );
    expect(() => textClip({ text: 'a b', durationSec: 2, startSec: 0, words })).toThrow(
      /must not decrease/,
    );
  });

  it('refuses a highlight color that is not a color', () => {
    const highlight = (color: string) => ({
      op: 'setText',
      clipId: 't1',
      style: { highlight: { color, background: color } },
    });
    expect(() => CompositionOpSchema.parse(highlight('yelow'))).toThrow(/not a color/);
    expect(CompositionOpSchema.parse(highlight('#FFE600@0.5'))).toMatchObject({ op: 'setText' });
  });

  it("splitClip (text) times the second half's words from its own start", () => {
    const doc = applyOps(richDoc(), [
      {
        op: 'setText',
        clipId: 't1',
        text: 'one two three',
        words: [
          { text: 'one', startSec: 0 },
          { text: 'two', startSec: 1 },
          { text: 'three', startSec: 2.5 },
        ],
      },
    ]);
    const op: CompositionOp = { op: 'splitClip', clipId: 't1', atSec: 1.25, newClipId: 't1b' };
    expectRoundtrip(doc, op);
    const halves = applyOp(doc, op)
      .tracks.flatMap((t) => t.clips)
      .filter((c) => c.kind === 'text');
    expect(halves.map((c) => c.kind === 'text' && c.words)).toEqual([
      [
        { text: 'one', startSec: 0 },
        { text: 'two', startSec: 1 },
        { text: 'three', startSec: 2.5 },
      ],
      [
        { text: 'one', startSec: -1.25 },
        { text: 'two', startSec: -0.25 },
        { text: 'three', startSec: 1.25 },
      ],
    ]);
  });

  it('splitClip (text) carries a pop-in on into the second half', () => {
    const doc = applyOps(richDoc(), [{ op: 'setText', clipId: 't1', style: { pop: true } }]);
    const first: CompositionOp = { op: 'splitClip', clipId: 't1', atSec: 0.05, newClipId: 't1b' };
    expectRoundtrip(doc, first);
    const start = (comp: Composition, id: string) => {
      const clip = comp.tracks.flatMap((t) => t.clips).find((c) => c.id === id);
      return clip?.kind === 'text' ? clip.popStartSec : 'not text';
    };
    const once = applyOp(doc, first);
    expect(start(once, 't1')).toBeUndefined();
    expect(start(once, 't1b')).toBe(-0.05);
    // Split again, the third part's pop started further back still.
    const twice = applyOp(once, { op: 'splitClip', clipId: 't1b', atSec: 0.5, newClipId: 't1c' });
    expect(start(twice, 't1c')).toBe(-0.5);
    // Text that doesn't pop gets no pop start.
    const plain = applyOp(richDoc(), { op: 'splitClip', clipId: 't1', atSec: 1, newClipId: 't1b' });
    expect(start(plain, 't1b')).toBeUndefined();
  });

  it('setText restarts a split caption’s pop for new text and undo restores its origin', () => {
    const split = applyOps(richDoc(), [
      { op: 'setText', clipId: 't1', style: { pop: true } },
      { op: 'splitClip', clipId: 't1', atSec: 1, newClipId: 't1b' },
    ]);
    const secondHalf = (doc: Composition) => doc.tracks[1]?.clips.find((c) => c.id === 't1b');
    const edit: CompositionOp = { op: 'setText', clipId: 't1b', text: 'bye' };
    expect(secondHalf(applyOp(split, { ...edit, text: 'hi' }))).toMatchObject({ popStartSec: -1 });
    expect(secondHalf(applyOp(split, edit))).not.toHaveProperty('popStartSec');
    expectRoundtrip(split, edit);
    const [undo] = invertOp(split, edit);
    expect(CompositionOpSchema.parse(undo)).toMatchObject({ popStartSec: -1 });

    const explicit = { ...edit, popStartSec: -0.2 };
    expect(secondHalf(applyOp(split, explicit))).toMatchObject({ popStartSec: -0.2 });
    expectRoundtrip(split, explicit);
  });

  it('splitClip (media) WITH a following transition', () => {
    expectRoundtrip(richDoc(), { op: 'splitClip', clipId: 'c1', atSec: 2, newClipId: 'c1b' });
  });

  it('splitClip (media) without a transition', () => {
    expectRoundtrip(richDoc(), { op: 'splitClip', clipId: 'c2', atSec: 6, newClipId: 'c2b' });
  });

  it('splitClip (text)', () => {
    expectRoundtrip(richDoc(), { op: 'splitClip', clipId: 't1', atSec: 1, newClipId: 't1b' });
  });

  it('silenceCut WITH a following transition and a rippled clip after it', () => {
    expectRoundtrip(richDoc(), {
      op: 'silenceCut',
      clipId: 'c1',
      keepRegions: [
        { sourceInSec: 0.5, sourceOutSec: 1.5 },
        { sourceInSec: 2, sourceOutSec: 3 },
        { sourceInSec: 4, sourceOutSec: 4.8 },
      ],
      newClipIds: ['c1b', 'c1c'],
    });
  });

  it('silenceCut of the last clip, one kept window', () => {
    expectRoundtrip(richDoc(), {
      op: 'silenceCut',
      clipId: 'c2',
      keepRegions: [{ sourceInSec: 1, sourceOutSec: 3 }],
      newClipIds: [],
    });
  });

  it('addEffect (append)', () => {
    expectRoundtrip(richDoc(), {
      op: 'addEffect',
      clipId: 'c1',
      effect: { type: 'speed', factor: 2 },
    });
  });

  it('addEffect (at index, among existing effects)', () => {
    const pre = applyOps(richDoc(), [
      { op: 'addEffect', clipId: 'c1', effect: { type: 'speed', factor: 2 } },
      { op: 'addEffect', clipId: 'c1', effect: { type: 'volume', gain: 0.5 } },
    ]);
    expectRoundtrip(pre, {
      op: 'addEffect',
      clipId: 'c1',
      effect: { type: 'fadeIn', durationSec: 1 },
      index: 1,
    });
  });

  it('removeEffect', () => {
    const pre = applyOps(richDoc(), [
      { op: 'addEffect', clipId: 'c1', effect: { type: 'speed', factor: 2 } },
      { op: 'addEffect', clipId: 'c1', effect: { type: 'volume', gain: 0.5 } },
    ]);
    expectRoundtrip(pre, { op: 'removeEffect', clipId: 'c1', index: 0 });
  });

  it('setTransform on a clip with NO prior transform (inverse clears)', () => {
    expectRoundtrip(richDoc(), { op: 'setTransform', clipId: 'c1', transform: { scale: 2 } });
  });

  it('setTransform on a clip WITH a prior transform (inverse restores it)', () => {
    const pre = applyOp(richDoc(), {
      op: 'setTransform',
      clipId: 'c1',
      transform: { scale: 2, x: 0.25 },
    });
    expectRoundtrip(pre, {
      op: 'setTransform',
      clipId: 'c1',
      transform: { x: 0.75, opacity: 0.5 },
    });
  });

  it('setTransform adding a fit to a clip WITHOUT one (undo drops the fit)', () => {
    const pre = applyOp(richDoc(), { op: 'setTransform', clipId: 'c1', transform: { x: 0.2 } });
    expectRoundtrip(pre, { op: 'setTransform', clipId: 'c1', transform: { fit: 'cover' } });
  });

  it('setTransform with an explicit undefined keeps the stored value', () => {
    const pre = applyOp(richDoc(), {
      op: 'setTransform',
      clipId: 'c1',
      transform: { fit: 'cover' },
    });
    const after = applyOp(pre, {
      op: 'setTransform',
      clipId: 'c1',
      transform: { fit: undefined, x: 0 },
    });
    expect(after.tracks[0]?.clips[0]?.transform).toMatchObject({ fit: 'cover', x: 0 });
  });

  it('clearTransform on a clip with a transform (inverse restores it)', () => {
    const pre = applyOp(richDoc(), { op: 'setTransform', clipId: 'c1', transform: { scale: 3 } });
    expectRoundtrip(pre, { op: 'clearTransform', clipId: 'c1' });
  });

  it('clearTransform on a clip with no transform (no-op round-trip)', () => {
    expectRoundtrip(richDoc(), { op: 'clearTransform', clipId: 'c1' });
  });

  it('addTransition (fresh)', () => {
    expectRoundtrip(richDoc(), {
      op: 'addTransition',
      trackId: 'v0',
      transition: { afterClipId: 'c2', kind: 'wipeleft', durationSec: 0.5 },
    });
  });

  it('addTransition REPLACING an existing one restores the prior', () => {
    expectRoundtrip(richDoc(), {
      op: 'addTransition',
      trackId: 'v0',
      transition: { afterClipId: 'c1', kind: 'circleopen', durationSec: 2 },
    });
  });

  it('removeTransition (existing)', () => {
    expectRoundtrip(richDoc(), { op: 'removeTransition', trackId: 'v0', afterClipId: 'c1' });
  });

  it('setSplitEdit on a straight cut (undo leaves no field behind)', () => {
    const pre = richDoc();
    expectRoundtrip(pre, { op: 'setSplitEdit', clipId: 'c2', pictureOffsetSec: -0.8 });
    expect(JSON.stringify(pre)).not.toContain('pictureOffsetSec');
  });

  it('setSplitEdit changing an existing one restores it', () => {
    const pre = applyOp(richDoc(), { op: 'setSplitEdit', clipId: 'c2', pictureOffsetSec: 0.5 });
    expectRoundtrip(pre, { op: 'setSplitEdit', clipId: 'c2', pictureOffsetSec: -1.2 });
  });

  it('setSplitEdit null (back to straight) restores the split edit', () => {
    const pre = applyOp(richDoc(), { op: 'setSplitEdit', clipId: 'c2', pictureOffsetSec: 0.5 });
    expectRoundtrip(pre, { op: 'setSplitEdit', clipId: 'c2', pictureOffsetSec: null });
  });

  it('removeClip, splitClip and silenceCut of a clip with a split edit', () => {
    const pre = applyOp(richDoc(), { op: 'setSplitEdit', clipId: 'c2', pictureOffsetSec: -0.8 });
    expectRoundtrip(pre, { op: 'removeClip', clipId: 'c2' });
    expectRoundtrip(pre, { op: 'splitClip', clipId: 'c2', atSec: 7, newClipId: 'c2b' });
    expectRoundtrip(pre, {
      op: 'silenceCut',
      clipId: 'c2',
      keepRegions: [
        { sourceInSec: 0, sourceOutSec: 1 },
        { sourceInSec: 2, sourceOutSec: 4 },
      ],
      newClipIds: ['c2b'],
    });
  });

  it('removeTransition (nonexistent — no-op round-trip)', () => {
    expectRoundtrip(richDoc(), { op: 'removeTransition', trackId: 'v0', afterClipId: 'c2' });
  });
});

describe('invertOp — LIFO sequence undo (mirrors the op-log undo path)', () => {
  it('undoing a sequence of ops in reverse restores the start state', () => {
    const start = richDoc();
    const ops: CompositionOp[] = [
      { op: 'setTransform', clipId: 'c1', transform: { scale: 2 } },
      { op: 'splitClip', clipId: 'c1', atSec: 2, newClipId: 'c1b' },
      { op: 'moveClip', clipId: 't1', toTrackId: 'v0' },
      { op: 'addEffect', clipId: 'c2', effect: { type: 'fadeOut', durationSec: 1 } },
      { op: 'removeTrack', trackId: 'a0' },
    ];

    // Apply forward, capturing each op's inverse against the state it saw.
    let state = start;
    const inverses: CompositionOp[][] = [];
    for (const op of ops) {
      inverses.push(invertOp(state, op));
      state = applyOp(state, op);
    }

    // Undo in reverse (LIFO), exactly as popping op-log entries would.
    let undone = state;
    for (let i = inverses.length - 1; i >= 0; i--) {
      const inv = inverses[i];
      if (inv) undone = applyOps(undone, inv);
    }

    expect(undone).toEqual(start);
  });
});

describe('new op-vocabulary arms', () => {
  it('addTrack with index inserts at the z-order position', () => {
    const comp = applyOp(richDoc(), { op: 'addTrack', track: videoTrack({ id: 'vX' }), index: 1 });
    expect(comp.tracks.map((t) => t.id)).toEqual(['v0', 'vX', 'v1', 'a0']);
  });

  it('addTrack index clamps out-of-range values', () => {
    const comp = applyOp(richDoc(), { op: 'addTrack', track: videoTrack({ id: 'vX' }), index: 99 });
    expect(comp.tracks.map((t) => t.id)).toEqual(['v0', 'v1', 'a0', 'vX']);
  });

  it('clearTransform removes the transform field', () => {
    const withTransform = applyOp(richDoc(), {
      op: 'setTransform',
      clipId: 'c1',
      transform: { scale: 2 },
    });
    const cleared = applyOp(withTransform, { op: 'clearTransform', clipId: 'c1' });
    const clip = cleared.tracks[0]?.clips.find((c) => c.id === 'c1');
    expect(clip?.transform).toBeUndefined();
  });

  it('clearTransform throws on a missing clip', () => {
    expect(() => applyOp(richDoc(), { op: 'clearTransform', clipId: 'nope' })).toThrow();
  });

  it('a split edit stays on the first part when its clip is split or silence-cut', () => {
    const pre = applyOp(richDoc(), { op: 'setSplitEdit', clipId: 'c2', pictureOffsetSec: -0.8 });
    const offsets = (doc: Composition): Record<string, number | undefined> =>
      Object.fromEntries(
        (doc.tracks[0]?.clips ?? []).map((c) => [
          c.id,
          c.kind === 'media' ? c.pictureOffsetSec : undefined,
        ]),
      );
    expect(
      offsets(applyOp(pre, { op: 'splitClip', clipId: 'c2', atSec: 7, newClipId: 'c2b' })),
    ).toEqual({ c1: undefined, c2: -0.8, c2b: undefined });
    const cut = applyOp(pre, {
      op: 'silenceCut',
      clipId: 'c2',
      keepRegions: [
        { sourceInSec: 0, sourceOutSec: 1 },
        { sourceInSec: 2, sourceOutSec: 4 },
      ],
      newClipIds: ['c2b'],
    });
    expect(offsets(cut)).toEqual({ c1: undefined, c2: -0.8, c2b: undefined });
  });

  it('setSplitEdit refuses a text clip and an offset past the limit', () => {
    expect(() =>
      applyOp(richDoc(), { op: 'setSplitEdit', clipId: 't1', pictureOffsetSec: 0.5 }),
    ).toThrow(/media clip/);
    expect(() =>
      applyOp(richDoc(), { op: 'setSplitEdit', clipId: 'c2', pictureOffsetSec: -11 }),
    ).toThrow();
  });
});

describe('invertOp — clips carrying effects + a transform (no silent data loss)', () => {
  // A clip with a transform and a non-trivial effect stack is where a sloppy
  // inverse would quietly drop data; structuredClone + deep-equal must catch it.
  function decoratedDoc(): Composition {
    return applyOps(richDoc(), [
      { op: 'setTransform', clipId: 'c1', transform: { scale: 1.5, x: 0.4, opacity: 0.8 } },
      { op: 'addEffect', clipId: 'c1', effect: { type: 'speed', factor: 1.5 } },
      { op: 'addEffect', clipId: 'c1', effect: { type: 'fadeIn', durationSec: 0.5 } },
    ]);
  }

  it('splitClip preserves effects + transform on both halves through the round-trip', () => {
    expectRoundtrip(decoratedDoc(), { op: 'splitClip', clipId: 'c1', atSec: 2, newClipId: 'c1b' });
  });

  it('silenceCut restores the fades it dropped from the sub-clips', () => {
    expectRoundtrip(
      applyOps(decoratedDoc(), [
        { op: 'addEffect', clipId: 'c1', effect: { type: 'fadeOut', durationSec: 0.5 } },
      ]),
      {
        op: 'silenceCut',
        clipId: 'c1',
        keepRegions: [
          { sourceInSec: 0, sourceOutSec: 2 },
          { sourceInSec: 3, sourceOutSec: 5 },
        ],
        newClipIds: ['c1b'],
      },
    );
  });

  it('moveClip across tracks preserves effects + transform + the dropped transition', () => {
    expectRoundtrip(decoratedDoc(), { op: 'moveClip', clipId: 'c1', toTrackId: 'v1' });
  });

  it('removeTrack restores a track whose clips carry effects + transforms', () => {
    expectRoundtrip(decoratedDoc(), { op: 'removeTrack', trackId: 'v0' });
  });
});

describe('invertOp — array-order edge cases (regressions)', () => {
  // A track carrying MORE THAN ONE transition, where the one we disturb is not
  // last in the array. A non-canonical inverse would re-append it and fail the
  // deep-equal round-trip.
  function multiTransitionDoc(): Composition {
    return applyOps(emptyComposition(), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      { op: 'addTrack', track: videoTrack({ id: 'v1' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'c1', mediaId: M, sourceOutSec: 4, startSec: 0 }),
      },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'c2', mediaId: M, sourceOutSec: 4, startSec: 4 }),
      },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'c3', mediaId: M, sourceOutSec: 4, startSec: 8 }),
      },
      {
        op: 'addTransition',
        trackId: 'v0',
        transition: { afterClipId: 'c1', kind: 'fade', durationSec: 1 },
      },
      {
        op: 'addTransition',
        trackId: 'v0',
        transition: { afterClipId: 'c2', kind: 'wipeleft', durationSec: 1 },
      },
    ]);
  }

  it('removeClip of a clip whose transition is NOT last in the array', () => {
    expectRoundtrip(multiTransitionDoc(), { op: 'removeClip', clipId: 'c1' });
  });

  it('moveClip (cross-track) of a clip whose transition is not last', () => {
    expectRoundtrip(multiTransitionDoc(), { op: 'moveClip', clipId: 'c1', toTrackId: 'v1' });
  });

  it('splitClip of a clip whose transition is not last', () => {
    expectRoundtrip(multiTransitionDoc(), {
      op: 'splitClip',
      clipId: 'c1',
      atSec: 2,
      newClipId: 'c1b',
    });
  });

  it('addTransition replacing one that is not last', () => {
    expectRoundtrip(multiTransitionDoc(), {
      op: 'addTransition',
      trackId: 'v0',
      transition: { afterClipId: 'c1', kind: 'circleopen', durationSec: 2 },
    });
  });

  // Two clips sharing a startSec on one track — a startSec-only sort would flip
  // their relative order when one is removed and re-added.
  function equalStartDoc(): Composition {
    return applyOps(emptyComposition(), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      { op: 'addTrack', track: videoTrack({ id: 'v1' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'ca', mediaId: M, sourceOutSec: 3, startSec: 0 }),
      },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'cb', mediaId: M, sourceOutSec: 3, startSec: 0 }),
      },
    ]);
  }

  it('removeClip of one of two equal-startSec siblings', () => {
    expectRoundtrip(equalStartDoc(), { op: 'removeClip', clipId: 'ca' });
  });

  it('moveClip (cross-track) of one of two equal-startSec siblings', () => {
    expectRoundtrip(equalStartDoc(), { op: 'moveClip', clipId: 'ca', toTrackId: 'v1' });
  });
});
