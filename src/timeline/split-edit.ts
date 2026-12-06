import { z } from 'zod';
import { isPictureShorterThanFrame, type MediaInfo, pictureClips, speedFactor } from './compile.js';
import {
  type Clip,
  type Composition,
  clipDuration,
  clipEndSec,
  findClip,
  MAX_SPLIT_EDIT_SEC,
  type MediaClip,
  type Track,
} from './composition.js';
import { applyOps, type CompositionOp } from './ops.js';
import type { MediaId } from './schema.js';
import { type ClipWord, clipWords, NoTranscriptError, type Transcript } from './transcript.js';

/**
 * Split edits (J- and L-cuts) timed from the speech. The cut stays where the
 * sound cuts; this decides where the picture cuts, from the words around it:
 *
 *  - L-cut: the next clip's picture comes in just before the outgoing clip's
 *    last phrase (or a word the caller names), and the outgoing voice finishes
 *    over it. The sound still cuts in the pause after that sentence.
 *  - J-cut: the next clip's sound starts at the cut (its breath before the
 *    first sentence), and the outgoing picture holds until the first pause in
 *    that speech (or a word the caller names).
 *
 * The picture cut takes picture from past the edge of a clip. When the source
 * has it, the edit is a roll and nothing else moves. When it doesn't, the clip
 * gives up that much of its own sound at the cut and the rest of the track moves
 * up, refused if that sound holds words.
 */

export const SplitEditKindSchema = z.enum(['L', 'J', 'none']);
export type SplitEditKind = z.infer<typeof SplitEditKindSchema>;

/** Where the picture cuts when no transcript can time it. */
export const DEFAULT_SPLIT_EDIT_SEC = 0.5;
/** The least of its own picture a speech-timed split edit leaves either clip. */
const MIN_PICTURE_SEC = 1;
/** How far before a word the picture cuts, at most: half the gap before it. */
const PICTURE_LEAD_SEC = 0.1;
/** A silence between two words at least this long ends a phrase. */
const PHRASE_GAP_SEC = 0.3;
/** Punctuation that ends a phrase, at the end of a word (closing quotes aside). */
const PHRASE_END = /[.,!?;:…—–-]["'”’)\]]*$/;
const EPSILON = 1e-4;

export class SplitEditError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SplitEditError';
  }
}

export interface SplitEditRequest {
  /** The incoming media clip: the split edit is on the cut into it. */
  clipId: string;
  kind: SplitEditKind;
  /** L: a word of the outgoing clip; J: a word of the incoming clip. The
   *  picture cuts just before it. */
  wordIndex?: number;
  transcriptId?: string;
  /** How far the picture cut sits from the sound cut, instead of the speech's timing. */
  offsetSec?: number;
}

/** What `planSplitEdit` reads beyond the document. */
export interface SplitEditSources {
  /** A media clip and its source's stored transcript; throws `NoTranscriptError`
   *  when it has none. */
  transcript: (
    comp: Composition,
    clipId: string,
    transcriptId?: string,
  ) => Promise<{ clip: MediaClip; transcript: Transcript }>;
  /** Registered media, for source lengths. Without it a J-cut never holds a
   *  picture past its clip's out-point. */
  media?: (comp: Composition) => Promise<Map<MediaId, MediaInfo>>;
}

export interface SplitEditPlan {
  ops: CompositionOp[];
  /** What was done, for the caller: where each cut landed, and any fallback. */
  notes: string[];
}

/** Plan a split edit on the cut into `request.clipId`. */
export async function planSplitEdit(
  comp: Composition,
  request: SplitEditRequest,
  sources: SplitEditSources,
): Promise<SplitEditPlan> {
  if (request.kind === 'none') {
    // No cut needed: this also clears a split edit left behind by a removed clip.
    const clip = findClip(comp, request.clipId)?.clip;
    if (!clip)
      throw new SplitEditError(
        `No clip "${request.clipId}" in the timeline. Run timeline_show to list clip ids.`,
      );
    return clip.kind !== 'media' || clip.pictureOffsetSec === undefined
      ? { ops: [], notes: [] }
      : {
          ops: [{ op: 'setSplitEdit', clipId: clip.id, pictureOffsetSec: null }],
          notes: [`The cut into "${clip.id}" is straight again.`],
        };
  }
  const { offsetSec: asked } = request;
  if (
    asked !== undefined &&
    !(Number.isFinite(asked) && asked > 0 && asked <= MAX_SPLIT_EDIT_SEC)
  ) {
    throw new SplitEditError(
      `offsetSec must be more than 0 and at most ${sec(MAX_SPLIT_EDIT_SEC)}; got ${asked}.`,
    );
  }
  const { track, outgoing, incoming } = locateCut(comp, request.clipId);
  const isL = request.kind === 'L';
  const soundCut = incoming.startSec;
  const frame = 1 / comp.fps;
  const notes: string[] = [];

  let offset: number;
  let why: string;
  if (request.offsetSec !== undefined) {
    offset = request.offsetSec;
    why = 'as asked';
  } else {
    const timed = await timeFromSpeech(comp, request, isL ? outgoing : incoming, soundCut, sources);
    offset = timed.offsetSec;
    why = timed.why;
    if (timed.note) notes.push(timed.note);
  }
  offset = Math.max(frame, Math.round(offset / frame) * frame);
  if (offset > MAX_SPLIT_EDIT_SEC) {
    notes.push(
      `The speech put the picture cut ${sec(offset)} from the sound cut; it is capped at ${sec(MAX_SPLIT_EDIT_SEC)}.`,
    );
    offset = MAX_SPLIT_EDIT_SEC;
  }
  if (request.offsetSec === undefined) {
    // Timed from the speech, never leave the clip that gives up picture a flash of it.
    const shortened = isL ? outgoing : incoming;
    const own = ownPictureSec(track, shortened.id, incoming.id);
    if (own - offset < MIN_PICTURE_SEC - EPSILON) {
      const kept = Math.floor((own - MIN_PICTURE_SEC) / frame + EPSILON) * frame;
      if (kept < frame) {
        throw new SplitEditError(
          `"${shortened.id}" shows only ${sec(own)} of its own picture, too little to share with a split edit ` +
            `(it keeps at least ${sec(MIN_PICTURE_SEC)}). Pass offsetSec to set one anyway.`,
        );
      }
      notes.push(
        `Cutting the picture ${why} would leave "${shortened.id}" ${sec(own - offset)} of its own picture, ` +
          `so the picture cut is ${sec(kept)} from the sound cut instead.`,
      );
      offset = kept;
      why = `keeping ${sec(MIN_PICTURE_SEC)} of "${shortened.id}"'s picture`;
    }
  }

  // The clip that lends picture past its edge, and how much its source has.
  const lender = isL ? incoming : outgoing;
  let handle: number;
  if (isL) {
    handle = incoming.sourceInSec;
  } else {
    const length = (await sources.media?.(comp))?.get(outgoing.mediaId)?.durationSec;
    handle = length === undefined ? 0 : Math.max(0, length - outgoing.sourceOutSec);
  }
  const ripple = Math.max(0, offset - handle);
  const ops: CompositionOp[] = [];
  let soundCutAt = soundCut;
  if (ripple > EPSILON) {
    const sourceOutSec = outgoing.sourceOutSec - ripple;
    if (!isL) refuseShortTransitionSound(track, outgoing, sourceOutSec, offset, comp.fps);
    const isChecked = await refuseDroppedWords(comp, lender, isL, ripple, offset, handle, sources);
    if (isL) {
      ops.push({ op: 'setTrim', clipId: incoming.id, sourceInSec: incoming.sourceInSec + ripple });
    } else {
      ops.push({
        op: 'setTrim',
        clipId: outgoing.id,
        sourceOutSec,
      });
      soundCutAt = soundCut - ripple;
    }
    const after = isL ? clipEndSec(incoming) : soundCut;
    for (const later of track.clips) {
      if (later.id !== outgoing.id && later.startSec >= after - EPSILON) {
        ops.push({
          op: 'moveClip',
          clipId: later.id,
          startSec: Math.max(0, later.startSec - ripple),
        });
      }
    }
    notes.push(
      `"${lender.id}" has only ${sec(handle)} of picture past its ${isL ? 'start' : 'end'}, so it gives up ` +
        `${sec(ripple)} of its own sound at the cut and the clips after it on track "${track.id}" moved up ${sec(ripple)}.` +
        (hasTextAfter(comp, track, soundCutAt)
          ? ' Text on other tracks did not move: make the captions again (caption_speech).'
          : '') +
        (isChecked
          ? ''
          : ` "${lender.id}" has no transcript, so that sound wasn't checked for words: listen at ${sec(soundCutAt)}.`),
    );
  }
  ops.push({
    op: 'setSplitEdit',
    clipId: incoming.id,
    pictureOffsetSec: isL ? -offset : offset,
  });
  refuseEmptyPicture(comp, track, ops, [outgoing.id, incoming.id], offset, request.kind);
  notes.unshift(
    isL
      ? `L-cut into "${incoming.id}": its picture comes in at ${sec(soundCutAt - offset)}, ${why}; ` +
          `the sound cuts at ${sec(soundCutAt)}.`
      : `J-cut into "${incoming.id}": its sound comes in at ${sec(soundCutAt)}; ` +
          `the picture cuts at ${sec(soundCutAt + offset)}, ${why}.`,
  );
  return { ops, notes };
}

/** The media clip `clipId` and the media clip that ends where it starts. */
function locateCut(
  comp: Composition,
  clipId: string,
): { track: Track; outgoing: MediaClip; incoming: MediaClip } {
  for (const track of comp.tracks) {
    const incoming = track.clips.find((c) => c.id === clipId);
    if (!incoming) continue;
    if (incoming.kind !== 'media') {
      throw new SplitEditError(
        `"${clipId}" is a ${incoming.kind} clip; a split edit needs a media clip on each side of the cut.`,
      );
    }
    const outgoing = track.clips.find(
      (c) => c.id !== clipId && Math.abs(clipEndSec(c) - incoming.startSec) <= EPSILON,
    );
    if (!outgoing) {
      throw new SplitEditError(
        `No clip on track "${track.id}" ends where "${clipId}" starts, so there is no cut into it to split.`,
      );
    }
    if (outgoing.kind !== 'media') {
      throw new SplitEditError(
        `"${outgoing.id}" before "${clipId}" is a ${outgoing.kind} clip; a split edit needs a media clip on each side of the cut.`,
      );
    }
    if (track.transitions.some((t) => t.afterClipId === outgoing.id)) {
      throw new SplitEditError(
        `The cut into "${clipId}" has a transition. Remove it first: a cut has a transition or a split edit, not both.`,
      );
    }
    const sped = [outgoing, incoming].find((c) => speedFactor(c.effects) !== 1);
    if (sped) {
      throw new SplitEditError(
        `"${sped.id}" has a speed effect, which a split edit can't be combined with yet. Remove the speed effect first.`,
      );
    }
    return { track, outgoing, incoming };
  }
  throw new SplitEditError(
    `No clip "${clipId}" in the timeline. Run timeline_show to list clip ids.`,
  );
}

/** The picture cut's distance from the sound cut, from the words of `clip` (the
 *  outgoing clip for an L-cut, the incoming one for a J-cut). */
async function timeFromSpeech(
  comp: Composition,
  request: SplitEditRequest,
  clip: MediaClip,
  soundCut: number,
  sources: SplitEditSources,
): Promise<{ offsetSec: number; why: string; note?: string }> {
  const isL = request.kind === 'L';
  const fallback = (reason: string) => ({
    offsetSec: DEFAULT_SPLIT_EDIT_SEC,
    why: `${sec(DEFAULT_SPLIT_EDIT_SEC)} ${isL ? 'before' : 'after'} the sound (the default)`,
    note: `${reason}, so the picture cut is a fixed ${sec(DEFAULT_SPLIT_EDIT_SEC)} from the sound cut. Transcribe it (timeline_transcript) to time the cut from the speech, or pass offsetSec.`,
  });
  let words: ClipWord[];
  try {
    const { transcript } = await sources.transcript(comp, clip.id, request.transcriptId);
    words = clipWords(transcript, clip);
  } catch (err) {
    if (err instanceof NoTranscriptError && request.wordIndex === undefined) {
      return fallback(`"${clip.id}" has no transcript`);
    }
    throw err;
  }
  const before = (i: number): number => {
    const word = words[i] as ClipWord;
    const gapStart = i > 0 ? (words[i - 1] as ClipWord).endSec : clip.startSec;
    return word.startSec - Math.min(PICTURE_LEAD_SEC, Math.max(0, word.startSec - gapStart) / 2);
  };
  let at: number;
  if (request.wordIndex !== undefined) {
    at = words.findIndex((w) => w.index === request.wordIndex);
    if (at === -1) {
      const range =
        words.length > 0 ? ` (its words are ${words[0]?.index}–${words.at(-1)?.index})` : '';
      throw new SplitEditError(
        `Word ${request.wordIndex} isn't in "${clip.id}"${range}. ${isL ? 'An L-cut names a word of the clip before the cut.' : 'A J-cut names a word of the clip after the cut.'}`,
      );
    }
  } else if (words.length === 0) {
    return fallback(`"${clip.id}" has no words in its transcript`);
  } else if (isL) {
    at = lastPhraseStart(words);
    if (at === 0) return fallback(`"${clip.id}" is one phrase`);
  } else {
    at = words.findIndex((w, i) => i > 0 && isPhraseBreak(words[i - 1] as ClipWord, w));
    if (at === -1) return fallback(`"${clip.id}"'s speech has no pause to cut the picture on`);
  }
  const word = words[at] as ClipWord;
  const pictureCut = before(at);
  const offsetSec = isL ? soundCut - pictureCut : pictureCut - soundCut;
  if (offsetSec <= EPSILON) {
    throw new SplitEditError(
      `The word "${word.text}" (${sec(word.startSec)}) is ${isL ? 'not before' : 'not after'} the cut at ${sec(soundCut)}, so the picture can't cut there.`,
    );
  }
  return { offsetSec, why: `before "${word.text}"` };
}

/** The first word of the last phrase: after the last pause or phrase-ending
 *  punctuation before the final word. */
function lastPhraseStart(words: ClipWord[]): number {
  for (let i = words.length - 1; i > 0; i--) {
    if (isPhraseBreak(words[i - 1] as ClipWord, words[i] as ClipWord)) return i;
  }
  return 0;
}

function isPhraseBreak(prev: ClipWord, next: ClipWord): boolean {
  return PHRASE_END.test(prev.text.trim()) || next.startSec - prev.endSec >= PHRASE_GAP_SEC;
}

/** Refuse a ripple that would cut words out of the lending clip's sound. False
 *  when the clip has no transcript to check. */
async function refuseDroppedWords(
  comp: Composition,
  lender: MediaClip,
  isL: boolean,
  ripple: number,
  offset: number,
  handle: number,
  sources: SplitEditSources,
): Promise<boolean> {
  let words: ClipWord[];
  try {
    words = clipWords((await sources.transcript(comp, lender.id)).transcript, lender, {
      anyOverlap: true,
    });
  } catch (err) {
    if (err instanceof NoTranscriptError) return false;
    throw err;
  }
  const from = isL ? lender.startSec : clipEndSec(lender) - ripple;
  const to = isL ? lender.startSec + ripple : clipEndSec(lender);
  const dropped = words.filter((w) => w.endSec > from + EPSILON && w.startSec < to - EPSILON);
  if (dropped.length === 0) return true;
  throw new SplitEditError(
    `The ${isL ? 'L' : 'J'}-cut needs ${sec(offset)} of "${lender.id}"'s picture past its ${isL ? 'start' : 'end'}, ` +
      `but its source has only ${sec(handle)}, and taking the rest from its own sound would cut ` +
      `"${dropped.map((w) => w.text).join(' ')}". Pass a shorter offsetSec (at most ${sec(handle)}), ` +
      `or trim "${lender.id}" so its source has the picture.`,
  );
}

/** How long `clipId`'s picture plays, leaving out any split edit on the cut into
 *  `incomingId` (the one being planned replaces it). */
function ownPictureSec(track: Track, clipId: string, incomingId: string): number {
  const clips = track.clips
    .map((c) =>
      c.id === incomingId && c.kind === 'media' ? { ...c, pictureOffsetSec: undefined } : c,
    )
    .sort((a, b) => a.startSec - b.startSec);
  const picture = pictureClips(clips).find((c) => c.id === clipId);
  return picture ? clipDuration(picture) : 0;
}

/** Export also needs enough sound for the transition, even when the J-cut
 *  holds the clip's original picture. Check before applying the trim. */
function refuseShortTransitionSound(
  track: Track,
  outgoing: MediaClip,
  sourceOutSec: number,
  offset: number,
  fps: number,
): void {
  const before = track.clips.find(
    (c) => c.id !== outgoing.id && Math.abs(clipEndSec(c) - outgoing.startSec) <= EPSILON,
  );
  const into = track.transitions.find((t) => t.afterClipId === before?.id);
  const sound = sourceOutSec - outgoing.sourceInSec;
  if (!into || sound > into.durationSec) return;
  // Offsets snap to frames, and the sound must be strictly longer than the transition.
  const limit = offset + sound - into.durationSec;
  const maxFrames = Math.ceil(limit * fps - 1e-9) - 1;
  const fix =
    maxFrames >= 1
      ? `Pass a shorter offsetSec (at most ${sec(maxFrames / fps)}), or shorten the transition.`
      : 'Shorten the transition before making the split edit.';
  throw new SplitEditError(
    `The J-cut would leave "${outgoing.id}" ${sec(Math.max(0, sound))} of its own sound, no longer than the ` +
      `${sec(into.durationSec)} transition into it. ${fix}`,
  );
}

/** Refuse a split edit that leaves either clip at the cut less than a frame of
 *  its own picture, or too little for a transition into it. */
function refuseEmptyPicture(
  comp: Composition,
  track: Track,
  ops: CompositionOp[],
  clipIds: string[],
  offset: number,
  kind: SplitEditKind,
): void {
  const after = applyOps(comp, ops).tracks.find((t) => t.id === track.id) as Track;
  const sorted = [...after.clips].sort((a, b) => a.startSec - b.startSec);
  const pictures = pictureClips(sorted);
  for (const id of clipIds) {
    const i = sorted.findIndex((c) => c.id === id);
    const picture = pictures[i] as Clip;
    const length = clipDuration(picture);
    if (isPictureShorterThanFrame(picture, comp.fps)) {
      throw new SplitEditError(
        `The ${kind}-cut would leave "${id}" less than a frame of its own picture. ` +
          `Pass an offsetSec under ${sec(offset + length)}.`,
      );
    }
    // The export blends a transition inside the picture of the clip it leads into.
    const into = after.transitions.find((t) => t.afterClipId === sorted[i - 1]?.id);
    if (into && length <= into.durationSec + EPSILON) {
      throw new SplitEditError(
        `The ${kind}-cut would leave "${id}" ${sec(length)} of its own picture, no longer than the ` +
          `${sec(into.durationSec)} transition into it. Pass an offsetSec under ${sec(offset + length - into.durationSec)}, ` +
          'or shorten the transition.',
      );
    }
  }
}

/** Whether text on a track other than `track` is still on screen after `atSec`. */
function hasTextAfter(comp: Composition, track: Track, atSec: number): boolean {
  return comp.tracks.some(
    (t) => t !== track && t.clips.some((c) => c.kind === 'text' && clipEndSec(c) > atSec),
  );
}

/** A J- or L-cut into a clip: where its picture cuts from its start (the sound cut). */
export interface SplitEditSummary {
  kind: 'J' | 'L';
  pictureOffsetSec: number;
}

/** `{ splitEdit }` for a clip with a split edit on the cut into it, else `{}`. */
export function splitEditOf(clip: Clip): { splitEdit?: SplitEditSummary } {
  const offset = clip.kind === 'media' ? clip.pictureOffsetSec : undefined;
  return offset ? { splitEdit: { kind: offset < 0 ? 'L' : 'J', pictureOffsetSec: offset } } : {};
}

/** Seconds, for a message: to the millisecond, no trailing zeros. */
function sec(value: number): string {
  return `${Math.round(value * 1000) / 1000}s`;
}
