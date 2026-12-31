import { z } from 'zod';
import {
  type Clip,
  ClipSchema,
  type ColorClip,
  ColorClipSchema,
  type Composition,
  CompositionSchema,
  clipDuration,
  clipEndSec,
  type Effect,
  EffectSchema,
  type Fit,
  FitSchema,
  MAX_SPLIT_EDIT_SEC,
  type MediaClip,
  MediaClipSchema,
  MotionSchema,
  makeClipId,
  makeTrackId,
  TargetLufsSchema,
  type TextClip,
  TextClipSchema,
  type TextStyle,
  TextStylePatchSchema,
  TextStyleSchema,
  type TextWord,
  TextWordsSchema,
  type Track,
  TrackSchema,
  type Transform,
  TransformSchema,
  type Transition,
  TransitionSchema,
} from './composition.js';
import type { MediaId } from './schema.js';

/** A window of a media clip's source, in source seconds. */
export const SourceRangeSchema = z.object({
  sourceInSec: z.number().nonnegative(),
  sourceOutSec: z.number().positive(),
});
export type SourceRange = z.infer<typeof SourceRangeSchema>;

/**
 * Declarative, reversible-by-history edit operations on a CompositionDoc. The
 * SAME op set is what a human's UI drag handlers and the agent's tools both
 * dispatch, so "human moved clip X" and "agent moved clip X" are one code path.
 *
 * Ops that create entities carry the new id (callers mint it via `makeClipId`/
 * `makeTrackId`) so `applyOp` stays a PURE function — no randomness, no clock —
 * and tests assert the resulting document deterministically.
 */
export type CompositionOp =
  | {
      op: 'setCanvas';
      width?: number;
      height?: number;
      fps?: number;
      background?: string;
      fit?: Fit;
    }
  | { op: 'addTrack'; track: Track; index?: number }
  | { op: 'removeTrack'; trackId: string }
  | { op: 'addClip'; trackId: string; clip: Clip }
  | { op: 'removeClip'; clipId: string }
  | { op: 'moveClip'; clipId: string; startSec?: number; toTrackId?: string }
  | {
      /** Change many clips of one track in one step: a cut moves every caption
       *  after it, and an op for each would copy and check the document each
       *  time. A clip both removed and added is replaced. */
      op: 'updateClips';
      trackId: string;
      remove: string[];
      move: { clipId: string; startSec: number }[];
      add: Clip[];
    }
  | { op: 'setTrim'; clipId: string; sourceInSec?: number; sourceOutSec?: number }
  | { op: 'setDuration'; clipId: string; durationSec: number }
  | {
      op: 'setText';
      clipId: string;
      text?: string;
      /** The words' timings, or null to drop them; a text change without them
       *  drops them too, since they spell the old text. */
      words?: TextWord[] | null;
      /** When its pop-in started (see `TextClip.popStartSec`). Null or a text
       *  change without a new origin drops the previous origin. */
      popStartSec?: number | null;
      /** Whether it is a title, not a caption (see `TextClip.title`). */
      title?: boolean;
      style?: z.input<typeof TextStylePatchSchema>;
      /** Replace the whole style instead of merging (how undo restores it). */
      replaceStyle?: boolean;
    }
  | { op: 'splitClip'; clipId: string; atSec: number; newClipId: string }
  | { op: 'silenceCut'; clipId: string; keepRegions: SourceRange[]; newClipIds: string[] }
  | { op: 'addEffect'; clipId: string; effect: Effect; index?: number }
  | { op: 'removeEffect'; clipId: string; index: number }
  | { op: 'setTransform'; clipId: string; transform: Partial<Transform> }
  | { op: 'clearTransform'; clipId: string }
  | { op: 'addTransition'; trackId: string; transition: Transition }
  | { op: 'removeTransition'; trackId: string; afterClipId: string }
  | {
      op: 'setSplitEdit';
      /** The incoming media clip: the split edit is on the cut into it. */
      clipId: string;
      /** See `MediaClip.pictureOffsetSec`; null (or 0) makes the cut straight again. */
      pictureOffsetSec: number | null;
    }
  | { op: 'setLoudness'; targetLufs: number | null };

export type CompositionOpKind = CompositionOp['op'];

/**
 * `Partial<Transform>` for `setTransform` — every field optional and WITHOUT a
 * default. `TransformSchema.partial()` would still re-inflate omitted fields to
 * their defaults, so a stored partial op like `{ scale: 2 }` would round-trip
 * into a full transform and silently change what the op overwrites on redo.
 */
const PartialTransformSchema = z.object({
  fit: FitSchema.optional(),
  scale: z.number().positive().optional(),
  x: z.number().optional(),
  y: z.number().optional(),
  motion: MotionSchema.optional(),
  rotationDeg: z.number().optional(),
  opacity: z.number().min(0).max(1).optional(),
});

/**
 * Runtime validator for a `CompositionOp`, used to validate ops read back from
 * the persisted op-log. Kept structurally in lockstep with the hand-written
 * `CompositionOp` union above; `tests/composition-op-schema.test.ts` parses an
 * exhaustive sample of every op kind so the two cannot silently drift.
 */
export const CompositionOpSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('setCanvas'),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    fps: z.number().positive().optional(),
    background: z.string().optional(),
    fit: FitSchema.optional(),
  }),
  z.object({
    op: z.literal('addTrack'),
    track: TrackSchema,
    index: z.number().int().nonnegative().optional(),
  }),
  z.object({ op: z.literal('removeTrack'), trackId: z.string() }),
  z.object({ op: z.literal('addClip'), trackId: z.string(), clip: ClipSchema }),
  z.object({ op: z.literal('removeClip'), clipId: z.string() }),
  z.object({
    op: z.literal('moveClip'),
    clipId: z.string(),
    startSec: z.number().optional(),
    toTrackId: z.string().optional(),
  }),
  z.object({
    op: z.literal('updateClips'),
    trackId: z.string(),
    remove: z.array(z.string()),
    move: z.array(z.object({ clipId: z.string(), startSec: z.number() })),
    add: z.array(ClipSchema),
  }),
  z.object({
    op: z.literal('setTrim'),
    clipId: z.string(),
    sourceInSec: z.number().optional(),
    sourceOutSec: z.number().optional(),
  }),
  z.object({ op: z.literal('setDuration'), clipId: z.string(), durationSec: z.number() }),
  z.object({
    op: z.literal('setText'),
    clipId: z.string(),
    text: z.string().min(1).optional(),
    words: TextWordsSchema.nullable().optional(),
    popStartSec: z.number().max(0).nullable().optional(),
    title: z.boolean().optional(),
    style: TextStylePatchSchema.optional(),
    replaceStyle: z.boolean().optional(),
  }),
  z.object({
    op: z.literal('splitClip'),
    clipId: z.string(),
    atSec: z.number(),
    newClipId: z.string(),
  }),
  z.object({
    op: z.literal('silenceCut'),
    clipId: z.string(),
    keepRegions: z.array(SourceRangeSchema).min(1),
    newClipIds: z.array(z.string().min(1)),
  }),
  z.object({
    op: z.literal('addEffect'),
    clipId: z.string(),
    effect: EffectSchema,
    index: z.number().int().nonnegative().optional(),
  }),
  z.object({
    op: z.literal('removeEffect'),
    clipId: z.string(),
    index: z.number().int().nonnegative(),
  }),
  z.object({
    op: z.literal('setTransform'),
    clipId: z.string(),
    transform: PartialTransformSchema,
  }),
  z.object({ op: z.literal('clearTransform'), clipId: z.string() }),
  z.object({ op: z.literal('addTransition'), trackId: z.string(), transition: TransitionSchema }),
  z.object({ op: z.literal('removeTransition'), trackId: z.string(), afterClipId: z.string() }),
  z.object({
    op: z.literal('setSplitEdit'),
    clipId: z.string(),
    pictureOffsetSec: z.number().min(-MAX_SPLIT_EDIT_SEC).max(MAX_SPLIT_EDIT_SEC).nullable(),
  }),
  z.object({ op: z.literal('setLoudness'), targetLufs: TargetLufsSchema.nullable() }),
]);

/** Thrown when an op references a missing entity or violates a clip invariant. */
export class CompositionOpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CompositionOpError';
  }
}

function requireTrack(comp: Composition, trackId: string): Track {
  const track = comp.tracks.find((t) => t.id === trackId);
  if (!track) throw new CompositionOpError(`No track "${trackId}" in composition.`);
  return track;
}

function locateClip(
  comp: Composition,
  clipId: string,
): { track: Track; index: number; clip: Clip } {
  for (const track of comp.tracks) {
    const index = track.clips.findIndex((c) => c.id === clipId);
    const clip = track.clips[index];
    if (index !== -1 && clip) return { track, index, clip };
  }
  throw new CompositionOpError(`No clip "${clipId}" in composition.`);
}

/** Keep a track's clips ordered by timeline start so "the next clip" (for
 *  transitions and sequencing) is unambiguous. Stable for equal starts. */
function sortClips(track: Track): void {
  track.clips.sort((a, b) => a.startSec - b.startSec);
}

/**
 * Apply one op to a composition, returning a NEW validated composition. Pure: it
 * deep-clones, mutates the clone, and re-parses through `CompositionSchema` so
 * the result is always a valid document (the always-valid invariant). Throws
 * `CompositionOpError` for missing entities or illegal clip mutations.
 */
export function applyOp(comp: Composition, op: CompositionOp): Composition {
  const draft: Composition = structuredClone(comp);

  switch (op.op) {
    case 'setCanvas': {
      if (op.width !== undefined) draft.width = op.width;
      if (op.height !== undefined) draft.height = op.height;
      if (op.fps !== undefined) draft.fps = op.fps;
      if (op.background !== undefined) draft.background = op.background;
      if (op.fit !== undefined) draft.fit = op.fit;
      break;
    }
    case 'addTrack': {
      if (draft.tracks.some((t) => t.id === op.track.id)) {
        throw new CompositionOpError(`Track "${op.track.id}" already exists.`);
      }
      const track = TrackSchema.parse(op.track);
      if (op.index === undefined) {
        draft.tracks.push(track);
      } else {
        // Clamp into range and insert at z-order position (used by undo to
        // restore a removed track at its original index).
        draft.tracks.splice(Math.max(0, Math.min(op.index, draft.tracks.length)), 0, track);
      }
      break;
    }
    case 'removeTrack': {
      const before = draft.tracks.length;
      draft.tracks = draft.tracks.filter((t) => t.id !== op.trackId);
      if (draft.tracks.length === before) {
        throw new CompositionOpError(`No track "${op.trackId}" to remove.`);
      }
      break;
    }
    case 'addClip': {
      const track = requireTrack(draft, op.trackId);
      const clip = parseClip(op.clip);
      if (locate(draft, clip.id)) {
        throw new CompositionOpError(`Clip "${clip.id}" already exists.`);
      }
      track.clips.push(clip);
      sortClips(track);
      break;
    }
    case 'removeClip': {
      const { track } = locateClip(draft, op.clipId);
      track.clips = track.clips.filter((c) => c.id !== op.clipId);
      track.transitions = track.transitions.filter((t) => t.afterClipId !== op.clipId);
      break;
    }
    case 'moveClip': {
      const { track, clip } = locateClip(draft, op.clipId);
      if (op.startSec !== undefined) {
        if (op.startSec < 0) throw new CompositionOpError('startSec cannot be negative.');
        clip.startSec = op.startSec;
      }
      if (op.toTrackId !== undefined && op.toTrackId !== track.id) {
        const target = requireTrack(draft, op.toTrackId);
        track.clips = track.clips.filter((c) => c.id !== clip.id);
        track.transitions = track.transitions.filter((t) => t.afterClipId !== clip.id);
        target.clips.push(clip);
        sortClips(target);
      }
      sortClips(track);
      break;
    }
    case 'updateClips': {
      const track = requireTrack(draft, op.trackId);
      const byId = new Map(track.clips.map((c) => [c.id, c]));
      const requireClip = (clipId: string): Clip => {
        const clip = byId.get(clipId);
        if (!clip) throw new CompositionOpError(`No clip "${clipId}" on track "${track.id}".`);
        return clip;
      };
      for (const { clipId, startSec } of op.move) {
        if (startSec < 0) throw new CompositionOpError('startSec cannot be negative.');
        requireClip(clipId).startSec = startSec;
      }
      for (const clipId of op.remove) {
        requireClip(clipId);
        byId.delete(clipId);
      }
      track.clips = [...byId.values()];
      const taken = new Set(draft.tracks.flatMap((t) => t.clips).map((c) => c.id));
      for (const added of op.add) {
        const clip = parseClip(added);
        if (taken.has(clip.id)) throw new CompositionOpError(`Clip "${clip.id}" already exists.`);
        taken.add(clip.id);
        track.clips.push(clip);
      }
      track.transitions = track.transitions.filter((t) =>
        track.clips.some((c) => c.id === t.afterClipId),
      );
      sortClips(track);
      break;
    }
    case 'setTrim': {
      const { clip } = locateClip(draft, op.clipId);
      if (clip.kind !== 'media') {
        throw new CompositionOpError(`setTrim only applies to media clips, not "${clip.kind}".`);
      }
      const inSec = op.sourceInSec ?? clip.sourceInSec;
      const outSec = op.sourceOutSec ?? clip.sourceOutSec;
      if (inSec < 0) throw new CompositionOpError('sourceInSec cannot be negative.');
      if (outSec <= inSec) {
        throw new CompositionOpError(
          `sourceOutSec (${outSec}) must be greater than sourceInSec (${inSec}).`,
        );
      }
      clip.sourceInSec = inSec;
      clip.sourceOutSec = outSec;
      break;
    }
    case 'setDuration': {
      const { clip } = locateClip(draft, op.clipId);
      if (clip.kind === 'media') {
        throw new CompositionOpError(
          'setDuration applies to text/color clips; trim media clips instead.',
        );
      }
      if (op.durationSec <= 0) throw new CompositionOpError('durationSec must be positive.');
      clip.durationSec = op.durationSec;
      break;
    }
    case 'setText': {
      const { clip } = locateClip(draft, op.clipId);
      if (clip.kind !== 'text') {
        throw new CompositionOpError(`setText only applies to text clips, not "${clip.kind}".`);
      }
      const isTextChanged = op.text !== undefined && op.text !== clip.text;
      if (op.words !== undefined) {
        if (op.words === null) delete clip.words;
        else clip.words = op.words;
      } else if (isTextChanged) {
        delete clip.words;
      }
      if (op.text !== undefined) clip.text = op.text;
      if (op.popStartSec === null) delete clip.popStartSec;
      else if (op.popStartSec !== undefined) clip.popStartSec = op.popStartSec;
      else if (isTextChanged) delete clip.popStartSec;
      if (op.title) clip.title = true;
      else if (op.title === false) delete clip.title;
      if (op.style) {
        // Skip keys present but undefined, as setTransform does: the op log's
        // JSON drops them, so a redo after a reload wouldn't apply them either.
        // `null` stays: it clears the background.
        const set = Object.fromEntries(
          Object.entries(op.style).filter(([, value]) => value !== undefined),
        );
        const style: Record<string, unknown> = op.replaceStyle ? set : { ...clip.style, ...set };
        // A font, outline or shadow set to null goes back to the default, which
        // the stored style leaves out.
        for (const key of [
          'fontFamily',
          'fontWeight',
          'outline',
          'shadow',
          'highlight',
          'baselineY',
        ]) {
          if (style[key] === null) delete style[key];
        }
        clip.style = TextStyleSchema.parse(style);
      }
      break;
    }
    case 'splitClip': {
      splitClipInDraft(draft, op.clipId, op.atSec, op.newClipId);
      break;
    }
    case 'silenceCut': {
      silenceCutInDraft(draft, op.clipId, op.keepRegions, op.newClipIds);
      break;
    }
    case 'addEffect': {
      const { clip } = locateClip(draft, op.clipId);
      const effect = op.effect;
      const at = op.index ?? clip.effects.length;
      clip.effects.splice(Math.max(0, Math.min(at, clip.effects.length)), 0, effect);
      break;
    }
    case 'removeEffect': {
      const { clip } = locateClip(draft, op.clipId);
      if (op.index < 0 || op.index >= clip.effects.length) {
        throw new CompositionOpError(
          `Effect index ${op.index} out of range (0..${clip.effects.length - 1}).`,
        );
      }
      clip.effects.splice(op.index, 1);
      break;
    }
    case 'setTransform': {
      const { clip } = locateClip(draft, op.clipId);
      const base = clip.transform ?? TransformSchema.parse({});
      // Skip keys present but undefined: a spread would let `fit: undefined`
      // wipe a stored override that the op never meant to touch.
      const set = Object.fromEntries(
        Object.entries(op.transform).filter(([, value]) => value !== undefined),
      );
      clip.transform = { ...base, ...set };
      break;
    }
    case 'clearTransform': {
      const { clip } = locateClip(draft, op.clipId);
      // Back to "no transform" (the inverse of a setTransform that created one).
      delete clip.transform;
      break;
    }
    case 'addTransition': {
      const track = requireTrack(draft, op.trackId);
      if (!track.clips.some((c) => c.id === op.transition.afterClipId)) {
        throw new CompositionOpError(
          `Cannot add transition after "${op.transition.afterClipId}" — no such clip on track "${op.trackId}".`,
        );
      }
      track.transitions = track.transitions.filter(
        (t) => t.afterClipId !== op.transition.afterClipId,
      );
      track.transitions.push(TransitionSchema.parse(op.transition));
      break;
    }
    case 'removeTransition': {
      const track = requireTrack(draft, op.trackId);
      track.transitions = track.transitions.filter((t) => t.afterClipId !== op.afterClipId);
      break;
    }
    case 'setSplitEdit': {
      const { clip } = locateClip(draft, op.clipId);
      if (clip.kind !== 'media') {
        throw new CompositionOpError(
          `A split edit needs a media clip on each side of the cut; "${op.clipId}" is a ${clip.kind} clip.`,
        );
      }
      // Absent, not 0, for a straight cut: undo must give back the same document.
      if (op.pictureOffsetSec === null || op.pictureOffsetSec === 0) delete clip.pictureOffsetSec;
      else clip.pictureOffsetSec = op.pictureOffsetSec;
      break;
    }
    case 'setLoudness':
      draft.loudness = op.targetLufs === null ? null : { targetLufs: op.targetLufs };
      break;
    default: {
      const _exhaustive: never = op;
      throw new CompositionOpError(`Unknown op: ${JSON.stringify(_exhaustive)}`);
    }
  }

  canonicalizeTracks(draft);
  return CompositionSchema.parse(draft);
}

/**
 * Put every track into a canonical array order — clips by (startSec, then id),
 * transitions by afterClipId — so two documents with identical CONTENT always
 * compare deep-equal regardless of the op history that built them. Array order is
 * otherwise semantically irrelevant: the export compiler keys transitions by
 * afterClipId and rejects overlapping (equal-start) clips, so nothing downstream
 * depends on it. Canonicalizing here is what makes the op-log reversible — undo
 * (apply an op's inverse) lands back on a byte-identical document instead of one
 * that merely has the same clips in a different array slot.
 */
function canonicalizeTracks(comp: Composition): void {
  const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  for (const track of comp.tracks) {
    track.clips.sort((a, b) => a.startSec - b.startSec || byString(a.id, b.id));
    track.transitions.sort((a, b) => byString(a.afterClipId, b.afterClipId));
  }
}

/** Fold a sequence of ops left-to-right. */
export function applyOps(comp: Composition, ops: CompositionOp[]): Composition {
  return ops.reduce(applyOp, comp);
}

/**
 * Compute the inverse of `op` against the PRE-state `comp`: the op(s) that,
 * applied to the post-op document, restore `comp` exactly. Pure — it only reads
 * `comp` (capturing whatever the op overwrites or drops) and returns new ops; it
 * never mutates. This is what makes the doc op-log reversible: a writer records
 * `invertOp(current, op)` alongside the op, and undo replays the inverse.
 *
 * Assumes `op` is applicable to `comp` (the caller applies it immediately after).
 * It locates the entities it must capture and throws `CompositionOpError` if they
 * are missing — the same failure `applyOp` would raise. For ops `applyOp` would
 * reject on a *value* check (e.g. a degenerate trim), the inverse is harmless and
 * simply discarded when `applyOp` throws.
 */
export function invertOp(comp: Composition, op: CompositionOp): CompositionOp[] {
  switch (op.op) {
    case 'setCanvas':
      // Restore only the fields this op actually overwrote.
      return [
        {
          op: 'setCanvas',
          ...(op.width !== undefined ? { width: comp.width } : {}),
          ...(op.height !== undefined ? { height: comp.height } : {}),
          ...(op.fps !== undefined ? { fps: comp.fps } : {}),
          ...(op.background !== undefined ? { background: comp.background } : {}),
          ...(op.fit !== undefined ? { fit: comp.fit } : {}),
        },
      ];
    case 'addTrack':
      return [{ op: 'removeTrack', trackId: op.track.id }];
    case 'removeTrack': {
      const index = comp.tracks.findIndex((t) => t.id === op.trackId);
      const track = comp.tracks[index];
      if (!track) throw new CompositionOpError(`No track "${op.trackId}" to invert removal of.`);
      // Re-insert the whole track (clips + transitions) at its original z-index.
      return [{ op: 'addTrack', track: structuredClone(track), index }];
    }
    case 'addClip':
      return [{ op: 'removeClip', clipId: op.clip.id }];
    case 'removeClip': {
      const { track, clip } = locateClip(comp, op.clipId);
      const inverse: CompositionOp[] = [
        { op: 'addClip', trackId: track.id, clip: structuredClone(clip) },
      ];
      // removeClip also drops the transition that followed the clip — restore it.
      for (const t of track.transitions) {
        if (t.afterClipId === op.clipId) {
          inverse.push({ op: 'addTransition', trackId: track.id, transition: structuredClone(t) });
        }
      }
      return inverse;
    }
    case 'moveClip': {
      const { track, clip } = locateClip(comp, op.clipId);
      const inverse: CompositionOp[] = [
        { op: 'moveClip', clipId: op.clipId, startSec: clip.startSec, toTrackId: track.id },
      ];
      // A cross-track move drops any transition that followed the clip on the
      // source track; re-add it after the clip is back.
      if (op.toTrackId !== undefined && op.toTrackId !== track.id) {
        for (const t of track.transitions) {
          if (t.afterClipId === op.clipId) {
            inverse.push({
              op: 'addTransition',
              trackId: track.id,
              transition: structuredClone(t),
            });
          }
        }
      }
      return inverse;
    }
    case 'updateClips': {
      const track = requireTrack(comp, op.trackId);
      const byId = new Map(track.clips.map((c) => [c.id, c]));
      const removed = new Set(op.remove);
      const added = new Set(op.add.map((c) => c.id));
      const inverse: CompositionOp[] = [
        {
          op: 'updateClips',
          trackId: track.id,
          remove: [...added],
          move: op.move.flatMap(({ clipId }) => {
            const clip = byId.get(clipId);
            return clip && !removed.has(clipId) ? [{ clipId, startSec: clip.startSec }] : [];
          }),
          add: op.remove.flatMap((clipId) => {
            const clip = byId.get(clipId);
            return clip ? [structuredClone(clip)] : [];
          }),
        },
      ];
      for (const t of track.transitions) {
        if (removed.has(t.afterClipId) && !added.has(t.afterClipId)) {
          inverse.push({ op: 'addTransition', trackId: track.id, transition: structuredClone(t) });
        }
      }
      return inverse;
    }
    case 'setTrim': {
      const { clip } = locateClip(comp, op.clipId);
      if (clip.kind !== 'media') return []; // applyOp will reject; nothing to invert.
      return [
        {
          op: 'setTrim',
          clipId: op.clipId,
          sourceInSec: clip.sourceInSec,
          sourceOutSec: clip.sourceOutSec,
        },
      ];
    }
    case 'setDuration': {
      const { clip } = locateClip(comp, op.clipId);
      if (clip.kind === 'media') return []; // applyOp will reject.
      return [{ op: 'setDuration', clipId: op.clipId, durationSec: clip.durationSec }];
    }
    case 'setText': {
      const { clip } = locateClip(comp, op.clipId);
      if (clip.kind !== 'text') return []; // applyOp will reject.
      return [
        {
          op: 'setText',
          clipId: op.clipId,
          ...(op.text !== undefined ? { text: clip.text } : {}),
          ...(op.text !== undefined || op.words !== undefined
            ? { words: clip.words ? structuredClone(clip.words) : null }
            : {}),
          ...(op.popStartSec !== undefined || (op.text !== undefined && op.text !== clip.text)
            ? { popStartSec: clip.popStartSec ?? null }
            : {}),
          ...(op.title !== undefined ? { title: clip.title ?? false } : {}),
          ...(op.style ? { style: structuredClone(clip.style), replaceStyle: true } : {}),
        },
      ];
    }
    case 'splitClip': {
      const { track, clip } = locateClip(comp, op.clipId);
      const inverse: CompositionOp[] = [];
      // On split, the transition after the original clip migrates to the new
      // second half. Re-home it to the original, then remove the second half
      // (which drops the migrated copy), then restore the original's extent.
      const moved = track.transitions.find((t) => t.afterClipId === op.clipId);
      if (moved) {
        inverse.push({
          op: 'addTransition',
          trackId: track.id,
          transition: structuredClone(moved),
        });
      }
      inverse.push({ op: 'removeClip', clipId: op.newClipId });
      if (clip.kind === 'media') {
        inverse.push({
          op: 'setTrim',
          clipId: op.clipId,
          sourceInSec: clip.sourceInSec,
          sourceOutSec: clip.sourceOutSec,
        });
      } else {
        inverse.push({ op: 'setDuration', clipId: op.clipId, durationSec: clip.durationSec });
      }
      return inverse;
    }
    case 'silenceCut': {
      const { track, clip } = locateClip(comp, op.clipId);
      if (clip.kind !== 'media') return []; // applyOp will reject.
      // Drop every sub-clip (the last one carries the re-homed transition), put
      // the original clip back whole, then its transition, then undo the ripple.
      const inverse: CompositionOp[] = [
        ...op.newClipIds.map((clipId): CompositionOp => ({ op: 'removeClip', clipId })),
        { op: 'removeClip', clipId: op.clipId },
        { op: 'addClip', trackId: track.id, clip: structuredClone(clip) },
      ];
      for (const t of track.transitions) {
        if (t.afterClipId === op.clipId) {
          inverse.push({ op: 'addTransition', trackId: track.id, transition: structuredClone(t) });
        }
      }
      for (const later of clipsAfter(track, clip)) {
        inverse.push({ op: 'moveClip', clipId: later.id, startSec: later.startSec });
      }
      return inverse;
    }
    case 'addEffect': {
      const { clip } = locateClip(comp, op.clipId);
      const at =
        op.index === undefined
          ? clip.effects.length
          : Math.max(0, Math.min(op.index, clip.effects.length));
      return [{ op: 'removeEffect', clipId: op.clipId, index: at }];
    }
    case 'removeEffect': {
      const { clip } = locateClip(comp, op.clipId);
      const effect = clip.effects[op.index];
      if (!effect) return []; // out of range — applyOp will reject.
      return [
        { op: 'addEffect', clipId: op.clipId, effect: structuredClone(effect), index: op.index },
      ];
    }
    case 'setTransform': {
      const { clip } = locateClip(comp, op.clipId);
      if (clip.transform === undefined) return [{ op: 'clearTransform', clipId: op.clipId }];
      // Clear first: setTransform merges, so restoring alone would keep an
      // optional key (`fit`) the op added and the prior transform didn't have.
      return [
        { op: 'clearTransform', clipId: op.clipId },
        { op: 'setTransform', clipId: op.clipId, transform: structuredClone(clip.transform) },
      ];
    }
    case 'clearTransform': {
      const { clip } = locateClip(comp, op.clipId);
      if (clip.transform === undefined) return []; // already clear — no-op.
      return [
        { op: 'setTransform', clipId: op.clipId, transform: structuredClone(clip.transform) },
      ];
    }
    case 'addTransition': {
      const track = requireTrack(comp, op.trackId);
      const prior = track.transitions.find((t) => t.afterClipId === op.transition.afterClipId);
      // addTransition replaces any same-anchor transition: restore the prior one
      // if there was one, otherwise just remove what we added.
      if (prior)
        return [{ op: 'addTransition', trackId: op.trackId, transition: structuredClone(prior) }];
      return [
        { op: 'removeTransition', trackId: op.trackId, afterClipId: op.transition.afterClipId },
      ];
    }
    case 'removeTransition': {
      const track = requireTrack(comp, op.trackId);
      const removed = track.transitions.find((t) => t.afterClipId === op.afterClipId);
      if (!removed) return []; // removed nothing — no-op.
      return [{ op: 'addTransition', trackId: op.trackId, transition: structuredClone(removed) }];
    }
    case 'setSplitEdit': {
      const { clip } = locateClip(comp, op.clipId);
      if (clip.kind !== 'media') return []; // applyOp will reject.
      return [
        { op: 'setSplitEdit', clipId: op.clipId, pictureOffsetSec: clip.pictureOffsetSec ?? null },
      ];
    }
    case 'setLoudness':
      return [{ op: 'setLoudness', targetLufs: comp.loudness?.targetLufs ?? null }];
    default: {
      const _exhaustive: never = op;
      throw new CompositionOpError(`Cannot invert unknown op: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

export interface TrackedApply {
  doc: Composition;
  /** The ops that, applied to `doc`, undo the WHOLE batch (each op's inverse,
   *  concatenated in reverse order). */
  inverse: CompositionOp[];
}

/**
 * Apply a batch of ops, threading state so each op's inverse is captured at the
 * exact pre-state it saw, and return the resulting doc plus a single inverse
 * op-list that undoes the entire batch. This is the unit the op-log records per
 * mutation: forward = the batch, inverse = what this returns.
 */
export function applyOpsTracked(comp: Composition, ops: CompositionOp[]): TrackedApply {
  let doc = comp;
  const perOpInverses: CompositionOp[][] = [];
  for (const op of ops) {
    perOpInverses.push(invertOp(doc, op));
    doc = applyOp(doc, op);
  }
  const inverse: CompositionOp[] = [];
  for (let i = perOpInverses.length - 1; i >= 0; i--) {
    const inv = perOpInverses[i];
    if (inv) inverse.push(...inv);
  }
  return { doc, inverse };
}

// ─── internals ───────────────────────────────────────────────────────────────

function locate(comp: Composition, clipId: string): boolean {
  return comp.tracks.some((t) => t.clips.some((c) => c.id === clipId));
}

function parseClip(clip: Clip): Clip {
  // Validate the incoming clip against its kind's schema (defaults filled).
  switch (clip.kind) {
    case 'media':
      return MediaClipSchema.parse(clip);
    case 'text':
      return TextClipSchema.parse(clip);
    case 'color':
      return ColorClipSchema.parse(clip);
  }
}

function splitClipInDraft(
  comp: Composition,
  clipId: string,
  atSec: number,
  newClipId: string,
): void {
  const { track, index, clip } = locateClip(comp, clipId);
  const offset = atSec - clip.startSec;
  const duration = clip.kind === 'media' ? clip.sourceOutSec - clip.sourceInSec : clip.durationSec;
  if (offset <= 0 || offset >= duration) {
    throw new CompositionOpError(
      `splitClip atSec=${atSec} is outside clip "${clipId}" (${clip.startSec}..${clip.startSec + duration}).`,
    );
  }
  if (locate(comp, newClipId)) {
    throw new CompositionOpError(`Clip "${newClipId}" already exists.`);
  }

  const second: Clip = structuredClone(clip);
  second.id = newClipId;
  second.startSec = atSec;
  // The cut between the halves is straight; a split edit stays on the first.
  if (second.kind === 'media') delete second.pictureOffsetSec;

  if (clip.kind === 'media' && second.kind === 'media') {
    const splitPoint = clip.sourceInSec + offset;
    clip.sourceOutSec = splitPoint;
    second.sourceInSec = splitPoint;
  } else if (clip.kind !== 'media' && second.kind !== 'media') {
    clip.durationSec = offset;
    second.durationSec = duration - offset;
    // The second half shows the same words, timed from its own start.
    if (second.kind === 'text' && second.words) {
      // Unrounded, so a word changes on the same frame as before the split.
      second.words = second.words.map((w) => ({ ...w, startSec: w.startSec - offset }));
    }
    // A pop-in under way carries on into the second half, or stays over.
    if (second.kind === 'text' && second.style.pop) {
      second.popStartSec = (second.popStartSec ?? 0) - offset;
    }
  }

  // A transition that fired after the original clip now belongs after the new
  // boundary (the second half), so the cut between the halves stays a hard cut.
  for (const t of track.transitions) {
    if (t.afterClipId === clipId) t.afterClipId = newClipId;
  }

  track.clips.splice(index + 1, 0, second);
  sortClips(track);
}

/** Same tolerance as the export compiler's abut check: a clip that starts
 *  within this of another's end counts as following it. */
const RIPPLE_EPSILON = 1e-4;

/** Clips on `track` that start at or after `clip` ends — the ones a silence
 *  cut ripples left. Shared by the reducer and `invertOp` so undo moves back
 *  exactly the clips the cut moved. */
function clipsAfter(track: Track, clip: Clip): Clip[] {
  const end = clipEndSec(clip);
  return track.clips.filter((c) => c.id !== clip.id && c.startSec >= end - RIPPLE_EPSILON);
}

/**
 * Replace a media clip with one sub-clip per kept source window, packed back to
 * back from the clip's start, and ripple the rest of the track left by the time
 * removed so it still abuts. The first sub-clip keeps the original id. The clip's
 * transform and effects carry over, except a fadeIn and a split edit stay on the
 * first sub-clip and a fadeOut on the last, and a transition after the clip moves
 * to the last.
 * Other tracks are not shifted.
 */
function silenceCutInDraft(
  comp: Composition,
  clipId: string,
  keepRegions: SourceRange[],
  newClipIds: string[],
): void {
  const { track, index, clip } = locateClip(comp, clipId);
  if (clip.kind !== 'media') {
    throw new CompositionOpError(`silenceCut only applies to media clips, not "${clip.kind}".`);
  }
  if (keepRegions.length === 0) {
    throw new CompositionOpError('silenceCut needs at least one region to keep.');
  }
  if (newClipIds.length !== keepRegions.length - 1) {
    throw new CompositionOpError(
      `silenceCut needs ${keepRegions.length - 1} new clip id(s) — one per kept region after the first — got ${newClipIds.length}.`,
    );
  }
  let prevOut = clip.sourceInSec;
  for (const r of keepRegions) {
    if (
      r.sourceInSec < prevOut ||
      r.sourceOutSec <= r.sourceInSec ||
      r.sourceOutSec > clip.sourceOutSec
    ) {
      throw new CompositionOpError(
        `silenceCut regions must be ascending, non-overlapping, non-empty windows inside clip "${clipId}"'s source range (${clip.sourceInSec}..${clip.sourceOutSec}).`,
      );
    }
    prevOut = r.sourceOutSec;
  }
  if (new Set([clipId, ...newClipIds]).size !== newClipIds.length + 1) {
    throw new CompositionOpError('silenceCut new clip ids must be unique.');
  }
  for (const id of newClipIds) {
    if (locate(comp, id)) throw new CompositionOpError(`Clip "${id}" already exists.`);
  }

  const kept = keepRegions.reduce((sum, r) => sum + (r.sourceOutSec - r.sourceInSec), 0);
  const removed = clipDuration(clip) - kept;
  for (const later of clipsAfter(track, clip)) {
    later.startSec = Math.max(0, later.startSec - removed);
  }

  const last = keepRegions.length - 1;
  let cursor = clip.startSec;
  const subClips: MediaClip[] = keepRegions.map((r, i) => {
    const sub: MediaClip = structuredClone(clip);
    sub.id = i === 0 ? clipId : (newClipIds[i - 1] as string);
    sub.startSec = cursor;
    sub.sourceInSec = r.sourceInSec;
    sub.sourceOutSec = r.sourceOutSec;
    sub.effects = sub.effects.filter(
      (e) => !(e.type === 'fadeIn' && i > 0) && !(e.type === 'fadeOut' && i < last),
    );
    if (i > 0) delete sub.pictureOffsetSec;
    cursor += r.sourceOutSec - r.sourceInSec;
    return sub;
  });

  const lastId = subClips[last]?.id ?? clipId;
  for (const t of track.transitions) {
    if (t.afterClipId === clipId) t.afterClipId = lastId;
  }

  track.clips.splice(index, 1, ...subClips);
  sortClips(track);
}

// ─── builders (ergonomic payload construction for ops/tests) ─────────────────

export function videoTrack(opts: { id?: string; muted?: boolean } = {}): Track {
  return TrackSchema.parse({ id: opts.id ?? makeTrackId(), kind: 'video', muted: opts.muted });
}

export function audioTrack(opts: { id?: string; muted?: boolean } = {}): Track {
  return TrackSchema.parse({ id: opts.id ?? makeTrackId(), kind: 'audio', muted: opts.muted });
}

export function mediaClip(params: {
  mediaId: MediaId;
  bottom?: MediaClip['bottom'];
  sourceOutSec: number;
  startSec: number;
  sourceInSec?: number;
  id?: string;
  transform?: Partial<Transform>;
  effects?: Effect[];
}): MediaClip {
  return MediaClipSchema.parse({
    kind: 'media',
    id: params.id ?? makeClipId(),
    mediaId: params.mediaId,
    ...(params.bottom && { bottom: params.bottom }),
    sourceInSec: params.sourceInSec ?? 0,
    sourceOutSec: params.sourceOutSec,
    startSec: params.startSec,
    transform: params.transform,
    effects: params.effects,
  });
}

export function textClip(params: {
  text: string;
  durationSec: number;
  startSec: number;
  id?: string;
  style?: Partial<TextStyle>;
  transform?: Partial<Transform>;
  effects?: Effect[];
  words?: TextWord[];
  popStartSec?: number;
}): TextClip {
  return TextClipSchema.parse({
    kind: 'text',
    id: params.id ?? makeClipId(),
    text: params.text,
    ...(params.words && { words: params.words }),
    ...(params.popStartSec !== undefined && { popStartSec: params.popStartSec }),
    durationSec: params.durationSec,
    startSec: params.startSec,
    style: params.style,
    transform: params.transform,
    effects: params.effects,
  });
}

export function colorClip(params: {
  durationSec: number;
  startSec: number;
  color?: string;
  id?: string;
  transform?: Partial<Transform>;
  effects?: Effect[];
}): ColorClip {
  return ColorClipSchema.parse({
    kind: 'color',
    id: params.id ?? makeClipId(),
    color: params.color,
    durationSec: params.durationSec,
    startSec: params.startSec,
    transform: params.transform,
    effects: params.effects,
  });
}
