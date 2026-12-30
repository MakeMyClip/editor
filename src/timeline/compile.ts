import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { EXPORT_AUDIO_ENCODE } from '../ffmpeg/args/loudnorm.js';
import { buildPreviewFrameArgs } from '../ffmpeg/args/preview.js';
import { quoteFilterArg } from '../ffmpeg/escape.js';
import {
  type FontChoice,
  fontFileFor,
  fontLineMetricsOf,
  glyphWidthsOf,
  isInvisible,
  MissingFontError,
} from '../ffmpeg/font.js';
import { invalidColorMessage, isColor } from './color.js';
import {
  type Clip,
  type Composition,
  clipDuration,
  clipEndSec,
  drawnText,
  type Effect,
  type EffectType,
  type Fit,
  type MediaClip,
  type Motion,
  type TextClip,
  type TextStyle,
  type Track,
  type Transition,
  zoomAt,
} from './composition.js';
import type { MediaId } from './schema.js';

/**
 * Pragmatic v1 export compiler: lower a CompositionDoc to an ordered plan of
 * FFmpeg steps using the SEGMENT-AND-CONCAT strategy. Each clip is normalized to
 * a uniformly-encoded segment (canvas size/fps, effects baked in, guaranteed
 * audio); the segments are then folded together, many at a time (see
 * `foldPieces`), with hard cuts (concat filter) and crossfades (xfade), reusing
 * the same primitives the standalone tools already ship.
 *
 * The compiler is PURE: every duration/offset is known from the document (no
 * probing), intermediate paths are derived deterministically from clip ids, and
 * the result is a plan of arg arrays a runner executes. That makes it testable
 * exactly like the other arg-builders — assert the args, no FFmpeg in CI.
 *
 * v1 scope is a single video-track sequence of abutting clips, plus text-only
 * tracks above it (captions, titles over the picture), which each segment burns
 * in for the stretch of timeline it covers. Constructs that need true
 * compositing — a second track of media/color clips, audio tracks, a rotated
 * or partly transparent clip, chromaKey (which needs a background layer), or
 * gaps/overlaps on the picture track — throw a clear `CompileError` rather than
 * emitting a wrong graph. Media clips are framed onto the canvas by fit, zoom and
 * position (see `clipFraming`).
 *
 * Text outside Latin is drawn with a font file that has its glyphs (see
 * `ffmpeg/font.ts`); that lookup reads font files, once per process, unless the
 * context supplies `fontFor`.
 *
 * Transition boundaries own their blend: a per-clip fadeOut/fadeIn on the SAME
 * cut as a transition is dropped during segment normalization (see the
 * `FadeSuppression` plumbing), so the xfade's blend isn't stacked over a fade
 * over the same window. Fades on outer boundaries (open from black, close to
 * black) and on plain cuts are untouched.
 *
 * A hard cut between two clips also gets a few milliseconds of audio fade on
 * each side (see `Joins`), so the waveform meets the cut at zero instead of
 * jumping, which is what makes a cut click.
 *
 * A split edit (J- or L-cut) moves a cut's picture away from its sound. A
 * clip's segment then holds its sound window and its picture window (see
 * `pictureClips`), which differ in length, and the fold joins the picture and
 * the sound of the segments separately, so each cut lands where it belongs.
 */

export interface MediaInfo {
  path: string;
  hasAudio: boolean;
  /** Whether the source has a video stream; unknown (undefined) counts as yes. */
  hasVideo?: boolean;
  /** Source length in seconds; unknown (undefined) skips the checks that need it. */
  durationSec?: number;
  /** A single picture (PNG, JPEG…): FFmpeg reads one frame unless the input loops. */
  isStill?: boolean;
}

/** Input options for a source seek. A still image loops so it lasts the clip,
 *  and the output's `-t` ends it. A clip under one frame at the canvas rate
 *  keeps the one frame the picture has: FFmpeg parses its length down, so a
 *  loop could render no frame and never stop. */
function seekInputArgs(
  info: MediaInfo,
  seekSec: number,
  bound?: { outputSec: number; fps: number },
): string[] {
  const loops = info.isStill && (!bound || bound.outputSec * bound.fps >= 1 - 1e-9);
  return [...(loops ? ['-loop', '1'] : []), '-ss', String(seekSec), '-i', info.path];
}

export interface CompileContext {
  /** mediaId → resolved file path + whether it carries an audio stream. */
  media: Map<MediaId, MediaInfo>;
  /** Directory for intermediate segments and any generated text files. */
  dir: string;
  /** Final output file path. */
  output: string;
  /**
   * Optional token mixed into intermediate (segment / text / fold) filenames.
   * Those names are otherwise deterministic (`tl-seg-<index>-<clip key>`), so a
   * preview render and a concurrent export would write and `-y`-overwrite the
   * SAME files and unlink each other's. A per-request tag (the `clip ui` sets
   * one per frame request) gives the preview its own collision-free paths.
   */
  tag?: string;
  /** Font file for a text, or undefined for FFmpeg's default font; throws
   *  `MissingFontError` when none has its glyphs. `always` asks for a file for
   *  Latin text too (captions); `face` is the family and weight the style
   *  asks for. Defaults to `fontFileFor`. */
  fontFor?: (text: string, always: boolean, face: FontChoice) => string | undefined;
}

/** A side file (concat list / drawtext text) the runner must write before
 *  executing `args`. Kept in the plan so it stays declarative and testable. */
export interface StepSideFile {
  path: string;
  content: string;
}

export interface FfmpegStep {
  /** Debug label, e.g. `segment:clip_ab12` or `fold:1`. */
  label: string;
  args: string[];
  output: string;
  /** Text files (drawtext) this step needs on disk first. */
  textFiles: StepSideFile[];
  /** Intermediates no later step reads: `runPlan` deletes them once this step
   *  has run. The loudness input stays until the loudness pass finishes. */
  releases?: string[];
}

export interface FfmpegPlan {
  steps: FfmpegStep[];
  output: string;
  /** Wall-clock duration of the composed result, in seconds. */
  durationSec: number;
  /** Normalize the finished output to this loudness (`runPlan` measures it
   *  first, so it can't be a fixed step). Export only; never set for a frame.
   *  `input` is the mix the last step writes, with its sound not yet encoded:
   *  the pass reads it and writes `output`. Without it, the pass rewrites
   *  `output` in place. */
  loudness?: { targetLufs: number; input?: string };
}

export class CompileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CompileError';
  }
}

/** Segments and folds are lossless (H.264 at qp 0, float PCM, in a .mov): a
 *  clip can pass through several of them, and a lossy codec there would wear it
 *  down each time. Only the step that writes the export encodes lossily
 *  (`EXPORT_ENCODE`). */
const INTERMEDIATE_ENCODE = [
  ...['-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '0', '-pix_fmt', 'yuv420p'],
  ...['-c:a', 'pcm_f32le', '-ar', '48000'],
] as const;
/** A fold of part of a run of dissolves: xfade works in 4:4:4, so FFmpeg
 *  converts both sides to it, and writing that back as 4:2:0 would resample the
 *  chroma again at every fold of the run. Kept at 4:4:4 until the run's last
 *  fold, which writes 4:2:0, it is converted back once, and clips outside the
 *  run are never converted. */
const FULL_CHROMA_INTERMEDIATE_ENCODE = [
  ...['-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '0', '-pix_fmt', 'yuv444p'],
  ...['-c:a', 'pcm_f32le', '-ar', '48000'],
] as const;
const INTERMEDIATE_EXT = 'mov';
const EXPORT_VIDEO_ENCODE = [
  '-c:v',
  'libx264',
  '-preset',
  'fast',
  '-crf',
  '23',
  '-pix_fmt',
  'yuv420p',
] as const;
const EXPORT_ENCODE = [...EXPORT_VIDEO_ENCODE, ...EXPORT_AUDIO_ENCODE] as const;
/** The last step when loudness follows: the export's picture, and its sound
 *  left lossless for the loudness pass to encode once. */
const MIX_ENCODE = [...EXPORT_VIDEO_ENCODE, '-c:a', 'pcm_f32le', '-ar', '48000'] as const;
const SAMPLE_RATE = 48000;
/** A source's sound as one run of samples from zero: a late start or a gap in
 *  it becomes silence, as the fold also does. A segment's PCM can't hold a
 *  gap, so it is filled before the segment is written, not dropped there.
 *  aresample closes a gap under 0.1 s by default, which would play the sound
 *  after it early, so it fills anything over a millisecond. */
const GAPLESS_SOUND = 'aresample=async=1:min_hard_comp=0.001:first_pts=0';

/** How a clip's picture sits on the canvas, with every default filled in. */
export interface Framing {
  fit: Fit;
  scale: number;
  /** Alignment in [0,1]: 0 = left/top edges together, 1 = right/bottom. */
  x: number;
  y: number;
  /** A zoom from `scale` to the move's own, over a stretch of the source. */
  motion?: Motion;
}

/**
 * The framing export applies to a clip: its transform's values over the
 * defaults. The canvas `fit` applies to media clips only — text and color clips
 * are generated at canvas size, so captions and title cards don't change when
 * the canvas is set to cover.
 */
export function clipFraming(comp: Composition, clip: Clip): Framing {
  const t = clip.transform;
  const framing: Framing = {
    fit: clip.kind === 'media' ? (t?.fit ?? comp.fit) : 'contain',
    scale: t?.scale ?? 1,
    x: t?.x ?? 0.5,
    y: t?.y ?? 0.5,
  };
  if (t?.motion) framing.motion = t.motion;
  return framing;
}

/** Whole picture, centered, unzoomed: the plain fit-and-pad export has always used. */
export function isDefaultFraming(f: Framing): boolean {
  return (
    f.fit === 'contain' && f.scale === 1 && f.x === 0.5 && f.y === 0.5 && f.motion === undefined
  );
}

/** Net speed multiplier from the effect stack (1 when none). */
export function speedFactor(effects: Effect[]): number {
  return effects.reduce((f, e) => (e.type === 'speed' ? f * e.factor : f), 1);
}

const isTextOnly = (track: Track): boolean => track.clips.every((c) => c.kind === 'text');

/**
 * Split the populated video tracks into the picture track (the one holding
 * media/color clips, else the lowest) and the text-only tracks drawn over it.
 * Pure and non-throwing, so the cut review can skip text tracks too: caption
 * boundaries aren't cuts.
 */
export function videoLayers(comp: Composition): { picture: Track | undefined; overlays: Track[] } {
  const populated = comp.tracks.filter((t) => t.kind === 'video' && t.clips.length > 0);
  const withPicture = populated.filter((t) => !isTextOnly(t));
  const picture = withPicture.length > 1 ? undefined : (withPicture[0] ?? populated[0]);
  return { picture, overlays: populated.filter((t) => t !== picture && isTextOnly(t)) };
}

/** The document without the text over its picture: what a cut's exportability
 *  check looks at, since the text follows the cut only once it is planned. */
export function withoutTextOverlays(comp: Composition): Composition {
  const overlays = new Set(videoLayers(comp).overlays);
  if (overlays.size === 0) return comp;
  return {
    ...comp,
    tracks: comp.tracks.map((t) => (overlays.has(t) ? { ...t, clips: [], transitions: [] } : t)),
  };
}

/** The picture track to export and the text clips drawn over it, with v1's
 *  "no compositing yet" guards. */
function selectLayers(comp: Composition): { track: Track; overlays: TextClip[] } {
  const populatedAudio = comp.tracks.filter((t) => t.kind === 'audio' && t.clips.length > 0);
  if (populatedAudio.length > 0) {
    throw new CompileError(
      'Separate audio tracks are not supported in export yet — audio comes from the video clips. Move audio onto the video track or remove the audio track.',
    );
  }
  if (!comp.tracks.some((t) => t.kind === 'video' && t.clips.length > 0)) {
    throw new CompileError('Nothing to export: no video track has clips.');
  }
  const { picture: track, overlays } = videoLayers(comp);
  if (!track) {
    throw new CompileError(
      'Multi-track overlay export is not supported yet — flatten to a single video track first (only text can sit on a track above it).',
    );
  }
  const pictureIndex = comp.tracks.indexOf(track);
  const clips: TextClip[] = [];
  for (const overlay of overlays) {
    if (comp.tracks.indexOf(overlay) < pictureIndex) {
      throw new CompileError(
        `Text track "${overlay.id}" is under track "${track.id}", so the picture would hide it. ` +
          'Put the text on a track above it.',
      );
    }
    if (overlay.transitions.length > 0) {
      throw new CompileError(
        `Text track "${overlay.id}" has transitions, which export can't draw over video yet. Remove them.`,
      );
    }
    // Lower tracks first, so a higher track's text is drawn over theirs.
    for (const clip of [...overlay.clips].sort((a, b) => a.startSec - b.startSec)) {
      if (clip.kind !== 'text') continue;
      assertCompilable(clip);
      if (clip.effects.length > 0) {
        throw new CompileError(
          `Text clip "${clip.id}" over the picture has effects, which export can't draw over video yet. Remove them.`,
        );
      }
      clips.push(clip);
    }
  }
  const end = track.clips.reduce((max, c) => Math.max(max, clipEndSec(c)), 0);
  const late = clips.find((c) => clipEndSec(c) > end + ABUT_EPSILON);
  if (late) {
    throw new CompileError(
      `Text clip "${late.id}" runs to ${clipEndSec(late).toFixed(3)}s, past the end of the picture ` +
        `(${end.toFixed(3)}s), where there is nothing to draw it over. Trim or remove it. ` +
        'For a caption, make the captions again.',
    );
  }
  return { track, overlays: clips };
}

/**
 * The picture each clip shows, as a clip of its own: the clip moved to where its
 * picture plays. A clip's window is what you hear. A split edit on the cut into
 * it moves where its picture starts, and one on the cut into the next clip
 * moves where its picture ends (see `MediaClip.pictureOffsetSec`). A clip with
 * neither comes back as it is. `clips` are one track's, sorted by start.
 */
export function pictureClips(clips: Clip[]): Clip[] {
  const abuts = (a: Clip | undefined, b: Clip | undefined): boolean =>
    a !== undefined && b !== undefined && Math.abs(b.startSec - clipEndSec(a)) <= ABUT_EPSILON;
  return clips.map((clip, i) => {
    if (clip.kind !== 'media') return clip;
    const next = clips[i + 1];
    const head = abuts(clips[i - 1], clip) ? (clip.pictureOffsetSec ?? 0) : 0;
    const tail = next?.kind === 'media' && abuts(clip, next) ? (next.pictureOffsetSec ?? 0) : 0;
    if (head === 0 && tail === 0) return clip;
    const { pictureOffsetSec: _own, ...rest } = clip;
    // To the microsecond: a seek like 0.3 - 0.3 is 5.55e-17, which FFmpeg won't parse.
    const time = (value: number): number => Math.round(value * 1e6) / 1e6;
    return {
      ...rest,
      startSec: time(clip.startSec + head),
      sourceInSec: time(clip.sourceInSec + head),
      sourceOutSec: time(clip.sourceOutSec + tail),
    };
  });
}

export function isPictureShorterThanFrame(picture: Clip, fps: number): boolean {
  return clipDuration(picture) < 1 / fps - ABUT_EPSILON;
}

/** Whether a clip's picture plays somewhere other than its sound. */
function isMoved(clip: Clip, picture: Clip): boolean {
  return clip.startSec !== picture.startSec || clipEndSec(clip) !== clipEndSec(picture);
}

/** Seconds, for a message: to the millisecond, no trailing zeros. */
function sec(value: number): string {
  return `${Math.round(value * 1000) / 1000}s`;
}

/** Check the same source window when making a short and after later edits. */
export function splitScreenIssue(
  piece: Pick<MediaClip, 'mediaId' | 'sourceInSec' | 'sourceOutSec'>,
  info: Pick<MediaInfo, 'durationSec' | 'hasVideo' | 'isStill'> | undefined,
  bottom?: MediaClip['bottom'],
): string | undefined {
  const source = bottom ? `bottom video "${bottom.mediaId}"` : `top video "${piece.mediaId}"`;
  if (!info) return `No media registered for the ${source}. Ingest it first.`;
  if (info.isStill || info.hasVideo === false) {
    return `The ${source} is ${info.isStill ? 'a still image' : 'audio only'}. Choose a video file.`;
  }
  const duration = info.durationSec;
  if (!bottom && duration === undefined) return undefined;
  if (duration === undefined || !Number.isFinite(duration) || duration <= 0) {
    return `The ${source} needs a known duration. Ingest it again.`;
  }
  const from = piece.sourceInSec + (bottom?.offsetSec ?? 0);
  const to = piece.sourceOutSec + (bottom?.offsetSec ?? 0);
  if (from < -1e-6 || to > duration + 1e-6) {
    return (
      `The ${source} needs ${sec(from)} to ${sec(to)}, but only 0s to ${sec(duration)} is available. ` +
      (bottom ? 'Adjust the offset or trim the clip.' : 'Trim the clip.')
    );
  }
  return undefined;
}

/**
 * Refuse a split edit export can't render: one with no clip right before it,
 * one next to a transition or a speed change, or one that needs picture its
 * source doesn't have. `clips` are the picture track's, sorted and abutting.
 */
function assertSplitEdits(
  clips: Clip[],
  transitionAfter: Map<string, unknown>,
  media: Map<MediaId, MediaInfo>,
  fps: number,
): void {
  const pictures = pictureClips(clips);
  clips.forEach((clip, i) => {
    if (clip.kind !== 'media' || !clip.pictureOffsetSec) return;
    const offset = clip.pictureOffsetSec;
    const prev = clips[i - 1];
    if (!prev) {
      throw new CompileError(
        `Clip "${clip.id}" has a split edit, but no clip comes before it. ` +
          `Remove it (split_edit on "${clip.id}" with kind none).`,
      );
    }
    if (prev.kind !== 'media') {
      throw new CompileError(
        `The split edit into "${clip.id}" needs a media clip before it, but "${prev.id}" is a ${prev.kind} clip. ` +
          `Remove the split edit (split_edit on "${clip.id}" with kind none).`,
      );
    }
    if (transitionAfter.has(prev.id)) {
      throw new CompileError(
        `The cut into "${clip.id}" has both a transition and a split edit. Remove one of them.`,
      );
    }
    const sped = [prev, clip].find((c) => speedFactor(c.effects) !== 1);
    if (sped) {
      throw new CompileError(
        `Clip "${sped.id}" has a speed effect, which export can't combine with the split edit into "${clip.id}" yet. ` +
          'Remove the speed effect or the split edit.',
      );
    }
    const prevPicture = pictures[i - 1] as Clip;
    const picture = pictures[i] as Clip;
    const empty = [prevPicture, picture].find((p) => isPictureShorterThanFrame(p, fps));
    if (empty) {
      throw new CompileError(
        `The split edits at "${empty.id}" leave it less than a frame of picture. Shorten them.`,
      );
    }
    if (picture.kind === 'media' && picture.sourceInSec < -ABUT_EPSILON) {
      throw new CompileError(
        `The L-cut into "${clip.id}" shows its picture ${sec(-offset)} early, but "${clip.id}" starts ` +
          `${sec(clip.sourceInSec)} into its source, so there is no picture that early. ` +
          `Shorten the L-cut to ${sec(clip.sourceInSec)}, or trim the start of "${clip.id}" later.`,
      );
    }
    const source = media.get(prev.mediaId)?.durationSec;
    if (
      prevPicture.kind === 'media' &&
      source !== undefined &&
      prevPicture.sourceOutSec > source + ABUT_EPSILON
    ) {
      const room = Math.max(0, source - prev.sourceOutSec);
      throw new CompileError(
        `The J-cut into "${clip.id}" holds "${prev.id}"'s picture ${sec(offset)} past its end, but its source ` +
          `ends ${sec(room)} later. Shorten the J-cut to ${sec(room)}, or trim the end of "${prev.id}" earlier.`,
      );
    }
  });
}

/** The media of a muted track: each file as if it had no sound. */
function withoutSound(media: Map<MediaId, MediaInfo>): Map<MediaId, MediaInfo> {
  return new Map([...media].map(([id, info]) => [id, { ...info, hasAudio: false }]));
}

function assertCompilable(clip: Clip): void {
  const t = clip.transform;
  if (t && (t.rotationDeg !== 0 || t.opacity !== 1)) {
    throw new CompileError(
      `Clip "${clip.id}" is rotated or partly transparent — rotation and opacity are not supported in export yet (fit, zoom and position are).`,
    );
  }
  if (t && (t.x < 0 || t.x > 1 || t.y < 0 || t.y > 1)) {
    throw new CompileError(
      `Clip "${clip.id}" has position x=${t.x}, y=${t.y}; both must be between 0 and 1 (0 = left/top, 0.5 = center, 1 = right/bottom).`,
    );
  }
  if (
    clip.kind !== 'media' &&
    t &&
    (t.scale !== 1 || t.x !== 0.5 || t.y !== 0.5 || t.motion !== undefined)
  ) {
    throw new CompileError(
      `${clip.kind === 'text' ? 'Text' : 'Color'} clip "${clip.id}" has a zoom or position — export frames media clips only. ` +
        'Place text with its anchor.',
    );
  }
  if (clip.effects.some((e) => e.type === 'chromaKey')) {
    throw new CompileError(
      `Clip "${clip.id}" uses chromaKey, which needs a background layer — not supported in single-track export yet.`,
    );
  }
}

/** Output (post-speed) duration of a clip on the timeline. */
function outputDuration(clip: Clip): number {
  const base = clipDuration(clip);
  // Speed only applies to real media; it's meaningless on generated text/color.
  return clip.kind === 'media' ? base / speedFactor(clip.effects) : base;
}

interface FilterChains {
  video: string[];
  audio: string[];
}

/** Whether a clip's leading/trailing per-clip fade should be dropped because a
 *  transition already owns the blend over that boundary (else they double-darken). */
/** Audio fade on each side of a hard cut, seconds: long enough to bring the
 *  waveform to zero at the join, too short to hear as a dip. */
const JOIN_FADE_SEC = 0.008;

/** Which edges of a clip meet another clip at a hard cut (no transition). */
interface Joins {
  head: boolean;
  tail: boolean;
}

/** The join fades for a clip's edges, in output time. An edge with a fade of
 *  the clip's own already reaches silence there, so it gets none. */
function joinFades(clip: Clip, outDur: number, joins: Joins): string[] {
  const d = Math.min(JOIN_FADE_SEC, outDur / 2);
  const has = (type: EffectType): boolean => clip.effects.some((e) => e.type === type);
  const fades: string[] = [];
  if (joins.head && !has('fadeIn')) fades.push(`afade=t=in:st=0:d=${seconds(d)}`);
  if (joins.tail && !has('fadeOut')) {
    // Start rounded DOWN to the millisecond, so the fade reaches silence at or
    // before the end of the segment (afade holds silence after it), never past it.
    const st = Math.floor((outDur - d) * 1000 + 1e-6) / 1000;
    fades.push(`afade=t=out:st=${st}:d=${seconds(d)}`);
  }
  return fades;
}

interface FadeSuppression {
  in: boolean;
  out: boolean;
}

/** Translate a clip's effect stack into video/audio filter fragments, applied
 *  after the geometry/source fragments. Order: color → speed → fades. A fade on a
 *  boundary that carries a transition is skipped (`suppress`) so the xfade's blend
 *  isn't stacked over a per-clip fade on the same window. */
function effectFilters(
  clip: Clip,
  outDur: number,
  fps: number,
  suppress: FadeSuppression = { in: false, out: false },
): FilterChains {
  const video: string[] = [];
  const audio: string[] = [];

  for (const e of clip.effects) {
    if (e.type === 'adjust') {
      const parts: string[] = [];
      if (e.brightness !== 0) parts.push(`brightness=${e.brightness}`);
      if (e.contrast !== 1) parts.push(`contrast=${e.contrast}`);
      if (e.saturation !== 1) parts.push(`saturation=${e.saturation}`);
      if (parts.length) video.push(`eq=${parts.join(':')}`);
    } else if (e.type === 'volume') {
      audio.push(`volume=${e.gain}`);
    }
  }

  // Speed (media only) retimes both streams; outDur already accounts for it.
  if (clip.kind === 'media') {
    const f = speedFactor(clip.effects);
    if (f !== 1) {
      // Back to the canvas rate right away: retimed frames otherwise reach the
      // encoder off its frame grid, and which ones it drops or repeats varies,
      // so a frame preview couldn't show the frame export plays.
      video.push(`setpts=PTS/${f}`, `fps=${fps}`);
      audio.push(atempoChain(f));
    }
  }

  for (const e of clip.effects) {
    // Clamp the fade to the clip so a fade longer than the clip still reaches
    // full black/silence within the available window instead of ramping partway.
    // Skip the fade entirely when a transition owns this boundary (the xfade
    // already blends that window — a per-clip fade on top double-darkens it).
    if (e.type === 'fadeIn' && !suppress.in) {
      const d = Math.min(e.durationSec, outDur);
      video.push(`fade=t=in:st=0:d=${d}`);
      audio.push(`afade=t=in:st=0:d=${d}`);
    } else if (e.type === 'fadeOut' && !suppress.out) {
      const d = Math.min(e.durationSec, outDur);
      const st = Math.max(0, outDur - d);
      video.push(`fade=t=out:st=${st}:d=${d}`);
      audio.push(`afade=t=out:st=${st}:d=${d}`);
    }
  }

  return { video, audio };
}

/** atempo only accepts [0.5,2]; chain links for anything outside. Mirrors the
 *  speed tool's helper so segment audio retiming matches the standalone tool. */
function atempoChain(factor: number): string {
  const links: string[] = [];
  let remaining = factor;
  while (remaining >= 2) {
    links.push('atempo=2.0');
    remaining /= 2;
  }
  while (remaining <= 0.5 && remaining !== 1) {
    links.push('atempo=0.5');
    remaining *= 2;
  }
  if (Math.abs(remaining - 1) > 0.0001) links.push(`atempo=${remaining}`);
  return links.join(',');
}

const SEG_PREFIX = 'tl-seg';
const FOLD_PREFIX = 'tl-fold';
const TEXT_PREFIX = 'tl-text';
/** Text files of single words, named apart from the line files, so no clip
 *  id can match one. */
const WORD_PREFIX = 'tl-word';

/** A file-name key for clip ids: hex, so no id leads out of the folder, and
 *  as short for a long id as for a short one. */
function clipKey(...ids: string[]): string {
  return createHash('sha256').update(JSON.stringify(ids)).digest('hex').slice(0, 16);
}

/** A disambiguating infix for intermediate filenames — `<tag>-` when a tag is
 *  set (a preview's collision-free paths), empty otherwise (export's stable ones). */
function tagInfix(tag: string | undefined): string {
  return tag ? `${tag}-` : '';
}

function segPath(dir: string, index: number, clipId: string, tag?: string): string {
  return resolve(
    dir,
    `${SEG_PREFIX}-${tagInfix(tag)}${index}-${clipKey(clipId)}.${INTERMEDIATE_EXT}`,
  );
}

interface FrameWindow {
  windowSec: number;
  stillAtSourceSec: number;
}

function frameInput(info: MediaInfo, sourceInSec: number, windowSec: number) {
  const seek = floorUs(sourceInSec + windowSec);
  // Undo each source's seek in its own stream ticks, leaving the timestamps
  // that export's seek to its in-point would have produced.
  return {
    args: ['-noaccurate_seek', ...seekInputArgs(info, seek)],
    restore: `setpts=PTS+round(${seek}/TB)-round(${floorUs(sourceInSec)}/TB),trim=start=0,`,
  };
}

/** Stack the pictures on the canvas frame grid before retiming, fades and
 *  captions. Input 1 is then the muted video, ahead of any extra audio input. */
function pictureGeometry(
  comp: Composition,
  clip: Clip,
  ctx: CompileContext,
  preview?: FrameWindow,
): { chain: string; bottomArgs: string[] } {
  const { width, height, fps, background } = comp;
  const bottom = clip.kind === 'media' ? clip.bottom : undefined;
  // When one seek lands between frames, vstack would discard the other
  // panel's first frames until both are available. Hold each first frame
  // back to zero, except on a preview window starting later in the clip.
  const start = bottom && !preview?.windowSec ? ':start_time=0' : '';
  const normalize = ['setsar=1', `fps=${fps}${start}`, 'format=yuv420p'];
  const primary = (canvas: Composition): string =>
    [...clipFramingFilters(canvas, clip, preview?.stillAtSourceSec), ...normalize].join(',');
  if (clip.kind !== 'media' || !bottom) return { chain: primary(comp), bottomArgs: [] };

  const info = ctx.media.get(bottom.mediaId);
  const issue =
    splitScreenIssue(clip, ctx.media.get(clip.mediaId)) ?? splitScreenIssue(clip, info, bottom);
  if (issue || !info) throw new CompileError(`Cannot stack clip "${clip.id}". ${issue}`);
  if (width % 2 || height % 2 || height < 4) {
    throw new CompileError(
      'Split screen needs even canvas dimensions and at least 4 pixels of height.',
    );
  }
  // Each panel needs an even height in 4:2:0. Give the lower one any remainder.
  const topHeight = Math.floor(height / 4) * 2;
  const lower = framingFilters(
    { fit: 'cover', scale: 1, x: 0.5, y: 0.5 },
    width,
    height - topHeight,
    background,
    fps,
  );
  const sourceInSec = Math.max(0, floorUs(clip.sourceInSec + bottom.offsetSec));
  const input = preview
    ? frameInput(info, sourceInSec, preview.windowSec)
    : { args: seekInputArgs(info, sourceInSec), restore: '' };
  return {
    bottomArgs: input.args,
    chain:
      `${primary({ ...comp, height: topHeight })}[top];` +
      `[1:v]${input.restore}${[...lower, ...normalize].join(',')}[bottom];` +
      '[top][bottom]vstack',
  };
}

/**
 * A clip's segment filters after its input: the video chain (framing onto the
 * canvas, a text clip's own text, effects, then the text over it) and the audio
 * effects. Shared by export and the frame preview, so a preview can't drift
 * from what export draws. The preview passes `stillAtSourceSec`, the source
 * second of its one frame, to frame a moving zoom as it stands then.
 */
function clipChains(
  comp: Composition,
  clip: Clip,
  index: number,
  ctx: CompileContext,
  overlays: TextClip[],
  fadeSuppress: FadeSuppression = { in: false, out: false },
  preview?: FrameWindow,
): { chain: string; bottomArgs: string[]; audio: string[]; textFiles: StepSideFile[] } {
  const outDur = outputDuration(clip);
  const { fps } = comp;
  const { video: fx, audio } = effectFilters(clip, outDur, fps, fadeSuppress);
  const textFiles: StepSideFile[] = [];

  // Overlay times are timeline seconds; the segment runs in output time, which
  // a speed effect scales.
  const ratio = clipDuration(clip) > 0 ? outDur / clipDuration(clip) : 1;
  const end = clipEndSec(clip);
  const segment = { startSec: clip.startSec, ratio };

  const wordFiles = (n: number, id: string): string =>
    resolve(ctx.dir, `${WORD_PREFIX}-${tagInfix(ctx.tag)}${index}-${n}-${clipKey(clip.id, id)}`);

  const measured = new Map<TextClip, { file: string | undefined; words: WordLayout | null }>();
  const isWordByWord =
    highlightedWordsOver(clip, overlays, (text) => {
      const file = fontFor(ctx, text, true);
      const words = wordLayout(text, file);
      measured.set(text, { file, words });
      return words?.pieces.length ?? 0;
    }) <= MAX_HIGHLIGHTED_WORDS;

  if (clip.kind === 'text') {
    const line = resolve(
      ctx.dir,
      `${TEXT_PREFIX}-${tagInfix(ctx.tag)}${index}-${clipKey(clip.id)}.txt`,
    );
    // Words drawn one at a time are placed by the font's measurements, so
    // they need its file even in Latin.
    const isTimed = Boolean(clip.style.highlight && clip.words?.length);
    const layout = measured.get(clip);
    const drawn = textDrawing(
      clip,
      layout ? layout.file : fontFor(ctx, clip, isTimed),
      { line, words: wordFiles(0, clip.id) },
      segment,
      isWordByWord ? layout?.words : null,
    );
    textFiles.push(...drawn.files);
    fx.unshift(...drawn.filters);
  }

  for (const [n, overlay] of overlays.entries()) {
    const from = Math.max(overlay.startSec, clip.startSec);
    const to = Math.min(clipEndSec(overlay), end);
    if (to - from <= ABUT_EPSILON) continue;
    const line = resolve(
      ctx.dir,
      `${TEXT_PREFIX}-${tagInfix(ctx.tag)}${index}-${clipKey(clip.id, overlay.id)}.txt`,
    );
    const layout = measured.get(overlay);
    const drawn = textDrawing(
      overlay,
      layout ? layout.file : fontFor(ctx, overlay, true),
      { line, words: wordFiles(n + 1, overlay.id) },
      segment,
      isWordByWord ? layout?.words : null,
      { from, to },
    );
    textFiles.push(...drawn.files);
    fx.push(...drawn.filters);
  }

  const { chain, bottomArgs } = pictureGeometry(comp, clip, ctx, preview);
  return { chain: [chain, ...fx].join(','), bottomArgs, audio, textFiles };
}

/**
 * Normalize one clip to a self-contained segment: canvas-sized video at the
 * composition fps, effects baked in, and a guaranteed stereo audio track
 * (the source's, or generated silence) so the fold can always join segments.
 * Text clips from the tracks above that overlap the clip are drawn last, over
 * its effects, for the part of them inside it.
 */
function buildSegmentStep(
  comp: Composition,
  clip: Clip,
  index: number,
  ctx: CompileContext,
  overlays: TextClip[],
  fadeSuppress: FadeSuppression = { in: false, out: false },
  joins: Joins = { head: false, tail: false },
  picture: Clip = clip,
): FfmpegStep {
  assertCompilable(clip);
  if (clip.kind === 'media' && picture.kind === 'media' && isMoved(clip, picture)) {
    return buildSplitSegmentStep(comp, clip, picture, index, ctx, overlays, fadeSuppress, joins);
  }
  const outDur = outputDuration(clip);
  const { width, height, fps, background } = comp;
  const out = segPath(ctx.dir, index, clip.id, ctx.tag);
  const {
    chain: videoChain,
    bottomArgs,
    audio: afx,
    textFiles,
  } = clipChains(comp, clip, index, ctx, overlays, fadeSuppress);

  const inputArgs: string[] = [];
  let videoSource: string; // filtergraph input label feeding the video chain, e.g. [0:v]
  let audioSource: string; // BARE stream specifier (e.g. 0:a) — bracket only when fed to a filter

  if (clip.kind === 'media') {
    const info = ctx.media.get(clip.mediaId);
    if (!info)
      throw new CompileError(`No media registered for "${clip.mediaId}" (clip "${clip.id}").`);
    // Input-seek to the trim in-point; the chain + final -t bound the window.
    inputArgs.push(
      ...seekInputArgs(info, clip.sourceInSec, { outputSec: outDur, fps }),
      ...bottomArgs,
    );
    videoSource = '[0:v]';
    if (info.hasAudio) {
      audioSource = '0:a';
    } else {
      inputArgs.push(
        '-f',
        'lavfi',
        '-i',
        `anullsrc=channel_layout=stereo:sample_rate=${SAMPLE_RATE}`,
      );
      audioSource = clip.bottom ? '2:a' : '1:a';
    }
  } else if (clip.kind === 'color') {
    inputArgs.push(
      '-f',
      'lavfi',
      '-i',
      `color=c=${quoteColor(clip.color, `Color clip "${clip.id}" color`)}:s=${width}x${height}:r=${fps}`,
    );
    inputArgs.push(
      '-f',
      'lavfi',
      '-i',
      `anullsrc=channel_layout=stereo:sample_rate=${SAMPLE_RATE}`,
    );
    videoSource = '[0:v]';
    audioSource = '1:a';
  } else {
    // text: a background-colour source with drawtext burned in.
    inputArgs.push(
      '-f',
      'lavfi',
      '-i',
      `color=c=${quoteColor(background, CANVAS_BACKGROUND)}:s=${width}x${height}:r=${fps}`,
    );
    inputArgs.push(
      '-f',
      'lavfi',
      '-i',
      `anullsrc=channel_layout=stereo:sample_rate=${SAMPLE_RATE}`,
    );
    videoSource = '[0:v]';
    audioSource = '1:a';
  }

  // Always normalize audio to a uniform stereo/48k layout BEFORE any effects, so
  // the fold's concat/acrossfade can't silently downmix when a source clip is
  // mono (and so every segment exposes a real [a] output). aformat is a harmless
  // no-op for the already-stereo silence sources. This makes the "guaranteed
  // stereo audio" invariant real, not aspirational.
  // Join fades only where there is sound to click: generated silence needs none.
  const hasSound = clip.kind === 'media' && ctx.media.get(clip.mediaId)?.hasAudio === true;
  const audioChain = [
    ...(hasSound ? [GAPLESS_SOUND] : []),
    'aformat=sample_rates=48000:channel_layouts=stereo',
    ...afx,
    ...(hasSound ? joinFades(clip, outDur, joins) : []),
  ].join(',');

  const filterParts = [`${videoSource}${videoChain}[v]`, `[${audioSource}]${audioChain}[a]`];
  const audioMap = '[a]';

  const args = [
    '-y',
    ...inputArgs,
    '-filter_complex',
    filterParts.join(';'),
    '-map',
    '[v]',
    '-map',
    audioMap,
    '-t',
    String(outDur),
    ...INTERMEDIATE_ENCODE,
    out,
  ];

  return { label: `segment:${clip.id}`, args, output: out, textFiles };
}

/** A clip's framing filters: a still frame, or a zoom that moves over the
 *  source unless `stillAtSourceSec` asks for the frame at one source second. */
function clipFramingFilters(comp: Composition, clip: Clip, stillAtSourceSec?: number): string[] {
  const { width, height, fps, background } = comp;
  const { motion, ...still } = clipFraming(comp, clip);
  if (!motion || clip.kind !== 'media') {
    return framingFilters(still, width, height, background, fps);
  }
  assertMotionFills(clip.id, still, motion);
  if (stillAtSourceSec !== undefined) {
    const scale = zoomAt(still.scale, motion, stillAtSourceSec);
    return framingFilters({ ...still, scale }, width, height, background, fps);
  }
  return motionFramingFilters(still, motion, clip.sourceInSec, width, height, fps);
}

/** A moving zoom is drawn by picking a window out of a picture that covers the
 *  frame, so it can't show bars or a blurred fill: refuse one that would, with
 *  the fix. */
export function assertMotionFills(
  clipId: string,
  framing: Pick<Framing, 'fit' | 'scale'>,
  motion: Motion,
): void {
  if (framing.fit !== 'cover') {
    throw new CompileError(
      `Clip "${clipId}" zooms over time but shows the whole picture (fit ${framing.fit}), and a moving zoom needs the picture to fill the frame. ` +
        `Set it to cover (clip timeline framing ${clipId} --fit cover) or remove the move (--reset).`,
    );
  }
  const wide = Math.min(framing.scale, motion.scale);
  if (wide < 1) {
    throw new CompileError(
      `Clip "${clipId}" zooms over time down to ${wide}, below the frame-filling size 1, which a moving zoom can't show. ` +
        `Start and end the move at 1 or tighter (clip timeline framing ${clipId} --scale 1).`,
    );
  }
}

/**
 * A zoom that moves from `framing.scale` to `motion.scale`, eased in and out
 * over the move's source seconds. The picture is scaled once to cover the
 * canvas at the move's tightest zoom and cropped to what its widest frame
 * shows; `perspective` then picks each frame's window out of that, at the
 * alignment, and the window is scaled to the canvas. `perspective` keeps
 * sub-pixel positions, so a slow push doesn't step a pixel at a time, and keeps
 * the frames' timestamps. Its `in` counts frames from 1 at the clip's
 * in-point, at the canvas rate (hence the `fps` before it), so a frame's source
 * second is the in-point plus (in-1)/fps; the curve is `motionProgress`'s.
 */
function motionFramingFilters(
  framing: Framing,
  motion: Motion,
  sourceInSec: number,
  width: number,
  height: number,
  fps: number,
): string[] {
  const { x, y } = framing;
  const from = framing.scale;
  const tight = Math.max(from, motion.scale);
  const wide = Math.min(from, motion.scale);
  const span = motion.toSec - motion.fromSec;
  const progress = `clip((${seconds(sourceInSec)}+(in-1)/${fps}-${seconds(motion.fromSec)})/${seconds(span)},0,1)`;
  // Register 0 holds the progress, register 1 the window's share of the
  // cropped picture (1 at the widest zoom); each corner expression sets both.
  const share =
    `st(0,${progress});` +
    `st(1,${wide}/(${from}+${decimal(motion.scale - from)}*ld(0)*ld(0)*(3-2*ld(0))));`;
  const left = `W*(1-ld(1))*${x}`;
  const top = `H*(1-ld(1))*${y}`;
  const right = `${left}+W*ld(1)`;
  const bottom = `${top}+H*ld(1)`;
  const corner = (expr: string): string => quoteFilterArg(share + expr);
  return [
    `scale=${even(width * tight)}:${even(height * tight)}:force_original_aspect_ratio=increase:force_divisible_by=2`,
    `crop=w=${quoteFilterArg(`min(iw,${even((width * tight) / wide)})`)}` +
      `:h=${quoteFilterArg(`min(ih,${even((height * tight) / wide)})`)}` +
      `:x=${quoteFilterArg(`(iw-ow)*${x}`)}:y=${quoteFilterArg(`(ih-oh)*${y}`)}`,
    `fps=${fps}`,
    `perspective=x0=${corner(left)}:y0=${corner(top)}:x1=${corner(right)}:y1=${corner(top)}` +
      `:x2=${corner(left)}:y2=${corner(bottom)}:x3=${corner(right)}:y3=${corner(bottom)}` +
      ':interpolation=linear:eval=frame',
    `scale=${width}:${height}`,
  ];
}

/**
 * A segment whose picture and sound cover different stretches of the timeline
 * (a clip at a split edit): its sound window, and the picture `picture` covers,
 * each read from its own seek into the source and each cut to its own length.
 * Speed is refused at split edits, so both run at the source rate.
 */
function buildSplitSegmentStep(
  comp: Composition,
  clip: MediaClip,
  picture: MediaClip,
  index: number,
  ctx: CompileContext,
  overlays: TextClip[],
  fadeSuppress: FadeSuppression,
  joins: Joins,
): FfmpegStep {
  const info = ctx.media.get(clip.mediaId);
  if (!info)
    throw new CompileError(`No media registered for "${clip.mediaId}" (clip "${clip.id}").`);
  const soundSec = clipDuration(clip);
  const pictureSec = clipDuration(picture);
  const out = segPath(ctx.dir, index, clip.id, ctx.tag);
  const { chain, bottomArgs, textFiles } = clipChains(
    comp,
    picture,
    index,
    ctx,
    overlays,
    fadeSuppress,
  );
  const { audio: afx } = effectFilters(clip, soundSec, comp.fps, fadeSuppress);

  const inputArgs = seekInputArgs(info, picture.sourceInSec, {
    outputSec: pictureSec,
    fps: comp.fps,
  });
  inputArgs.push(...bottomArgs);
  let audioSource = '0:a';
  if (!info.hasAudio) {
    inputArgs.push(
      '-f',
      'lavfi',
      '-i',
      `anullsrc=channel_layout=stereo:sample_rate=${SAMPLE_RATE}`,
    );
    audioSource = picture.bottom ? '2:a' : '1:a';
  } else if (picture.sourceInSec !== clip.sourceInSec) {
    inputArgs.push('-ss', String(clip.sourceInSec), '-i', info.path);
    audioSource = picture.bottom ? '2:a' : '1:a';
  }
  const audioChain = [
    ...(info.hasAudio ? [GAPLESS_SOUND] : []),
    'aformat=sample_rates=48000:channel_layouts=stereo',
    ...afx,
    ...(info.hasAudio ? joinFades(clip, soundSec, joins) : []),
    `atrim=duration=${soundSec}`,
  ].join(',');

  const args = [
    '-y',
    ...inputArgs,
    '-filter_complex',
    `[0:v]${chain},trim=duration=${pictureSec}[v];[${audioSource}]${audioChain}[a]`,
    '-map',
    '[v]',
    '-map',
    '[a]',
    '-t',
    String(Math.max(soundSec, pictureSec)),
    ...INTERMEDIATE_ENCODE,
    out,
  ];
  return { label: `segment:${clip.id}`, args, output: out, textFiles };
}

/**
 * Scale, crop and pad a picture onto a `width`x`height` canvas. The default
 * framing keeps the plain fit-and-center chain. Otherwise: scale to fit
 * (contain) or cover the canvas times the zoom, crop whatever overflows at the
 * alignment, then pad whatever falls short at the same alignment — so one chain
 * handles crop and bars on either axis. Blurred fill lays the contained picture
 * over a blurred copy instead of padding (`blurredFillFilters`).
 */
function framingFilters(
  framing: Framing,
  width: number,
  height: number,
  background: string,
  fps: number,
): string[] {
  const pad = `color=${quoteColor(background, CANVAS_BACKGROUND)}`;
  if (framing.fit === 'blur') return blurredFillFilters(framing, width, height, fps);
  if (isDefaultFraming(framing)) {
    return [
      `scale=${width}:${height}:force_original_aspect_ratio=decrease`,
      `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:${pad}`,
    ];
  }
  const { x, y } = framing;
  const mode = framing.fit === 'cover' ? 'increase' : 'decrease';
  return [
    `scale=${even(width * framing.scale)}:${even(height * framing.scale)}:force_original_aspect_ratio=${mode}:force_divisible_by=2`,
    `crop=w=${quoteFilterArg(`min(iw,${width})`)}:h=${quoteFilterArg(`min(ih,${height})`)}` +
      `:x=${quoteFilterArg(`(iw-ow)*${x}`)}:y=${quoteFilterArg(`(ih-oh)*${y}`)}`,
    `pad=${width}:${height}:x=${quoteFilterArg(`(ow-iw)*${x}`)}:y=${quoteFilterArg(`(oh-ih)*${y}`)}:${pad}`,
  ];
}

/** Blurred fill's background is blurred at this fraction of the canvas size,
 *  then scaled back up: the same look as blurring at full size, far cheaper. */
const BLUR_DOWNSCALE = 4;
/** The background's blur sigma, as a share of the downscaled short side
 *  (10 at 270 px, so about 3.7% of the frame). */
const BLUR_SIGMA_SHARE = 1 / 27;
/** The background is dimmed to this much of its brightness, so the sharp
 *  picture stands out. */
const BLUR_DIM = 0.75;

/**
 * Blurred fill: the picture framed as `contain` frames it (zoom, then crop
 * what overflows at the alignment), laid at the alignment over a copy of
 * itself that covers the canvas, centered, blurred and dimmed. One labelled
 * subgraph that ends in the overlay, so the rest of the clip's chain carries on
 * after it with a comma. Both overlay inputs use limited range so they share
 * a black point. The dimming assumes 8-bit luma black at 16 and chroma gray at 128.
 * How `overlay` ends differs between FFmpeg versions: 6 ends its output at
 * its last frame's timestamp, so the canvas-rate `fps` after it drops that
 * frame, and 7 doesn't. Ending with its shorter input (`shortest`) it leaves
 * out that input's last frame in both, so each branch is put on the canvas
 * rate (after its scaling and blur, so a sparse source isn't blurred once per
 * repeated frame), the sharp branch gets one cloned frame and the background
 * two, and the overlay ends on the sharp clone: every frame of the source, no
 * more. An odd canvas side is rounded down to even, as `pad` rounds it for
 * the other fits. The sharp picture is fitted to even sides, so `overlay`,
 * which places it on even pixels, can lay it against the frame's edge, and to
 * at least 2 px, where `force_divisible_by` would round a thinner side to 0.
 */
function blurredFillFilters(
  framing: Framing,
  canvasWidth: number,
  canvasHeight: number,
  fps: number,
): string[] {
  const { x, y } = framing;
  const width = Math.max(2, canvasWidth - (canvasWidth % 2));
  const height = Math.max(2, canvasHeight - (canvasHeight % 2));
  const smallW = even(width / BLUR_DOWNSCALE);
  const smallH = even(height / BLUR_DOWNSCALE);
  const sigma = decimal(Math.min(smallW, smallH) * BLUR_SIGMA_SHARE);
  const dim = (neutral: number): string => `${neutral}+(val-${neutral})*${BLUR_DIM}`;
  const boxW = even(width * framing.scale);
  const boxH = even(height * framing.scale);
  const fitted = (box: number, across: number, along: string, other: string): string =>
    quoteFilterArg(`max(2,round(min(${box},${across}*${along}/${other})/2)*2)`);
  const background = [
    `scale=${smallW}:${smallH}:force_original_aspect_ratio=increase:out_range=tv`,
    `crop=${smallW}:${smallH}`,
    'format=yuv420p',
    `gblur=sigma=${sigma}`,
    `lutyuv=y=${quoteFilterArg(dim(16))}:u=${quoteFilterArg(dim(128))}:v=${quoteFilterArg(dim(128))}`,
    `scale=${width}:${height}`,
    `fps=${fps}`,
    'tpad=stop_mode=clone:stop=2',
  ];
  const picture = [
    `scale=w=${fitted(boxW, boxH, 'iw', 'ih')}:h=${fitted(boxH, boxW, 'ih', 'iw')}:out_range=tv`,
    `crop=w=${quoteFilterArg(`min(iw,${width})`)}:h=${quoteFilterArg(`min(ih,${height})`)}` +
      `:x=${quoteFilterArg(`(iw-ow)*${x}`)}:y=${quoteFilterArg(`(ih-oh)*${y}`)}`,
    `fps=${fps}`,
    'tpad=stop_mode=clone:stop=1',
  ];
  return [
    'split=2[blurbg][blurfg];' +
      `[blurbg]${background.join(',')}[blurred];` +
      `[blurfg]${picture.join(',')}[sharp];` +
      `[blurred][sharp]overlay=x=${quoteFilterArg(`(W-w)*${x}`)}:y=${quoteFilterArg(`(H-h)*${y}`)}:shortest=1`,
  ];
}

/** Nearest even size of at least 2: x264 needs even sides, and scale=0 means "keep". */
function even(size: number): number {
  return Math.max(2, Math.round(size / 2) * 2);
}

/** A number for a filter expression, without float noise (0.2, not 0.19999999999999996). */
function decimal(value: number): string {
  return String(Math.round(value * 1e6) / 1e6);
}

/** Seconds for a filter expression: millisecond precision, no float noise. */
function seconds(sec: number): string {
  return String(Math.round(sec * 1000) / 1000);
}

/** How much of the source a frame preview reads before the frame, at least. */
const FRAME_PREROLL_SEC = 1;

function floorUs(sec: number): number {
  return Math.floor(sec * 1e6 + 1e-6) / 1e6;
}

/** The font file for a text clip, with a missing font reported against the clip.
 *  Text over the picture always gets a file: see `ffmpeg/font.ts`. */
function fontFor(
  ctx: Pick<CompileContext, 'fontFor'>,
  clip: TextClip,
  always: boolean,
): string | undefined {
  const face: FontChoice = { family: clip.style.fontFamily, weight: clip.style.fontWeight };
  const text = drawnText(clip.text, clip.style);
  try {
    return ctx.fontFor ? ctx.fontFor(text, always, face) : fontFileFor(text, { always, ...face });
  } catch (err) {
    if (err instanceof MissingFontError)
      throw new CompileError(`Text clip "${clip.id}": ${err.message}`);
    throw err;
  }
}

/** How a pop grows text as it appears: by this much, settling over `POP_SEC`. */
export const POP_SCALE = 0.14;
const POP_SEC = 0.1;

/**
 * The drawtext filters, and the text files they read, for a text clip over a
 * segment that starts at `segment.startSec` on the timeline and plays
 * `segment.ratio` times as long; `window` is the part of the clip inside it,
 * when the clip isn't the segment itself. Supplying a word layout draws each
 * word separately; otherwise the line is drawn whole.
 * `paths` are the line's text file and the start of its words' file names.
 */
function textDrawing(
  clip: TextClip,
  fontFile: string | undefined,
  paths: { line: string; words: string },
  segment: { startSec: number; ratio: number },
  words: WordLayout | null | undefined,
  window?: { from: number; to: number },
): { filters: string[]; files: StepSideFile[] } {
  const at = (sec: number): string => seconds((sec - segment.startSec) * segment.ratio);
  const during = (from: number, to: number): string => `gte(t,${at(from)})*lt(t,${at(to)})`;
  if (!words) {
    // The pop starts where the clip's pop began (its start, or before it on a
    // caption split from one), so a clip over a cut doesn't pop again.
    const pop = clip.style.pop
      ? {
          atSec: at(clip.startSec + (clip.popStartSec ?? 0)),
          sec: String(POP_SEC * segment.ratio),
        }
      : undefined;
    const path = paths.line;
    return {
      filters: [
        drawtextFilter(path, clip, fontFile, {
          enable: window && during(window.from, window.to),
          pop,
        }),
      ],
      files: [{ path, content: drawnText(clip.text, clip.style) }],
    };
  }
  const from = window?.from ?? clip.startSec;
  const to = window?.to ?? clipEndSec(clip);
  const filters: string[] = [];
  const unspoken: string[] = [];
  const files: StepSideFile[] = [];
  words.pieces.forEach((piece, i) => {
    const path = `${paths.words}-${i}.txt`;
    files.push({ path, content: piece.text });
    const next = words.pieces[i + 1];
    const start = Math.max(from, clip.startSec + piece.startSec);
    const end = Math.min(to, next ? clip.startSec + next.startSec : clipEndSec(clip));
    const isSpoken = end - start > ABUT_EPSILON;
    if (isSpoken) {
      filters.push(
        drawtextFilter(path, clip, fontFile, {
          enable: during(start, end),
          place: { x: piece.x, y: words.y, look: 'highlight' },
        }),
      );
    }
    unspoken.push(
      drawtextFilter(path, clip, fontFile, {
        enable: isSpoken ? `${during(from, to)}*not(${during(start, end)})` : during(from, to),
        place: { x: piece.x, y: words.y, look: 'word' },
      }),
    );
  });
  // The words not being spoken go on top, so a highlight box wider than the
  // space beside its word never covers their letters.
  return { filters: [...filters, ...unspoken], files };
}

/** Whether a text clip's words, style and script let it be drawn a word at a
 *  time, before its font has a say. */
function isLaidOutByWord(clip: TextClip): boolean {
  const { style, words } = clip;
  const { highlight } = style;
  // FFmpeg sizes a line's box from the line as it shapes it, which can kern
  // it narrower than the words placed by their advances, leaving a word
  // outside the box.
  return (
    Boolean(words?.length && (highlight?.color || highlight?.background) && !style.background) &&
    wordLayoutTextIssue(drawnText(clip.text, style)) === undefined
  );
}

export function wordLayoutTextIssue(text: string): 'script' | 'spacing' | undefined {
  if (!isDrawnByAdvances(text)) return 'script';
  // The layout has one baseline and places words by advances, so it can't
  // follow a line break or a tab stop.
  if (/[\t\n\r\v\f\u2028\u2029]/u.test(text)) return 'spacing';
}

/** Where each of a text clip's words sits in its drawn line, or null when the
 *  words don't spell the line with only spaces between them, since a part of
 *  the line would then go undrawn. */
function spelledWords(clip: TextClip): { text: string; at: number; startSec: number }[] | null {
  const line = drawnText(clip.text, clip.style);
  const found: { text: string; at: number; startSec: number }[] = [];
  let cursor = 0;
  for (const word of clip.words ?? []) {
    const text = drawnText(word.text, clip.style);
    if (text.trim() === '') return null;
    const at = line.indexOf(text, cursor);
    if (at < 0 || line.slice(cursor, at).trim() !== '') return null;
    found.push({ text, at, startSec: word.startSec });
    cursor = at + text.length;
  }
  return line.slice(cursor).trim() === '' ? found : null;
}

/**
 * Where each word of a clip with word timings and a highlight is drawn: its
 * text as drawn, its drawtext x (from the line's left edge, set by the
 * anchor), and the line's drawtext y, which puts every word on one baseline.
 * Null when the line can't be laid out a word at a time: no font file, or
 * one whose metrics can't be read or lack a glyph of the text, words that
 * don't spell the text, or a box of the line's own.
 */
function wordLayout(clip: TextClip, fontFile: string | undefined): WordLayout | null {
  const { style } = clip;
  if (!fontFile) return null;
  const line = drawnText(clip.text, style);
  // A variation selector can change the preceding glyph's advance in shaping.
  if (/\p{Variation_Selector}/u.test(line)) return null;
  const formatCharacter = /\p{Cf}/u;
  const widths = glyphWidthsOf(fontFile);
  const metrics = fontLineMetricsOf(fontFile);
  if (!widths || !metrics) return null;
  const em = (text: string): number | null => {
    let sum = 0;
    for (const ch of text) {
      const cp = ch.codePointAt(0) ?? 0;
      const width = widths(cp);
      // FFmpeg can give a missing space an advance when it shapes the line.
      if (width === undefined && (!isInvisible(cp) || /\p{White_Space}/u.test(ch))) return null;
      // A mapped format character can still lose its advance in shaping.
      if (width && formatCharacter.test(ch)) return null;
      sum += width ?? 0;
    }
    return sum;
  };
  const found = spelledWords(clip);
  if (!found) return null;
  const gap = wordGapPx(style);
  const lineEm = em(line);
  if (lineEm === null) return null;
  const width = lineEm * style.fontSize + (found.length - 1) * gap;
  // FFmpeg 6 can draw a missing format character's glyph box over the next word.
  const shown = (text: string): string =>
    [...text]
      .filter((ch) => !formatCharacter.test(ch) || widths(ch.codePointAt(0) ?? 0) !== undefined)
      .join('');
  const pieces: { text: string; x: string; startSec: number }[] = [];
  let before = 0;
  let previousAt = 0;
  for (const [i, word] of found.entries()) {
    const advance = em(line.slice(previousAt, word.at));
    const text = shown(word.text);
    if (advance === null || text === '') return null;
    before += advance;
    previousAt = word.at;
    pieces.push({ text, startSec: word.startSec, x: px(before * style.fontSize + i * gap) });
  }
  const margin = style.margin ?? { x: TEXT_EDGE_PX, y: TEXT_EDGE_PX };
  const lineX = style.anchor.endsWith('left')
    ? `${margin.x}`
    : style.anchor.endsWith('right')
      ? `w-${margin.x}-${px(width)}`
      : `(w-${px(width)})/2`;
  // One baseline for the line, from the font's ascender and descender lines,
  // so words of different heights line up; drawtext places a word by its top,
  // `ascent` above its baseline.
  const above = px(metrics.ascent * style.fontSize);
  const below = px(metrics.descent * style.fontSize);
  const baseline =
    style.baselineY !== undefined
      ? `${style.baselineY}`
      : style.anchor.startsWith('top')
        ? `${margin.y}+${above}`
        : style.anchor.startsWith('bottom')
          ? `h-${margin.y}-${below}`
          : `(h+${above}-${below})/2`;
  const y = `${baseline}-ascent`;
  return { pieces: pieces.map((p) => ({ ...p, x: `${lineX}+${p.x}` })), y };
}

interface WordLayout {
  pieces: { text: string; x: string; startSec: number }[];
  y: string;
}

/** Whether FFmpeg draws text letter after letter at their advances, so its
 *  words can be placed one at a time: Latin, Greek, Cyrillic, Armenian,
 *  Georgian, Chinese, Japanese and Korean, with no combining mark or bidi
 *  control. Arabic, Hebrew, Devanagari, Thai and the like it shapes or orders
 *  itself, and export draws them without a word highlight. */
export function isDrawnByAdvances(text: string): boolean {
  return (
    /^[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Armenian}\p{Script=Georgian}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}\p{Script=Common}\p{Variation_Selector}]*$/u.test(
      text,
    ) && !/\p{Bidi_Control}/u.test(text)
  );
}

/** A pixel length for a filter expression, to a hundredth. */
function px(value: number): string {
  return String(Math.round(value * 100) / 100);
}

/**
 * drawtext for a text clip. `enable` limits it to a window of the segment;
 * `pop` grows it as it appears, from `atSec` (segment time) over `sec`.
 * `place` draws a piece of a line laid out a word at a time, at its x and y:
 * a `word` in the style's look, a spoken word in the `highlight`'s, or the
 * line's `box` alone. `expansion=none`: spoken text like "50%" must not read
 * as a % sequence.
 */
function drawtextFilter(
  textfile: string,
  clip: TextClip,
  fontFile: string | undefined,
  opts: {
    enable?: string;
    pop?: { atSec: string; sec: string };
    place?: { x: string; y: string; look: 'word' | 'highlight' };
  } = {},
): string {
  const { style } = clip;
  const { enable, pop, place } = opts;
  const pos = place ?? anchorPosition(style.anchor, style.margin, style.baselineY);
  const highlight = place?.look === 'highlight' ? style.highlight : undefined;
  const size = pop
    ? // Clamped both ways, so a caption not yet on screen isn't sized huge.
      `${style.fontSize}*(1+${POP_SCALE}*clip(1-(t-(${pop.atSec}))/${pop.sec},0,1))`
    : `${style.fontSize}`;
  const color = highlight?.color ?? style.color;
  const filterOpts = [`textfile=${quoteFilterArg(textfile)}`];
  if (fontFile) filterOpts.push(`fontfile=${quoteFilterArg(fontFile)}`);
  filterOpts.push(
    'expansion=none',
    `fontsize=${quoteFilterArg(size)}`,
    `fontcolor=${quoteFilterArg(color)}`,
    `x=${quoteFilterArg(pos.x)}`,
    `y=${quoteFilterArg(pos.y)}`,
  );
  const box =
    place?.look === 'word'
      ? undefined
      : place?.look === 'highlight'
        ? highlight?.background && {
            color: highlight.background,
            padding: highlight.padding ?? BOX_PADDING_PX,
          }
        : style.background && { color: style.background, padding: style.padding ?? BOX_PADDING_PX };
  if (style.outline && !highlight?.background) {
    filterOpts.push(
      `borderw=${style.outline.width}`,
      `bordercolor=${quoteFilterArg(style.outline.color)}`,
    );
  }
  if (style.shadow) {
    filterOpts.push(
      `shadowx=${style.shadow.x}`,
      `shadowy=${style.shadow.y}`,
      `shadowcolor=${quoteFilterArg(style.shadow.color)}`,
    );
  }
  if (box) {
    filterOpts.push('box=1', `boxcolor=${quoteFilterArg(box.color)}`, `boxborderw=${box.padding}`);
  }
  if (enable) filterOpts.push(`enable=${quoteFilterArg(enable)}`);
  return `drawtext=${filterOpts.join(':')}`;
}

/** The most words the captions over one clip (one exported segment) are
 *  highlighted for, a word at a time; FFmpeg slows with every filter in a
 *  segment, and past this the captions are drawn whole. */
export const MAX_HIGHLIGHTED_WORDS = 300;

/**
 * How many words the text over a picture clip would highlight a word at a
 * time: a text clip's own, and those of the text clips drawn over it. Each
 * adds two filters, which FFmpeg runs on every frame of the clip.
 */
function highlightedWordsOver(
  clip: Clip,
  overlays: readonly TextClip[],
  count: (text: TextClip) => number,
): number {
  const end = clipEndSec(clip);
  const over = overlays.filter(
    (o) => Math.min(clipEndSec(o), end) - Math.max(o.startSec, clip.startSec) > ABUT_EPSILON,
  );
  return [...(clip.kind === 'text' ? [clip] : []), ...over].reduce(
    (sum, text) => sum + (isLaidOutByWord(text) ? count(text) : 0),
    0,
  );
}

/**
 * The picture clips whose captions export draws whole, since more words over
 * them would be highlighted a word at a time than `MAX_HIGHLIGHTED_WORDS`:
 * each with the window its picture plays in, that word count and a warning
 * that says so.
 */
export function picturesPastHighlightBudget(
  comp: Composition,
  ctx: Pick<CompileContext, 'fontFor'> = {},
): { clip: Clip; words: number; warning: string }[] {
  const { picture, overlays } = videoLayers(comp);
  if (!picture) return [];
  const text = overlays.flatMap((t) => t.clips).filter((c): c is TextClip => c.kind === 'text');
  const sorted = [...picture.clips].sort((a, b) => a.startSec - b.startSec);
  const counts = new Map<TextClip, number>();
  return pictureClips(sorted).flatMap((clip) => {
    const words = highlightedWordsOver(clip, text, (caption) => {
      const cached = counts.get(caption);
      if (cached !== undefined) return cached;
      let count = 0;
      try {
        count = wordLayout(caption, fontFor(ctx, caption, true))?.pieces.length ?? 0;
      } catch (err) {
        // Export reports missing glyphs against the clip itself.
        if (!(err instanceof CompileError)) throw err;
      }
      counts.set(caption, count);
      return count;
    });
    const warning = `Captions over clip "${clip.id}" have ${words} highlighted words, more than the ${MAX_HIGHLIGHTED_WORDS} export highlights over one clip, since every highlighted word slows it down; they're drawn whole, without the highlight. Split the clip (timeline split) into parts of up to ${MAX_HIGHLIGHTED_WORDS} words to keep it.`;
    return words > MAX_HIGHLIGHTED_WORDS ? [{ clip, words, warning }] : [];
  });
}

/**
 * What the mp4 export leaves out of the timeline without refusing it: the empty
 * stretch before the first clip, and the word highlight on captions with too
 * many words.
 */
export function exportWarnings(comp: Composition): string[] {
  const { picture, overlays } = videoLayers(comp);
  const first = picture?.clips.reduce((a, b) => (b.startSec < a.startSec ? b : a));
  const gapSec = first?.startSec ?? 0;
  const highlights = picturesPastHighlightBudget(comp).map(({ warning }) => warning);
  if (!first || gapSec <= ABUT_EPSILON) return highlights;
  const hasText = overlays.some((t) => t.clips.some((c) => c.startSec < gapSec - ABUT_EPSILON));
  // To the microsecond: a clip of a rounded length would leave a gap that export refuses.
  const gap = `${Number(gapSec.toFixed(6))}s`;
  return [
    `The timeline is empty until "${first.id}" starts at ${gap}. The mp4 starts there too, ` +
      `so it is ${gap} shorter than the timeline${hasText ? ', and text in the gap is left out' : ''}. ` +
      `To keep the gap, put a color clip of ${gap} at 0s on track "${picture?.id}".`,
    ...highlights,
  ];
}

/** Inset of anchored text from the frame edges when its style sets none. */
export const TEXT_EDGE_PX = 40;

/** How far a text box reaches past its text when its style sets no padding. */
export const BOX_PADDING_PX = 12;

/** How much wider than a space the gap between highlighted words is: the
 *  highlight box's padding, so the box clears the words beside it. None on a
 *  line with a box of its own, which is drawn whole. */
export function wordGapPx(style: TextStyle): number {
  return style.highlight?.background && !style.background
    ? (style.highlight.padding ?? BOX_PADDING_PX)
    : 0;
}

/** drawtext x/y for an anchor, kept `margin` pixels in from the edges it is
 *  anchored to; with a `baselineY`, y puts the baseline there instead, since
 *  drawtext places text by its tallest letter's top, `ascent` above it. */
function anchorPosition(
  anchor: string,
  margin: { x: number; y: number } = { x: TEXT_EDGE_PX, y: TEXT_EDGE_PX },
  baselineY?: number,
): { x: string; y: string } {
  const x = anchor.endsWith('left')
    ? `${margin.x}`
    : anchor.endsWith('right')
      ? `w-text_w-${margin.x}`
      : '(w-text_w)/2';
  const y =
    baselineY !== undefined
      ? `${baselineY}-ascent`
      : anchor.startsWith('top')
        ? `${margin.y}`
        : anchor.startsWith('bottom')
          ? `h-text_h-${margin.y}`
          : '(h-text_h)/2';
  return { x, y };
}

const CANVAS_BACKGROUND = 'Canvas background';

/** color filter `c=` rejects '#rrggbb'; normalize to 0x form, pass names through.
 *  The value lands unquoted in the graph, so anything but a color is refused: a
 *  stored document is only as safe as whatever wrote it. */
function quoteColor(color: string, what: string): string {
  if (!isColor(color)) throw new CompileError(`${what} ${invalidColorMessage(color)}`);
  return color.startsWith('#') ? `0x${color.slice(1)}` : color;
}

/** A point on the timeline for each stream, in timeline seconds: where the
 *  picture and the sound start or end. They differ only at a split edit. */
interface StreamTimes {
  pictureSec: number;
  soundSec: number;
}

/** A stretch of the timeline rendered to a file: a segment, or a fold of
 *  several. It starts before the one it follows ends when `transition` blends
 *  the two. */
interface Piece {
  path: string;
  start: StreamTimes;
  end: StreamTimes;
  /** The transition into it; without one it joins with a cut. */
  transition?: Transition;
  /** Whether its file has the color space of the timeline's first picture: it
   *  is that picture, or a fold (see `pictureJoins`). */
  hasExportColor: boolean;
}

const frameAt = (sec: number, fps: number): number => Math.round(sec * fps);
const sampleAt = (sec: number): number => Math.round(sec * SAMPLE_RATE);

/** How many frames a transition's blend touches. */
const blendFrames = (transition: Transition, fps: number): number =>
  Math.ceil(transition.durationSec * fps);

/** The frame `piece`'s picture is needed up to: its end on the timeline, or the
 *  end of the blend into `next`, whose rounding up can take it further. */
function pictureEndFrame(piece: Piece, next: Piece | undefined, fps: number): number {
  const end = frameAt(piece.end.pictureSec, fps);
  if (!next?.transition) return end;
  return Math.max(end, frameAt(next.start.pictureSec, fps) + blendFrames(next.transition, fps));
}

/**
 * The filters that join the pieces' pictures into `[v]`. A segment's picture
 * comes out up to a frame longer than its clip, and joined as they come those
 * round-ups add up. So each piece is first cut to its stretch of the timeline,
 * at the nearest frame, which carries the rounding into the next piece instead.
 * One that comes up short holds its last frame. Frames are counted from the
 * timeline start and taken relative to the first piece, so a fold in the middle
 * rounds as the whole timeline does.
 *
 * FFmpeg 7 converts the pictures it joins to the color space of the first, and
 * the file is tagged with that one. A fold in the middle can start on a clip
 * tagged unlike the timeline's first, such as a color card, which has no tags:
 * the clips after it would lose theirs, and the next fold would convert them
 * again, wrongly. For such a fold a frame of the timeline's first picture, read
 * from `colorInput`, goes in front, and comes off once the color is settled.
 */
function pictureJoins(pieces: Piece[], fps: number, colorInput?: number): string[] {
  const firstFrame = frameAt((pieces[0] as Piece).start.pictureSec, fps);
  const ends = pieces.map((piece, i) => pictureEndFrame(piece, pieces[i + 1], fps) - firstFrame);
  const isBlank = (ends.at(-1) as number) <= 0;
  // Frame-numbered timestamps, so a one-frame piece can't leave two frames on
  // one time. Rounded, because at some fractional rates the time base is a hair
  // over 1/fps and truncating puts a frame on the tick before. `fps` then gives
  // each frame its length, without which FFmpeg 7 ends the file at the last
  // frame's start and players drop that frame.
  const numbered = `setpts=round(N/(${fps}*TB)),fps=${fps}`;
  const cut = (labels: string[], out: string): string =>
    `${labels.join('')}${labels.length > 1 ? `concat=n=${labels.length}:v=1:a=0,` : ''}${numbered}${out}`;

  const graph: string[] = [];
  // What is joined so far, as labels still to be cut together.
  let joined: string[] = [];
  pieces.forEach((piece, i) => {
    const transition = i > 0 ? piece.transition : undefined;
    const start = frameAt(piece.start.pictureSec, fps) - firstFrame;
    const end = ends[i] as number;
    // A piece shorter than half a frame gets no frame of its own; its sound
    // still joins. When none has a frame, one stays, so there is a picture, and
    // the next fold's count from the timeline start corrects it.
    const least = transition ? blendFrames(transition, fps) : isBlank && i === 0 ? 1 : 0;
    const frames = Math.max(end - start, least);
    if (frames === 0) return;
    // A picture that starts late (FFmpeg 7 keeps a source's late video start in
    // the segment) holds its first frame from zero, so that frames count time.
    graph.push(
      `[${i}:v]fps=${fps}:start_time=0,tpad=stop_mode=clone:stop=${frames},trim=end_frame=${frames}[v${i}]`,
    );
    if (joined.length === 0 && colorInput !== undefined) {
      graph.push(
        `[${colorInput}:v]trim=end_frame=1[color]`,
        `[color][v${i}]concat=n=2:v=1:a=0,trim=start_frame=1,${numbered}[vt${i}]`,
      );
      joined = [`[vt${i}]`];
      return;
    }
    if (!transition) {
      joined.push(`[v${i}]`);
      return;
    }
    if (joined.length > 1) {
      graph.push(cut(joined, `[vc${i}]`));
      joined = [`[vc${i}]`];
    }
    // The blend starts on a frame, and each side keeps enough picture to last
    // through it (the blend drops the rest of the side before it); what it adds
    // past the end comes off again.
    graph.push(
      `${joined[0]}[v${i}]xfade=transition=${transition.kind}:duration=${transition.durationSec}:offset=${start / fps},trim=end_frame=${Math.max(1, end)}[vx${i}]`,
    );
    joined = [`[vx${i}]`];
  });
  return [...graph, cut(joined, '[v]')];
}

/**
 * The filters that join the pieces' sound into `[a]`, each cut to its stretch
 * of the timeline at the exact sample, with silence where it comes up short.
 * The sound of piece n is read from input `firstInput` + n.
 */
function soundJoins(pieces: Piece[], firstInput: number): string[] {
  const cut = (labels: string[], out: string): string =>
    `${labels.join('')}${labels.length > 1 ? `concat=n=${labels.length}:v=0:a=1` : 'anull'}${out}`;
  const graph: string[] = [];
  let joined: string[] = [];
  pieces.forEach((piece, i) => {
    const start = sampleAt(piece.start.soundSec);
    const end = sampleAt(piece.end.soundSec);
    const prev = pieces[i - 1];
    // A blend's two sides overlap by exactly the samples they share, if any.
    const overlap = prev && piece.transition ? sampleAt(prev.end.soundSec) - start : 0;
    // A late start or a gap becomes silence, so that samples count time.
    // aresample closes a gap under 0.1 s by default, which would put the sound
    // after it early, so it fills anything over a millisecond.
    const sound = `[${firstInput + i}:a]aresample=async=1:min_hard_comp=0.001:first_pts=0`;
    if (overlap <= 0) {
      // At least a sample, so a first clip shorter than half a sample still joins.
      const samples = Math.max(1, end - start);
      graph.push(`${sound},apad=whole_len=${samples},atrim=end_sample=${samples}[a${i}]`);
      joined.push(`[a${i}]`);
      return;
    }
    if (joined.length > 1) {
      // concat hands on times in whole microseconds, and acrossfade adds up its
      // frames in the time base it gets, which would lose about 16 us a second.
      graph.push(cut(joined, `,asettb=1/${SAMPLE_RATE}[ac${i}]`));
      joined = [`[ac${i}]`];
    }
    // FFmpeg 7's acrossfade ends at once, with no sound out, when its second
    // side has been read to the end before its first side is through, as a short
    // clip's can be. Endless silence keeps that side open; the joined sound is
    // cut to length instead.
    const total = end - sampleAt((pieces[0] as Piece).start.soundSec);
    graph.push(
      `${sound},apad[a${i}]`,
      `${joined[0]}[a${i}]acrossfade=ns=${overlap},atrim=end_sample=${total}[ax${i}]`,
    );
    joined = [`[ax${i}]`];
  });
  return [...graph, cut(joined, '[a]')];
}

/** Decoder threads per fold input. A fold opens all its inputs at once, and
 *  each thread holds frames, so FFmpeg's default of one per core would make a
 *  fold's memory grow with the machine. */
const FOLD_INPUT_THREADS = 2;

/** The first piece with a frame of its own, whose color a join takes. */
const firstPicture = (pieces: Piece[], fps: number): Piece | undefined =>
  pieces.find(
    (piece, i) => pictureEndFrame(piece, pieces[i + 1], fps) > frameAt(piece.start.pictureSec, fps),
  );

/** Join pieces in one step, each to the one before it with a cut, or with its
 *  transition over the stretch where they overlap: picture to picture, sound to
 *  sound. `colorFrom` is the file of the timeline's first picture. */
function buildFoldArgs(
  pieces: Piece[],
  output: string,
  fps: number,
  hasFullChroma: boolean,
  colorFrom: string | undefined,
): string[] {
  const pictures = pieces.flatMap(({ path }) => [
    ...['-threads', String(FOLD_INPUT_THREADS)],
    ...['-i', path],
  ]);
  // The sound is read on its own: a J-cut needs it before its picture, and each
  // crossfade holds back what it may still blend, so a run of them reads far
  // ahead. From one input, the pictures that come with it would pile up in
  // memory.
  const sounds = pieces.flatMap(({ path }) => ['-i', path]);
  const isOffColor = firstPicture(pieces, fps)?.hasExportColor === false;
  const color = isOffColor && colorFrom ? ['-threads', '1', '-i', colorFrom] : [];
  const graph = [
    ...pictureJoins(pieces, fps, color.length > 0 ? 2 * pieces.length : undefined),
    ...soundJoins(pieces, pieces.length),
  ];
  return [
    '-y',
    ...pictures,
    ...sounds,
    ...color,
    '-filter_complex',
    graph.join(';'),
    '-map',
    '[v]',
    '-map',
    '[a]',
    ...(hasFullChroma ? FULL_CHROMA_INTERMEDIATE_ENCODE : INTERMEDIATE_ENCODE),
    output,
  ];
}

/** Canvas pixels one fold may hold inputs for: four at 4K, sixteen at 1080p.
 *  Each input keeps decoded frames in memory, so a limit in pixels bounds what
 *  they take at any canvas size: a fold peaks near 2 GB at 1080p and 3 GB at 4K,
 *  where the encoder alone takes over half. */
const FOLD_INPUT_PIXELS = 4 * 3840 * 2160;
const MAX_FOLD_INPUTS = 32;

/** How many pieces one fold joins at most. */
export function maxFoldInputs({ width, height }: Pick<Composition, 'width' | 'height'>): number {
  const fitting = Math.floor(FOLD_INPUT_PIXELS / (width * height));
  return Math.min(MAX_FOLD_INPUTS, Math.max(2, fitting));
}

/**
 * For each piece, whether the timeline can be divided right before it: every
 * later piece starts at or after the end of the one before it. Then what comes
 * before and what comes after can be folded apart and joined later with the same
 * result. A transition longer than the clip it leaves, or two that overlap on a
 * short clip, reach back across a join and tie its sides together.
 */
function dividesBefore(pieces: Piece[], fps: number): boolean[] {
  const divides = pieces.map(() => true);
  let nextFrame = Number.POSITIVE_INFINITY;
  let nextSample = Number.POSITIVE_INFINITY;
  for (let i = pieces.length - 1; i > 0; i--) {
    const piece = pieces[i] as Piece;
    const prev = pieces[i - 1] as Piece;
    divides[i] =
      nextFrame >= pictureEndFrame(prev, piece, fps) && nextSample >= sampleAt(prev.end.soundSec);
    nextFrame = Math.min(nextFrame, frameAt(piece.start.pictureSec, fps));
    nextSample = Math.min(nextSample, sampleAt(piece.start.soundSec));
  }
  return divides;
}

/**
 * Fold pieces into one, `max` at a time, and return it. Every fold re-encodes
 * what it joins, so folding one piece after another onto the export so far would
 * take time that grows with the square of the cut count. Here the last fold
 * joins as many as it can, and earlier ones join only enough neighbors to bring
 * the count down to that.
 */
function foldPieces(
  pieces: Piece[],
  max: number,
  fps: number,
  addFold: (pieces: Piece[], isLast: boolean) => string,
): Piece {
  const fold = (joined: Piece[], isLast: boolean): Piece => {
    const first = joined[0] as Piece;
    if (joined.length === 1) return first;
    return {
      ...first,
      path: addFold(joined, isLast),
      end: (joined.at(-1) as Piece).end,
      hasExportColor: true,
    };
  };
  let left = pieces;
  while (left.length > max) {
    const divides = dividesBefore(left, fps);
    const next: Piece[] = [];
    let from = 0;
    while (from < left.length) {
      const excess = next.length + (left.length - from) - max;
      if (excess <= 0) break;
      const limit = Math.min(left.length, from + max, from + excess + 1);
      let to = limit;
      while (to > from && to < left.length && !divides[to]) to--;
      if (to === from) {
        // Tied together for longer than one fold takes: join its start, which
        // is always safe, and leave the rest for the next round.
        next.push(fold(left.slice(from, limit), false));
        from = limit;
        break;
      }
      next.push(fold(left.slice(from, to), false));
      from = to;
    }
    left = [...next, ...left.slice(from)];
  }
  return fold(left, true);
}

/** Tolerance (seconds) for the abutting-sequence check — clip starts are float
 *  sums of durations, so allow a hair of accumulated rounding. */
const ABUT_EPSILON = 1e-4;

/**
 * v1 renders a track as an abutting sequence. Reject gaps/overlaps with a clear
 * error rather than silently collapsing them — the document is the source of
 * truth, so neither export NOR the frame preview may diverge from the timeline it
 * describes. `clips` must be pre-sorted by `startSec`.
 */
function assertAbutting(clips: Clip[]): void {
  for (let i = 1; i < clips.length; i++) {
    const prev = clips[i - 1];
    const cur = clips[i];
    if (!prev || !cur) continue;
    const prevEnd = clipEndSec(prev);
    const delta = cur.startSec - prevEnd;
    if (Math.abs(delta) > ABUT_EPSILON) {
      const kind = delta > 0 ? 'gap' : 'overlap';
      throw new CompileError(
        `Timeline ${kind} between "${prev.id}" (ends ${prevEnd.toFixed(3)}s) and "${cur.id}" ` +
          `(starts ${cur.startSec}s): the timeline needs clips to abut. ` +
          `${kind === 'gap' ? 'Close the gap (or add a filler clip)' : 'Remove the overlap'} — ` +
          `positioned gaps/overlaps are not supported yet.`,
      );
    }
  }
}

/**
 * Render ONE frame at timeline time `atSec` — the agent's "eyes" on the doc.
 * Uses the segment's own video chain (`clipChains`) so the preview can't diverge
 * from what export would produce. A media clip is one step: seek the source to
 * the frame and run the chain on a window starting there, with the timestamps
 * offset so fades and text windows read the time they would in the segment, so
 * the cost doesn't grow with the clip's length. A text or color card (generated,
 * and short) is two: encode its segment, then grab the frame from it. Runs the
 * SAME abutting check as export, so it fails (rather than guessing a clip) on an
 * unexportable doc; throws `CompileError` past the end, in a gap, or on an
 * overlap, and inherits the v1 single-video-track / no-compositing guards.
 *
 * Known v1 limit (flag, don't fix here): a frame inside a transition window
 * shows the underlying clip, not the xfade blend.
 */
export function buildFrameAtPlan(
  comp: Composition,
  ctx: CompileContext,
  atSec: number,
): FfmpegPlan {
  if (atSec < 0) throw new CompileError(`Frame time ${atSec}s is before the timeline start.`);
  const { track, overlays } = selectLayers(comp);
  const sorted = [...track.clips].sort((a, b) => a.startSec - b.startSec);
  // Fail the way export does on an unexportable doc, so the preview tells the
  // truth instead of silently picking one of several overlapping clips.
  assertAbutting(sorted);
  assertSplitEdits(
    sorted,
    new Map(track.transitions.map((t) => [t.afterClipId, t])),
    ctx.media,
    comp.fps,
  );
  // Frames come from where each clip's picture plays, which a split edit moves.
  const clips = pictureClips(sorted);
  const index = clips.findIndex((c) => atSec >= c.startSec && atSec < clipEndSec(c));
  const clip = clips[index];
  if (!clip) {
    const last = clips[clips.length - 1];
    const end = last ? clipEndSec(last) : 0;
    throw new CompileError(
      `No clip at ${atSec}s — the timeline runs to ${end.toFixed(3)}s and ${atSec}s is ` +
        `${atSec >= end ? 'past the end' : 'in a gap'}.`,
    );
  }
  assertCompilable(clip);

  // Map doc-local time to the post-speed SEGMENT timebase. The ratio is 1 unless
  // the clip carries a speed effect, which shortens the segment relative to the
  // document extent — so a frame still lands on the source content the document
  // places at `atSec`.
  const clipDur = clipDuration(clip);
  const outDur = outputDuration(clip);
  const localDoc = atSec - clip.startSec;
  const segTime = clipDur > 0 ? (localDoc * outDur) / clipDur : 0;
  const lastFrame = Math.max(0, outDur - 1 / comp.fps);
  const clamped = Math.max(0, Math.min(segTime, lastFrame));
  const label = `frame:${clip.id}@${atSec}`;

  if (clip.kind === 'media') {
    const info = ctx.media.get(clip.mediaId);
    if (!info) {
      throw new CompileError(`No media registered for "${clip.mediaId}" (clip "${clip.id}").`);
    }
    // Seconds into the clip's source. The seek lands a second before that and
    // keeps every frame from the keyframe before it (`-noaccurate_seek`), so a
    // frame that export repeats into this time (a source slower than the
    // canvas, slow motion, or a screen recording holding a still frame) is
    // still read; undoing the seek gives source time from the clip's in-point.
    // Frames before the in-point are dropped, as export's seek drops them. The
    // chain's speed `setpts` turns source time into segment time, which its
    // fades and text read, and `trim` takes the frame at the frame's segment
    // time. Rounded down, to the microsecond, so the seek never passes the
    // clip's last frame or its out-point.
    const local = floorUs(clamped * speedFactor(clip.effects));
    const windowSec = Math.max(0, local - FRAME_PREROLL_SEC);
    const input = frameInput(info, clip.sourceInSec, windowSec);
    // The first canvas frame at or after the frame's time (`trim` rounds an
    // off-grid start to the nearest frame, which could be the one before), but
    // no later than the segment's last frame: encoding to the clip's length
    // keeps round(length x fps) frames.
    const lastIndex = Math.max(0, Math.round(outDur * comp.fps) - 1);
    const firstFrame = Math.min(Math.ceil(clamped * comp.fps - 1e-6), lastIndex) / comp.fps;
    const { chain, bottomArgs, textFiles } = clipChains(
      comp,
      clip,
      index,
      ctx,
      overlays,
      undefined,
      {
        windowSec,
        // A moving zoom is framed as it stands on the source frame export shows
        // at `firstFrame`: the chain locks the source to the canvas rate before
        // the speed change, whose `setpts` truncates each frame's retimed
        // timestamp to a whole frame and whose `fps` keeps the last frame on it.
        stillAtSourceSec:
          clip.sourceInSec +
          (Math.ceil((Math.round(firstFrame * comp.fps) + 1) * speedFactor(clip.effects) - 1e-9) -
            1) /
            comp.fps,
      },
    );
    const frameStep: FfmpegStep = {
      label,
      args: [
        '-y',
        ...input.args,
        ...bottomArgs,
        '-filter_complex',
        `[0:v]${input.restore}${chain},trim=start=${firstFrame}[v]`,
        ...['-map', '[v]', '-an', '-frames:v', '1', '-q:v', '2'],
        ctx.output,
      ],
      output: ctx.output,
      textFiles,
    };
    return { steps: [frameStep], output: ctx.output, durationSec: 0 };
  }

  // Encode the card's segment exactly as export would, then extract the frame.
  const segStep = buildSegmentStep(comp, clip, index, ctx, overlays);
  const frameStep: FfmpegStep = {
    label,
    args: buildPreviewFrameArgs({ input: segStep.output, output: ctx.output, atSec: clamped }),
    output: ctx.output,
    textFiles: [],
  };

  return { steps: [segStep, frameStep], output: ctx.output, durationSec: 0 };
}

/**
 * Dry-run the export compiler (pure — no FFmpeg runs) to report whether the
 * document can render and, if not, the first blocking reason. Shared by the CLI
 * `timeline show`, the `clip ui` exportable route, and the MCP `timeline_show`
 * so every surface tells the agent the SAME thing about renderability.
 */
export function checkExportable(
  comp: Composition,
  media: Map<MediaId, MediaInfo>,
  dir: string,
): { exportable: boolean; blockers: string[] } {
  try {
    compileTimeline(comp, { media, dir, output: resolve(dir, '.probe.mp4') });
    return { exportable: true, blockers: [] };
  } catch (err) {
    if (err instanceof CompileError) return { exportable: false, blockers: [err.message] };
    throw err;
  }
}

export function compileTimeline(comp: Composition, context: CompileContext): FfmpegPlan {
  const { track, overlays } = selectLayers(comp);
  const ctx = track.muted ? { ...context, media: withoutSound(context.media) } : context;
  const clips = [...track.clips].sort((a, b) => a.startSec - b.startSec);
  const transitionAfter = new Map(track.transitions.map((t) => [t.afterClipId, t]));

  assertAbutting(clips);
  assertSplitEdits(clips, transitionAfter, ctx.media, comp.fps);
  const pictures = pictureClips(clips);

  const steps: FfmpegStep[] = [];

  // 1. Normalize every clip to a segment. Drop a per-clip fade on a boundary that
  // a transition already blends: fadeOut when a transition follows this clip,
  // fadeIn when one precedes it (the preceding clip has a transition after it).
  // The fold (step 2) only xfades a transition that has a FOLLOWING clip, so a
  // transition keyed to the last clip (e.g. left dangling after the next clip was
  // removed) blends nothing — keep that clip's fadeOut rather than silently
  // dropping a fade-to-black to a hard cut.
  const segments = clips.map((clip, i) => {
    const prevClip = clips[i - 1];
    const fadeSuppress: FadeSuppression = {
      in: prevClip ? transitionAfter.has(prevClip.id) : false,
      out: i < clips.length - 1 && transitionAfter.has(clip.id),
    };
    const joins: Joins = {
      head: prevClip !== undefined && !transitionAfter.has(prevClip.id),
      tail: i < clips.length - 1 && !transitionAfter.has(clip.id),
    };
    const picture = pictures[i] as Clip;
    const step = buildSegmentStep(comp, clip, i, ctx, overlays, fadeSuppress, joins, picture);
    steps.push(step);
    // Picture and sound differ in length only at split edits (no speed there).
    const durationSec = outputDuration(clip);
    const shortestSec = Math.min(
      durationSec,
      isMoved(clip, picture) ? clipDuration(picture) : durationSec,
    );
    // How far this clip's picture runs past its sound (negative: stops short).
    const pictureTailSec =
      picture.startSec + clipDuration(picture) - (clip.startSec + clipDuration(clip));
    return { clip, output: step.output, durationSec, shortestSec, pictureTailSec };
  });

  // Single clip: the segment IS the result.
  if (segments.length === 1) {
    if (!steps[0]) throw new CompileError('Nothing to export.');
    return finish(comp, ctx, steps, segments[0]?.durationSec ?? 0);
  }

  // 2. Place the segments on the timeline: each starts where the one before it
  // ends, or earlier by the length of the transition between them.
  let accDur = 0;
  let prevTailSec = 0;
  const pieces = segments.map((seg, i): Piece => {
    const prevClip = segments[i - 1]?.clip;
    const transition = prevClip ? transitionAfter.get(prevClip.id) : undefined;
    // A transition must fit inside BOTH sides: the timeline before it (offset
    // ≥ 0) and the next segment. An over-long xfade/acrossfade otherwise
    // produces a degenerate blend or an intermediate with no audio stream that
    // fails the next fold — so reject it explicitly (the standalone transition
    // tool does the same).
    // Split edits never share a cut with a transition, so the picture and
    // sound before it end together here; the next segment's may not.
    if (
      transition &&
      (transition.durationSec >= accDur || transition.durationSec >= seg.shortestSec)
    ) {
      throw new CompileError(
        `Transition after "${prevClip?.id}" is ${transition.durationSec}s but must be shorter than ` +
          `both adjacent clips (${accDur.toFixed(3)}s before it, ${seg.durationSec}s after). ` +
          `Shorten the transition or lengthen the clips.`,
      );
    }
    const soundSec = accDur - (transition?.durationSec ?? 0); // > 0 by the guard above
    const start = { pictureSec: soundSec + (transition ? 0 : prevTailSec), soundSec };
    accDur = soundSec + seg.durationSec;
    prevTailSec = seg.pictureTailSec;
    const end = { pictureSec: accDur + seg.pictureTailSec, soundSec: accDur };
    return {
      path: seg.output,
      start,
      end,
      hasExportColor: false,
      ...(transition ? { transition } : {}),
    };
  });
  const { fps } = comp;
  const colorPiece = firstPicture(pieces, fps);
  if (colorPiece) colorPiece.hasExportColor = true;

  // 3. Fold them: first each run tied together by transitions, so its chroma is
  // converted for the blends and back once, then the runs, with cuts alone.
  const maxInputs = maxFoldInputs(comp);
  let folds = 0;
  const addFold = (joined: Piece[], hasFullChroma: boolean): string => {
    folds++;
    const kind = joined.some((piece, i) => i > 0 && piece.transition) ? 'xfade' : 'cut';
    const output = resolve(
      ctx.dir,
      `${FOLD_PREFIX}-${tagInfix(ctx.tag)}${folds}.${INTERMEDIATE_EXT}`,
    );
    steps.push({
      label: `fold:${kind}:${folds}`,
      args: buildFoldArgs(joined, output, fps, hasFullChroma, colorPiece?.path),
      output,
      textFiles: [],
    });
    return output;
  };
  const divides = dividesBefore(pieces, fps);
  const runs: Piece[][] = [];
  pieces.forEach((piece, i) => {
    const run = runs.at(-1);
    if (run && (piece.transition || !divides[i])) run.push(piece);
    else runs.push([piece]);
  });
  const joinedRuns = runs.map((run) =>
    foldPieces(run, maxInputs, fps, (joined, isLast) => addFold(joined, !isLast)),
  );
  foldPieces(joinedRuns, maxInputs, fps, (joined) => addFold(joined, false));

  return finish(comp, ctx, steps, accDur);
}

/**
 * The plan whose last step, built like the others to write a lossless
 * intermediate, writes the export instead: picture and sound encoded for
 * delivery, or, when loudness follows, the picture encoded and the sound left
 * lossless in a mix the loudness pass encodes once.
 */
/**
 * Mark each intermediate for deletion after the last step that reads it, so a
 * long timeline never holds all of its lossless segments and folds at once.
 * Every step here reads an intermediate as a whole `-i` argument.
 */
function releaseAfterLastRead(steps: FfmpegStep[]): void {
  const written = new Set<string>();
  const lastReader = new Map<string, FfmpegStep>();
  for (const step of steps) {
    for (const arg of step.args) if (written.has(arg)) lastReader.set(arg, step);
    written.add(step.output);
  }
  for (const [path, step] of lastReader) step.releases = [...(step.releases ?? []), path];
}

function finish(
  comp: Composition,
  ctx: CompileContext,
  steps: FfmpegStep[],
  durationSec: number,
): FfmpegPlan {
  const last = steps[steps.length - 1] as FfmpegStep;
  // Named for its export, so exports to different files never share a mix
  // (a lone clip's export uses no other intermediate).
  const mix = comp.loudness
    ? resolve(
        ctx.dir,
        `${FOLD_PREFIX}-${tagInfix(ctx.tag)}mix-${clipKey(resolve(ctx.output))}.${INTERMEDIATE_EXT}`,
      )
    : undefined;
  const output = mix ?? ctx.output;
  last.args = [
    ...last.args.slice(0, -(INTERMEDIATE_ENCODE.length + 1)),
    ...(mix ? MIX_ENCODE : EXPORT_ENCODE),
    output,
  ];
  last.output = output;
  releaseAfterLastRead(steps);
  return {
    steps,
    output: ctx.output,
    durationSec,
    ...(comp.loudness ? { loudness: { targetLufs: comp.loudness.targetLufs, input: mix } } : {}),
  };
}
