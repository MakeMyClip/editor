import { z } from 'zod';
import {
  type FontChoice,
  fontFamilyNotes,
  fontPicker,
  type GlyphWidths,
  glyphWidthsOf,
} from '../ffmpeg/font.js';
import {
  BOX_PADDING_PX,
  POP_SCALE,
  picturesPastHighlightBudget,
  speedFactor,
  TEXT_EDGE_PX,
  videoLayers,
  wordGapPx,
  wordLayoutTextIssue,
} from './compile.js';
import {
  type Anchor,
  type Clip,
  type Composition,
  clipEndSec,
  drawnText,
  type MediaClip,
  makeClipId,
  type TextClip,
  type TextStyle,
  TextStyleSchema,
  type TextWord,
} from './composition.js';
import { type CompositionOp, textClip, videoTrack } from './ops.js';
import { type ClipWord, clipWords, NoTranscriptError, type Transcript } from './transcript.js';

/**
 * Captions from a stored transcript: the spoken words grouped into short
 * phrases (or one word at a time), each a text clip on a caption track above
 * the picture, timed to the speech. Export burns them in. Later cuts and moves
 * take them along (see `follow-picture.ts`); making captions again replaces the
 * ones already there. It refuses to remove text it can't make again: cards and
 * hooks, and captions over a clip whose source has no transcript.
 */

export const DEFAULT_CAPTION_TRACK = 'captions';
/** The text track cards go on: not the caption track, which captions replace. */
export const CARD_TRACK = 'cards';
/** The text track hooks go on, apart from the cards, so a hook can show
 *  while a name tag does. */
export const HOOK_TRACK = 'hooks';
export const DEFAULT_CAPTION_WORDS = 7;

/** Widest caption, in Latin characters (a CJK character counts as two). */
const MAX_CAPTION_WIDTH = 32;
/** Share of a portrait canvas the vertical feeds' overlays cover: the caption,
 *  buttons and progress bar at the bottom, the action column at the sides. */
const PORTRAIT_BOTTOM_SHARE = 0.25;
const PORTRAIT_SIDE_SHARE = 0.14;
/** A pause this long between words starts a new caption, or a new sentence. */
export const PAUSE_SEC = 0.7;
/** How long a caption stays up after its last word, unless the next one starts. */
export const HOLD_SEC = 0.4;
/** Shortest caption shown. */
export const MIN_CAPTION_SEC = 0.3;
/** Most captions an error names. */
const MAX_LISTED = 5;

export interface CaptionRequest {
  /** Caption this media clip only; default every transcribed media clip. */
  clipId?: string;
  /** The transcript the caller read, refused if it changed (with `clipId`). */
  transcriptId?: string;
  /** Most words on screen at once; 1 shows one word at a time. */
  maxWords?: number;
  /** Caption track id. */
  track?: string;
  /** A caption look to start from; `style` and `maxWords` override it. */
  preset?: CaptionStyleName;
  style?: Partial<TextStyle>;
}

/** The caption looks `--style` picks. */
export const CaptionStyleNameSchema = z.enum([
  'bold-yellow',
  'clean-box',
  'word-highlight',
  'sentence-highlight',
  'word-box',
  'one-word',
]);
export type CaptionStyleName = z.infer<typeof CaptionStyleNameSchema>;

interface CaptionLook {
  maxWords: number;
  /** The style in pixels of a canvas 1080 px on its short side; `px` scales
   *  a size to the canvas, up to `max`. */
  style: (px: (size: number, max?: number) => number, comp: Composition) => Partial<TextStyle>;
}

// The style's limits, which a look scaled up for a big canvas would pass.
const OUTLINE_MAX = TextStyleSchema.shape.outline.unwrap().shape.width.maxValue ?? undefined;
const SHADOW_MAX = TextStyleSchema.shape.shadow.unwrap().shape.x.maxValue ?? undefined;
const PADDING_MAX = TextStyleSchema.shape.padding.unwrap().maxValue ?? undefined;

/** Montserrat where it is installed; elsewhere the system bold, and the
 *  reply says so. */
const CAPTION_LOOKS: Record<CaptionStyleName, CaptionLook> = {
  'bold-yellow': {
    maxWords: 3,
    style: (px) => ({
      fontFamily: 'Montserrat',
      fontWeight: 700,
      fontSize: px(74),
      color: '#FFE600',
      background: null,
      outline: { width: px(6, OUTLINE_MAX), color: 'black' },
      shadow: { x: px(6, SHADOW_MAX), y: px(6, SHADOW_MAX), color: 'black' },
    }),
  },
  'clean-box': {
    maxWords: 5,
    style: (px) => ({
      fontFamily: 'Montserrat',
      fontWeight: 800,
      fontSize: px(54),
      color: 'white',
      background: 'black@0.6',
      padding: px(18, PADDING_MAX),
    }),
  },
  'word-highlight': {
    maxWords: 3,
    style: (px) => ({
      fontFamily: 'Montserrat',
      fontWeight: 900,
      fontSize: px(78),
      color: 'white',
      background: null,
      uppercase: true,
      outline: { width: px(7, OUTLINE_MAX), color: 'black' },
      shadow: { x: 0, y: px(6, SHADOW_MAX), color: 'black@0.55' },
      highlight: { color: '#FFE600' },
    }),
  },
  'sentence-highlight': {
    maxWords: 3,
    style: (px) => ({
      fontFamily: 'Montserrat',
      fontWeight: 800,
      fontSize: px(84),
      color: 'white',
      background: null,
      uppercase: false,
      outline: { width: px(7, OUTLINE_MAX), color: 'black' },
      shadow: { x: 0, y: px(6, SHADOW_MAX), color: 'black@0.55' },
      highlight: { color: '#FFE600' },
    }),
  },
  'word-box': {
    maxWords: 3,
    style: (px) => ({
      fontFamily: 'Montserrat',
      fontWeight: 900,
      fontSize: px(74),
      color: 'white',
      background: null,
      uppercase: true,
      outline: { width: px(4, OUTLINE_MAX), color: 'black@0.85' },
      highlight: { background: '#7C3AED', padding: px(10, PADDING_MAX) },
    }),
  },
  'one-word': {
    maxWords: 1,
    style: (px, comp) => ({
      fontFamily: 'Montserrat',
      fontWeight: 900,
      fontSize: px(132),
      color: 'white',
      background: null,
      uppercase: true,
      outline: { width: px(9, OUTLINE_MAX), color: 'black' },
      shadow: { x: 0, y: px(8, SHADOW_MAX), color: 'black@0.5' },
      pop: true,
      // One big word sits higher than a caption line: 40% of the way up.
      margin: { x: safeArea(comp).side, y: Math.round(comp.height * 0.4) },
    }),
  },
};

/** A caption look sized to the canvas: its style and words per caption. */
export function captionLook(
  name: CaptionStyleName,
  comp: Composition,
): { maxWords: number; style: Partial<TextStyle> } {
  const scale = Math.min(comp.width, comp.height) / 1080;
  const look = CAPTION_LOOKS[name];
  return {
    maxWords: look.maxWords,
    style: look.style(
      (size, max = Number.POSITIVE_INFINITY) =>
        Math.min(max, Math.max(1, Math.round(size * scale))),
      comp,
    ),
  };
}

/** A clip's source transcript, as stored (never transcribed here). */
export type TranscriptLookup = (
  clipId: string,
  transcriptId?: string,
) => Promise<{ clip: MediaClip; transcript: Transcript }>;

export interface CaptionPlan {
  ops: CompositionOp[];
  /** Captions written. */
  captions: number;
  /** Media clips captioned. */
  clipIds: string[];
  track: string;
  /** What the captions won't get as asked, such as a font that isn't installed. */
  warnings: string[];
}

/** Thrown when captions can't be made (no transcript, a bad caption track) or
 *  would only remove the old ones. */
export class CaptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CaptionError';
  }
}

export interface CaptionCue {
  text: string;
  startSec: number;
  endSec: number;
  /** Its words and when each is spoken, in timeline seconds. */
  words: CaptionWord[];
}

interface CaptionWord {
  text: string;
  startSec: number;
  /** Its index in the transcript. */
  index: number;
}

/**
 * Plan the caption edit: remove the captions it replaces (all of the caption
 * track, or those over `clipId`), then add one text clip per caption. One
 * batch, so one undo restores the old captions.
 */
export async function planCaptions(
  comp: Composition,
  request: CaptionRequest,
  transcriptFor: TranscriptLookup,
  mintId: () => string = makeClipId,
): Promise<CaptionPlan> {
  const trackId = request.track ?? DEFAULT_CAPTION_TRACK;
  if (trackId === CARD_TRACK || trackId === HOOK_TRACK) {
    throw new CaptionError(
      `Track "${trackId}" is for ${trackId === CARD_TRACK ? 'name tags and end cards' : 'hooks'}, which captions there would replace. Pick another track.`,
    );
  }
  const track = comp.tracks.find((t) => t.id === trackId);
  if (track && (track.kind !== 'video' || track.clips.some((c) => c.kind !== 'text'))) {
    throw new CaptionError(
      `Track "${trackId}" holds ${track.kind === 'video' ? 'video' : 'audio'}, not just text; captions need a track of their own. Pick another track.`,
    );
  }

  if (request.transcriptId && !request.clipId) {
    throw new CaptionError(
      'A transcript id checks one clip: name the clip it was read from too, or leave the id out to caption every transcribed clip.',
    );
  }
  const { sources, untranscribed } = request.clipId
    ? {
        sources: [await transcriptFor(request.clipId, request.transcriptId)],
        untranscribed: [],
      }
    : await everyTranscribedClip(comp, trackId, transcriptFor);

  refuseLostCaptions(track?.clips ?? [], sources, untranscribed);

  // A clip's captions run from its start to the next clip on its track, so the
  // ones a trim left past its new end are replaced too.
  const spans = sources.map(({ clip }) => ({
    start: clip.startSec,
    end: nextClipStart(comp, clip),
  }));
  const replaced = (c: Clip): boolean =>
    !request.clipId || spans.some((s) => isOver(c, s.start, s.end));
  const kept = (track?.clips ?? []).filter((c) => !replaced(c));
  const removed = (track?.clips.length ?? 0) - kept.length;

  const look = request.preset ? captionLook(request.preset, comp) : undefined;
  const maxWords = request.maxWords ?? look?.maxWords ?? DEFAULT_CAPTION_WORDS;
  // The margins are made for what is drawn, the options included.
  const { margin: presetMargin, ...lookStyle } = look?.style ?? {};
  const style = defaultCaptionStyle(comp, { ...lookStyle, ...request.style }, presetMargin);
  // On a track with a name of its own, a margin tells captions from titles, so
  // they carry one even when it's what text without one keeps.
  if (trackId !== DEFAULT_CAPTION_TRACK) style.margin ??= { x: TEXT_EDGE_PX, y: TEXT_EDGE_PX };
  // A pop draws the line larger at first, and a highlight box widens the
  // gaps between words, which the line must fit too.
  const maxWidth = captionWidthBudget(comp, style) / popGrowth(style);
  const gapEm = wordGapPx(style) / style.fontSize;
  const face: FontChoice = { family: style.fontFamily, weight: style.fontWeight };
  const widthsFor = captionFonts(face);
  const drawn = (text: string): string => drawnText(text, style);
  // Captions that start with a word said across a plain split, which the clip
  // before captions too.
  const carried: TextClip[] = [];
  // Where the clips captioned now end at a plain split, and the captions that
  // end on a word said on across one, into the clip after.
  const splitEnds: number[] = [];
  const runOn: TextClip[] = [];
  // The first and last words of each caption made now, so a word carried
  // across a split is matched by the word itself, not a caption's whole text.
  const firstWordOf = new Map<string, CaptionWord>();
  const lastWordOf = new Map<string, CaptionWord>();
  const timedTranscripts = new Map<Transcript, Transcript>();
  const added: CompositionOp[] = sources.flatMap(({ clip, transcript: original }) => {
    const transcript =
      style.highlight || request.preset === 'one-word'
        ? (timedTranscripts.get(original) ?? withAttachedPunctuation(original))
        : original;
    timedTranscripts.set(original, transcript);
    const words = captionedWords(comp, transcript, clip);
    const isFirstCarried =
      Boolean(plainSplitBefore(comp, clip)) &&
      (transcript.words[words[0]?.index ?? -1]?.startSec ?? clip.sourceInSec) < clip.sourceInSec;
    const isSplitAfter = hasPlainSplitAfter(comp, clip);
    if (isSplitAfter) splitEnds.push(clipEndSec(clip));
    const isLastRunOn =
      isSplitAfter &&
      Boolean(style.pop) &&
      (transcript.words[words.at(-1)?.index ?? -1]?.endSec ?? clip.sourceOutSec) >
        clip.sourceOutSec;
    return groupCaptions(
      words,
      clipEndSec(clip),
      maxWords,
      maxWidth,
      widthsFor,
      captionFrameMs(comp.fps, speedFactor(clip.effects)),
      drawn,
      gapEm,
      Boolean(style.highlight),
    ).map((cue, i, cues): CompositionOp => {
      const caption = textClip({
        id: mintId(),
        text: cue.text,
        startSec: cue.startSec,
        durationSec: roundMs(cue.endSec - cue.startSec),
        // A highlight draws the word being spoken, so it keeps when each is.
        ...(style.highlight && { words: wordTimes(cue) }),
        style: fitCaptionStyle(
          drawn(cue.text),
          style,
          comp,
          widthsFor(drawn(cue.text)) ?? undefined,
          (cue.words.length - 1) * wordGapPx(style),
        ),
      });
      const firstWord = cue.words[0];
      const lastWord = cue.words.at(-1);
      if (firstWord) firstWordOf.set(caption.id, firstWord);
      if (lastWord) lastWordOf.set(caption.id, lastWord);
      if (i === 0 && isFirstCarried) carried.push(caption);
      if (i === cues.length - 1 && isLastRunOn) runOn.push(caption);
      return { op: 'addClip', trackId, clip: caption };
    });
  });
  if (added.length === 0 && removed > 0) {
    throw new CaptionError(
      'No caption cues can be made from the stored transcripts, so this would only remove the old captions. Check that the current cut includes transcribed speech. If the old captions are out of date, remove them yourself.',
    );
  }
  // Where the caption before the split popped the carried word in, the one
  // after carries that pop on rather than popping again.
  const addedClips = added.flatMap((op) => (op.op === 'addClip' ? [op.clip] : []));
  const captionsNow = [...kept, ...addedClips];
  for (const caption of carried) {
    const carriedWord = firstWordOf.get(caption.id);
    const popped = captionsNow.find((c): c is TextClip => {
      if (
        c.kind !== 'text' ||
        c === caption ||
        !c.style.pop ||
        !caption.style.pop ||
        // A cue's end rounds down to the millisecond and its start to the
        // nearest one, so the two can sit a millisecond apart at a split.
        Math.abs(clipEndSec(c) - caption.startSec) >= 0.002
      ) {
        return false;
      }
      const lastWord = lastWordOf.get(c.id);
      if (carriedWord && lastWord) {
        return lastWord.index === carriedWord.index && lastWord.text === carriedWord.text;
      }
      return endsWithWord(c.text, carriedWord?.text ?? caption.text);
    });
    if (popped) {
      caption.popStartSec = roundMs(popped.startSec + (popped.popStartSec ?? 0) - caption.startSec);
    }
  }

  // A caption kept at a plain split after a clip captioned now carries on the
  // pop of the new caption before it that says its word on across the split,
  // as it would captioned with it, and drops one that caption no longer gives.
  const repops: { caption: TextClip; popStartSec: number | undefined }[] = [];
  for (const caption of [...kept].sort((a, b) => a.startSec - b.startSec)) {
    if (caption.kind !== 'text' || !caption.style.pop) continue;
    let origin: number | undefined;
    if (splitEnds.some((end) => Math.abs(end - caption.startSec) < 0.002)) {
      const popped = runOn.find((c) => {
        if (Math.abs(clipEndSec(c) - caption.startSec) >= 0.002) return false;
        const runOnWord = lastWordOf.get(c.id);
        return runOnWord ? startsWithWord(caption.text, runOnWord.text) : c.text === caption.text;
      });
      if (popped) origin = popped.startSec + (popped.popStartSec ?? 0);
    } else {
      if (caption.popStartSec === undefined) continue;
      // A word can cross more than one split. A shared old origin identifies
      // the continuation even when the preceding caption now pops on its own.
      const oldOrigin = roundMs(caption.startSec + caption.popStartSec);
      const previous = repops.find(
        ({ caption: c }) =>
          sharesBoundaryWord(c.text, caption.text) &&
          Math.abs(clipEndSec(c) - caption.startSec) < 0.002 &&
          roundMs(c.startSec + (c.popStartSec ?? 0)) === oldOrigin,
      );
      if (!previous) continue;
      origin = previous.caption.startSec + (previous.popStartSec ?? 0);
    }
    const popStartSec = origin === undefined ? undefined : roundMs(origin - caption.startSec);
    if (popStartSec !== caption.popStartSec) repops.push({ caption, popStartSec });
  }
  const repopOps = repops.map(
    ({ caption, popStartSec }): CompositionOp => ({
      op: 'setText',
      clipId: caption.id,
      popStartSec: popStartSec ?? null,
    }),
  );

  const { picture } = videoLayers(comp);
  // The caption track sits above the picture, so the picture can't hide it; one
  // left under it (the picture moved up a track since) is lifted to the top.
  const lift = Boolean(
    track && picture && comp.tracks.indexOf(track) < comp.tracks.indexOf(picture),
  );
  let trackOps: CompositionOp[];
  if (!track) trackOps = [{ op: 'addTrack', track: videoTrack({ id: trackId }) }];
  else if (lift) {
    trackOps = [
      { op: 'removeTrack', trackId },
      { op: 'addTrack', track: { ...track, clips: kept, transitions: [] } },
    ];
  } else {
    trackOps = track.clips
      .filter((c) => !kept.includes(c))
      .map((c): CompositionOp => ({ op: 'removeClip', clipId: c.id }));
  }
  // Pictures under the new captions that export draws them whole over, judged
  // the way export judges them: on every caption track, where each picture plays.
  const planned: Composition = {
    ...comp,
    tracks: [
      ...comp.tracks.filter((t) => t.id !== trackId),
      { ...(track ?? videoTrack({ id: trackId })), clips: [...kept, ...addedClips] },
    ],
  };
  const overBudget = style.highlight
    ? picturesPastHighlightBudget(planned)
        .filter(({ clip }) =>
          addedClips.some((c) => c.startSec < clipEndSec(clip) && clipEndSec(c) > clip.startSec),
        )
        .map(({ warning }) => warning)
    : [];
  const lines = added.flatMap((op) =>
    op.op === 'addClip' && op.clip.kind === 'text' ? [drawn(op.clip.text)] : [],
  );
  const layoutIssues = new Set(style.highlight ? lines.map(wordLayoutTextIssue) : []);
  return {
    ops:
      added.length > 0 || removed > 0 || lift || repopOps.length > 0
        ? [...trackOps, ...repopOps, ...added]
        : [],
    captions: added.length,
    clipIds: sources.map(({ clip }) => clip.id),
    track: trackId,
    warnings: [
      ...sharedCaptionNotes(comp, sources, (track?.clips ?? []).filter(replaced), request),
      ...fontFamilyNotes(face, lines),
      ...(layoutIssues.has('script')
        ? [
            "Captions in a script FFmpeg shapes or orders itself (such as Arabic, Hebrew, Devanagari or Thai) are drawn without the word highlight, since their words can't be placed one at a time; pick a style without one (bold-yellow, clean-box or one-word) for these.",
          ]
        : []),
      ...(layoutIssues.has('spacing')
        ? [
            "Captions with tabs or line breaks are drawn without the word highlight, since it places words along one line and can't use tab stops.",
          ]
        : []),
      ...overBudget,
      ...(style.highlight && style.background
        ? [
            'Captions on a box of their own are drawn without the word highlight, since FFmpeg sizes the box to the whole line and a word could fall outside it; drop the box (--background none, or background: null over MCP) to keep the highlight.',
          ]
        : []),
    ],
  };
}

/**
 * Whether a caption shows during a stretch of the timeline. One that only meets
 * its edge doesn't: a caption's start rounds to the millisecond, so it can sit
 * half of one early, and its end rounds down, so it passes a cut by no more
 * than a floating-point error.
 */
function isOver(caption: Clip, start: number, end: number): boolean {
  return caption.startSec < end - 0.0006 && clipEndSec(caption) > start + 1e-6;
}

/** Name replaced captions that also held words of a clip not captioned now: a
 *  caption a word cut left on both sides of a join. */
function sharedCaptionNotes(
  comp: Composition,
  sources: { clip: MediaClip }[],
  replaced: Clip[],
  request: CaptionRequest,
): string[] {
  if (!request.clipId) return [];
  const captioned = new Set(sources.map((s) => s.clip.id));
  const others = comp.tracks
    .flatMap((t) => t.clips)
    .filter((c) => c.kind === 'media' && !captioned.has(c.id));
  const shared = replaced.flatMap((caption) => {
    if (caption.kind !== 'text') return [];
    const isShared = others.some((c) => isOver(caption, c.startSec, clipEndSec(c)));
    const isOwn = sources.some(({ clip }) => isOver(caption, clip.startSec, clipEndSec(clip)));
    return isShared && isOwn ? [`${caption.id} "${caption.text}"`] : [];
  });
  if (shared.length === 0) return [];
  const more = shared.length > MAX_LISTED ? ` and ${shared.length - MAX_LISTED} more` : '';
  return [
    `Replaced captions that also ran over the clip beside this one, whose words in them have no caption now: ${shared.slice(0, MAX_LISTED).join(', ')}${more}. Caption every clip (no clip id) to bring them back.`,
  ];
}

/** Refuse to remove captions over a clip that has no transcript to make them
 *  again from. */
function refuseLostCaptions(
  captions: Clip[],
  sources: { clip: MediaClip; transcript: Transcript }[],
  untranscribed: MediaClip[],
): void {
  const lost: string[] = [];
  const clipIds = new Set<string>();
  for (const caption of captions) {
    const under = untranscribed.find((clip) => isOver(caption, clip.startSec, clipEndSec(clip)));
    if (caption.kind !== 'text' || !under || isRemade(caption, sources)) continue;
    lost.push(`${caption.id} "${caption.text}"`);
    clipIds.add(under.id);
  }
  if (lost.length === 0) return;
  const listed = lost.slice(0, MAX_LISTED).join(', ');
  const more = lost.length > MAX_LISTED ? ` and ${lost.length - MAX_LISTED} more` : '';
  throw new CaptionError(
    `Captions over ${[...clipIds].join(', ')} would be removed, with no transcript to make them again from: ${listed}${more}. If they're out of date, remove them first. If the clip has speech, transcribe it to replace them. Captioning one clip by its id replaces only the captions over that clip.`,
  );
}

/**
 * Whether the transcribed clips' new captions stand in for this one: it shows
 * over one of them, or it says their words. Captions left behind by a cut, as
 * all were before they followed one, can be over whatever clip moved up into
 * their place.
 */
function isRemade(
  caption: TextClip,
  sources: { clip: MediaClip; transcript: Transcript }[],
): boolean {
  return (
    sources.some(({ clip }) => isOver(caption, clip.startSec, clipEndSec(clip))) ||
    [...new Set(sources.map((s) => s.transcript))].some((t) => saysWords(t, caption.text))
  );
}

/** Whether a text is some of a transcript's words in a row, however spaced. */
function saysWords(transcript: Transcript, text: string): boolean {
  const unspaced = (s: string): string => s.replace(/\s+/gu, '');
  const target = unspaced(text);
  const words = transcript.words.map((w) => unspaced(w.text));
  return words.some((_, from) => {
    let said = '';
    for (let i = from; i < words.length && said.length < target.length; i++) said += words[i];
    return said === target;
  });
}

/** When each of a caption's words is said, from the caption's start. The
 *  first is lit from the start, which can be a frame before or after it is
 *  said, and none starts before the one ahead of it. */
function wordTimes(cue: CaptionCue): TextWord[] {
  let last = 0;
  return cue.words.map((w, i) => {
    last = i === 0 ? 0 : Math.max(last, roundMs(w.startSec - cue.startSec));
    return { text: w.text, startSec: last };
  });
}

/** How much larger than its size a style draws text at first. */
function popGrowth(style: Pick<TextStyle, 'pop'>): number {
  return style.pop ? 1 + POP_SCALE : 1;
}

/**
 * A plain split carries a word through as long as every piece still plays it
 * and one earlier piece would caption it on its own.
 */
function captionedWords(comp: Composition, transcript: Transcript, clip: MediaClip): ClipWord[] {
  const before = plainSplitBefore(comp, clip);
  const listed = clipWords(transcript, clip);
  if (!before) return listed;
  const included = new Set(listed.map((w) => w.index));
  const overlapping = clipWords(transcript, clip, { anyOverlap: true });
  let pending = overlapping.filter((w) => !included.has(w.index));
  let prior: MediaClip | undefined = before;
  while (prior && pending.length > 0) {
    const earlier = new Set(clipWords(transcript, prior).map((w) => w.index));
    const { sourceInSec, sourceOutSec } = prior;
    pending = pending.filter(({ index }) => {
      if (earlier.has(index)) {
        included.add(index);
        return false;
      }
      const word = transcript.words[index];
      return word !== undefined && word.startSec < sourceOutSec && word.endSec > sourceInSec;
    });
    prior = pending.length > 0 ? plainSplitBefore(comp, prior) : undefined;
  }
  return overlapping.filter((w) => included.has(w.index));
}

/** The clip just before on a clip's track when it plays the source right up
 *  to this one, so the two meet at a plain split. */
function plainSplitBefore(comp: Composition, clip: MediaClip): MediaClip | undefined {
  const track = comp.tracks.find((t) => t.clips.some((c) => c.id === clip.id));
  return (track?.clips ?? []).find(
    (c): c is MediaClip =>
      c.kind === 'media' &&
      c.startSec < clip.startSec &&
      c.mediaId === clip.mediaId &&
      Math.abs(clipEndSec(c) - clip.startSec) < 1e-4 &&
      Math.abs(c.sourceOutSec - clip.sourceInSec) < 1e-4,
  );
}

/** Whether the clip just after on a clip's track plays on where this one stops
 *  in the source, so the two meet at a plain split. */
function hasPlainSplitAfter(comp: Composition, clip: MediaClip): boolean {
  const track = comp.tracks.find((t) => t.clips.some((c) => c.id === clip.id));
  return (track?.clips ?? []).some(
    (c) =>
      c.kind === 'media' &&
      c.id !== clip.id &&
      c.mediaId === clip.mediaId &&
      Math.abs(c.startSec - clipEndSec(clip)) < 1e-4 &&
      Math.abs(c.sourceInSec - clip.sourceOutSec) < 1e-4,
  );
}

/** Where the next clip on a clip's track starts (Infinity when it's the last). */
function nextClipStart(comp: Composition, clip: MediaClip): number {
  const track = comp.tracks.find((t) => t.clips.some((c) => c.id === clip.id));
  return (track?.clips ?? [])
    .filter((c) => c.id !== clip.id && c.startSec >= clip.startSec)
    .reduce(
      (next, c) => Math.min(next, Math.max(c.startSec, clipEndSec(clip))),
      Number.POSITIVE_INFINITY,
    );
}

/** Every media clip outside the caption track, by whether its source has a
 *  transcript. Clips of the same source share one lookup. */
async function everyTranscribedClip(
  comp: Composition,
  captionTrack: string,
  transcriptFor: TranscriptLookup,
): Promise<{
  sources: { clip: MediaClip; transcript: Transcript }[];
  untranscribed: MediaClip[];
}> {
  const clips = comp.tracks
    .filter((t) => t.id !== captionTrack && t.kind === 'video')
    .flatMap((t) => t.clips)
    .filter((c): c is MediaClip => c.kind === 'media')
    .sort((a, b) => a.startSec - b.startSec);
  const bySource = new Map<string, Transcript | null>();
  const sources: { clip: MediaClip; transcript: Transcript }[] = [];
  const untranscribed: MediaClip[] = [];
  for (const clip of clips) {
    let transcript = bySource.get(clip.mediaId);
    if (transcript === undefined) {
      try {
        transcript = (await transcriptFor(clip.id)).transcript;
      } catch (err) {
        if (!(err instanceof NoTranscriptError)) throw err;
        transcript = null;
      }
      bySource.set(clip.mediaId, transcript);
    }
    if (transcript) sources.push({ clip, transcript });
    else untranscribed.push(clip);
  }
  if (sources.length === 0) {
    throw new CaptionError(
      'No clip has a transcript yet. Transcribe one first (`clip timeline transcribe` or timeline_transcript).',
    );
  }
  return { sources, untranscribed };
}

/**
 * Where captions stay clear of what a platform draws over the video. On a
 * portrait canvas (Shorts, Reels, TikTok) that is the bottom quarter and 14%
 * at each side: none of them publishes pixel specs for organic posts and
 * third-party estimates conflict, so one conservative box. Other shapes keep
 * the usual 40 px edge.
 */
export function safeArea(comp: Composition): { side: number; bottom: number } {
  if (comp.height <= comp.width) return { side: TEXT_EDGE_PX, bottom: TEXT_EDGE_PX };
  return {
    side: Math.round(PORTRAIT_SIDE_SHARE * comp.width),
    bottom: Math.round(PORTRAIT_BOTTOM_SHARE * comp.height),
  };
}

/** Captions sized to the canvas: white on a dark box unless `look` says
 *  otherwise, near the bottom, and on a portrait canvas inside its safe area. */
export function defaultCaptionStyle(
  comp: Composition,
  look: Partial<TextStyle> = {},
  presetMargin?: TextStyle['margin'],
): TextStyle {
  const style: TextStyle = {
    fontSize: Math.round(Math.min(comp.width, comp.height) / 20),
    color: 'white',
    background: 'black@0.6',
    anchor: 'bottom-center' satisfies Anchor,
    ...look,
  };
  const reach = captionReach(style);
  if (comp.height <= comp.width) {
    // Text keeps 40 px from the edges, which holds the usual box; a box,
    // outline or shadow reaching further moves it in to stay on the canvas.
    if (look.margin || (!presetMargin && reach.x <= TEXT_EDGE_PX && reach.y <= TEXT_EDGE_PX))
      return style;
    return {
      ...style,
      margin: {
        x: Math.max(presetMargin?.x ?? TEXT_EDGE_PX, reach.x),
        y: Math.max(presetMargin?.y ?? TEXT_EDGE_PX, reach.y),
      },
    };
  }
  // A box, outline or shadow reaches past the text, so the text keeps that
  // much further in for all of it to stay inside the safe area too. A margin
  // asked for sets the distance from the bottom (or top) edge only.
  const { side, bottom } = safeArea(comp);
  return {
    ...style,
    margin: { x: side + reach.x, y: look.margin?.y ?? presetMargin?.y ?? bottom + reach.y },
  };
}

/** How far caption text keeps from the side edges: inside the safe area with
 *  its box on a portrait canvas, the usual 40 px otherwise. */
export function captionSideMargin(comp: Composition): number {
  return comp.height <= comp.width ? TEXT_EDGE_PX : safeArea(comp).side + BOX_PADDING_PX;
}

/** How far a caption's drawing reaches past its text, sideways and toward
 *  the edge it is anchored to: its box, or its outline and shadow, whichever
 *  reaches further. */
function captionReach(style: TextStyle): { x: number; y: number } {
  const box = Math.max(
    style.background ? (style.padding ?? BOX_PADDING_PX) : 0,
    style.highlight?.background ? (style.highlight.padding ?? BOX_PADDING_PX) : 0,
  );
  const outline = style.outline?.width ?? 0;
  const down = style.shadow?.y ?? 0;
  // The y margin is kept from the bottom edge or the top one, so only a
  // shadow falling toward that edge needs more of it.
  const toEdge = style.anchor.startsWith('bottom')
    ? Math.max(0, down)
    : style.anchor.startsWith('top')
      ? Math.max(0, -down)
      : Math.abs(down);
  return {
    x: Math.max(box, outline + Math.abs(style.shadow?.x ?? 0)),
    y: Math.max(box, outline + toEdge),
  };
}

/** Pixels a caption line's text may take between the style's side margins. */
function captionRoomPx(comp: Composition, style: TextStyle): number {
  return Math.max(1, comp.width - 2 * (style.margin?.x ?? TEXT_EDGE_PX));
}

/**
 * How wide a caption line may be, in em of its font: what fits between the
 * style's side margins at its font size. drawtext doesn't wrap, so a wider
 * line runs off the frame or into a platform's buttons.
 */
export function captionWidthBudget(comp: Composition, style: TextStyle): number {
  return captionRoomPx(comp, style) / style.fontSize;
}

/** The caption style a line is drawn with: a single word too wide for the
 *  room even on a line of its own gets a font size that fits it. */
export function fitCaptionStyle(
  text: string,
  style: TextStyle,
  comp: Composition,
  widths?: GlyphWidths,
  gapsPx = 0,
): TextStyle {
  // Fitted at the size a pop draws it at first.
  const width = textWidthEm(text, widths) * popGrowth(style);
  const room = Math.max(1, captionRoomPx(comp, style) - gapsPx);
  if (width * style.fontSize <= room) return style;
  return { ...style, fontSize: Math.max(1, Math.floor(room / width)) };
}

/**
 * Group a clip's words (timeline times) into captions. Fill each line up to
 * `maxWords` words, 32 characters or `maxWidthEm` em of estimated width, or
 * until a pause or sentence end. Then balance the breaks within each phrase
 * at the same line count, favoring pauses, clause endings, breaks before
 * leading words, and even widths. Each stays up a moment after its
 * last word, but never into the next one or past `endSec`. `widthsFor` gives
 * the widths of the font a line is drawn with (null when no font has all of
 * its glyphs); it is asked for each candidate line, since export picks the
 * font per caption by its text. `drawn` turns a line into the text drawn
 * (capitals, say), which is what gets measured, and `gapEm` how much wider
 * than a space each gap between its words is drawn. With `hasHighlight`,
 * breaks favor keeping more words on lines that can be highlighted.
 *
 * A break leaves the captions on both sides of it at least `frameMs` (by
 * default, a millisecond; `captionFrameMs` gives a frame): a caption whose word
 * starts within a frame of `endSec` starts that frame early, and a word that
 * would leave the caption before it less than a frame stays in it, even past
 * `maxWords`, since a caption shorter than a frame may never be drawn (and an
 * XML export refuses it). The one break made anyway is where no font could draw the longer line
 * but one draws the line as it stands, since drawtext draws a caption from one
 * font: where the words start within a frame, the next caption starts a frame
 * later, or, when the clip ends too soon for that, at its word (a millisecond
 * after the caption before, at the earliest). It is made wherever both
 * captions get some time.
 */
export function groupCaptions(
  words: ClipWord[],
  endSec: number,
  maxWords: number,
  maxWidthEm: number = Number.POSITIVE_INFINITY,
  widthsFor: CaptionFont = () => undefined,
  frameMs = 1,
  drawn: (text: string) => string = (text) => text,
  gapEm = 0,
  hasHighlight = false,
): CaptionCue[] {
  const groups: CaptionGroup[] = [];
  let current: ClipWord[] = [];
  let currentStart = 0;
  // The fonts of the lines measured since the last break: the line as it
  // stands was the last candidate, so its font is usually known already.
  const fonts = new Map<string, GlyphWidths | undefined | null>();
  const fontOf: CaptionFont = (text) => {
    if (!fonts.has(text)) fonts.set(text, widthsFor(text));
    return fonts.get(text);
  };
  for (const word of words) {
    const prev = current[current.length - 1];
    if (!prev) {
      current.push(word);
      currentStart = word.startSec;
      continue;
    }
    const line = joinWords(current.map((w) => w.text));
    const longer = joinWords([line, word.text]);
    const at = Math.min(word.startSec, floorMs(endSec) - frameMs / 1000);
    const roomy = shownMs(currentStart, at) >= frameMs;
    const later = roundMs(currentStart) + frameMs / 1000;
    const start = roomy
      ? at
      : shownMs(later, endSec) >= frameMs
        ? later
        : Math.max(word.startSec, roundMs(currentStart) + 0.001);
    if (
      (roomy &&
        (current.length >= maxWords ||
          word.startSec - prev.endSec > PAUSE_SEC ||
          endsSentence(prev.text) ||
          tooWide(drawn(longer), maxWidthEm - current.length * gapEm, fontOf))) ||
      (fontOf(drawn(longer)) === null &&
        fontOf(drawn(line)) !== null &&
        shownMs(currentStart, start) >= 1 &&
        shownMs(start, endSec) >= 1)
    ) {
      groups.push({ words: current, startSec: currentStart });
      current = [];
      fonts.clear();
      currentStart = start;
    }
    current.push(word);
  }
  if (current.length > 0) groups.push({ words: current, startSec: currentStart });
  const lines =
    maxWords > 1
      ? balanceLines(groups, {
          endSec,
          maxWords,
          maxWidthEm,
          widthsFor,
          frameMs,
          drawn,
          gapEm,
          hasHighlight,
        })
      : groups;

  const cues: CaptionCue[] = [];
  lines.forEach((group, i) => {
    const last = group.words[group.words.length - 1];
    if (!last) return;
    const start = group.startSec;
    const limit = Math.min(lines[i + 1]?.startSec ?? endSec, endSec);
    const end = Math.min(Math.max(last.endSec + HOLD_SEC, start + MIN_CAPTION_SEC), limit);
    if (shownMs(start, end) < 1) return;
    cues.push({
      text: joinWords(group.words.map((w) => w.text)),
      startSec: roundMs(start),
      // Down, so a clip that ends between milliseconds still holds its caption.
      endSec: floorMs(end),
      words: group.words.map((w) => ({ text: w.text, startSec: w.startSec, index: w.index })),
    });
  });
  return cues;
}

interface CaptionGroup {
  words: ClipWord[];
  startSec: number;
}

interface LineRules {
  endSec: number;
  maxWords: number;
  maxWidthEm: number;
  widthsFor: CaptionFont;
  frameMs: number;
  drawn: (text: string) => string;
  gapEm: number;
  hasHighlight: boolean;
}

// These English words tend to belong with the words that follow them. Other
// languages get their breaks from pauses, punctuation and even widths.
const LEADING_WORDS = new Set(
  [
    'a an the this that these those my your his her its our their',
    'of to in on at for with from by into onto about as than over under after through without between',
    'and or but nor because if when while although though since until unless whether which who whose',
    'i we they he she',
  ]
    .join(' ')
    .split(' '),
);
const CLAUSE_END = /[,;:–—，、；：]["'\p{Pe}\p{Pf}]*$/u;
const OPENING_MARKS = /^[\p{Ps}\p{Pi}¿¡]+$/u;
// What a break costs, on the scale of evenness (each line's squared share off
// the average width): a line ending on a leading word, or one word alone,
// outweighs most unevenness; a clause end, or a pause as long as PAUSE_SEC,
// earns as much back; stranding opening or closing punctuation is a last resort.
const LEADING_END_COST = 1;
const LEADING_START_GAIN = 0.5;
const CLAUSE_END_GAIN = 1;
const PAUSE_GAIN = 1;
const LONE_WORD_COST = 1;
const STRANDED_PUNCTUATION_COST = 10;
// A fallback font can let many line counts reach the same word. Cap the
// number of words in each search so its time and memory stay bounded.
const MAX_BALANCE_WORDS = 256;

function balanceLines(groups: CaptionGroup[], rules: LineRules): CaptionGroup[] {
  const { endSec, widthsFor, drawn } = rules;
  const isFixed = (line: ClipWord[], next: ClipWord): boolean => {
    const last = line[line.length - 1] as ClipWord;
    return (
      next.startSec - last.endSec > PAUSE_SEC ||
      endsSentence(last.text) ||
      widthsFor(drawn(joinWords([...line, next].map((w) => w.text)))) === null
    );
  };
  const balanced: CaptionGroup[] = [];
  let chunkStart = 0;
  let wordCount = 0;
  groups.forEach((group, g) => {
    wordCount += group.words.length;
    const next = groups[g + 1];
    if (
      next &&
      wordCount + next.words.length <= MAX_BALANCE_WORDS &&
      !isFixed(group.words, next.words[0] as ClipWord)
    ) {
      return;
    }
    if (g === chunkStart) {
      balanced.push(group);
    } else {
      const chunk = groups.slice(chunkStart, g + 1);
      const lines = rebreak(chunk, next?.startSec ?? endSec, rules) ?? chunk;
      for (const line of lines) balanced.push(line);
    }
    chunkStart = g + 1;
    wordCount = 0;
  });
  return balanced;
}

function rebreak(
  stretch: CaptionGroup[],
  nextStart: number,
  { endSec, maxWords, maxWidthEm, widthsFor, frameMs, drawn, gapEm, hasHighlight }: LineRules,
): CaptionGroup[] | undefined {
  const lineCount = stretch.length;
  // Every boundary is determined if greedy left just one word per line.
  if (stretch.every((g) => g.words.length === 1)) return undefined;
  const words = stretch.flatMap((g) => g.words);
  const n = words.length;
  const greedyLines = new Map<
    number,
    { to: number; startSec: number; text: string; width: number }
  >();
  const lineText = (i: number, j: number): string =>
    drawn(joinWords(words.slice(i, j).map((w) => w.text)));
  let total = 0;
  let at = 0;
  for (const group of stretch) {
    const to = at + group.words.length;
    const text = lineText(at, to);
    const width = textWidthEm(text, widthsFor(text) ?? undefined) + (to - at - 1) * gapEm;
    greedyLines.set(at, { to, startSec: group.startSec, text, width });
    total += width;
    at = to;
  }
  const average = total / lineCount;
  const latestStart = floorMs(endSec) - frameMs / 1000;
  const wordStart = (word: ClipWord): number => Math.min(word.startSec, latestStart);
  // A boundary kept at the same word keeps its time, including any shift
  // greedy needed for a font change. This also preserves an intact line's end.
  const startOf = (i: number): number =>
    greedyLines.get(i)?.startSec ?? wordStart(words[i] as ClipWord);
  const endOf = (last: ClipWord, start: number, limit: number): number =>
    Math.min(Math.max(last.endSec + HOLD_SEC, start + MIN_CAPTION_SEC), limit, endSec);
  const greedyLast = stretch[lineCount - 1] as CaptionGroup;
  const greedyEnd = floorMs(endOf(words[n - 1] as ClipWord, greedyLast.startSec, nextStart));
  const minDurationMs = Math.max(frameMs, MIN_CAPTION_SEC * 1000);
  const isLeading = (text: string): boolean =>
    LEADING_WORDS.has(
      text.toLowerCase().replace(/^[^\p{L}\p{M}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu, ''),
    );
  const breakCost = (i: number): number => {
    const prev = words[i - 1] as ClipWord;
    const word = words[i] as ClipWord;
    const isClauseEnd = CLAUSE_END.test(prev.text);
    const endsLeading = isLeading(prev.text) && !isClauseEnd;
    const pause = Math.min(Math.max(0, word.startSec - prev.endSec), PAUSE_SEC) / PAUSE_SEC;
    return (
      (endsLeading ? LEADING_END_COST : 0) -
      (!endsLeading && isLeading(word.text) ? LEADING_START_GAIN : 0) -
      (isClauseEnd ? CLAUSE_END_GAIN : 0) -
      pause * PAUSE_GAIN +
      (OPENING_MARKS.test(prev.text) ? STRANDED_PUNCTUATION_COST : 0) +
      (CLOSING_PUNCTUATION.test(word.text) || CLOSING_MARKS.test(word.text)
        ? STRANDED_PUNCTUATION_COST
        : 0)
    );
  };

  interface LineChoice {
    to: number;
    cost: number;
    unhighlightedWords: number;
    minRemaining: number;
  }
  // The shortest valid suffix prunes prefixes that would use too many lines.
  const minLines = new Array<number>(n + 1).fill(Number.POSITIVE_INFINITY);
  minLines[n] = 0;
  const choices: LineChoice[][] = [];
  for (let i = n - 1; i >= 0; i--) {
    const start = startOf(i);
    // Subtracting a frame can land slightly above the millisecond shown.
    const shownStart = roundMs(start);
    const costAtStart = i > 0 ? breakCost(i) : 0;
    const following: LineChoice[] = [];
    const addChoice = (to: number, text: string, width: number): void => {
      const minRemaining = minLines[to] as number;
      const evenness = average > 0 ? ((width - average) / average) ** 2 : 0;
      const cost = costAtStart + evenness + (to === i + 1 ? LONE_WORD_COST : 0);
      // Export draws variation selectors with the whole line since shaping
      // can change the preceding glyph's advance.
      const unhighlightedWords =
        hasHighlight && (wordLayoutTextIssue(text) || /\p{Variation_Selector}/u.test(text))
          ? to - i
          : 0;
      following.push({ to, cost, unhighlightedWords, minRemaining });
      minLines[i] = Math.min(minLines[i] as number, 1 + minRemaining);
    };
    // Greedy already chose how to handle limits it couldn't meet here.
    const greedy = greedyLines.get(i);
    if (greedy) addChoice(greedy.to, greedy.text, greedy.width);
    let latestWordStart = start;
    for (let j = i + 1; j <= Math.min(n, i + maxWords); j++) {
      const last = words[j - 1] as ClipWord;
      // Out-of-order words can already be over when a moved cue appears.
      if (last.endSec < shownStart) break;
      latestWordStart = Math.max(latestWordStart, last.startSec);
      if (j > i + 1) {
        const prev = words[j - 2] as ClipWord;
        if (
          (last.startSec - prev.endSec > PAUSE_SEC || endsSentence(prev.text)) &&
          shownMs(start, wordStart(last)) >= frameMs
        ) {
          break;
        }
      }
      if (j === greedy?.to) continue;
      const minRemaining = minLines[j] as number;
      if (minRemaining >= lineCount) continue;
      const end = endOf(last, start, j === n ? nextStart : startOf(j));
      if (shownMs(start, end) < minDurationMs) continue;
      // A moved break must leave a frame after every word's onset.
      if (shownMs(latestWordStart, end) < frameMs) continue;
      // At a fixed boundary, shifting the last cue's start can change its end
      // when the minimum duration outlasts the hold on the last word.
      if (j === n && floorMs(end) !== greedyEnd) continue;
      const text = lineText(i, j);
      const font = widthsFor(text);
      const gaps = (j - i - 1) * gapEm;
      if (font === null || tooWide(text, maxWidthEm - gaps, () => font)) continue;
      addChoice(j, text, textWidthEm(text, font) + gaps);
    }
    choices[i] = following;
  }

  interface LineStep {
    cost: number;
    from: number;
    unhighlightedWords: number;
  }
  interface LineLengths {
    first: number;
    lengths: Uint32Array;
  }
  // A font change can make a longer line fit. Keep costs by line count so a
  // shorter partition cannot hide a valid partition at greedy's count.
  const best: (Map<number, LineStep> | undefined)[] = [
    new Map([[0, { cost: 0, from: 0, unhighlightedWords: 0 }]]),
  ];
  const lengthsByEnd: LineLengths[] = [];
  for (let i = 0; i <= n; i++) {
    const prefix = best[i];
    if (!prefix) continue;
    let first = lineCount;
    let last = 0;
    for (const count of prefix.keys()) {
      first = Math.min(first, count);
      last = Math.max(last, count);
    }
    // Once a boundary is processed, only the chosen lengths are needed to
    // reconstruct the lines. The cost maps need not grow with the transcript.
    const lengths = new Uint32Array(last - first + 1);
    lengthsByEnd[i] = { first, lengths };
    best[i] = undefined;
    for (const [before, step] of prefix) {
      lengths[before - first] = i - step.from;
      const lines = before + 1;
      for (const { to, cost, unhighlightedWords, minRemaining } of choices[i] ?? []) {
        if (lines + minRemaining > lineCount || lines + n - to < lineCount) continue;
        const ending = best[to] ?? new Map<number, LineStep>();
        best[to] = ending;
        const pick = ending.get(lines);
        const totalCost = step.cost + cost;
        const totalUnhighlighted = step.unhighlightedWords + unhighlightedWords;
        // Preserving a word's highlight takes priority over how the lines break.
        // When both costs tie, keep the later break as greedy filling would.
        if (
          !pick ||
          totalUnhighlighted < pick.unhighlightedWords ||
          (totalUnhighlighted === pick.unhighlightedWords && totalCost <= pick.cost + 1e-9)
        ) {
          ending.set(lines, { cost: totalCost, from: i, unhighlightedWords: totalUnhighlighted });
        }
      }
    }
  }
  const starts: number[] = [];
  for (let j = n, lines = lineCount; lines > 0; lines--) {
    const ending = lengthsByEnd[j];
    const length = ending?.lengths[lines - ending.first];
    if (!length) return undefined;
    j -= length;
    starts.push(j);
  }
  starts.reverse();
  return starts.map((i, k) => ({
    words: words.slice(i, starts[k + 1] ?? n),
    startSec: startOf(i),
  }));
}

/**
 * The shortest caption, in whole milliseconds of timeline time, that export
 * draws on a frame at `fps` wherever the frames fall: a frame, rounded up,
 * which an XML export counts as one too. Over a clip at `speed`, export plays
 * the caption `speed` times as fast and rounds its times to the millisecond,
 * which can take one off.
 */
export function captionFrameMs(fps: number, speed = 1): number {
  const frame = Math.ceil(1000 / fps - 1e-6);
  return speed === 1 ? frame : Math.ceil((frame + 1) * speed - 1e-6);
}

/** How many whole milliseconds a caption from `startSec` to `endSec` is up
 *  once its times are rounded as a cue's are. */
function shownMs(startSec: number, endSec: number): number {
  return Math.round((floorMs(endSec) - roundMs(startSec)) * 1000);
}

// Script_Extensions, not Script: shared marks such as the prolonged sound mark
// ー are Common by script but belong to kana.
const NO_SPACE_SCRIPT =
  /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}]/u;
const CLOSING_PUNCTUATION = /^[,.!?;:%)\]}。，、！？：；）」』]/u;
// Marks that only ever close, so a token of them alone belongs to the word
// before it; a straight quote or a guillemet can open as well.
const CLOSING_MARKS = /^[,.!?;:%。，、！？：；…”’\p{Pe}]+$/u;

/** Whether a word of a transcript is only marks that close the word before it. */
export function isClosingMark(text: string): boolean {
  return CLOSING_MARKS.test(text);
}

function withAttachedPunctuation(transcript: Transcript): Transcript {
  const words: Transcript['words'] = [];
  // Attach marks before clipping so a cut between a word and its punctuation
  // doesn't leave the punctuation on its own or remove it from the word.
  for (const word of transcript.words) {
    if (CLOSING_MARKS.test(word.text)) {
      const previous = words.at(-1);
      if (previous) previous.text += word.text;
    } else {
      words.push({ ...word });
    }
  }
  return { ...transcript, words };
}

/** Join words with spaces, except between Chinese/Japanese characters (written
 *  without them) and before closing punctuation. */
export function joinWords(texts: string[]): string {
  let out = '';
  for (const text of texts) {
    const before = out.slice(-1);
    const glued =
      out === '' ||
      CLOSING_PUNCTUATION.test(text) ||
      (NO_SPACE_SCRIPT.test(before) && NO_SPACE_SCRIPT.test(text.charAt(0)));
    out += glued ? text : ` ${text}`;
  }
  return out;
}

/** Whether a word ends a sentence: it ends in . ! ? … (or 。！？), maybe
 *  followed by a closing quote or bracket. */
export function endsSentence(text: string): boolean {
  return /[.!?。！？…]["')\]」』]?$/u.test(text);
}

/** Whether two neighboring words belong to one sentence: no sentence end and
 *  no real pause between them. */
export function midSentence(a: { text: string; endSec: number }, b: { startSec: number }): boolean {
  return !endsSentence(a.text) && b.startSec - a.endSec < PAUSE_SEC;
}

const WIDE = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦\u{20000}-\u{3fffd}]/u;

/** Width in Latin characters: East Asian characters are drawn about twice as wide. */
function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) width += WIDE.test(ch) ? 2 : 1;
  return width;
}

/** Whether a line is too wide: past 32 characters, or past `maxWidthEm` in
 *  the font it would be drawn with. */
function tooWide(text: string, maxWidthEm: number, fontOf: CaptionFont): boolean {
  return (
    displayWidth(text) > MAX_CAPTION_WIDTH ||
    textWidthEm(text, fontOf(text) ?? undefined) > maxWidthEm
  );
}

const WIDEST = /[WMmw@%#&ÆŒæœ]/u;
const NARROW = /[ijlItfr.,:;'’!|()[\]-]/u;
/** ASCII math signs: DejaVu draws them at about 0.84 em. */
const SIGNS = /[+=<>~^]/u;
const ASCII = /^[\x20-\x7e]$/;

/**
 * A line's width in em, estimated from the characters' advances in common
 * sans-serif caption fonts: for each class at least what Arial and DejaVu Sans
 * draw (W and m are about 0.95–1.0 em), so the estimate errs wide and a line it
 * lets through fits on screen. Accented Latin counts as its base letter; other
 * scripts count as their widest letters (DejaVu's Щ and Ю are about 1.1 em).
 * When the font's own widths are given, each character counts at least its
 * real advance: a font wider than the estimate, or a glyph outside the
 * classes, can no longer slip a line past the safe area, while narrower
 * glyphs keep the estimate, so lines fitted before stay fitted.
 */
export function textWidthEm(text: string, widths?: GlyphWidths): number {
  let width = 0;
  for (const ch of text) {
    const base = ch.normalize('NFD').charAt(0);
    let est: number;
    if (base === ' ') est = 0.32;
    else if (WIDE.test(ch) || WIDEST.test(base)) est = 1;
    else if (!ASCII.test(base)) est = base === base.toLowerCase() ? 0.95 : 1.1;
    else if (SIGNS.test(base)) est = 0.85;
    else if (NARROW.test(base)) est = 0.4;
    else if (base !== base.toLowerCase()) est = 0.8;
    else est = 0.64;
    const real = widths?.(ch.codePointAt(0) ?? 0);
    width += real === undefined ? est : Math.max(real, est);
  }
  return width;
}

/** The widths of the font a caption line is drawn with: undefined when it
 *  has no readable file (fitting then uses the per-class estimate), null when
 *  no font has every glyph of the line. */
export type CaptionFont = (text: string) => GlyphWidths | undefined | null;

/**
 * The advance widths of the font each caption line is drawn with, resolved
 * for the line's own text the way export picks a caption's font (the first
 * font covering every glyph), so in a transcript that mixes scripts each line
 * is fitted by its own font. Null when no font has every glyph of the line,
 * which planning avoids by breaking the line; undefined when no font file is
 * available, or one can't be read. A missing font is a planning fallback, not
 * an error: the export still reports it. Fonts are looked up once, so make
 * one per plan.
 */
export function captionFonts(face: FontChoice = {}): CaptionFont {
  const pick = fontPicker({ always: true, ...face });
  const widths = new Map<string, GlyphWidths | undefined>();
  return (text) => {
    let file: string | undefined | null;
    try {
      file = pick(text);
    } catch {
      return undefined;
    }
    if (file === undefined || file === null) return file;
    if (!widths.has(file)) widths.set(file, glyphWidthsOf(file) ?? undefined);
    return widths.get(file);
  };
}

/** Whether a caption starts or ends with the carried word, which has a space
 *  next to it unless `joinWords` joined it without one. */
function startsWithWord(text: string, word: string): boolean {
  return (
    text === word ||
    text.startsWith(`${word} `) ||
    (NO_SPACE_SCRIPT.test(word) && text.startsWith(word))
  );
}

function endsWithWord(text: string, word: string): boolean {
  return (
    text === word ||
    text.endsWith(` ${word}`) ||
    (NO_SPACE_SCRIPT.test(word) && text.endsWith(word))
  );
}

/** Whether the word at the end of one caption is the one the next starts with. */
function sharesBoundaryWord(before: string, after: string): boolean {
  const last = before.split(' ').at(-1) ?? '';
  const first = after.split(' ')[0] ?? '';
  if (last === first) return true;
  if (!NO_SPACE_SCRIPT.test(last) || !NO_SPACE_SCRIPT.test(first)) return false;
  // Words joined without a space have no boundary to split on, so look for text
  // that ends one caption and starts the next.
  for (let n = Math.min(last.length, first.length); n > 0; n--) {
    if (first.startsWith(last.slice(-n))) return true;
  }
  return false;
}

function roundMs(sec: number): number {
  return Math.round(sec * 1000) / 1000;
}

function floorMs(sec: number): number {
  return Math.floor(sec * 1000 + 1e-6) / 1000;
}
