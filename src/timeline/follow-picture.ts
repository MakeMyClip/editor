import {
  CARD_TRACK,
  DEFAULT_CAPTION_TRACK,
  HOLD_SEC,
  HOOK_TRACK,
  isClosingMark,
  joinWords,
  MIN_CAPTION_SEC,
} from './captions.js';
import { videoLayers } from './compile.js';
import {
  type Clip,
  type Composition,
  clipDuration,
  clipEndSec,
  findClip,
  type MediaClip,
  makeClipId,
  type TextClip,
  type Track,
} from './composition.js';
import type { CompositionOp, SourceRange } from './ops.js';
import { clipWords, normalizeWord, type Transcript, type WordRange } from './transcript.js';

/**
 * Text follows the picture. An edit that cuts, trims, moves or removes clips of
 * the picture track moves the text drawn over them (captions, cards, hooks,
 * titles) to where that footage plays now, takes the cut words out of their
 * caption, and removes the text whose footage is gone. It is planned from the
 * document before and after the edit, as ops for the same batch, so one undo
 * takes back both.
 */

/** One edit to the picture: its ops, and what a cut among them took out. */
export interface PictureEdit {
  ops: CompositionOp[];
  /** Source ranges a silence cut removed. Whisper can time a word into the
   *  pause beside it, so words over these are still heard. */
  silence?: SourceRange[];
  /** Transcript words a word cut removed, whichever side of its edges whisper
   *  timed them. */
  cutWords?: WordRange[];
}

export interface FollowPlan {
  ops: CompositionOp[];
  /** Text clips now elsewhere on the timeline, as long as before. */
  moved: number;
  /** Text clips that lost words or time to a cut. */
  shortened: number;
  /** Text clips whose footage is gone. */
  removed: string[];
  warnings: string[];
}

/** A media clip's stored transcript; it may throw when there is none. */
export type SpeechLookup = (
  comp: Composition,
  clipId: string,
) => Promise<{ transcript: Transcript }>;

/** Caption times round to the millisecond, so one can start or end half of one
 *  outside the clip it belongs to. */
const EDGE_SEC = 0.0006;
/** How far from a caption's own time its words may start: a word within a
 *  frame of a cut joins the caption beside it. */
const NEARBY_SEC = 0.1;
/** Most texts a warning names. */
const MAX_LISTED = 3;

/** A stretch of the old timeline whose footage still plays, and how far it moved. */
interface Piece {
  clipId: string;
  from: number;
  to: number;
  shift: number;
  /** False when the edit gave the clip's id to another file or card. Text put
   *  there stays with the clip, but what it says is gone. */
  isSameSource: boolean;
}

interface SpokenWord {
  /** The clip it is said on. With a split in the middle of it, the one that
   *  plays most of it, then the one it starts on. */
  clipIds: string[];
  index: number;
  said: string;
  startSec: number;
}

/** A spoken word as a caption shows it. */
interface CaptionWord extends SpokenWord {
  text: string;
  /** The space the caption has before it. */
  space: string;
}

/** The source ranges a cut op takes out of its clip. */
export function removedRanges(comp: Composition, op: CompositionOp): SourceRange[] {
  if (op.op !== 'silenceCut') return [];
  const clip = comp.tracks.flatMap((t) => t.clips).find((c) => c.id === op.clipId);
  if (clip?.kind !== 'media') return [];
  const removed: SourceRange[] = [];
  let cursor = clip.sourceInSec;
  for (const { sourceInSec, sourceOutSec } of op.keepRegions) {
    if (sourceInSec > cursor) removed.push({ sourceInSec: cursor, sourceOutSec: sourceInSec });
    cursor = sourceOutSec;
  }
  if (clip.sourceOutSec > cursor) {
    removed.push({ sourceInSec: cursor, sourceOutSec: clip.sourceOutSec });
  }
  return removed;
}

/**
 * Plan how the text over the picture follows `edits`, which took `before` to
 * `after`. Edits to the text itself leave the rest of it alone.
 */
export async function followPicture(
  before: Composition,
  after: Composition,
  edits: PictureEdit[],
  speechOf: SpeechLookup,
  mintId: () => string = makeClipId,
): Promise<FollowPlan> {
  const plan: FollowPlan = { ops: [], moved: 0, shortened: 0, removed: [], warnings: [] };
  const { picture, overlays } = videoLayers(before);
  const texts = new Set(overlays.flatMap((t) => t.clips).map((c) => c.id));
  const isTextEdit = edits.every(({ ops }) =>
    ops.every((op) => 'clipId' in op && texts.has(op.clipId)),
  );
  if (overlays.length === 0 || isTextEdit) return plan;
  if (!picture) {
    plan.warnings.push(
      "The text didn't follow this edit, because more than one video track has clips. Bring them onto one track, then check the text over them.",
    );
    return plan;
  }

  const lineage = traceClips(edits);
  const placed = picture.clips.map((clip) => piecesOf(clip, after, lineage));
  const isUntouched = placed.every(
    (own, i) =>
      own.length === 1 && own[0]?.isSameSource && isWhole(own[0], picture.clips[i] as Clip),
  );
  const speech = speechReader(before, after, lineage, speechOf);
  const footage: Footage = {
    pictures: picture.clips,
    pieces: placed.flat(),
    added: clipsAdded(before, after, lineage),
    endSec: pictureEndSec(after, overlays),
    fps: before.fps,
  };

  const left: TextClip[] = [];
  const gone: TextClip[] = [];
  const cutShort: TextClip[] = [];
  const unmatched: TextClip[] = [];
  const quoting: TextClip[] = [];
  const inPause: TextClip[] = [];
  for (const track of isUntouched ? [] : overlays) {
    const change: CompositionOp = {
      op: 'updateClips',
      trackId: track.id,
      remove: [],
      move: [],
      add: [],
    };
    for (const text of track.clips) {
      if (text.kind !== 'text') continue;
      const isOwn = !isCaption(track, text);
      const followed = await followText(text, track, footage, speech, mintId);
      if (followed === 'left') left.push(text);
      if (followed === 'left' || !followed) continue;
      const [first] = followed.clips;
      if (followed.isRigid && first) {
        change.move.push({ clipId: text.id, startSec: first.startSec });
      } else {
        change.remove.push(text.id);
        change.add.push(...followed.clips);
      }
      if (!first) plan.removed.push(text.id);
      else if (followed.isShortened) plan.shortened++;
      else if (followed.isMoved) plan.moved++;

      const kept = followed.clips.reduce((sum, c) => sum + c.durationSec, 0);
      if (followed.isInPause) inPause.push(text);
      if (followed.mayShowCutWords) unmatched.push(text);
      if (followed.quotesCutWords && first) quoting.push(text);
      if (isOwn && !first) gone.push(text);
      else if (isOwn && kept < text.durationSec / 2) cutShort.push(text);
    }
    if (change.remove.length + change.move.length > 0) plan.ops.push(change);
  }
  const warn = (texts: TextClip[], message: (names: string) => string): void => {
    if (texts.length > 0) plan.warnings.push(message(listed(texts)));
  };
  warn(gone, (names) => `Text removed with the picture under it: ${names}.`);
  warn(
    cutShort,
    (names) =>
      `Text now shown for less than half as long, since the picture under it was cut: ${names}.`,
  );
  warn(
    unmatched,
    (names) =>
      `Captions that may still show words the edit cut, since their text doesn't match the transcript: ${names}. Correct them with edit_text.`,
  );
  warn(
    quoting,
    (names) =>
      `Text that quotes words the edit cut, left as written: ${names}. Change it with edit_text, or remove it.`,
  );
  warn(
    inPause,
    (names) =>
      `Captions removed with the pause the transcript puts them in: ${names}. If their words can still be heard, add them back with add_text.`,
  );
  warn(
    left,
    (names) =>
      `Text over clips that overlap or no longer follow one another stayed where it was: ${names}. Once the clips are in place, make the captions again and move other text by hand.`,
  );

  for (const clip of picture.clips) {
    const isSwapped = descendants(after, clip.id, lineage).some((now) => !isSameSource(clip, now));
    const added = isSwapped ? null : await speech.addedTo(clip);
    if (!added && !isSwapped) continue;
    const isCaptioned = overlays.some((track) =>
      track.clips.some(
        (c) => isCaption(track, c) && overlapSec(c, clip.startSec, clipEndSec(clip)) > EDGE_SEC,
      ),
    );
    if (!isCaptioned) continue;
    if (isSwapped) {
      plan.warnings.push(
        `Clip "${clip.id}" was replaced, so its captions were removed. If the new clip has speech, make the captions again (caption_speech without a clipId).`,
      );
      continue;
    }
    plan.warnings.push(
      `Clip "${clip.id}" now plays words that have no caption yet (${JSON.stringify(added)}). Make the captions again (caption_speech without a clipId).`,
    );
  }
  return plan;
}

/** The first few texts by name, and how many more there are. */
function listed(texts: TextClip[]): string {
  const names = texts.slice(0, MAX_LISTED).map((text) => {
    const line = text.text.replace(/\s+/gu, ' ');
    return `${JSON.stringify(line.length > 40 ? `${line.slice(0, 39)}…` : line)} (${text.id})`;
  });
  const more = texts.length - names.length;
  return `${names.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

// ─── where the footage went ──────────────────────────────────────────────────

interface Lineage {
  /** Each clip a cut made, and the clip of the old document it came from. */
  rootOf: Map<string, string>;
  silence: Map<string, SourceRange[]>;
  cutWords: Map<string, Set<number>>;
}

function traceClips(edits: PictureEdit[]): Lineage {
  const lineage: Lineage = { rootOf: new Map(), silence: new Map(), cutWords: new Map() };
  for (const { ops, silence = [], cutWords = [] } of edits) {
    for (const op of ops) {
      if (op.op !== 'silenceCut') continue;
      const root = lineage.rootOf.get(op.clipId) ?? op.clipId;
      for (const id of op.newClipIds) lineage.rootOf.set(id, root);
      lineage.silence.set(root, [...(lineage.silence.get(root) ?? []), ...silence]);
      const cut = lineage.cutWords.get(root) ?? new Set<number>();
      for (const { fromIndex, toIndex } of cutWords) {
        for (let i = fromIndex; i <= toIndex; i++) cut.add(i);
      }
      lineage.cutWords.set(root, cut);
    }
  }
  return lineage;
}

/** The part of its source a clip plays; a card's runs from 0. */
function windowOf(clip: Clip): SourceRange {
  return clip.kind === 'media'
    ? { sourceInSec: clip.sourceInSec, sourceOutSec: clip.sourceOutSec }
    : { sourceInSec: 0, sourceOutSec: clip.durationSec };
}

/** The clips of `comp` that play what `clipId` played before the edit. */
function descendants(comp: Composition, clipId: string, { rootOf }: Lineage): Clip[] {
  return comp.tracks
    .flatMap((t) => t.clips)
    .filter((c) => (rootOf.get(c.id) ?? c.id) === clipId)
    .sort((a, b) => windowOf(a).sourceInSec - windowOf(b).sourceInSec);
}

/** The clips an edit put on the timeline that play none of its old footage. */
function clipsAdded(before: Composition, after: Composition, { rootOf }: Lineage): Clip[] {
  const old = new Set(before.tracks.flatMap((t) => t.clips).map((c) => c.id));
  return after.tracks
    .flatMap((t) => t.clips)
    .filter((c) => c.kind !== 'text' && !old.has(c.id) && !rootOf.has(c.id));
}

function pictureEndSec(after: Composition, overlays: Track[]): number {
  const above = new Set(overlays.map((t) => t.id));
  const tracks = after.tracks.filter((t) => t.kind === 'video' && !above.has(t.id));
  return Math.max(0, ...tracks.flatMap((t) => t.clips).map(clipEndSec));
}

function isSameSource(a: Clip, b: Clip): boolean {
  return a.kind === 'media' ? b.kind === 'media' && a.mediaId === b.mediaId : a.kind === b.kind;
}

function piecesOf(clip: Clip, after: Composition, lineage: Lineage): Piece[] {
  const old = windowOf(clip);
  return descendants(after, clip.id, lineage).flatMap((now) => {
    const { sourceInSec, sourceOutSec } = windowOf(now);
    const start = Math.max(sourceInSec, old.sourceInSec);
    const end = Math.min(sourceOutSec, old.sourceOutSec);
    if (end <= start) return [];
    const from = clip.startSec + start - old.sourceInSec;
    const shift = now.startSec + start - sourceInSec - from;
    return [
      {
        clipId: clip.id,
        from,
        to: from + end - start,
        shift,
        isSameSource: isSameSource(clip, now),
      },
    ];
  });
}

function isWhole(piece: Piece, clip: Clip): boolean {
  return (
    Math.abs(piece.shift) < 1e-9 && Math.abs(piece.to - piece.from - clipDuration(clip)) < 1e-9
  );
}

function overlapSec(span: { startSec: number } & Clip, from: number, to: number): number {
  return Math.min(clipEndSec(span), to) - Math.max(span.startSec, from);
}

// ─── one text clip ───────────────────────────────────────────────────────────

interface Footage {
  /** The picture track's clips before the edit. */
  pictures: Clip[];
  /** Where their footage went. */
  pieces: Piece[];
  /** Clips new with the edit. */
  added: Clip[];
  /** Where the picture ends after the edit. */
  endSec: number;
  fps: number;
}

interface Followed {
  /** What the text clip becomes: nothing, itself elsewhere, or a caption for
   *  each clip its words went with. */
  clips: TextClip[];
  /** It is the same clip but for its start. */
  isRigid: boolean;
  isMoved: boolean;
  isShortened: boolean;
  mayShowCutWords: boolean;
  /** It isn't a caption, and says words that were cut. */
  quotesCutWords: boolean;
  /** Its words count as heard, but the pause they were timed in is cut. */
  isInPause: boolean;
}

/** Where a text clip goes: null when it stays as it is, `'left'` when the
 *  picture under it moved but not to one place. Only a caption's text can
 *  change: a title or a hook may say what the speaker does, but it's the
 *  user's own line. */
async function followText(
  text: TextClip,
  track: Track,
  { pictures, pieces, added, endSec: pictureEnd, fps }: Footage,
  speech: SpeechReader,
  mintId: () => string,
): Promise<Followed | 'left' | null> {
  const isSpeech = isCaption(track, text);
  const start = text.startSec;
  const end = clipEndSec(text);
  let under = pictures
    .filter((c) => overlapSec(c, start, end) > EDGE_SEC)
    .sort((a, b) => a.startSec - b.startSec);
  if (under.length === 0) return null;
  const over = (): Piece[] =>
    pieces
      .filter(
        (p) =>
          under.some((c) => c.id === p.clipId) &&
          (p.isSameSource || !isSpeech) &&
          Math.min(p.to, end) - Math.max(p.from, start) > EDGE_SEC,
      )
      .sort((a, b) => a.from - b.from);
  const stays = (kept: Piece[]): boolean =>
    kept.every((p) => Math.abs(p.shift) < 1e-9) && !under.some((c) => lost(c, kept, start, end));

  // Clips overlap while they are being reordered. The words tell which one a
  // caption belongs to; other text could be over either.
  const isShared = under.some((c, i) => {
    const next = under[i + 1];
    return next && clipEndSec(c) - next.startSec > EDGE_SEC;
  });
  // A caption can stay up into the clip after its own, until the two part.
  let hasNextLeft = false;
  if (isShared) {
    if (stays(over())) return null;
    const owner = isSpeech ? await speech.speaker(text, under) : null;
    if (!owner) return 'left';
    hasNextLeft = under.some(
      (c) => Math.abs(c.startSec - clipEndSec(owner)) < EDGE_SEC && !stillFollows(owner, c, pieces),
    );
    under = [owner];
  }

  const kept = over();
  if (stays(kept) && !hasNextLeft) return null;
  const first = kept[0];
  const last = kept.at(-1);
  if (!first || !last) {
    // A new clip in the place of the old, such as a card's background in
    // another color, keeps the text.
    if (
      !isSpeech &&
      added.some((c) => c.startSec < start + EDGE_SEC && clipEndSec(c) > end - EDGE_SEC)
    ) {
      return null;
    }
    const read = isSpeech ? await speech.read(text, under) : null;
    return {
      clips: [],
      isRigid: false,
      isMoved: false,
      isShortened: false,
      mayShowCutWords: false,
      quotesCutWords: false,
      isInPause: read?.some((w) => speech.heardOn(w) !== undefined) ?? false,
    };
  }

  const runs = togetherRuns(kept);
  const isCut =
    isSpeech && under.some((c) => lost(c, kept, start, end) && speech.isCutUnder(c, start, end));
  const read = isSpeech && (isCut || runs.length > 1) ? await speech.read(text, under) : null;
  const words = (read ?? []).map((w) => {
    const clipId = speech.heardOn(w);
    const piece = clipId && (pieceSaying(w, clipId, kept) ?? last);
    return { ...w, run: piece ? runs.find((r) => r.includes(piece)) : undefined };
  });
  const isRead =
    read !== null &&
    words.every((w, i) =>
      words.every((v, j) => j >= i || w.run === v.run || !isMixedUp(words, j, i)),
    );
  if (runs.length > 1 && !isRead) return 'left';

  const isCutHere = isRead && words.some((w) => !w.run);
  const clips: TextClip[] = [];
  let isRigid = false;
  for (const run of runs) {
    const from = run[0] as Piece;
    const to = run.at(-1) as Piece;
    const own = isRead ? words.flatMap((w, i) => (w.run === run ? [{ ...w, i }] : [])) : [];
    if (isRead && own.length === 0) continue;
    const isStartCut =
      from !== first || (start < from.from - EDGE_SEC && under.some((c) => covers(c, start)));
    const isEndCut = to !== last || (end > to.to + EDGE_SEC && under.some((c) => covers(c, end)));
    // Rounding past an edge of its clip would overlap the text beside it, or
    // outlast the picture, once the clip has a new neighbor.
    const isFromEdge = isStartCut || start > from.from - EDGE_SEC;
    const isToEdge = hasNextLeft || isEndCut || end < to.to + EDGE_SEC;
    let startSec = roundNano((isFromEdge ? Math.max(from.from, start) : start) + from.shift);
    let endSec = roundNano((isToEdge ? Math.min(to.to, end) : end) + to.shift);
    if (startSec < 0) {
      // Text that started in a gap keeps its length while there is picture for it.
      endSec = Math.max(endSec, Math.min(roundNano(endSec - startSec), pictureEnd));
      startSec = 0;
    }
    // With its first words cut, a caption waits out a pause left before the rest.
    const lead = own[0];
    const said = lead && lead.i > 0 ? roundNano(at(run, lead.startSec)) : startSec;
    if (said - startSec > HOLD_SEC && endSec - said >= MIN_CAPTION_SEC) startSec = said;
    const isSameLength = Math.abs(endSec - startSec - text.durationSec) < 1e-6;
    const durationSec = isSameLength ? text.durationSec : roundNano(endSec - startSec);
    if (durationSec < 1 / fps - 1e-4) continue;
    const clip: TextClip = {
      ...text,
      id: clips.length === 0 ? text.id : mintId(),
      startSec,
      durationSec,
    };
    if (isStartCut) delete clip.popStartSec;
    const isWholeText = !isRead || own.length === words.length;
    if (!isWholeText) clip.text = spell(own, words);
    const timings = text.words;
    if (isWholeText && isSameLength && run.every((p) => Math.abs(p.shift - from.shift) < 1e-9)) {
      clips.push({ ...text, id: clip.id, startSec: clip.startSec });
      isRigid = runs.length === 1;
      continue;
    }
    if (timings && !isWholeText && timings.length !== words.length) {
      // Timings that don't spell the new text can't light its words.
      delete clip.words;
    } else if (timings) {
      const shown = isWholeText ? timings : timings.filter((_, i) => own.some((w) => w.i === i));
      let previous = Number.NEGATIVE_INFINITY;
      clip.words = shown.map((w, i) => {
        const lit = w.startSec < 0 ? w.startSec : at(run, start + w.startSec) - startSec;
        // The first word is lit from the start.
        previous = Math.max(previous, roundNano(i === 0 ? Math.min(0, lit) : lit));
        return { ...w, startSec: previous };
      });
    }
    clips.push(clip);
  }
  const mayShowCutWords = isCut && !isRead;
  // A name on a card isn't a quote, though it is said too.
  const quotesCutWords =
    !isSpeech && track.id !== CARD_TRACK && (await speech.isQuoteCut(text, under));
  const only = clips.length === 1 ? clips[0] : undefined;
  const isSame =
    only?.startSec === start && only.durationSec === text.durationSec && only.text === text.text;
  if (isSame && !mayShowCutWords && !quotesCutWords) return null;
  const length = clips.reduce((sum, c) => sum + c.durationSec, 0);
  return {
    clips,
    isRigid,
    isMoved: only === undefined || Math.abs(only.startSec - start) > EDGE_SEC,
    isShortened: isCutHere || clips.length > 1 || length < text.durationSec - 2 * EDGE_SEC,
    mayShowCutWords,
    quotesCutWords,
    isInPause: false,
  };
}

/** The piece of a clip a word is said in. Its time rounds to the millisecond,
 *  so it can sit just before the piece it starts. */
function pieceSaying(word: SpokenWord, clipId: string, pieces: Piece[]): Piece | undefined {
  const own = pieces.filter((p) => p.clipId === clipId);
  return own.find((p) => word.startSec < p.to - EDGE_SEC) ?? own.at(-1);
}

/** Whether the clip right after another still plays there. */
function stillFollows(clip: Clip, next: Clip, pieces: Piece[]): boolean {
  const end = pieces.find((p) => p.clipId === clip.id && p.to > clipEndSec(clip) - EDGE_SEC);
  const start = pieces.find((p) => p.clipId === next.id && p.from < next.startSec + EDGE_SEC);
  return end !== undefined && start !== undefined && Math.abs(end.shift - start.shift) < EDGE_SEC;
}

/** Whether a clip's footage between two times was partly cut. */
function lost(clip: Clip, kept: Piece[], from: number, to: number): boolean {
  const start = Math.max(clip.startSec, from);
  const end = Math.min(clipEndSec(clip), to);
  const left = kept
    .filter((p) => p.clipId === clip.id)
    .reduce((sum, p) => sum + Math.max(0, Math.min(p.to, end) - Math.max(p.from, start)), 0);
  return end - start - left > 1e-6;
}

function covers(clip: Clip, sec: number): boolean {
  return sec > clip.startSec - EDGE_SEC && sec < clipEndSec(clip) + EDGE_SEC;
}

/** Pieces grouped while each still follows the one before: they keep their
 *  order and nothing came between them. */
function togetherRuns(pieces: Piece[]): Piece[][] {
  const runs: Piece[][] = [];
  for (const piece of pieces) {
    const run = runs.at(-1);
    const previous = run?.at(-1);
    const gap = previous ? piece.from + piece.shift - (previous.to + previous.shift) : 0;
    if (
      run &&
      previous &&
      gap > -EDGE_SEC &&
      gap < Math.max(0, piece.from - previous.to) + EDGE_SEC
    ) {
      run.push(piece);
    } else runs.push([piece]);
  }
  return runs;
}

/** Where a moment of the old timeline plays now; a cut moment, where the next
 *  footage kept starts. */
function at(pieces: Piece[], sec: number): number {
  for (const { from, to, shift } of pieces) {
    if (sec < to - EDGE_SEC) return Math.max(sec, from) + shift;
  }
  const last = pieces.at(-1);
  return last ? last.to + last.shift : sec;
}

// ─── the words of a caption ──────────────────────────────────────────────────

/** Whether two words of a caption may stand for each other's speech, so one
 *  can't be taken out without the other. */
function isMixedUp(words: CaptionWord[], i: number, j: number): boolean {
  const [a, b] = [words[i] as CaptionWord, words[j] as CaptionWord];
  const isReworded = (w: CaptionWord): boolean => !isSameWord(w.text, w.said);
  // Next to each other, two that aren't the ones said may be in another order
  // or another language; two written as one ("YouTube") can't be parted.
  if (j === i + 1) {
    if (isReworded(a) && isReworded(b)) return true;
    if (b.space === '' && joinWords([a.text, b.text]) !== a.text + b.text) return true;
  }
  return (
    (isReworded(a) && isSameWord(a.text, b.said)) || (isReworded(b) && isSameWord(b.text, a.said))
  );
}

function isSameWord(a: string, b: string): boolean {
  return a === b || (normalizeWord(a) !== '' && normalizeWord(a) === normalizeWord(b));
}

/** The words a caption keeps, spaced as it had them. */
function spell(kept: (CaptionWord & { i: number })[], words: CaptionWord[]): string {
  let out = '';
  for (const [k, word] of kept.entries()) {
    const previous = kept[k - 1];
    if (!previous) {
      out = word.text;
      continue;
    }
    const spaces = words.slice(previous.i + 1, word.i + 1).map((w) => w.space);
    // A line break beside a word taken out still breaks the line there.
    const space = spaces.length > 1 ? spaces.find((s) => s.includes('\n')) : word.space;
    out = space === undefined ? joinWords([out, word.text]) : out + space + word.text;
  }
  return out;
}

interface SpeechReader {
  /** The words said that a caption shows, or null when its text isn't what is
   *  said there. One with a word corrected counts. */
  read: (text: TextClip, under: Clip[]) => Promise<CaptionWord[] | null>;
  /** Whether a text quotes what was said under it, and no longer is. */
  isQuoteCut: (text: TextClip, under: Clip[]) => Promise<boolean>;
  /** Which of several overlapping clips says a caption's text. */
  speaker: (text: TextClip, under: Clip[]) => Promise<Clip | null>;
  /** Whether more than a pause was cut from a clip between two times. */
  isCutUnder: (clip: Clip, from: number, to: number) => boolean;
  /** The clip a word is still heard on after the edit. */
  heardOn: (word: SpokenWord) => string | undefined;
  /** What a clip says now that it didn't before, from its longer window. */
  addedTo: (clip: Clip) => Promise<string | null>;
}

function speechReader(
  before: Composition,
  after: Composition,
  lineage: Lineage,
  speechOf: SpeechLookup,
): SpeechReader {
  interface Said {
    clip: MediaClip;
    transcript: Transcript;
    /** Words any part of the clip plays, and those that count as its own. */
    words: SpokenWord[];
    listed: Set<number>;
    /** The same after the edit. */
    playedNow: Set<number>;
    listedNow: Set<number>;
  }
  const said = new Map<string, Said | null>();

  /** What a clip still plays of its source, a pause cut out of it included. */
  const windowsNow = (clip: Clip): SourceRange[] => {
    const merged: SourceRange[] = [];
    const now = descendants(after, clip.id, lineage).filter((c) => isSameSource(clip, c));
    if (now.length === 0) return merged;
    for (const range of [...now.map(windowOf), ...(lineage.silence.get(clip.id) ?? [])].sort(
      (a, b) => a.sourceInSec - b.sourceInSec,
    )) {
      const last = merged.at(-1);
      if (last && range.sourceInSec <= last.sourceOutSec + 1e-6) {
        last.sourceOutSec = Math.max(last.sourceOutSec, range.sourceOutSec);
      } else merged.push({ ...range });
    }
    return merged;
  };
  const load = async (clip: Clip): Promise<Said | null> => {
    if (clip.kind !== 'media') return null;
    const known = said.get(clip.id);
    if (known !== undefined) return known;
    let transcript: Transcript;
    try {
      ({ transcript } = await speechOf(before, clip.id));
    } catch {
      // Not transcribed, or its source changed or is gone: none of these may
      // stop a trim or a move, which never needed the words before.
      said.set(clip.id, null);
      return null;
    }
    const cut = lineage.cutWords.get(clip.id);
    const now = (anyOverlap: boolean): Set<number> =>
      new Set(
        windowsNow(clip)
          .flatMap((w) => clipWords(transcript, { ...clip, ...w }, { anyOverlap }))
          .flatMap((w) => (cut?.has(w.index) ? [] : [w.index])),
      );
    const loaded: Said = {
      clip,
      transcript,
      words: clipWords(transcript, clip, { anyOverlap: true }).map(
        ({ index, text, startSec }): SpokenWord => ({
          clipIds: [clip.id],
          index,
          said: text,
          startSec,
        }),
      ),
      listed: new Set(clipWords(transcript, clip).map((w) => w.index)),
      playedNow: now(true),
      listedNow: now(false),
    };
    said.set(clip.id, loaded);
    return loaded;
  };

  const wordsNear = async (text: TextClip, under: Clip[]): Promise<SpokenWord[]> =>
    wordsBetween(under, text.startSec - NEARBY_SEC, clipEndSec(text) + NEARBY_SEC);
  const wordsBetween = async (clips: Clip[], from: number, to: number): Promise<SpokenWord[]> => {
    const words: SpokenWord[] = [];
    let previous: { mediaId: string; index: number } | undefined;
    let before: Said | null = null;
    for (const clip of clips) {
      const loaded = await load(clip);
      // Footage that goes back in its source says its words again.
      const isAgain = before && loaded && before.clip.sourceOutSec > loaded.clip.sourceInSec + 1e-4;
      for (const w of loaded?.words ?? []) {
        if (w.startSec < from || w.startSec >= to) continue;
        const mediaId = loaded?.clip.mediaId ?? '';
        const last = words.at(-1);
        // A word said across a split is on both clips.
        const isListedHere = loaded?.listed.has(w.index);
        if (
          previous?.mediaId === mediaId &&
          previous.index === w.index &&
          !(isAgain && isListedHere && before?.listed.has(w.index))
        ) {
          if (last?.index === w.index && isListedHere) last.clipIds.unshift(clip.id);
          continue;
        }
        previous = { mediaId, index: w.index };
        if (last && isClosingMark(w.said)) last.said += w.said;
        else words.push({ ...w, clipIds: [...w.clipIds] });
      }
      before = loaded ?? before;
    }
    return words;
  };
  const isListed = ({ clipIds, index }: SpokenWord): boolean =>
    clipIds.some((id) => said.get(id)?.listed.has(index));
  const heardOn = ({ clipIds, index }: SpokenWord): string | undefined =>
    clipIds.find((clipId) => {
      const loaded = said.get(clipId);
      if (!loaded) return true;
      // A word that runs on from the clip before isn't listed as this clip's.
      return (loaded.listed.has(index) ? loaded.listedNow : loaded.playedNow).has(index);
    });
  /** Whether a clip starts in the middle of a word, as a part split off there
   *  does. */
  const isAfterSplit = ({ clip, transcript, words }: Said): boolean => {
    const first = transcript.words[words[0]?.index ?? -1];
    return first !== undefined && first.startSec < clip.sourceInSec - 1e-4;
  };
  /** A split clip with a part made longer plays the words at the split on both
   *  parts. A caption over the two shows each once, so they're one word here,
   *  first on the first part, unless that one plays less than half of it and
   *  the other plays more. */
  const joinSplit = (words: SpokenWord[], under: Clip[]): SpokenWord[] => {
    const joined = new Map<string, SpokenWord & { playedSec: number }>();
    const once = words.flatMap((word) => {
      const loaded = said.get(word.clipIds[0] ?? '');
      const spoken = loaded?.transcript.words[word.index];
      if (!loaded || !spoken) return [word];
      const { clip } = loaded;
      const playedSec =
        Math.min(clip.sourceOutSec, spoken.endSec) - Math.max(clip.sourceInSec, spoken.startSec);
      const key = `${clip.mediaId} ${word.index}`;
      const earlier = joined.get(key);
      if (!earlier || !isAfterSplit(loaded)) {
        const own = { ...word, clipIds: [...word.clipIds], playedSec };
        joined.set(key, own);
        return [own];
      }
      const isBarelyPlayed = earlier.playedSec < (spoken.endSec - spoken.startSec) / 2;
      if (isBarelyPlayed && playedSec > earlier.playedSec) {
        earlier.clipIds.unshift(...word.clipIds);
        earlier.startSec = word.startSec;
        earlier.playedSec = playedSec;
      } else if (isListed(word)) earlier.clipIds.push(...word.clipIds);
      return [];
    });
    // The other part may say a cut word too late to be near the caption.
    for (const word of once) {
      if (heardOn(word) !== undefined) continue;
      const mediaId = said.get(word.clipIds[0] ?? '')?.clip.mediaId;
      for (const { id } of under) {
        const loaded = said.get(id);
        if (loaded?.clip.mediaId !== mediaId || !loaded?.listed.has(word.index)) continue;
        if (!word.clipIds.includes(id) && isAfterSplit(loaded)) word.clipIds.push(id);
      }
    }
    return once;
  };
  /** The stretch of words that spells the text, the one nearest its start. */
  const spelledBy = (text: TextClip, words: SpokenWord[]): CaptionWord[] | null => {
    let best: CaptionWord[] | null = null;
    let bestGap = Number.POSITIVE_INFINITY;
    for (let i = 0; i < words.length; i++) {
      const gap = Math.abs((words[i] as SpokenWord).startSec - text.startSec);
      const spelled = gap < bestGap ? spelledFrom(text.text, words.slice(i)) : null;
      if (spelled) {
        best = spelled;
        bestGap = gap;
      }
    }
    return best;
  };

  return {
    read: async (text, under) => {
      const near = await wordsNear(text, under);
      const joined = joinSplit(near, under);
      const isOwn = (w: SpokenWord): boolean =>
        isListed(w) &&
        w.startSec >= text.startSec - EDGE_SEC &&
        w.startSec < clipEndSec(text) - EDGE_SEC;
      // Of a word said twice, the caption may show the one that is left.
      const isHeard = (w: SpokenWord): boolean => heardOn(w) !== undefined;
      const spelled =
        spelledBy(text, near.filter(isOwn).filter(isHeard)) ??
        spelledBy(text, joined) ??
        spelledBy(text, near);
      if (spelled) return spelled;
      // A caption with a word corrected still has one word for each said.
      const shown = [...text.text.matchAll(/(\s*)(\S+)/gu)];
      const own = [joined, near]
        .map((words) => words.filter(isOwn))
        .find((words) => words.length > 0 && words.length === shown.length);
      if (!own) return null;
      return own.map((w, i) => {
        const [, space = '', word = ''] = shown[i] ?? [];
        return { ...w, text: word, space };
      });
    },
    isQuoteCut: async (text, under) => {
      const quote = normalizeWord(text.text);
      const words = await wordsBetween(under, text.startSec - NEARBY_SEC, Number.POSITIVE_INFINITY);
      const isSaid = (words: SpokenWord[]): boolean =>
        words.some((w, i) => {
          if (w.startSec >= clipEndSec(text)) return false;
          let said = '';
          for (let j = i; j < words.length; j++) {
            said += normalizeWord((words[j] as SpokenWord).said);
            if (said.length >= quote.length || !quote.startsWith(said)) break;
          }
          return said === quote;
        });
      // A line said twice is still said when one of its takes is cut.
      return (
        quote !== '' && isSaid(words) && !isSaid(words.filter((w) => heardOn(w) !== undefined))
      );
    },
    speaker: async (text, under) => {
      const speakers: Clip[] = [];
      for (const clip of under) {
        if (spelledBy(text, await wordsNear(text, [clip]))) speakers.push(clip);
      }
      return speakers.length === 1 ? (speakers[0] as Clip) : null;
    },
    isCutUnder: (clip, from, to) => {
      if (lineage.cutWords.get(clip.id)?.size) return true;
      const { sourceInSec } = windowOf(clip);
      const start = Math.max(clip.startSec, from) - clip.startSec + sourceInSec;
      const end = Math.min(clipEndSec(clip), to) - clip.startSec + sourceInSec;
      return !windowsNow(clip).some(
        (w) => w.sourceInSec < start + 1e-6 && w.sourceOutSec > end - 1e-6,
      );
    },
    heardOn,
    addedTo: async (clip) => {
      const old = windowOf(clip);
      const isLonger = windowsNow(clip).some(
        (w) => w.sourceInSec < old.sourceInSec - 1e-6 || w.sourceOutSec > old.sourceOutSec + 1e-6,
      );
      const loaded = isLonger ? await load(clip) : null;
      if (!loaded) return null;
      const added = loaded.transcript.words.filter(
        (_, i) => loaded.listedNow.has(i) && !loaded.listed.has(i),
      );
      if (added.length === 0) return null;
      const shown = joinWords(added.slice(0, 8).map((w) => w.text));
      return added.length > 8 ? `${shown}…` : shown;
    },
  };
}

/** A text as the words that spell it from the first of them on, whatever the
 *  spaces between them, or null when they don't. */
function spelledFrom(text: string, words: SpokenWord[]): CaptionWord[] | null {
  const spelled: CaptionWord[] = [];
  const end = text.trimEnd().length;
  let from = 0;
  for (const word of words) {
    if (from >= end) break;
    const start = from + (text.slice(from).length - text.slice(from).trimStart().length);
    let to = start;
    for (const char of unspaced(word.said)) {
      while (/\s/u.test(text.charAt(to))) to++;
      if (!text.startsWith(char, to)) return null;
      to += char.length;
    }
    spelled.push({ ...word, text: text.slice(start, to), space: text.slice(from, start) });
    from = to;
  }
  return from >= end && spelled.length > 0 ? spelled : null;
}

export function isPresetTrack(trackId: string | undefined): boolean {
  return trackId === CARD_TRACK || trackId === HOOK_TRACK;
}

/** The ops that move a clip. A card or hook line that leaves its track without
 *  a baseline, since an anchor placed it, is marked as a title: nothing else
 *  tells it from a caption there (see `isCaption`). */
export function moveOps(
  comp: Composition,
  move: { clipId: string; startSec?: number; toTrackId?: string },
): CompositionOp[] {
  const ops: CompositionOp[] = [{ op: 'moveClip', ...move }];
  const { clip, track } = findClip(comp, move.clipId) ?? {};
  if (
    clip?.kind === 'text' &&
    clip.style.margin &&
    clip.style.baselineY === undefined &&
    isPresetTrack(track?.id) &&
    !isPresetTrack(move.toTrackId ?? track?.id)
  ) {
    ops.push({ op: 'setText', clipId: clip.id, title: true });
  }
  return ops;
}

/** Whether a text is a caption. On a track with a name of its own, what tells
 *  is the highlight or the margin that captions are made with: a title can
 *  quote a line as it is said too, but it's the user's own. */
function isCaption(track: Track, text: Clip): boolean {
  if (text.kind !== 'text' || isPresetTrack(track.id)) return false;
  if (track.id === DEFAULT_CAPTION_TRACK || text.words || text.style.highlight) return true;
  if (text.title) return false;
  // Card and hook lines have a baseline, and keep it on another track.
  return text.style.margin !== undefined && text.style.baselineY === undefined;
}

function unspaced(text: string): string {
  return text.replace(/\s+/gu, '');
}

/** Takes the floating-point noise off a sum of times, far below any tolerance. */
function roundNano(sec: number): number {
  return Math.round(sec * 1e9) / 1e9;
}
