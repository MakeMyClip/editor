import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { z } from 'zod';
import { buildSpeechAudioArgs } from '../ffmpeg/args/speech-audio.js';
import { runFfmpeg } from '../ffmpeg/run.js';
import { atomicWriteFile } from '../session/store.js';
import {
  buildWhisperArgs,
  parseWhisperJson,
  resolveWhisper,
  runWhisper,
  WhisperLanguageSchema,
} from '../transcribe/whisper.js';
import { getWorkspace, resolveInWorkspace } from '../workspace.js';
import { endsSentence, joinWords, midSentence, PAUSE_SEC } from './captions.js';
import { checkExportable, type MediaInfo, videoLayers, withoutTextOverlays } from './compile.js';
import {
  type Clip,
  type Composition,
  clipEndSec,
  findClip,
  type MediaClip,
  makeClipId,
} from './composition.js';
import { applyOp, type CompositionOp, type SourceRange } from './ops.js';
import { PAUSE_KEEP_SEC, type Pause, pauseAt, type SpeechLevels } from './pauses.js';
import { CUT_EDGE_SEC } from './review.js';
import { type MediaId, MediaIdSchema } from './schema.js';
import { detectSilenceGaps } from './silence.js';

/**
 * Transcripts of source media, one per media id, kept beside the document
 * rather than in it so the document stays a clean render input. Words carry
 * source times; `clipWords` places them on the timeline for a clip. Made by a
 * local whisper.cpp, which is optional (see `transcribe/whisper.ts`).
 */

const TranscriptWordSchema = z.object({
  text: z.string().min(1),
  startSec: z.number().nonnegative(),
  endSec: z.number().nonnegative(),
});

type TranscriptWord = z.infer<typeof TranscriptWordSchema>;

export const TranscriptSchema = z.object({
  version: z.literal(1),
  mediaId: MediaIdSchema,
  language: z.string().nullable(),
  source: z.literal('whisper-cpp'),
  /** Model file name, for people reading the transcript. */
  model: z.string(),
  /** The model's resolved path, size and mtime; any other model transcribes again. */
  modelKey: z.string(),
  /** The language asked for ('auto' or a code); a different request transcribes again. */
  requestedLanguage: z.string(),
  /** The source file's size and mtime when transcribed; an edited file transcribes again. */
  sourceSize: z.number(),
  sourceMtimeMs: z.number(),
  words: z.array(TranscriptWordSchema),
});
export type Transcript = z.infer<typeof TranscriptSchema>;

/** The `modelKey` of a script stored with sound no model could read it from: the
 *  tones in `clip demo`. It stands for every model and language. */
export const SCRIPT_MODEL_KEY = 'demo';

/** Thrown when a clip can't be transcribed (not media, no audio, not registered). */
export class TranscriptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TranscriptError';
  }
}

/** Thrown when a clip's source hasn't been transcribed yet. */
export class NoTranscriptError extends TranscriptError {
  constructor(message: string) {
    super(message);
    this.name = 'NoTranscriptError';
  }
}

export interface TranscribeOptions {
  /** Model file; defaults to `MAKEMYCLIP_WHISPER_MODEL`. */
  model?: string;
  /** Spoken language code; default 'auto' (detect). */
  language?: string;
}

/** A transcript word inside a clip, in timeline seconds. `index` is the word's
 *  position in the source transcript, stable across clips of the same media. */
export interface ClipWord {
  index: number;
  text: string;
  startSec: number;
  endSec: number;
}

export interface ClipTranscript {
  clipId: string;
  mediaId: MediaId;
  language: string | null;
  text: string;
  words: ClipWord[];
  /** Phrases said twice in a row; cut with `remove_retakes`. */
  retakes: Retake[];
  /** Identifies this transcript; edits by word index must send it back. */
  transcriptId: string;
}

/** A short hash of what a transcript says and how it was made: two different
 *  transcripts of the same file (another model or language) get different ids. */
export function transcriptIdOf(transcript: Transcript): string {
  const { modelKey, requestedLanguage, words } = transcript;
  return createHash('sha256')
    .update(JSON.stringify({ modelKey, requestedLanguage, words }))
    .digest('hex')
    .slice(0, 12);
}

/** Where a media file's transcript is kept, checked against the workspace (the
 *  `transcripts` folder could be a symlink out of it). */
export function transcriptPath(mediaId: MediaId): string {
  return resolveInWorkspace(join('transcripts', `${mediaId}.json`));
}

/** A stored transcript, or null when there is none or it can't be read (the
 *  caller then transcribes again, so a damaged file costs time, not data). */
async function readTranscript(path: string): Promise<Transcript | null> {
  try {
    return TranscriptSchema.parse(JSON.parse(await readFile(path, 'utf-8')));
  } catch {
    return null;
  }
}

function roundMs(sec: number): number {
  return Math.round(sec * 1000) / 1000;
}

/**
 * Transcribe one source file with the local whisper.cpp, reusing the stored
 * transcript while the file, model and language still match. Throws
 * `TranscriptionUnavailableError` when whisper.cpp or a model isn't set up.
 */
export async function transcribeMedia(
  mediaId: MediaId,
  info: MediaInfo,
  opts: TranscribeOptions = {},
): Promise<Transcript> {
  if (!info.hasAudio) throw new TranscriptError(`Media "${mediaId}" has no audio to transcribe.`);
  const source = await stat(info.path);
  const storePath = transcriptPath(mediaId);
  const stored = await readTranscript(storePath);
  const cached =
    stored?.sourceSize === source.size && stored.sourceMtimeMs === source.mtimeMs ? stored : null;
  if (cached?.modelKey === SCRIPT_MODEL_KEY) return cached;

  const setup = resolveWhisper(opts.model);
  const language = WhisperLanguageSchema.parse(opts.language ?? 'auto');
  const modelStat = await stat(setup.model);
  const modelKey = `${resolve(setup.model)}:${modelStat.size}:${modelStat.mtimeMs}`;
  if (cached?.modelKey === modelKey && cached.requestedLanguage === language) return cached;

  // Whisper is slow: a second caller asking for the same transcription while one
  // runs (the UI after a trim, a parallel agent call) waits for it instead.
  const runKey = `${storePath}|${modelKey}|${language}|${source.size}|${source.mtimeMs}`;
  const running = inFlight.get(runKey);
  if (running) return running;
  const run = (async (): Promise<Transcript> => {
    const dir = join(getWorkspace(), `.transcribe-${randomBytes(4).toString('hex')}`);
    await mkdir(dir, { recursive: true });
    try {
      const wav = join(dir, 'speech.wav');
      const outBase = join(dir, 'speech');
      await runFfmpeg(buildSpeechAudioArgs({ input: info.path, output: wav }));
      await runWhisper(
        setup.binary,
        buildWhisperArgs({ model: setup.model, input: wav, outBase, language }),
      );
      const parsed = parseWhisperJson(JSON.parse(await readFile(`${outBase}.json`, 'utf-8')));
      const transcript: Transcript = {
        version: 1,
        mediaId,
        language: parsed.language ?? (language === 'auto' ? null : language),
        source: 'whisper-cpp',
        model: basename(setup.model),
        modelKey,
        requestedLanguage: language,
        sourceSize: source.size,
        sourceMtimeMs: source.mtimeMs,
        words: parsed.words,
      };
      await atomicWriteFile(storePath, `${JSON.stringify(transcript, null, 2)}\n`);
      return transcript;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  })();
  inFlight.set(runKey, run);
  try {
    return await run;
  } finally {
    inFlight.delete(runKey);
  }
}

/** Transcriptions running in this process, by store path and settings. */
const inFlight = new Map<string, Promise<Transcript>>();

/** The transcript's words that fall inside a clip's source window, placed on
 *  the timeline; a word straddling an edge is clipped to it. A word that starts
 *  before the clip counts only when most of it is inside: whisper.cpp stretches
 *  a word over the pause after it, and a cut in that pause leaves that tail on
 *  the next clip, so the word would show again there, or come back after a word
 *  cut removed it. `anyOverlap` lists it anyway, for checks that mustn't miss
 *  speech. */
export function clipWords(
  transcript: Transcript,
  clip: MediaClip,
  opts: { anyOverlap?: boolean } = {},
): ClipWord[] {
  const toTimeline = (sec: number): number => roundMs(clip.startSec + sec - clip.sourceInSec);
  return transcript.words.flatMap((w, index) => {
    if (w.endSec <= clip.sourceInSec || w.startSec >= clip.sourceOutSec) return [];
    if (isMostlyBefore(w, clip) && !opts.anyOverlap) return [];
    return [
      {
        index,
        text: w.text,
        startSec: toTimeline(Math.max(w.startSec, clip.sourceInSec)),
        endSec: toTimeline(Math.min(w.endSec, clip.sourceOutSec)),
      },
    ];
  });
}

/** Whether a word starts before the clip with most of it outside. */
function isMostlyBefore(w: TranscriptWord, clip: MediaClip): boolean {
  const inside = Math.min(w.endSec, clip.sourceOutSec) - clip.sourceInSec;
  return w.startSec < clip.sourceInSec && inside < clip.sourceInSec - w.startSec;
}

interface RecoveredWord {
  clipIds: [string, string];
  index: number;
  word: TranscriptWord;
}

/**
 * Whisper can time entire words inside a removed pause. A source gap can
 * also be a deliberate speech edit, so require both edges of a measured
 * silence cut to match. Only the displayed words move, never the source
 * transcript (whose hash identifies the word indices) or the audio.
 */
export async function recoverPauseWords(
  clips: readonly Clip[],
  mediaId: MediaId,
  words: TranscriptWord[],
  detect: (start: number, end: number) => Promise<{ start: number; end: number }[]>,
  pieces?: readonly SourceRange[],
): Promise<RecoveredWord[]> {
  const ordered = [...clips].sort((a, b) => a.startSec - b.startSec);
  const gaps = ordered.flatMap((left, i) => {
    const right = ordered[i + 1];
    if (
      left.kind !== 'media' ||
      right?.kind !== 'media' ||
      left.mediaId !== mediaId ||
      right.mediaId !== mediaId ||
      Math.abs(clipEndSec(left) - right.startSec) > 1e-6
    )
      return [];
    const start = left.sourceOutSec;
    const end = right.sourceInSec;
    if (start >= end) return [];
    const hasLeft = !pieces || pieces.some((p) => p.sourceOutSec === start);
    const hasRight = !pieces || pieces.some((p) => p.sourceInSec === end);
    if (!hasLeft && !hasRight) return [];
    const first = words.findIndex(
      (w) => w.startSec >= start && w.startSec < end && isMostlyBefore(w, right),
    );
    return first < 0 ? [] : [{ start, end, first, left, right, hasLeft, hasRight }];
  });
  if (!gaps.length) return [];

  let silences: { start: number; end: number }[];
  try {
    // One read for all candidate gaps, with audio on both sides of each pause.
    const from = Math.max(0, Math.min(...gaps.map((g) => g.start)) - 1);
    const to = Math.max(...gaps.map((g) => g.end)) + 1;
    silences = await detect(from, to);
  } catch {
    return [];
  }
  const result: RecoveredWord[] = [];
  for (const { start, end, first, left, right, hasLeft, hasRight } of gaps) {
    // A fresh seek and silencedetect's printed timestamps can differ by a few ms.
    if (!silences.some((s) => Math.abs(s.start - start) < 0.01 && Math.abs(s.end - end) < 0.01))
      continue;
    for (let i = first; i < words.length; i++) {
      const w = words[i];
      if (!w || w.startSec >= end || !isMostlyBefore(w, right)) break;
      // Keep the transcript order and place the word on the nearer kept side.
      if (!hasLeft || (hasRight && w.startSec >= (start + end) / 2)) {
        const word = { ...w, startSec: end, endSec: Math.max(end + 0.01, w.endSec) };
        result.push({ clipIds: [left.id, right.id], index: i, word });
      } else {
        const at = Math.max(left.sourceInSec, start - 0.25, words[first - 1]?.startSec ?? 0);
        result.push({
          clipIds: [left.id, right.id],
          index: i,
          word: { ...w, startSec: at, endSec: start },
        });
      }
    }
  }
  return result;
}

/** A media clip and its source's transcript (transcribed if not cached). */
export async function transcriptForClip(
  comp: Composition,
  clipId: string,
  media: Map<MediaId, MediaInfo>,
  opts: TranscribeOptions = {},
): Promise<{ clip: MediaClip; transcript: Transcript }> {
  const { clip, info } = locateMediaClip(comp, clipId, media);
  return { clip, transcript: await transcribeMedia(clip.mediaId, info, opts) };
}

/**
 * A media clip and its source's STORED transcript, without transcribing: the
 * transcript whose word indices the caller was shown, whatever model or
 * language made it. Editing by those indices against any other transcript
 * could cut the wrong words, so this throws when there is none yet, when the
 * source file changed since, or when `expectedId` (the `transcriptId` the
 * caller was shown) no longer matches because it was transcribed again.
 */
export async function storedTranscriptForClip(
  comp: Composition,
  clipId: string,
  media: Map<MediaId, MediaInfo>,
  expectedId?: string,
): Promise<{ clip: MediaClip; transcript: Transcript }> {
  const { clip, info } = locateMediaClip(comp, clipId, media);
  const transcript = await readTranscript(transcriptPath(clip.mediaId));
  if (!transcript) {
    throw new NoTranscriptError(
      `Clip "${clipId}" has no transcript yet. Transcribe it first (\`clip timeline transcribe\` or timeline_transcript).`,
    );
  }
  if (expectedId !== undefined && transcriptIdOf(transcript) !== expectedId) {
    throw new TranscriptError(
      `Clip "${clipId}" was transcribed again since you read its words. Read the transcript again before cutting by word.`,
    );
  }
  const source = await stat(info.path);
  if (transcript.sourceSize !== source.size || transcript.sourceMtimeMs !== source.mtimeMs) {
    throw new TranscriptError(
      `Clip "${clipId}"'s source changed since it was transcribed. Transcribe it again first.`,
    );
  }
  return { clip, transcript };
}

function locateMediaClip(
  comp: Composition,
  clipId: string,
  media: Map<MediaId, MediaInfo>,
): { clip: MediaClip; info: MediaInfo } {
  const found = findClip(comp, clipId);
  if (!found) {
    throw new TranscriptError(
      `No clip "${clipId}" in the timeline. Run \`clip timeline show\` to list clip ids.`,
    );
  }
  const { clip } = found;
  if (clip.kind !== 'media') {
    throw new TranscriptError(
      `Clip "${clipId}" is a ${clip.kind} clip; only media clips have speech.`,
    );
  }
  const info = media.get(clip.mediaId);
  if (!info)
    throw new TranscriptError(`No media registered for "${clip.mediaId}" (clip "${clipId}").`);
  return { clip, info };
}

/** Transcribe a media clip's source (cached) and return its words on the
 *  timeline, with any repeated takes found among them. */
export async function transcribeClip(
  comp: Composition,
  clipId: string,
  media: Map<MediaId, MediaInfo>,
  opts: TranscribeOptions = {},
): Promise<ClipTranscript> {
  const { clip, transcript } = await transcriptForClip(comp, clipId, media, opts);
  const words = clipWords(transcript, clip);
  return {
    clipId,
    mediaId: clip.mediaId,
    language: transcript.language,
    text: words.map((w) => w.text).join(' '),
    words,
    retakes: findRetakes(words),
    transcriptId: transcriptIdOf(transcript),
  };
}

/** Longest sentence an outline line holds; whisper sometimes leaves out the
 *  punctuation, and a line has to end somewhere. */
const MAX_SENTENCE_WORDS = 40;
/** Default size of one outline page, in bytes of compact JSON: about 10k
 *  tokens, which an MCP client takes in one result. */
export const OUTLINE_PAGE_BYTES = 40_000;

/** A word in timeline order, with the media clip it plays in. */
export interface OutlineWord extends ClipWord {
  clipId: string;
}

/** One sentence of the timeline's speech. `fromIndex..toIndex` are word indices
 *  into its source's transcript, as `cut_words` and `make_short` take them, and
 *  `clipId` is the clip its first word plays in. */
export interface OutlineSentence {
  startSec: number;
  endSec: number;
  clipId: string;
  /** The sentence's source, named only when the timeline has more than one,
   *  so its `transcriptIds` entry can be found. */
  mediaId?: MediaId;
  fromIndex: number;
  toIndex: number;
  text: string;
}

export interface TimelineOutline {
  sentences: OutlineSentence[];
  /** The `transcriptId` of each source the sentences come from. */
  transcriptIds: Record<string, string>;
  /** Where the next page starts (pass it as `fromSec`); absent on the last page. */
  nextFromSec?: number;
}

/**
 * Group words (one source, timeline order) into sentences: a sentence ends at
 * sentence-ending punctuation, before a pause longer than `PAUSE_SEC`, after
 * `MAX_SENTENCE_WORDS` words, where the timeline goes back in the source, or
 * where it skips ahead over words `played` (by index) somewhere else on it, so
 * a sentence's index range never takes in words it doesn't show.
 */
export function outlineSentences(
  words: OutlineWord[],
  played: ReadonlySet<number> = new Set(),
): OutlineSentence[] {
  const groups: OutlineWord[][] = [];
  let current: OutlineWord[] = [];
  for (const word of words) {
    const prev = current[current.length - 1];
    if (
      prev &&
      (endsSentence(prev.text) ||
        word.startSec - prev.endSec > PAUSE_SEC ||
        word.index <= prev.index ||
        skipsPlayed(prev.index, word.index, played) ||
        current.length >= MAX_SENTENCE_WORDS)
    ) {
      groups.push(current);
      current = [];
    }
    current.push(word);
  }
  if (current.length > 0) groups.push(current);
  return groups.flatMap((group) => {
    const first = group[0];
    const last = group[group.length - 1];
    if (!first || !last) return [];
    return [
      {
        startSec: first.startSec,
        endSec: last.endSec,
        clipId: first.clipId,
        fromIndex: first.index,
        toIndex: last.index,
        text: joinWords(group.map((w) => w.text)),
      },
    ];
  });
}

function skipsPlayed(from: number, to: number, played: ReadonlySet<number>): boolean {
  for (let i = from + 1; i < to; i++) if (played.has(i)) return true;
  return false;
}

export interface OutlineOptions extends TranscribeOptions {
  /** Verify source gaps before including words timed into removed silence. */
  silenceGaps?: typeof detectSilenceGaps;
  /** Only this media clip's words. */
  clipId?: string;
  /** Sentences starting at or after this timeline time. */
  fromSec?: number;
  /** Sentences starting before this timeline time. */
  toSec?: number;
  /** Page size in bytes of compact JSON (default `OUTLINE_PAGE_BYTES`). */
  maxBytes?: number;
  /** How a source's transcript is had (default: `transcribeMedia`, cached). */
  transcribe?: (mediaId: MediaId, info: MediaInfo) => Promise<Transcript>;
}

/**
 * The timeline's speech as sentences, in timeline order: every media clip on
 * the picture track, each source transcribed once (or read from its stored
 * transcript). A sentence runs on across cuts between clips of the same source
 * (a silence cut splits a clip mid-sentence), and a word a cut splits in two is
 * listed once. A page holds at most `maxBytes` of compact JSON; `nextFromSec`
 * says where the next one starts.
 */
export async function timelineOutline(
  comp: Composition,
  media: Map<MediaId, MediaInfo>,
  opts: OutlineOptions = {},
): Promise<TimelineOutline> {
  const transcribe = opts.transcribe ?? ((mediaId, info) => transcribeMedia(mediaId, info, opts));
  const picture = videoLayers(comp).picture?.clips ?? [];
  const clips =
    opts.clipId !== undefined
      ? [locateMediaClip(comp, opts.clipId, media).clip]
      : picture
          .filter((c): c is MediaClip => c.kind === 'media')
          .sort((a, b) => a.startSec - b.startSec);

  const transcripts = new Map<MediaId, Transcript | null>();
  const recovered = new Map<string, RecoveredWord[]>();
  const placed: { clip: MediaClip; words: ClipWord[]; listed: Set<number> }[] = [];
  /** Word indices each source plays anywhere in the outlined clips. */
  const played = new Map<MediaId, Set<number>>();
  for (const clip of clips) {
    let transcript = transcripts.get(clip.mediaId);
    if (transcript === undefined) {
      const info = media.get(clip.mediaId);
      if (!info) {
        throw new TranscriptError(`No media registered for "${clip.mediaId}" (clip "${clip.id}").`);
      }
      transcript = info.hasAudio ? await transcribe(clip.mediaId, info) : null;
      if (transcript) {
        const detect = opts.silenceGaps ?? detectSilenceGaps;
        const changes = await recoverPauseWords(
          picture,
          clip.mediaId,
          transcript.words,
          (start, end) => detect(info, start, end),
        );
        for (const change of changes) {
          // Both sides use the same timing so a trailing overlap cannot
          // extend this word into the next clip. Replays keep their own times.
          for (const id of change.clipIds) {
            const list = recovered.get(id) ?? [];
            list.push(change);
            recovered.set(id, list);
          }
        }
      }
      transcripts.set(clip.mediaId, transcript);
    }
    if (!transcript) continue;
    const changes = recovered.get(clip.id);
    if (changes) {
      const words = transcript.words.slice();
      for (const change of changes) words[change.index] = change.word;
      transcript = { ...transcript, words };
    }
    // Every word touching the clip, so a word split across two clips ends where
    // it does; only the listed ones start an entry.
    const words = clipWords(transcript, clip, { anyOverlap: true });
    const listed = new Set(
      words
        .filter((w) => !isMostlyBefore(transcript.words[w.index] as TranscriptWord, clip))
        .map((w) => w.index),
    );
    placed.push({ clip, words, listed });
    const indices = played.get(clip.mediaId) ?? new Set<number>();
    for (const index of listed) indices.add(index);
    played.set(clip.mediaId, indices);
  }

  const bySource: { mediaId: MediaId; sentences: OutlineSentence[] }[] = [];
  let run: OutlineWord[] = [];
  let runMedia: MediaId | undefined;
  let prevClip: MediaClip | undefined;
  const flush = (): void => {
    if (runMedia) {
      bySource.push({ mediaId: runMedia, sentences: outlineSentences(run, played.get(runMedia)) });
    }
  };
  for (const { clip, words, listed } of placed) {
    if (clip.mediaId !== runMedia) {
      flush();
      run = [];
      runMedia = clip.mediaId;
    }
    // A clip that carries on later in the source than the one before it (a cut
    // between them), rather than playing part of it again.
    const continues =
      prevClip?.mediaId === clip.mediaId && clip.sourceInSec >= prevClip.sourceOutSec - 1e-6;
    for (const word of words) {
      // A word a cut runs through shows in the clips on both sides of it: one
      // word, from its start in the first to its end in the last.
      const last = run[run.length - 1];
      if (continues && last?.index === word.index) {
        run[run.length - 1] = { ...last, endSec: word.endSec };
      } else if (listed.has(word.index)) {
        run.push({ ...word, clipId: clip.id });
      }
    }
    prevClip = clip;
  }
  flush();

  const transcriptIds: Record<string, string> = {};
  for (const [mediaId, transcript] of transcripts) {
    if (transcript) transcriptIds[mediaId] = transcriptIdOf(transcript);
  }
  const named = Object.keys(transcriptIds).length > 1;
  const sentences = bySource.flatMap(({ mediaId, sentences }) =>
    named ? sentences.map((s) => ({ ...s, mediaId })) : sentences,
  );
  const fromSec = opts.fromSec ?? 0;
  const toSec = opts.toSec ?? Number.POSITIVE_INFINITY;
  const inRange = sentences.filter((s) => s.startSec >= fromSec && s.startSec < toSec);

  const maxBytes = opts.maxBytes ?? OUTLINE_PAGE_BYTES;
  // The page's own fields, with room for the largest nextFromSec.
  let bytes = Buffer.byteLength(
    JSON.stringify({ sentences: [], transcriptIds, nextFromSec: 99999.999 }),
  );
  const page: OutlineSentence[] = [];
  for (const [i, sentence] of inRange.entries()) {
    const size = Buffer.byteLength(JSON.stringify(sentence)) + 1;
    if (bytes + size > maxBytes && page.length > 0) {
      // The next page starts at a time, so sentences that start together stay
      // on one page: split before them, or, when they fill this page from its
      // first line, keep all of them here.
      const tied = sentence.startSec;
      const kept = page.filter((s) => s.startSec !== tied);
      if (kept.length > 0) return { sentences: kept, transcriptIds, nextFromSec: tied };
      const rest = inRange.slice(i).findIndex((s) => s.startSec !== tied);
      if (rest === -1) return { sentences: inRange, transcriptIds };
      return {
        sentences: inRange.slice(0, i + rest),
        transcriptIds,
        nextFromSec: inRange[i + rest]?.startSec,
      };
    }
    page.push(sentence);
    bytes += size;
  }
  return { sentences: page, transcriptIds };
}

/** An inclusive range of transcript word indices. */
export interface WordRange {
  fromIndex: number;
  toIndex: number;
}

/** A phrase said and then said again right away; `fromIndex..toIndex` is the
 *  earlier take, the one to cut. */
export interface Retake extends WordRange {
  text: string;
}

/** Longest phrase checked for an immediate repeat. */
const MAX_RETAKE_WORDS = 12;

export function normalizeWord(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

/**
 * Phrases of two or more words that are immediately said again ("I want to
 * show, I want to show you"), longest first. Single repeated words are left
 * alone: "very very" is often meant. The earlier take is the one reported,
 * because the later one is usually the take the speaker kept.
 */
export function findRetakes(words: ClipWord[]): Retake[] {
  const norm = words.map((w) => normalizeWord(w.text));
  const retakes: Retake[] = [];
  let i = 0;
  while (i < words.length) {
    let matched = 0;
    for (let n = Math.min(MAX_RETAKE_WORDS, Math.floor((words.length - i) / 2)); n >= 2; n--) {
      let same = true;
      for (let k = 0; k < n && same; k++) {
        same = norm[i + k] !== '' && norm[i + k] === norm[i + n + k];
      }
      // A run of one word ("no no no") is emphasis, not a retake.
      if (same && new Set(norm.slice(i, i + n)).size > 1) {
        matched = n;
        break;
      }
    }
    const first = words[i];
    const last = words[i + matched - 1];
    if (matched > 0 && first && last) {
      retakes.push({
        fromIndex: first.index,
        toIndex: last.index,
        text: words
          .slice(i, i + matched)
          .map((w) => w.text)
          .join(' '),
      });
      i += matched;
    } else {
      i++;
    }
  }
  return retakes;
}

/** Kept slivers shorter than this between two cuts are cut too. */
const MIN_KEEP_SEC = 0.05;

/** A media clip's source audio levels around a source time (runs FFmpeg);
 *  null when the source has no sound. */
export type SourceLevels = (aroundSec: number) => Promise<SpeechLevels | null>;

/**
 * The `silenceCut` op that removes the given words from a media clip: each
 * range runs from its first word's start to its last word's end in source time,
 * clipped to the clip. Overlapping ranges merge, and the rest of the clip is
 * kept, so later clips ripple left and one undo restores everything. Null when
 * none of the words fall inside the clip; throws when they cover all of it, or
 * when the cut would stop an exportable timeline from exporting (a sub-clip
 * left shorter than a transition into or out of it). `planWordCutInPauses`
 * places the edges by the audio instead.
 */
export function planWordCut(
  comp: Composition,
  clip: MediaClip,
  transcript: Transcript,
  ranges: WordRange[],
  opts: { media: Map<MediaId, MediaInfo>; mintId?: () => string },
): CompositionOp | null {
  const cuts = checkedRanges(transcript, ranges, clip).map(({ first, last }) => ({
    start: first.startSec,
    end: last.endSec,
  }));
  return wordCutOp(comp, clip, cuts, opts);
}

/**
 * `planWordCut` with each cut edge in the pause the audio shows there (see
 * `cutInPauses`), so a cut neither takes the next sentence's first syllable
 * nor leaves its own. Touching ranges cut as one. `warn` hears each edge left
 * where the transcript puts it for want of a clear pause.
 */
export async function planWordCutInPauses(
  comp: Composition,
  clip: MediaClip,
  transcript: Transcript,
  ranges: WordRange[],
  opts: {
    media: Map<MediaId, MediaInfo>;
    mintId?: () => string;
    levels: SourceLevels;
    warn?: (message: string) => void;
  },
): Promise<CompositionOp | null> {
  checkedRanges(transcript, ranges, clip);
  const merged: WordRange[] = [];
  for (const r of [...ranges].sort((a, b) => a.fromIndex - b.fromIndex)) {
    const prev = merged[merged.length - 1];
    // Next to each other in the transcript and in time: a gap between them stays.
    const touches =
      prev &&
      (r.fromIndex <= prev.toIndex ||
        (r.fromIndex === prev.toIndex + 1 &&
          (transcript.words[r.fromIndex]?.startSec ?? Number.POSITIVE_INFINITY) <=
            (transcript.words[prev.toIndex]?.endSec ?? Number.NEGATIVE_INFINITY)));
    if (prev && touches) prev.toIndex = Math.max(prev.toIndex, r.toIndex);
    else merged.push({ fromIndex: r.fromIndex, toIndex: r.toIndex });
  }
  const cuts: { start: number; end: number }[] = [];
  for (const { range, first, last } of checkedRanges(transcript, merged, clip)) {
    // Only words inside the clip are measured.
    if (Math.min(clip.sourceOutSec, last.endSec) <= Math.max(clip.sourceInSec, first.startSec)) {
      continue;
    }
    cuts.push(
      await cutInPauses(transcript.words, range, clip, opts.levels, opts.warn ?? (() => {})),
    );
  }
  return wordCutOp(comp, clip, cuts, opts);
}

/** Each range with its first and last word; throws on one the transcript doesn't hold. */
function checkedRanges(
  transcript: Transcript,
  ranges: WordRange[],
  clip: MediaClip,
): { range: WordRange; first: TranscriptWord; last: TranscriptWord }[] {
  return ranges.map((range) => {
    const first = transcript.words[range.fromIndex];
    const last = transcript.words[range.toIndex];
    if (!first || !last || range.toIndex < range.fromIndex) {
      throw new TranscriptError(
        `Words ${range.fromIndex}..${range.toIndex} aren't in the transcript of clip "${clip.id}".`,
      );
    }
    return { range, first, last };
  });
}

/** The `silenceCut` op that removes source ranges from a clip (see `planWordCut`). */
function wordCutOp(
  comp: Composition,
  clip: MediaClip,
  sourceCuts: { start: number; end: number }[],
  opts: { media: Map<MediaId, MediaInfo>; mintId?: () => string },
): CompositionOp | null {
  const mintId = opts.mintId ?? makeClipId;
  const cuts = sourceCuts
    .map((c) => ({
      start: Math.max(clip.sourceInSec, c.start),
      end: Math.min(clip.sourceOutSec, c.end),
    }))
    .filter((c) => c.end > c.start)
    .sort((a, b) => a.start - b.start);
  if (cuts.length === 0) return null;

  const keepRegions: SourceRange[] = [];
  let cursor = clip.sourceInSec;
  for (const cut of cuts) {
    if (cut.start - cursor >= MIN_KEEP_SEC) {
      keepRegions.push({ sourceInSec: cursor, sourceOutSec: cut.start });
    }
    cursor = Math.max(cursor, cut.end);
  }
  if (clip.sourceOutSec - cursor >= MIN_KEEP_SEC) {
    keepRegions.push({ sourceInSec: cursor, sourceOutSec: clip.sourceOutSec });
  }
  if (keepRegions.length === 0) {
    throw new TranscriptError(
      `Cutting those words would remove all of clip "${clip.id}"; remove the clip instead.`,
    );
  }
  const op: CompositionOp = {
    op: 'silenceCut',
    clipId: clip.id,
    keepRegions,
    newClipIds: keepRegions.slice(1).map(() => mintId()),
  };
  // The dir only names unwritten paths.
  if (checkExportable(withoutTextOverlays(comp), opts.media, '.').exportable) {
    const after = checkExportable(withoutTextOverlays(applyOp(comp, op)), opts.media, '.');
    if (!after.exportable) {
      throw new TranscriptError(
        `Cutting those words would stop the timeline from exporting: ${after.blockers.join(' ')} ` +
          'Cut fewer words next to the transition, or shorten or remove it.',
      );
    }
  }
  return op;
}

/**
 * A word range's cut edges, each in the pause the audio shows at it. whisper.cpp
 * gives each pause to the word before it and starts a sentence's first word
 * late, so transcript edges cut into the next sentence's first syllable and
 * leave the cut sentence's. An edge goes just before the voice that follows it:
 * the cut start keeps the speaker's pause before the cut words, the cut end
 * keeps `PAUSE_KEEP_SEC` of room tone before the next words, and each kept side
 * holds at least the `CUT_EDGE_SEC` that `timeline check` listens to.
 *
 * Only edges at a sentence break or where the next words restart the cut ones
 * (a retake) move: inside a sentence, a stop consonant can pass for a pause,
 * and whisper times the words well there. An edge at the clip's own edge, or
 * with no clear pause (speech runs on, music under it, two pauses the
 * transcript can't tell apart), stays where the transcript puts it, with a
 * warning when it was meant to move.
 */
/** A pause, and whether the read heard voice again after it (not just its end). */
interface HeardPause extends Pause {
  hasVoiceAfter: boolean;
}

async function cutInPauses(
  words: TranscriptWord[],
  range: WordRange,
  clip: MediaClip,
  levels: SourceLevels,
  warn: (message: string) => void,
): Promise<{ start: number; end: number }> {
  const before = words[range.fromIndex - 1];
  const first = words[range.fromIndex] as TranscriptWord;
  const last = words[range.toIndex] as TranscriptWord;
  const after = words[range.toIndex + 1];
  const label = `Words ${range.fromIndex}..${range.toIndex}`;
  // A phrase said again right across an edge (two words or more, or the one
  // cut word): the speaker restarted there.
  const span = range.toIndex - range.fromIndex + 1;
  const shortest = Math.min(2, span);
  const repeats = (from: number, again: number, n: number): boolean => {
    for (let k = 0; k < n; k++) {
      const said = normalizeWord(words[from + k]?.text ?? '');
      if (said === '' || said !== normalizeWord(words[again + k]?.text ?? '')) return false;
    }
    return true;
  };
  /** Whether the words just before `edge` are said again from it. */
  const restartsAt = (edge: number): boolean => {
    for (let n = shortest; n <= MAX_RETAKE_WORDS; n++) {
      if (repeats(edge - n, edge, n)) return true;
    }
    return false;
  };
  const restartsAfter =
    repeats(range.fromIndex, range.toIndex + 1, shortest) || restartsAt(range.toIndex + 1);
  const restartsBefore = restartsAt(range.fromIndex);
  const read = async (atSec: number): Promise<SpeechLevels | null | 'unread'> => {
    try {
      return await levels(atSec);
    } catch {
      return 'unread'; // FFmpeg couldn't read the audio; the cut is still made
    }
  };
  const pauseIn = (
    measured: SpeechLevels | null | 'unread',
    atSec: number,
    wordBeforeStartSec: number,
  ): HeardPause | 'silent' | 'none' | 'unread' => {
    if (measured === 'unread') return 'unread';
    if (!measured) return 'silent';
    const pause = pauseAt(measured, atSec, wordBeforeStartSec);
    if (typeof pause !== 'object') return 'none';
    const readEndSec = measured.fromSec + measured.db.length * measured.frameSec;
    // Voice the clip doesn't play (past its out-point) doesn't count.
    const heardUntilSec = Math.min(readEndSec - measured.frameSec / 2, clip.sourceOutSec);
    return { ...pause, hasVoiceAfter: pause.endSec < heardUntilSec };
  };
  const pauseAfter = async (): Promise<HeardPause | 'silent' | 'none' | 'unread'> => {
    // Read at the next word's start, so a gap the transcript shows is measured
    // to the next voice, but only when that one read hears the whole gap as one
    // pause: audio it didn't hear, or sound in the gap, stays.
    const nextSec = after && after.startSec < clip.sourceOutSec ? after.startSec : last.endSec;
    if (nextSec > last.endSec) {
      const measured = await read(nextSec);
      const pause = pauseIn(measured, nextSec, last.startSec);
      if (typeof measured !== 'object' || measured === null) return pause;
      if (
        typeof pause === 'object' &&
        measured.fromSec <= last.endSec &&
        pause.startSec <= last.endSec
      ) {
        return pause;
      }
    }
    return pauseIn(await read(last.endSec), last.endSec, last.startSec);
  };

  const startPause =
    first.startSec > clip.sourceInSec && (!before || !midSentence(before, first) || restartsBefore)
      ? pauseIn(await read(first.startSec), first.startSec, before?.startSec ?? 0)
      : null;
  const endPause =
    last.endSec < clip.sourceOutSec && (!after || !midSentence(last, after) || restartsAfter)
      ? await pauseAfter()
      : null;
  const transcriptEdges = { start: first.startSec, end: last.endSec };
  if (startPause === 'silent' || endPause === 'silent') return transcriptEdges; // no sound
  const isPause = (p: typeof startPause): p is HeardPause => typeof p === 'object' && p !== null;
  const missing = (p: typeof startPause, where: string): string =>
    p === 'unread' ? "its audio couldn't be measured" : `no clear pause ${where}`;
  // The pause the cut would end in starts before the cut words' voice can (the
  // one before them, or one pause for both edges): it would cut only silence.
  const voiceFromSec = isPause(startPause) ? startPause.endSec : first.startSec;
  if (isPause(endPause) && endPause.startSec <= voiceFromSec) {
    warn(
      `${label}: the audio shows no speech under these words, so the cut follows the transcript. Check it (timeline check) or listen.`,
    );
    return transcriptEdges;
  }
  let { start, end } = transcriptEdges;
  if (isPause(startPause)) {
    // After the word before's start and not after the first cut word's, where
    // the pause allows: `clipWords` lists a word on the clip it starts in.
    const keepsBefore = before
      ? Math.ceil(before.startSec * 1000 + 1e-6) / 1000
      : Number.NEGATIVE_INFINITY;
    const lo = Math.max(
      startPause.startSec + CUT_EDGE_SEC,
      Math.min(keepsBefore, startPause.endSec),
    );
    const hi = Math.max(lo, Math.min(startPause.endSec, first.startSec));
    start = roundMs(Math.min(hi, Math.max(lo, startPause.endSec - PAUSE_KEEP_SEC)));
    if (start > first.startSec) {
      warn(
        `${label}: the cut starts in the pause before "${first.text}", but whisper times that word into the pause, so the transcript and captions of the clip before the cut may still show it.`,
      );
    } else if (before && start < keepsBefore) {
      warn(
        `${label}: the cut starts in the pause after "${before.text}", but whisper times that word into the pause, so the transcript and captions of the clip before the cut may not show it.`,
      );
    }
  } else if (startPause) {
    warn(
      `${label}: ${missing(startPause, `before "${first.text}"`)}, so the cut starts where the transcript says and may leave the start of "${first.text}"${before ? ` or clip the end of "${before.text}"` : ''}. Check it (timeline check) or listen.`,
    );
  }
  if (isPause(endPause)) {
    // Past the middle of the last cut word as whisper times it, and not past
    // the middle of the next word, where the pause allows: `clipWords` lists a
    // word on the clip that holds most of it.
    const pastWord = Math.ceil(((last.startSec + last.endSec) / 2) * 1000 + 1e-6) / 1000;
    const next = after && after.startSec < clip.sourceOutSec ? after : undefined;
    const keepsNext = next
      ? Math.floor(((next.startSec + Math.min(next.endSec, clip.sourceOutSec)) / 2) * 1000 - 1e-6) /
        1000
      : Number.POSITIVE_INFINITY;
    const hi = Math.min(endPause.endSec - CUT_EDGE_SEC, Math.max(endPause.startSec, keepsNext));
    // 0.1 s before the next voice; when the read ended before any voice came
    // back, just past the cut words' voice, so the rest of the pause stays.
    const target = endPause.hasVoiceAfter
      ? endPause.endSec - PAUSE_KEEP_SEC
      : endPause.startSec + CUT_EDGE_SEC;
    end = roundMs(Math.min(hi, Math.max(endPause.startSec, target, pastWord)));
    if (end < pastWord) {
      warn(
        `${label}: the cut ends in the pause after "${last.text}", but whisper times that word into the next words, so the transcript and captions of the clip after the cut may still show it.`,
      );
    } else if (next && end > keepsNext) {
      warn(
        `${label}: the cut ends in the pause before "${next.text}", but whisper times that word into the pause, so the transcript and captions of the clip after the cut may not show it.`,
      );
    }
  } else if (endPause) {
    warn(
      `${label}: ${missing(endPause, `after "${last.text}"`)}, so the cut ends where the transcript says and may leave the end of "${last.text}"${after ? ` or clip the start of "${after.text}"` : ''}. Check it (timeline check) or listen.`,
    );
  }
  return start < end ? { start, end } : transcriptEdges;
}
