import { describe, expect, it } from 'vitest';
import {
  type CompositionOp,
  type CompositionOpKind,
  CompositionOpSchema,
  mediaClip,
  textClip,
  videoTrack,
} from '../src/timeline/ops.js';
import type { MediaId } from '../src/timeline/schema.js';

const M = 'm_aaaaaaaaaaaa' as MediaId;

// One valid sample per op kind. The `Record<CompositionOpKind, ...>` type makes
// this exhaustive at COMPILE time: add a new op kind and this map fails to type
// until a sample exists, which the parse test below then exercises — so the
// runtime schema can never silently fall behind the hand-written union.
const SAMPLES: Record<CompositionOpKind, CompositionOp> = {
  setCanvas: {
    op: 'setCanvas',
    width: 1280,
    height: 720,
    fps: 24,
    background: 'white',
    fit: 'cover',
  },
  addTrack: { op: 'addTrack', track: videoTrack({ id: 'v0' }), index: 1 },
  removeTrack: { op: 'removeTrack', trackId: 'v0' },
  addClip: {
    op: 'addClip',
    trackId: 'v0',
    clip: mediaClip({ id: 'c1', mediaId: M, sourceOutSec: 4, startSec: 0 }),
  },
  removeClip: { op: 'removeClip', clipId: 'c1' },
  moveClip: { op: 'moveClip', clipId: 'c1', startSec: 2, toTrackId: 'v1' },
  updateClips: {
    op: 'updateClips',
    trackId: 'captions',
    remove: ['t1'],
    move: [{ clipId: 't2', startSec: 1.5 }],
    add: [textClip({ id: 't1', text: 'Hi', startSec: 0, durationSec: 1 })],
  },
  setTrim: { op: 'setTrim', clipId: 'c1', sourceInSec: 1, sourceOutSec: 3 },
  setDuration: { op: 'setDuration', clipId: 't1', durationSec: 5 },
  setText: { op: 'setText', clipId: 't1', text: 'Hi', style: { fontSize: 72, background: null } },
  splitClip: { op: 'splitClip', clipId: 'c1', atSec: 2, newClipId: 'c1b' },
  silenceCut: {
    op: 'silenceCut',
    clipId: 'c1',
    keepRegions: [
      { sourceInSec: 0, sourceOutSec: 1.5 },
      { sourceInSec: 2, sourceOutSec: 4 },
    ],
    newClipIds: ['c1b'],
  },
  addEffect: { op: 'addEffect', clipId: 'c1', effect: { type: 'speed', factor: 2 }, index: 0 },
  removeEffect: { op: 'removeEffect', clipId: 'c1', index: 0 },
  setTransform: {
    op: 'setTransform',
    clipId: 'c1',
    transform: { fit: 'cover', scale: 2, x: 0.25, motion: { scale: 1.2, fromSec: 0, toSec: 3 } },
  },
  clearTransform: { op: 'clearTransform', clipId: 'c1' },
  addTransition: {
    op: 'addTransition',
    trackId: 'v0',
    transition: { afterClipId: 'c1', kind: 'fade', durationSec: 1 },
  },
  setSplitEdit: { op: 'setSplitEdit', clipId: 'c2', pictureOffsetSec: -0.8 },
  removeTransition: { op: 'removeTransition', trackId: 'v0', afterClipId: 'c1' },
  setLoudness: { op: 'setLoudness', targetLufs: -14 },
};

describe('CompositionOpSchema', () => {
  it.each(Object.entries(SAMPLES))('accepts a valid %s op byte-stably', (_kind, op) => {
    expect(CompositionOpSchema.parse(op)).toEqual(op);
  });

  it('rejects an unknown op kind', () => {
    expect(() => CompositionOpSchema.parse({ op: 'teleport', clipId: 'c1' })).toThrow();
  });

  it('rejects a known op missing a required field', () => {
    expect(() => CompositionOpSchema.parse({ op: 'removeClip' })).toThrow();
  });

  it('rejects an op with a malformed nested payload', () => {
    expect(() =>
      CompositionOpSchema.parse({
        op: 'addClip',
        trackId: 'v0',
        clip: { kind: 'media', id: 'c1', mediaId: 'not-a-media-id', sourceOutSec: 4, startSec: 0 },
      }),
    ).toThrow();
  });
});
