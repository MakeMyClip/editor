import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { ColorSchema } from './color.js';
import { MediaIdSchema } from './schema.js';

/**
 * The CompositionDoc — the non-destructive, multi-track timeline document that
 * is the single source of truth for an edit. Every tool/op MUTATES this; the
 * export compiler READS it. Nothing renders straight from tool args.
 *
 * Model:
 *  - A composition has a canvas (width/height/fps/background) and ordered tracks.
 *  - Tracks stack by index: track 0 is the bottom layer, later tracks composite
 *    on top (z-order). `video` tracks contribute pixels + audio; `audio` tracks
 *    contribute audio only.
 *  - A clip sits on a track at `startSec` (timeline time). Its on-screen duration
 *    is derived for media (sourceOut − sourceIn) or explicit for text/color.
 *  - Media fill the canvas by the composition's `fit` (contain = whole picture,
 *    bars where it doesn't fill; cover = fill the canvas, crop the overflow;
 *    blur = whole picture over a blurred copy of itself that fills the canvas).
 *  - Visual clips carry an optional `transform` (fit override, zoom, position,
 *    rotation, opacity) and an ordered, non-destructive `effects` stack.
 *  - Transitions live on a track, keyed to the clip they follow.
 *
 * Time is in seconds (floats) everywhere — the document is machine-edited, so
 * numeric seconds beat timecodes for arithmetic in the reducer and compiler.
 * Keyframes are out of v1 (a large surface the design deferred). The one
 * animated parameter is a transform's `motion`: a zoom from one scale to another
 * over a stretch of the clip's source.
 */

const COMPOSITION_VERSION = 1 as const;

/** 9 named anchor points shared with the legacy add_text/overlay tools. */
export const AnchorSchema = z.enum([
  'top-left',
  'top-center',
  'top-right',
  'center-left',
  'center',
  'center-right',
  'bottom-left',
  'bottom-center',
  'bottom-right',
]);
export type Anchor = z.infer<typeof AnchorSchema>;

/** Crossfade / wipe family, shared with the legacy transition tool. */
export const TransitionKindSchema = z.enum([
  'fade',
  'fadeblack',
  'fadewhite',
  'dissolve',
  'wipeleft',
  'wiperight',
  'wipeup',
  'wipedown',
  'slideleft',
  'slideright',
  'circleopen',
  'circleclose',
]);
export type TransitionKind = z.infer<typeof TransitionKindSchema>;

/**
 * How a picture fills the canvas: `contain` shows all of it (bars where the
 * aspect differs), `cover` fills the canvas and crops the overflow, `blur`
 * shows all of it over a blurred, darkened copy of itself that covers the
 * canvas where the bars would be.
 */
export const FitSchema = z.enum(['contain', 'cover', 'blur']);
export type Fit = z.infer<typeof FitSchema>;

/**
 * A zoom that moves: from the transform's `scale` at source second `fromSec`
 * to this `scale` at `toSec`, eased in and out, holding each end outside that
 * stretch. Its times are in the clip's SOURCE, not on the timeline, so a split,
 * a trim or a silence cut leaves the move where it was in the footage, the way
 * an editor's keyframes stay on their frames.
 */
export const MotionSchema = z
  .object({
    scale: z.number().positive(),
    fromSec: z.number().nonnegative(),
    toSec: z.number().positive(),
  })
  .refine((m) => m.toSec > m.fromSec, { message: 'A move must end after it starts.' });
export type Motion = z.infer<typeof MotionSchema>;

/**
 * Placement of a visual clip on the canvas. `fit` overrides the composition's
 * fit for this clip (absent = use the canvas's). `scale` multiplies the fitted
 * (contain, and blur's sharp picture) or covering (cover) size. `x`/`y` ALIGN the picture with the canvas,
 * as CSS `object-position` does: 0 puts the left/top edges together, 0.5
 * centers, 1 puts the right/bottom edges together — for a picture larger than
 * the canvas that picks the part that shows, for a smaller one where it sits.
 * The same values hold when the canvas changes shape. `motion` animates the
 * zoom from `scale` to its own. `rotationDeg` rotates clockwise; `opacity` is
 * [0,1].
 */
export const TransformSchema = z.object({
  fit: FitSchema.optional(),
  scale: z.number().positive().default(1),
  x: z.number().default(0.5),
  y: z.number().default(0.5),
  motion: MotionSchema.optional(),
  rotationDeg: z.number().default(0),
  opacity: z.number().min(0).max(1).default(1),
});
export type Transform = z.infer<typeof TransformSchema>;

/**
 * Non-destructive effects, applied in array order. Each variant maps 1:1 to an
 * existing FFmpeg arg-builder so the export compiler reuses tested primitives.
 */
export const EffectSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('adjust'),
    brightness: z.number().min(-1).max(1).default(0),
    contrast: z.number().min(0).max(4).default(1),
    saturation: z.number().min(0).max(3).default(1),
  }),
  z.object({ type: z.literal('speed'), factor: z.number().positive() }),
  z.object({ type: z.literal('volume'), gain: z.number().min(0).max(2) }),
  z.object({
    type: z.literal('chromaKey'),
    color: z.string().default('green'),
    similarity: z.number().min(0).max(1).default(0.3),
    blend: z.number().min(0).max(1).default(0.1),
  }),
  z.object({ type: z.literal('fadeIn'), durationSec: z.number().positive() }),
  z.object({ type: z.literal('fadeOut'), durationSec: z.number().positive() }),
]);
export type Effect = z.infer<typeof EffectSchema>;
export type EffectType = Effect['type'];

export const TextStyleSchema = z.object({
  fontSize: z.number().int().positive().default(48),
  color: z.string().default('white'),
  /** Box color behind the text, or null for none. */
  background: z.string().nullable().default(null),
  anchor: AnchorSchema.default('center'),
  /** How far, in pixels, anchored text keeps from the frame edges: `x` from
   *  the left or right edge, `y` from the top or bottom. Absent means 40. */
  margin: z
    .object({ x: z.number().int().nonnegative(), y: z.number().int().nonnegative() })
    .optional(),
  /** An installed font family to draw with, such as `Montserrat`. Absent, not
   *  installed, or missing a glyph of the text, the text is drawn with a
   *  system font. */
  fontFamily: z
    .string()
    .min(1)
    .regex(/^\P{Cc}+$/u, 'A font family name has no control characters.')
    .optional(),
  /** 100 (thin) to 900 (black): the family's nearest installed weight. From
   *  600 up, a family that isn't installed falls back to the system's bold. */
  fontWeight: z.number().int().min(100).max(900).optional(),
  /** A border around each letter, `width` pixels thick. */
  outline: z.object({ width: z.number().int().min(1).max(40), color: z.string() }).optional(),
  /** A copy of the text drawn under it, `x` and `y` pixels away: right and
   *  down are positive. */
  shadow: z
    .object({
      x: z.number().int().min(-100).max(100),
      y: z.number().int().min(-100).max(100),
      color: z.string(),
    })
    .optional(),
  /** How far, in pixels, the background box reaches past the text. Absent means 12. */
  padding: z.number().int().nonnegative().max(200).optional(),
  /** Draw the text in capitals; the clip keeps its text as written. */
  uppercase: z.boolean().optional(),
  /** How the word being spoken is drawn, on a clip with word timings: in
   *  `color`, and/or on a `background` box reaching `padding` pixels past it
   *  (12 when absent), drawn instead of its outline. */
  highlight: z
    .object({
      color: ColorSchema.optional(),
      background: ColorSchema.optional(),
      padding: z.number().int().nonnegative().max(200).optional(),
    })
    .optional(),
  /** Draw the text 14% larger as it appears, settling to its size over 0.1 s.
   *  A line drawn a word at a time, for a highlight, doesn't pop. */
  pop: z.boolean().optional(),
  /** Pixels from the top of the frame down to the text's baseline. Set, it
   *  places the text up and down instead of the anchor (which still places it
   *  left, center or right), so lines sit where asked whatever letters they
   *  hold. */
  baselineY: z.number().int().nonnegative().optional(),
});
export type TextStyle = z.infer<typeof TextStyleSchema>;

/** A text clip's text as it is drawn: in capitals when its style asks. */
export function drawnText(text: string, style: Pick<TextStyle, 'uppercase'>): string {
  // Not the locale variant, so an export doesn't depend on the machine's language.
  return style.uppercase ? text.toUpperCase() : text;
}

/** Some of a text style, for an edit. Unlike `TextStyleSchema.partial()`, it
 *  fills in no defaults, so a stored edit replayed by redo only changes the
 *  fields it names. */
export const TextStylePatchSchema = z.object({
  fontSize: z.number().int().positive().optional(),
  color: z.string().optional(),
  background: z.string().nullable().optional(),
  anchor: AnchorSchema.optional(),
  margin: TextStyleSchema.shape.margin,
  /** A family, or null to go back to the system font. */
  fontFamily: TextStyleSchema.shape.fontFamily.unwrap().nullable().optional(),
  /** A weight, or null to go back to regular. */
  fontWeight: TextStyleSchema.shape.fontWeight.unwrap().nullable().optional(),
  /** An outline, or null for none. */
  outline: TextStyleSchema.shape.outline.unwrap().nullable().optional(),
  /** A shadow, or null for none. */
  shadow: TextStyleSchema.shape.shadow.unwrap().nullable().optional(),
  padding: TextStyleSchema.shape.padding,
  uppercase: TextStyleSchema.shape.uppercase,
  /** A highlight, or null for none. */
  highlight: TextStyleSchema.shape.highlight.unwrap().nullable().optional(),
  pop: TextStyleSchema.shape.pop,
  /** A baseline, or null to place the text by its anchor again. */
  baselineY: TextStyleSchema.shape.baselineY.unwrap().nullable().optional(),
});

// Fields shared by every clip kind. Spread into each discriminated member.
const clipCommon = {
  id: z.string().min(1),
  startSec: z.number().nonnegative(),
  transform: TransformSchema.optional(),
  effects: z.array(EffectSchema).default([]),
};

/** Longest split edit: how far a picture cut may sit from its sound cut. */
export const MAX_SPLIT_EDIT_SEC = 10;

/** A trimmed window of a source media file. Duration = sourceOut − sourceIn. */
export const MediaClipSchema = z.object({
  kind: z.literal('media'),
  ...clipCommon,
  mediaId: MediaIdSchema,
  /** A muted lower panel. Its time is the primary source time plus this offset,
   * so cuts, splits and trims move both recordings together. */
  bottom: z.object({ mediaId: MediaIdSchema, offsetSec: z.number() }).optional(),
  sourceInSec: z.number().nonnegative().default(0),
  sourceOutSec: z.number().positive(),
  /**
   * A split edit on the cut into this clip. The clip's window is what you hear:
   * the sound cuts at `startSec`, and the picture cuts this many seconds from
   * it. Negative: this clip's picture comes in early, over the outgoing clip's
   * sound (an L-cut). Positive: the outgoing clip's picture holds over this
   * clip's sound (a J-cut). Absent: a straight cut.
   */
  pictureOffsetSec: z.number().min(-MAX_SPLIT_EDIT_SEC).max(MAX_SPLIT_EDIT_SEC).optional(),
});
export type MediaClip = z.infer<typeof MediaClipSchema>;

export function* mediaInputs(
  comp: Composition,
): Generator<{ clipId: string; mediaId: MediaClip['mediaId'] }> {
  for (const track of comp.tracks) {
    for (const clip of track.clips) {
      if (clip.kind !== 'media') continue;
      yield { clipId: clip.id, mediaId: clip.mediaId };
      if (clip.bottom) yield { clipId: clip.id, mediaId: clip.bottom.mediaId };
    }
  }
}

/** A word of a text clip and when it is spoken, in seconds from the clip's
 *  start (before it, for a word spoken before a split). */
export const TextWordSchema = z.object({ text: z.string().min(1), startSec: z.number() });
export type TextWord = z.infer<typeof TextWordSchema>;

/** A text clip's words in order; each starts no earlier than the one before. */
export const TextWordsSchema = z
  .array(TextWordSchema)
  .refine(
    (words) => words.every((w, i) => i === 0 || w.startSec >= (words[i - 1]?.startSec ?? 0)),
    {
      message: "A text clip's word start times must not decrease.",
    },
  );

/** A generated text layer (title, caption, lower-third). */
export const TextClipSchema = z.object({
  kind: z.literal('text'),
  ...clipCommon,
  text: z.string().min(1),
  durationSec: z.number().positive(),
  /** The text's words in order, timed to the speech, for a style's
   *  `highlight`. A change of text drops them. */
  words: TextWordsSchema.optional(),
  /** When a `pop` style's pop-in started, in seconds from the clip's start: 0
   *  when it pops in as it appears, less on a caption that carries on from
   *  one split before it, so the pop carries on rather than starting again. */
  popStartSec: z.number().max(0).optional(),
  /** Set on a card or hook line moved to another track, where only its look
   *  could tell it from a caption: it is the user's own line, so a cut leaves
   *  its words alone. */
  title: z.boolean().optional(),
  // `.default(fn)` (not `.default({})`): the default value must be the schema's
  // OUTPUT type, so materialize it by parsing an empty object through the field
  // defaults rather than handing Zod a bare `{}`.
  style: TextStyleSchema.default(() => TextStyleSchema.parse({})),
});
export type TextClip = z.infer<typeof TextClipSchema>;

/** A solid-color card (title-card background, filler, matte). */
export const ColorClipSchema = z.object({
  kind: z.literal('color'),
  ...clipCommon,
  color: z.string().default('black'),
  durationSec: z.number().positive(),
});
export type ColorClip = z.infer<typeof ColorClipSchema>;

export const ClipSchema = z.discriminatedUnion('kind', [
  MediaClipSchema,
  TextClipSchema,
  ColorClipSchema,
]);
export type Clip = z.infer<typeof ClipSchema>;
export type ClipKind = Clip['kind'];

/** A transition that plays between `afterClipId` and the clip that follows it
 *  on the same track. */
export const TransitionSchema = z.object({
  afterClipId: z.string().min(1),
  kind: TransitionKindSchema.default('fade'),
  durationSec: z.number().positive().max(10).default(1),
});
export type Transition = z.infer<typeof TransitionSchema>;

export const TrackKindSchema = z.enum(['video', 'audio']);
export type TrackKind = z.infer<typeof TrackKindSchema>;

export const TrackSchema = z.object({
  id: z.string().min(1),
  kind: TrackKindSchema,
  clips: z.array(ClipSchema).default([]),
  transitions: z.array(TransitionSchema).default([]),
  muted: z.boolean().default(false),
});
export type Track = z.infer<typeof TrackSchema>;

/** Integrated loudness targets export can normalize to, in LUFS: -14 matches
 *  YouTube, Shorts, Reels and TikTok, -16 podcasts. */
export const LOUDNESS_MIN_LUFS = -30;
export const LOUDNESS_MAX_LUFS = -9;
export const TargetLufsSchema = z.number().min(LOUDNESS_MIN_LUFS).max(LOUDNESS_MAX_LUFS);

export const CompositionSchema = z.object({
  version: z.literal(COMPOSITION_VERSION),
  /**
   * Monotonic revision counter, bumped on every successful write — the
   * compare-and-swap token for optimistic concurrency when the agent and the
   * `clip ui` co-edit this document (mirrors `Session.rev`). Distinct from
   * `version` (the format pin). Optional with a `0` default so documents written
   * before this field existed — and hand-authored fixtures — still parse.
   */
  rev: z.number().int().nonnegative().default(0),
  width: z.number().int().positive().default(1920),
  height: z.number().int().positive().default(1080),
  fps: z.number().positive().default(30),
  background: z.string().default('black'),
  /** How media clips fill the canvas unless a clip's transform says otherwise. */
  fit: FitSchema.default('contain'),
  /** Normalize the exported mp4 to this integrated loudness, or null to leave levels as they are. */
  loudness: z.object({ targetLufs: TargetLufsSchema }).nullable().default(null),
  tracks: z.array(TrackSchema).default([]),
});
export type Composition = z.infer<typeof CompositionSchema>;

// ─── Factories & id helpers ──────────────────────────────────────────────────

export function makeClipId(): string {
  return `clip_${randomBytes(4).toString('hex')}`;
}

export function makeTrackId(): string {
  return `trk_${randomBytes(4).toString('hex')}`;
}

/** A fresh empty composition at the given (or default 1080p30) canvas. */
export function emptyComposition(
  canvas: Partial<Pick<Composition, 'width' | 'height' | 'fps' | 'background' | 'fit'>> = {},
): Composition {
  return CompositionSchema.parse({ version: COMPOSITION_VERSION, tracks: [], ...canvas });
}

// ─── Derived geometry (used by the reducer and the export compiler) ──────────

/** On-timeline duration of a clip in seconds. */
export function clipDuration(clip: Clip): number {
  return clip.kind === 'media' ? clip.sourceOutSec - clip.sourceInSec : clip.durationSec;
}

/** Timeline time at which a clip ends (exclusive). */
export function clipEndSec(clip: Clip): number {
  return clip.startSec + clipDuration(clip);
}

/** How far a move is at source second `sourceSec`, eased in and out: 0 before
 *  it starts, 1 once it ends. Export's frame-by-frame expression computes the
 *  same curve. */
export function motionProgress(motion: Motion, sourceSec: number): number {
  const p = Math.min(
    1,
    Math.max(0, (sourceSec - motion.fromSec) / (motion.toSec - motion.fromSec)),
  );
  return p * p * (3 - 2 * p);
}

/** The zoom a clip shows at source second `sourceSec`: its transform's scale,
 *  moved toward `motion.scale` by the move's progress. */
export function zoomAt(scale: number, motion: Motion | undefined, sourceSec: number): number {
  return motion ? scale + (motion.scale - scale) * motionProgress(motion, sourceSec) : scale;
}

/** Latest end time across every clip on every track — the composition length. */
export function compositionDuration(comp: Composition): number {
  let end = 0;
  for (const track of comp.tracks) {
    for (const clip of track.clips) {
      end = Math.max(end, clipEndSec(clip));
    }
  }
  return end;
}

/** Find a clip (and its track) anywhere in the composition by id. */
export function findClip(
  comp: Composition,
  clipId: string,
): { track: Track; clip: Clip; index: number } | null {
  for (const track of comp.tracks) {
    const index = track.clips.findIndex((c) => c.id === clipId);
    if (index !== -1) {
      const clip = track.clips[index];
      if (clip) return { track, clip, index };
    }
  }
  return null;
}

/** Every clip live at timeline time `atSec`, across all tracks, with its offset
 *  into the clip. Half-open `[startSec, clipEndSec)` so a clip that ends exactly
 *  where the next begins hands `atSec` to the later clip (abutting clips don't
 *  both claim the boundary). Pure read — the "what is at T" query. */
export function clipsAtTime(
  comp: Composition,
  atSec: number,
): Array<{ track: Track; clip: Clip; localOffsetSec: number }> {
  const hits: Array<{ track: Track; clip: Clip; localOffsetSec: number }> = [];
  for (const track of comp.tracks) {
    for (const clip of track.clips) {
      if (atSec >= clip.startSec && atSec < clipEndSec(clip)) {
        hits.push({ track, clip, localOffsetSec: atSec - clip.startSec });
      }
    }
  }
  return hits;
}
