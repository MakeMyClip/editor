import { z } from 'zod';
import {
  aCard,
  type CardName,
  type CardPlan,
  type HookName,
  type HookPlan,
  isHook,
  planCard,
} from './cards.js';
import {
  clipFraming,
  isPictureShorterThanFrame,
  pictureClips,
  speedFactor,
  videoLayers,
} from './compile.js';
import {
  type Clip,
  type Composition,
  clipDuration,
  clipEndSec,
  type MediaClip,
  type Motion,
  makeClipId,
  type Transform,
} from './composition.js';
import { applyOps, type CompositionOp } from './ops.js';
import { findPauses } from './pauses.js';
import { MAX_ZOOM } from './reframe.js';
import type { SpeechLevelsLookup } from './shorts.js';
import { DEFAULT_SPLIT_EDIT_SEC } from './split-edit.js';

/**
 * The editing-preset catalog: named editing moves with the know-how to use
 * them (when, the rule, good defaults), so an agent asks for a punch-in on a
 * stretch of the timeline instead of working out cuts and zoom values. Each
 * ready preset applies to a timeline range and plans ordinary, undoable ops
 * (splits and framing, or the clips of an author card or a hook title), so
 * presets can be laid one after another to script a whole video.
 */

export const PresetNameSchema = z.enum([
  'punch-in',
  'push-in',
  'pull-back',
  'name-tag',
  'end-card',
  'hook-title',
  'hook-card',
]);
export type PresetName = z.infer<typeof PresetNameSchema>;

export interface PresetEntry {
  name: string;
  /** `ready` entries apply over a range with `timeline preset`; `own-command` entries apply
   *  with the command `lowersTo` names. */
  status: 'ready' | 'own-command';
  /** What it looks like, in one line. */
  summary: string;
  when: string;
  /** The editing rule behind it: how much, how long, where to cut. */
  rule: string;
  defaults: Record<string, number>;
  /** The edits it makes on the timeline. */
  lowersTo: string;
}

export const PRESET_CATALOG: readonly PresetEntry[] = [
  {
    name: 'punch-in',
    status: 'ready',
    summary:
      'Cut to a tighter frame of the same shot for a stretch, then cut back to the wide frame.',
    when: 'To stress a key line, or to hide a jump cut inside one continuous shot. Use it on some lines, not every one, so the cuts still read as emphasis.',
    rule: 'Cut in a pause: each edge moves into the longest pause within 0.5 s. Zoom 1.2–1.35 when the source and the export are the same size, since more softens the picture; up to 2 from a 4K source in a 1080p export. Keep the eyes in the top third of the frame (set_framing y).',
    defaults: { scale: 1.3 },
    lowersTo:
      'Splits at fromSec and toSec, then sets the zoom (set_framing scale) of the pieces between.',
  },
  {
    name: 'push-in',
    status: 'ready',
    summary: 'A slow, smooth zoom in over a stretch, then a cut back to the wide frame.',
    when: 'To build toward a line that should land, or to give a static talking shot some life.',
    rule: 'Keep it slow and slight: 1.1–1.2 over 3–8 s reads as a camera move, while faster or tighter reads as an effect. It starts from the current framing with no cut (with one where the range does not fill the frame yet, or right after an earlier move), and cuts back to the wide frame at toSec, in a pause. Avoid two in a row.',
    defaults: { scale: 1.15 },
    lowersTo:
      'Splits at toSec (and at fromSec when the range must change to fit cover, or follows an earlier move), then gives the pieces in the range a moving zoom (transform.motion) from their zoom to scale. A moving zoom fills the frame (fit cover).',
  },
  {
    name: 'pull-back',
    status: 'ready',
    summary: 'Cut in tight, then zoom out smoothly to the wide frame.',
    when: 'To open on a detail (a face, an object, a screen) and widen as the explanation starts, revealing the context.',
    rule: 'Start tight, at 1.3–1.5, and widen over 2–5 s, ending on the current framing so the shot carries on without a cut (with one where the range does not fill the frame yet, or right before a later move). The cut in at fromSec lands in a pause.',
    defaults: { scale: 1.4 },
    lowersTo:
      'Splits at fromSec (and at toSec when the range must change to fit cover, or meets a later move), then gives the pieces in the range a moving zoom (transform.motion) from scale back to their zoom. A moving zoom fills the frame (fit cover).',
  },
  {
    name: 'name-tag',
    status: 'ready',
    summary:
      "The speaker's name in white and their role in yellow, each on a dark box over the picture, at the safe side just above the caption line.",
    when: 'When someone first speaks, so viewers know who is talking and why to listen.',
    rule: 'Once per speaker, early, while they talk, and long enough to read both lines. Not over one-word captions, which sit where the tag goes.',
    defaults: { nameSize: 62, roleSize: 38 },
    lowersTo:
      'Adds a text clip for the name and one for the role (if given) over fromSec–toSec, on the text track "cards" above the picture, each placed by its baseline (baselineY). Sizes are for a canvas 1080 px on its short side and scale with it; Montserrat where it is installed, else the system bold.',
  },
  {
    name: 'end-card',
    status: 'ready',
    summary:
      'A full-frame dark card after the picture: the name in white, a handle in yellow and a call to action in gray, centered.',
    when: 'At the very end, to say who it was and where to follow them.',
    rule: 'One short call to action ("Follow for part 2"), not a list. It plays after the picture: fromSec is where the picture ends (timeline show gives it).',
    defaults: { nameSize: 104, handleSize: 60, ctaSize: 46 },
    lowersTo:
      'Adds a dark color clip on the picture track from fromSec to toSec, which makes the video that much longer with no sound, and a text clip for each line over it on the text track "cards", each placed by its baseline (baselineY). Sizes are for a canvas 1080 px on its short side and scale with it; Montserrat where it is installed, else the system bold.',
  },
  {
    name: 'hook-title',
    status: 'ready',
    summary:
      "The opening line in big white capitals with a black outline, at the top of the frame just below the feeds' top bar.",
    when: 'Over the first 2–3 s of a short, to say what it is about before viewers swipe away.',
    rule: "Use the user's own words, short and concrete (about 8 words at most), while the opening line is said. It wraps into up to three balanced lines and shrinks if needed. Line breaks set the lines explicitly. The plan warns about possible overlap with existing text.",
    defaults: { fontSize: 84, maxLines: 3 },
    lowersTo:
      'Adds a text clip per line over fromSec–toSec, on the text track "hooks" above the picture, each placed by its baseline (baselineY), below the top 12.5% of a portrait frame. Sizes are for a canvas 1080 px on its short side and scale with it; Montserrat where it is installed, else the system bold.',
  },
  {
    name: 'hook-card',
    status: 'ready',
    summary:
      'The opening line in big yellow capitals on dark boxes, centered a little above the middle of the frame.',
    when: 'To open on a bold claim or question that takes over the screen for a moment.',
    rule: "Use the user's own words, shorter than a hook-title (about 6 words), for 1.5–3 s, since it covers the middle of the picture. It wraps like hook-title and sits above where a name tag goes when the frame has room for both. The plan warns about possible overlap with existing text, such as one-word captions, which sit just below it.",
    defaults: { fontSize: 80, maxLines: 3 },
    lowersTo:
      'Adds a text clip per line over fromSec–toSec, on the text track "hooks" above the picture, each placed by its baseline (baselineY). Sizes are for a canvas 1080 px on its short side and scale with it; Montserrat where it is installed, else the system bold.',
  },
  {
    name: 'split-edit',
    status: 'own-command',
    summary:
      "J-cut or L-cut: the next shot's sound starts under the current picture, or the current sound runs on under the next shot.",
    when: 'To smooth a cut between speakers, scenes or topics.',
    rule: "Move the picture cut and keep the sound cut. Timed from a transcript, an L-cut's picture comes in just before the outgoing clip's last phrase, and a J-cut's picture cuts at the first pause in the incoming speech; each clip keeps at least 1 s of its own picture. Without a transcript the picture cut sits 0.5 s from the sound cut. Make split edits after the cuts.",
    defaults: { offsetSec: DEFAULT_SPLIT_EDIT_SEC },
    lowersTo:
      "Not applied with timeline preset, since it sits on a cut rather than over a range: run clip timeline split-edit <clipId> L|J on the clip after the cut (over MCP, the split_edit verb in timeline_edit). It sets that clip's picture offset (setSplitEdit).",
  },
  {
    name: 'bold-yellow',
    status: 'own-command',
    summary:
      'Captions in heavy yellow letters with a black outline and shadow, up to 3 words at a time, no box.',
    when: 'Short-form talking videos (Shorts, Reels, TikTok), where captions carry the video with the sound off.',
    rule: 'A few words at a time, timed to the speech, inside the portrait safe area (clear of the bottom quarter and the side buttons). The outline and shadow keep it readable on any background, so it needs no box.',
    defaults: { fontSize: 74, fontWeight: 700, outline: 6, maxWords: 3 },
    lowersTo:
      'Not applied with timeline preset, since it styles captions rather than a range: run clip timeline captions --style bold-yellow (over MCP, caption_speech with style "bold-yellow"). Sizes are for a canvas 1080 px on its short side and scale with it; Montserrat where it is installed, else the system bold.',
  },
  {
    name: 'clean-box',
    status: 'own-command',
    summary: 'Captions in white on a dark box, up to 5 words at a time, sentence case.',
    when: 'Calmer talking videos, explainers and interviews, or a busy picture where outlined letters would get lost.',
    rule: 'Longer phrases than bold-yellow, at a smaller size, so it reads like subtitles. Inside the portrait safe area, box included.',
    defaults: { fontSize: 54, fontWeight: 800, padding: 18, maxWords: 5 },
    lowersTo:
      'Not applied with timeline preset, since it styles captions rather than a range: run clip timeline captions --style clean-box (over MCP, caption_speech with style "clean-box"). Sizes are for a canvas 1080 px on its short side and scale with it; Montserrat where it is installed, else the system bold.',
  },
  {
    name: 'word-highlight',
    status: 'own-command',
    summary:
      'Captions in white capitals with a black outline, up to 3 words at a time, the word being spoken in yellow.',
    when: 'Fast short-form talking videos, where following each word keeps people watching.',
    rule: "The highlight moves to each word as it is spoken, from the transcript's word timings. Inside the portrait safe area, like bold-yellow.",
    defaults: { fontSize: 78, fontWeight: 900, outline: 7, maxWords: 3 },
    lowersTo:
      'Not applied with timeline preset, since it styles captions rather than a range: run clip timeline captions --style word-highlight (over MCP, caption_speech with style "word-highlight"). Sizes are for a canvas 1080 px on its short side and scale with it; Montserrat where it is installed, else the system bold.',
  },
  {
    name: 'sentence-highlight',
    status: 'own-command',
    summary:
      'Captions in white sentence case with a black outline, up to 3 words at a time, the word being spoken in yellow.',
    when: 'Talking videos that want the word highlight without shouting in capitals, such as explainers, tips and product walk-throughs.',
    rule: "The highlight moves to each word as it is spoken, from the transcript's word timings. Larger than word-highlight, since lowercase letters are smaller, so a longer line breaks into two-word captions to fit. Inside the portrait safe area, like bold-yellow.",
    defaults: { fontSize: 84, fontWeight: 800, outline: 7, maxWords: 3 },
    lowersTo:
      'Not applied with timeline preset, since it styles captions rather than a range: run clip timeline captions --style sentence-highlight (over MCP, caption_speech with style "sentence-highlight"). Sizes are for a canvas 1080 px on its short side and scale with it; Montserrat where it is installed, else the system bold.',
  },
  {
    name: 'word-box',
    status: 'own-command',
    summary:
      'Captions in white capitals, up to 3 words at a time, the word being spoken on a colored box.',
    when: 'Short-form videos on a busy picture, where a color change alone would get lost.',
    rule: "The box moves to each word as it is spoken, from the transcript's word timings; the words sit a little apart so the box clears its neighbors.",
    defaults: { fontSize: 74, fontWeight: 900, padding: 10, maxWords: 3 },
    lowersTo:
      'Not applied with timeline preset, since it styles captions rather than a range: run clip timeline captions --style word-box (over MCP, caption_speech with style "word-box"). Sizes are for a canvas 1080 px on its short side and scale with it; Montserrat where it is installed, else the system bold.',
  },
  {
    name: 'one-word',
    status: 'own-command',
    summary:
      'One big word at a time in white capitals with a black outline, popping in as it is spoken.',
    when: 'Punchy hooks and fast cuts, where each word lands on its own.',
    rule: 'Each word grows 14% larger as it appears and settles over 0.1 s. It sits 40% of the way up the frame, above the usual caption line.',
    defaults: { fontSize: 132, fontWeight: 900, outline: 9, maxWords: 1 },
    lowersTo:
      'Not applied with timeline preset, since it styles captions rather than a range: run clip timeline captions --style one-word (over MCP, caption_speech with style "one-word"). Sizes are for a canvas 1080 px on its short side and scale with it; Montserrat where it is installed, else the system bold.',
  },
];

export interface PresetRequest {
  preset: PresetName;
  /** Timeline second the preset starts at. */
  fromSec: number;
  /** Timeline second it ends at. */
  toSec: number;
  /** How tight: punch-in's zoom, push-in's end zoom, pull-back's start zoom. */
  scale?: number;
  /** An author card's lines: a name, with a name tag's role or an end card's
   *  handle and call to action (cta). */
  name?: string;
  role?: string;
  handle?: string;
  cta?: string;
  /** A hook's words; a line break among them ends a line. */
  text?: string;
  /** An author card's or a hook's font family, instead of Montserrat. */
  fontFamily?: string;
}

export interface PresetPlan {
  ops: CompositionOp[];
  preset: Exclude<PresetName, CardName | HookName>;
  /** The range after its cuts moved into pauses. */
  fromSec: number;
  toSec: number;
  scale: number;
  /** Timeline seconds where the preset cuts. */
  cuts: number[];
  /** Clips whose framing it sets. */
  clipIds: string[];
  warnings: string[];
}

/** Thrown when a preset can't apply to the range it was given. */
export class PresetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PresetError';
  }
}

/** The shortest range a preset applies to. */
const MIN_RANGE_SEC = 0.5;
/** How far a cut looks for a pause, either side. */
const PAUSE_REACH_SEC = 0.5;
/** A cut this close to an existing one uses it instead of leaving a sliver of a clip. */
const EDGE_SNAP_SEC = 0.2;
/** Tolerance for clips that abut. */
const ABUT_EPSILON = 1e-3;
/** Decimal range boundaries can differ by a floating-point rounding error. */
const TIME_ROUNDOFF = 1e-9;

/** A catalog entry by name, or undefined. */
export function presetEntry(name: string): PresetEntry | undefined {
  return PRESET_CATALOG.find((p) => p.name === name);
}

/**
 * Plan a preset over a timeline range of the picture track. The range must lie
 * on one source: one media clip, or the back-to-back pieces a silence or word
 * cut left of it. Cuts move into the nearest pause the source's audio shows;
 * `levels` measures it (absent, or a silent source, cuts at the times given).
 * An author card or a hook plans its clips with `planCard` instead.
 */
export function planPreset<Name extends PresetName>(
  comp: Composition,
  request: PresetRequest & { preset: Name },
  levels?: SpeechLevelsLookup,
  mintId?: () => string,
): Promise<Name extends CardName ? CardPlan : Name extends HookName ? HookPlan : PresetPlan>;
export async function planPreset(
  comp: Composition,
  request: PresetRequest,
  levels?: SpeechLevelsLookup,
  mintId: () => string = makeClipId,
): Promise<PresetPlan | CardPlan | HookPlan> {
  const { preset, fromSec, toSec, name, role, handle, cta, text, fontFamily } = request;
  if (preset === 'name-tag' || preset === 'end-card' || isHook(preset)) {
    if (request.scale !== undefined) {
      throw new PresetError(
        `${aCard(preset, true)} has no scale; it takes the ${isHook(preset) ? 'text' : 'lines'} to show.`,
      );
    }
    if (isHook(preset) && text === undefined) {
      throw new PresetError(`${aCard(preset, true)} needs the text to show, in the user's words.`);
    }
    if (!isHook(preset) && name === undefined) {
      throw new PresetError(`${aCard(preset, true)} needs a name to show.`);
    }
    return planCard(
      comp,
      { card: preset, fromSec, toSec, name, role, handle, cta, text, fontFamily },
      mintId,
    );
  }
  const lines = { name, role, handle, cta, text, fontFamily };
  const given = Object.keys(lines).filter((k) => lines[k as keyof typeof lines] !== undefined);
  if (given.length > 0) {
    throw new PresetError(
      `A ${preset} frames the picture and shows no text, so it takes no ${given.join(', ')}.`,
    );
  }
  const entry = presetEntry(preset);
  if (entry?.status !== 'ready') throw new PresetError(`No preset "${preset}".`);
  if (!(fromSec >= 0 && toSec - fromSec >= MIN_RANGE_SEC - TIME_ROUNDOFF)) {
    throw new PresetError(
      `A ${preset} needs a range of at least ${MIN_RANGE_SEC} s that starts at 0 or later, got ${fromSec}–${toSec} s.`,
    );
  }
  const scale = request.scale ?? (entry.defaults.scale as number);
  if (!(scale > 1 && scale <= MAX_ZOOM)) {
    throw new PresetError(
      `A ${preset}'s scale must be above 1 and at most ${MAX_ZOOM}, got ${scale}.`,
    );
  }

  const run = runUnder(comp, fromSec, toSec);
  const warnings: string[] = [];
  const cutAt = (sec: number): Promise<number> => placeCut(comp, run, sec, levels, warnings);
  // A move carries on from the shot with no cut at its wide end, unless the
  // range doesn't fill the frame yet (a moving zoom needs cover, which changes
  // the picture there) or an earlier move on the clip sits on that side.
  const moves = preset !== 'punch-in';
  const needsCover =
    moves &&
    run
      .filter((c) => c.startSec < toSec - ABUT_EPSILON && clipEndSec(c) > fromSec + ABUT_EPSILON)
      .some((c) => clipFraming(comp, c).fit !== 'cover');
  const cutFrom =
    preset !== 'push-in' ||
    needsCover ||
    moveSide(run, fromSec, (m, sourceSec) => m.toSec <= sourceSec + ABUT_EPSILON);
  const cutTo =
    preset !== 'pull-back' ||
    needsCover ||
    moveSide(run, toSec, (m, sourceSec) => m.fromSec >= sourceSec - ABUT_EPSILON);
  const from = cutFrom ? await cutAt(fromSec) : fromSec;
  const to = cutTo ? await cutAt(toSec) : toSec;
  if (to - from < MIN_RANGE_SEC - TIME_ROUNDOFF) {
    throw new PresetError(
      `Moved into pauses, the range is ${(to - from).toFixed(2)} s, under ${MIN_RANGE_SEC} s. Give it a longer range.`,
    );
  }

  // Split at the cuts, then frame what lies between.
  const ops: CompositionOp[] = [];
  let doc = comp;
  const cuts = [...(cutFrom ? [from] : []), ...(cutTo ? [to] : [])];
  const split = new Set<string>();
  for (const sec of cuts) {
    const piece = pieceAt(doc, sec);
    if (!piece || sec - piece.startSec < ABUT_EPSILON || clipEndSec(piece) - sec < ABUT_EPSILON) {
      continue; // already a cut there
    }
    assertOutsideFades(piece, sec);
    const newClipId = mintId();
    const step: CompositionOp[] = [{ op: 'splitClip', clipId: piece.id, atSec: sec, newClipId }];
    doc = applyOps(doc, step);
    // A split copies the clip's fades to both halves; keep them at its ends
    // only, as a silence cut does, so the new cut doesn't dip.
    step.push(...removeFades(doc, piece.id, 'fadeOut'), ...removeFades(doc, newClipId, 'fadeIn'));
    doc = applyOps(doc, step.slice(1));
    ops.push(...step);
    split.add(piece.id).add(newClipId);
  }
  assertSplitEditsFit(doc, split, levels !== undefined);
  assertTransitionsFit(doc, split);

  // A split can leave a piece of an earlier move wholly before or after it,
  // where that piece only ever shows one end of the move: hold it still there,
  // so the move doesn't override the framing set next.
  const runStart = Math.min(...run.map((c) => c.startSec));
  const runEnd = Math.max(...run.map(clipEndSec));
  for (const piece of picturePieces(doc)) {
    if (piece.startSec < runStart - ABUT_EPSILON || clipEndSec(piece) > runEnd + ABUT_EPSILON) {
      continue;
    }
    const settle = settledFraming(piece);
    ops.push(...settle);
    doc = applyOps(doc, settle);
  }

  const pieces = picturePieces(doc).filter(
    (c) => c.startSec < to - ABUT_EPSILON && clipEndSec(c) > from + ABUT_EPSILON,
  );
  const moving = pieces.find((c) => c.transform?.motion);
  if (moving) {
    throw new PresetError(
      `The range overlaps the zoom move on clip "${moving.id}" (${moving.startSec.toFixed(2)}–${clipEndSec(moving).toFixed(2)} s). Pick a range outside it, or remove the move first (set_framing reset).`,
    );
  }
  const current = sharedFraming(doc, pieces);
  // A move is placed in each piece's own source seconds, the range's timeline
  // span shifted onto the piece, so across a cut that skips footage the zoom
  // carries on from where it was instead of jumping by what was cut. Its fit
  // is pinned: a move needs cover even if the canvas changes to contain.
  const presetTransform = (piece: MediaClip): Partial<Transform> => {
    if (preset === 'punch-in') return { scale };
    const offset = piece.sourceInSec - piece.startSec;
    const window = { fromSec: round(from + offset), toSec: round(to + offset) };
    return preset === 'push-in'
      ? { fit: 'cover', motion: { scale, ...window } }
      : { fit: 'cover', scale, motion: { scale: current.scale, ...window } };
  };
  if (scale <= current.scale) {
    throw new PresetError(
      `The range is already at zoom ${current.scale}; a ${preset} needs a tighter scale than that (it's ${scale}).`,
    );
  }
  if (moves && current.scale < 1) {
    throw new PresetError(
      `The range is at zoom ${current.scale}, wider than the frame-filling size 1, and a moving zoom can't start or end there. Set it to 1 first (set_framing scale 1).`,
    );
  }
  if (moves && needsCover) {
    warnings.push(
      'A moving zoom fills the frame, so the range is set to cover (fit cover), with a cut at each end. On a source the shape of the frame that changes nothing; on another shape it crops instead of showing the whole picture.',
    );
  }
  for (const piece of pieces) {
    ops.push({ op: 'setTransform', clipId: piece.id, transform: presetTransform(piece) });
  }

  return {
    ops,
    preset,
    fromSec: round(from),
    toSec: round(to),
    scale,
    cuts: cuts
      .filter((sec) => ops.some((op) => op.op === 'splitClip' && op.atSec === sec))
      .map(round),
    clipIds: pieces.map((c) => c.id),
    warnings,
  };
}

/** The media clips on the picture track, in time order. */
function picturePieces(comp: Composition): MediaClip[] {
  const track = videoLayers(comp).picture;
  if (!track) return [];
  return track.clips
    .filter((c): c is MediaClip => c.kind === 'media')
    .sort((a, b) => a.startSec - b.startSec);
}

/** The picture clip playing at a timeline second (a cut belongs to the clip after it). */
function pieceAt(comp: Composition, sec: number): MediaClip | undefined {
  return picturePieces(comp).find(
    (c) => c.startSec <= sec + ABUT_EPSILON && sec < clipEndSec(c) - ABUT_EPSILON,
  );
}

/** Whether the clip of the run at `sec` carries a move on the side `test` asks about. */
function moveSide(
  run: MediaClip[],
  sec: number,
  test: (motion: Motion, sourceSec: number) => boolean,
): boolean {
  const piece = run.find((c) => c.startSec <= sec && sec < clipEndSec(c));
  const motion = piece?.transform?.motion;
  return !!piece && !!motion && test(motion, piece.sourceInSec + (sec - piece.startSec));
}

/** Ops that drop a clip's fades of one kind, last first so the indices hold. */
function removeFades(
  comp: Composition,
  clipId: string,
  type: 'fadeIn' | 'fadeOut',
): CompositionOp[] {
  const clip = picturePieces(comp).find((c) => c.id === clipId);
  return (clip?.effects ?? [])
    .flatMap((e, index) => (e.type === type ? [index] : []))
    .reverse()
    .map((index) => ({ op: 'removeEffect', clipId, index }));
}

/** Refuse a cut through a fade, which would end it early on one side and drop it on the other. */
function assertOutsideFades(piece: MediaClip, sec: number): void {
  for (const e of piece.effects) {
    // Fades last output seconds; a speed change scales the clip's timeline span to them.
    const speed = speedFactor(piece.effects);
    const into = (sec - piece.startSec) / speed;
    const before = (clipEndSec(piece) - sec) / speed;
    if (
      (e.type === 'fadeIn' && into < e.durationSec) ||
      (e.type === 'fadeOut' && before < e.durationSec)
    ) {
      const edge = e.type === 'fadeIn' ? 'start' : 'end';
      throw new PresetError(
        `A cut at ${sec.toFixed(2)} s falls inside the ${e.durationSec} s fade at the ${edge} of clip "${piece.id}". Move the range out of the fade, or shorten it.`,
      );
    }
  }
}

function assertSplitEditsFit(
  comp: Composition,
  split: Set<string>,
  canSnapToPauses: boolean,
): void {
  const track = videoLayers(comp).picture;
  if (!track || split.size === 0) return;
  const clips = [...track.clips].sort((a, b) => a.startSec - b.startSec);
  const pictures = pictureClips(clips);
  for (const [i, incoming] of clips.entries()) {
    if (incoming.kind !== 'media' || !incoming.pictureOffsetSec) continue;
    const kind = incoming.pictureOffsetSec < 0 ? 'L' : 'J';
    for (const [piece, side] of [
      [pictures[i - 1], 'before'],
      [pictures[i], 'after'],
    ] as const) {
      if (
        piece?.kind !== 'media' ||
        !split.has(piece.id) ||
        !isPictureShorterThanFrame(piece, comp.fps)
      )
        continue;
      const before = side === 'before';
      const at = before ? clipEndSec(piece) : piece.startSec;
      const nearest = before ? Math.floor(at * comp.fps) : Math.ceil(at * comp.fps);
      const distance = Math.abs(at - nearest / comp.fps);
      // Match export's tolerance for picture cuts just off the frame grid.
      const candidate = { ...piece, sourceInSec: 0, sourceOutSec: distance };
      const frame = isPictureShorterThanFrame(candidate, comp.fps)
        ? nearest + (before ? -1 : 1)
        : nearest;
      const safe = (frame / comp.fps).toFixed(4);
      const direction = before ? 'earlier' : 'later';
      const pauseAdvice = canSnapToPauses
        ? `Pause snapping can move the edge by up to ${PAUSE_REACH_SEC} s before frame rounding. ` +
          `To allow for snapping, request an edge more than ${PAUSE_REACH_SEC} s ${direction} than this limit. `
        : '';
      throw new PresetError(
        `The range leaves less than a frame of picture at the ${kind}-cut into "${incoming.id}". ` +
          `The picture cut is at ${at.toFixed(4)} s. ` +
          `Move the range edge to ${safe} s or ${direction}. ` +
          `The limit applies after cuts snap to frames. ` +
          pauseAdvice +
          `You can also clear the split edit first (clip timeline split-edit ${incoming.id} none).`,
      );
    }
  }
}

/** Refuse a cut that leaves a clip no longer than a transition into or out of it. */
function assertTransitionsFit(comp: Composition, ids: Set<string>): void {
  const track = videoLayers(comp).picture;
  if (!track) return;
  const clips = [...track.clips].sort((a, b) => a.startSec - b.startSec);
  for (const t of track.transitions) {
    const i = clips.findIndex((c) => c.id === t.afterClipId);
    for (const [clip, side] of [
      [clips[i], 'out of'],
      [clips[i + 1], 'into'],
    ] as const) {
      if (!clip || !ids.has(clip.id)) continue;
      const length = clipDuration(clip) / speedFactor(clip.effects);
      if (t.durationSec >= length) {
        throw new PresetError(
          `The cut leaves clip "${clip.id}" ${length.toFixed(2)} s long, no longer than the ${t.durationSec} s transition ${side} it. Move the range away from the transition, or remove it.`,
        );
      }
    }
  }
}

/**
 * The picture clips the range plays over, refused unless they're one source
 * played forward: one clip, or the pieces a silence or word cut left of it.
 * A move is placed in source seconds, which only mean one thing on one source.
 */
function runUnder(comp: Composition, fromSec: number, toSec: number): MediaClip[] {
  const track = videoLayers(comp).picture;
  if (!track) throw new PresetError('The timeline has no picture track to apply a preset to.');
  const clips = [...track.clips].sort((a, b) => a.startSec - b.startSec);
  const first = clips.find((c) => c.startSec <= fromSec && fromSec < clipEndSec(c));
  if (!first) throw new PresetError(`No clip at ${fromSec} s on the picture track.`);
  if (first.kind !== 'media') {
    throw new PresetError(
      `The clip at ${fromSec} s is a ${first.kind} clip; presets frame video clips.`,
    );
  }
  const run: MediaClip[] = [first];
  let last: MediaClip = first;
  for (const next of clips.slice(clips.indexOf(first) + 1)) {
    if (clipEndSec(last) >= toSec - ABUT_EPSILON) break;
    const at = clipEndSec(last).toFixed(2);
    if (next.kind !== 'media' || next.mediaId !== first.mediaId) {
      throw new PresetError(
        `The range crosses into another clip source at ${at} s. End it there, or apply the preset to each part.`,
      );
    }
    if (Math.abs(next.startSec - clipEndSec(last)) > ABUT_EPSILON) {
      throw new PresetError(`The range crosses a gap at ${at} s. End it there.`);
    }
    if (next.sourceInSec < last.sourceOutSec - ABUT_EPSILON) {
      throw new PresetError(
        `The range plays the source out of order at ${at} s (an earlier part follows a later one). End it there.`,
      );
    }
    run.push(next);
    last = next;
  }
  if (clipEndSec(last) < toSec - ABUT_EPSILON) {
    throw new PresetError(
      `The picture ends at ${clipEndSec(last).toFixed(2)} s, before the range does. End the range there.`,
    );
  }
  return run;
}

/** Ops that hold a piece still at the end of its move it shows, when it lies
 *  wholly before the move (its start zoom) or after it (its end zoom). */
function settledFraming(piece: MediaClip): CompositionOp[] {
  const t = piece.transform;
  const motion = t?.motion;
  if (!t || !motion) return [];
  let scale: number;
  if (piece.sourceOutSec <= motion.fromSec + ABUT_EPSILON) scale = t.scale;
  else if (piece.sourceInSec >= motion.toSec - ABUT_EPSILON) scale = motion.scale;
  else return [];
  const { motion: _settled, ...still } = t;
  // setTransform merges, so dropping the move takes a clear and a rewrite.
  return [
    { op: 'clearTransform', clipId: piece.id },
    { op: 'setTransform', clipId: piece.id, transform: { ...still, scale } },
  ];
}

/** The framing every clip in the run shares; a preset continues from it. */
function sharedFraming(comp: Composition, run: Clip[]): ReturnType<typeof clipFraming> {
  const framings = run.map((c) => clipFraming(comp, c));
  const [first] = framings;
  if (!first) throw new PresetError('No clip under the range.');
  if (framings.some((f) => f.scale !== first.scale || f.x !== first.x || f.y !== first.y)) {
    throw new PresetError(
      'The clips under the range are framed differently (zoom or position). Frame them alike, or apply the preset to each part.',
    );
  }
  return first;
}

/**
 * Where a cut near `sec` goes: an existing cut within 0.2 s, else the middle of
 * the longest pause within 0.5 s that the source's audio shows, else `sec`
 * itself, with a warning that it may land in a word; a new cut on the nearest
 * canvas frame.
 */
async function placeCut(
  comp: Composition,
  run: MediaClip[],
  sec: number,
  levels: SpeechLevelsLookup | undefined,
  warnings: string[],
): Promise<number> {
  const edges = run.flatMap((c) => [c.startSec, clipEndSec(c)]);
  const nearEdge = edges.find((edge) => Math.abs(edge - sec) <= EDGE_SNAP_SEC);
  if (nearEdge !== undefined) return nearEdge;
  const piece = run.find((c) => c.startSec <= sec && sec < clipEndSec(c));
  if (!piece) return sec;
  // A new cut goes on the canvas frame grid, since export renders each clip as
  // whole frames and a cut between frames lengthens the picture by one; but not
  // past the clip's edges or across either end of a move on it, where the cut
  // would frame another shot or split the move.
  const motion = piece.transform?.motion;
  const inMove = (at: number): boolean => {
    const source = piece.sourceInSec + (at - piece.startSec);
    return (
      !!motion && source > motion.fromSec + ABUT_EPSILON && source < motion.toSec - ABUT_EPSILON
    );
  };
  const onFrame = (at: number): number => {
    const frame = Math.round(at * comp.fps) / comp.fps;
    const inClip = frame > piece.startSec && frame < clipEndSec(piece);
    return inClip && inMove(frame) === inMove(at) ? frame : at;
  };
  if (!levels) return onFrame(sec);
  const sourceSec = piece.sourceInSec + (sec - piece.startSec);
  let measured: Awaited<ReturnType<SpeechLevelsLookup>>;
  try {
    measured = await levels(comp, piece.id, sourceSec);
  } catch {
    warnings.push(
      `The audio at ${sec.toFixed(2)} s couldn't be measured, so the cut there is at the time given. Look at it or listen.`,
    );
    return onFrame(sec);
  }
  if (!measured) return onFrame(sec); // no sound: a cut anywhere is clean
  const lo = Math.max(piece.sourceInSec, sourceSec - PAUSE_REACH_SEC);
  const hi = Math.min(piece.sourceOutSec, sourceSec + PAUSE_REACH_SEC);
  const pause = findPauses(measured)
    .filter((p) => p.endSec > lo && p.startSec < hi)
    .reduce<{ startSec: number; endSec: number } | undefined>(
      (best, p) => (!best || p.endSec - p.startSec > best.endSec - best.startSec ? p : best),
      undefined,
    );
  if (!pause) {
    warnings.push(
      `No pause within ${PAUSE_REACH_SEC} s of ${sec.toFixed(2)} s, so the cut there is at the time given and may land in a word. Look at it or listen (timeline check).`,
    );
    return onFrame(sec);
  }
  const middle = (Math.max(pause.startSec, lo) + Math.min(pause.endSec, hi)) / 2;
  const inPause = onFrame(piece.startSec + (middle - piece.sourceInSec));
  // The pause can sit right at an existing cut: use it rather than add a sliver.
  return (
    edges.find(
      (edge) =>
        Math.abs(edge - inPause) <= EDGE_SNAP_SEC && Math.abs(edge - sec) <= PAUSE_REACH_SEC,
    ) ?? inPause
  );
}

function round(sec: number): number {
  return Math.round(sec * 1000) / 1000;
}
