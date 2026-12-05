import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fontFileFor, type GlyphWidths } from '../src/ffmpeg/font.js';
import {
  CaptionError,
  captionLook,
  captionWidthBudget,
  defaultCaptionStyle,
  fitCaptionStyle,
  glyphWidthsFor,
  groupCaptions,
  joinWords,
  planCaptions,
  safeArea,
  type TranscriptLookup,
  textWidthEm,
} from '../src/timeline/captions.js';
import { checkExportable } from '../src/timeline/compile.js';
import { type Composition, emptyComposition, findClip } from '../src/timeline/composition.js';
import {
  applyVerbs,
  readComposition,
  undoLastDocOp,
  writeComposition,
} from '../src/timeline/document-store.js';
import { applyOps, colorClip, mediaClip, videoTrack } from '../src/timeline/ops.js';
import { hardCuts } from '../src/timeline/review.js';
import type { MediaId } from '../src/timeline/schema.js';
import {
  type ClipWord,
  NoTranscriptError,
  planWordCut,
  type Transcript,
  TranscriptError,
} from '../src/timeline/transcript.js';
import { EditableVerbSchema, lowerVerb, type VerbContext } from '../src/timeline/verbs.js';
import { drawnWidths, metricFont } from './font-fixtures.js';

const M = 'm_aaaaaaaaaaaa' as MediaId;
const N = 'm_bbbbbbbbbbbb' as MediaId;

/** Words spoken back to back, 0.4 s each, from `startSec`. */
function spoken(text: string, startSec = 0): ClipWord[] {
  return text.split(' ').map((t, index) => ({
    index,
    text: t,
    startSec: Math.round((startSec + index * 0.4) * 1000) / 1000,
    endSec: Math.round((startSec + index * 0.4 + 0.35) * 1000) / 1000,
  }));
}

function transcriptOf(mediaId: MediaId, words: ClipWord[]): Transcript {
  return {
    version: 1,
    mediaId,
    language: 'en',
    source: 'whisper-cpp',
    model: 'ggml-tiny.en.bin',
    modelKey: '',
    requestedLanguage: 'auto',
    sourceSize: 0,
    sourceMtimeMs: 0,
    words: words.map(({ text, startSec, endSec }) => ({ text, startSec, endSec })),
  };
}

describe('groupCaptions', () => {
  it('breaks phrases at the word limit and after a sentence ends', () => {
    const words = spoken('a b c d e f g h. i j');
    const cues = groupCaptions(words, 10, 7);
    expect(cues.map((c) => c.text)).toEqual(['a b c d e f g', 'h.', 'i j']);
  });

  it('shows one word at a time with maxWords 1, holding each until the next', () => {
    const cues = groupCaptions(spoken('hello big world'), 10, 1);
    expect(cues).toEqual([
      { text: 'hello', startSec: 0, endSec: 0.4 },
      { text: 'big', startSec: 0.4, endSec: 0.8 },
      // The last holds 0.4 s past its word.
      { text: 'world', startSec: 0.8, endSec: 1.55 },
    ]);
  });

  it('starts a new caption after a pause and never runs past the clip end', () => {
    const words = [...spoken('before the pause'), ...spoken('after it', 3)];
    const cues = groupCaptions(words, 3.6, 7);
    expect(cues.map((c) => c.text)).toEqual(['before the pause', 'after it']);
    expect(cues[1]?.endSec).toBe(3.6);
  });

  it('keeps captions within the width limit, counting CJK characters as wide', () => {
    const long = spoken('internationalization considerations everywhere');
    expect(groupCaptions(long, 10, 7).map((c) => c.text)).toEqual([
      'internationalization',
      'considerations everywhere',
    ]);
    const han = '一 二 三 四 五 六 七 八 九 十 十 一 二 三 四 五 六 七'.split(' ');
    const cues = groupCaptions(spoken(han.join(' ')), 20, 12);
    expect(cues.every((c) => [...c.text].length <= 16)).toBe(true);
  });

  it('ends a caption on or before a clip end that falls between milliseconds', () => {
    const cues = groupCaptions(spoken('last word', 3.5), 4.066667, 7);
    expect(cues.at(-1)?.endSec).toBe(4.066);
  });

  it('measures the text as drawn, so capitals make shorter lines but keep the words as spoken', () => {
    const words = spoken('cab cab cab');
    const room = (textWidthEm('cab cab cab') + textWidthEm('CAB CAB CAB')) / 2;
    expect(textWidthEm('CAB CAB')).toBeLessThan(room);
    expect(groupCaptions(words, 10, 7, room).map((c) => c.text)).toEqual(['cab cab cab']);
    const upper = (text: string): string => text.toUpperCase();
    expect(groupCaptions(words, 10, 7, room, () => undefined, upper).map((c) => c.text)).toEqual([
      'cab cab',
      'cab',
    ]);
  });

  it('gives a zero-length word a short caption instead of dropping it', () => {
    const cues = groupCaptions([{ index: 0, text: 'hm', startSec: 1, endSec: 1 }], 5, 7);
    expect(cues).toEqual([{ text: 'hm', startSec: 1, endSec: 1.4 }]);
  });
});

describe('joinWords', () => {
  it('spaces Latin and Cyrillic words, glues Chinese and Japanese, and closes punctuation', () => {
    expect(joinWords(['Привет', 'мир'])).toBe('Привет мир');
    expect(joinWords(['你', '好', '世界', '。'])).toBe('你好世界。');
    expect(joinWords(['こんにちは', '世界'])).toBe('こんにちは世界');
    expect(joinWords(['コー', 'ヒー'])).toBe('コーヒー');
    expect(joinWords(['Hello', ',', 'world', '!'])).toBe('Hello, world!');
  });
});

/** v0 holds two clips cut from one recording (as silence removal leaves them). */
function cutRecording(): Composition {
  return applyOps(emptyComposition(), [
    { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
    {
      op: 'addClip',
      trackId: 'v0',
      clip: mediaClip({ id: 'a', mediaId: M, sourceInSec: 0, sourceOutSec: 2, startSec: 0 }),
    },
    {
      op: 'addClip',
      trackId: 'v0',
      clip: mediaClip({ id: 'b', mediaId: M, sourceInSec: 4, sourceOutSec: 6, startSec: 2 }),
    },
  ]);
}

const RECORDING = transcriptOf(M, [
  ...spoken('first part of it'),
  ...spoken('second part here', 4.2),
]);

function lookup(transcripts: Map<MediaId, Transcript>, calls: string[] = []): TranscriptLookup {
  return async (clipId) => {
    calls.push(clipId);
    const found = findClip(currentDoc, clipId);
    if (found?.clip.kind !== 'media') throw new TranscriptError(`No clip "${clipId}"`);
    const transcript = transcripts.get(found.clip.mediaId);
    if (!transcript) throw new NoTranscriptError(`Clip "${clipId}" has no transcript yet.`);
    return { clip: found.clip, transcript };
  };
}
let currentDoc: Composition = emptyComposition();

function counter(prefix = 'cap'): () => string {
  let n = 0;
  return () => `${prefix}${++n}`;
}

describe('planCaptions', () => {
  it('draws captions in the family asked for, and warns when it is not installed', async () => {
    currentDoc = cutRecording();
    const family = 'Not An Installed Family';
    const transcripts = new Map([[M, RECORDING]]);
    const plan = await planCaptions(
      currentDoc,
      { style: { fontFamily: family, fontWeight: 900 } },
      lookup(transcripts),
      counter(),
    );
    expect(plan.warnings).toEqual([
      expect.stringMatching(/^Not An Installed Family isn't installed/),
    ]);
    expect(applyOps(currentDoc, plan.ops).tracks[1]?.clips[0]).toMatchObject({
      style: { fontFamily: family, fontWeight: 900 },
    });
    expect((await planCaptions(currentDoc, {}, lookup(transcripts), counter())).warnings).toEqual(
      [],
    );
  });

  it('captions every clip of a recording on a new track above it, read once per source', async () => {
    currentDoc = cutRecording();
    const calls: string[] = [];
    const plan = await planCaptions(
      currentDoc,
      {},
      lookup(new Map([[M, RECORDING]]), calls),
      counter(),
    );
    expect(calls).toEqual(['a']);
    expect(plan).toMatchObject({ captions: 2, clipIds: ['a', 'b'], track: 'captions' });
    const doc = applyOps(currentDoc, plan.ops);
    expect(doc.tracks.map((t) => t.id)).toEqual(['v0', 'captions']);
    const captions = doc.tracks[1]?.clips ?? [];
    expect(captions.map((c) => (c.kind === 'text' ? c.text : ''))).toEqual([
      'first part of it',
      'second part here',
    ]);
    // Clip b plays source 4–6 from timeline 2, so its words land at 2.2+.
    expect(captions[1]?.startSec).toBe(2.2);
    expect(captions[0]).toMatchObject({
      style: { anchor: 'bottom-center', fontSize: 54, color: 'white', background: 'black@0.6' },
    });
    expect(checkExportable(doc, new Map([[M, { path: '/a.mp4', hasAudio: true }]]), '.')).toEqual({
      exportable: true,
      blockers: [],
    });
    // Caption joins aren't cuts.
    expect(hardCuts(doc).map((c) => c.trackId)).toEqual(['v0']);
  });

  it('replaces the whole caption track, or only the captions over one clip', async () => {
    currentDoc = cutRecording();
    const transcripts = new Map([[M, RECORDING]]);
    currentDoc = applyOps(
      currentDoc,
      (await planCaptions(currentDoc, {}, lookup(transcripts), counter())).ops,
    );

    const again = await planCaptions(
      currentDoc,
      { maxWords: 1 },
      lookup(transcripts),
      counter('again'),
    );
    expect(again.ops.filter((o) => o.op === 'removeClip')).toHaveLength(2);
    expect(again.captions).toBe(7);

    const one = await planCaptions(
      currentDoc,
      { clipId: 'b', maxWords: 1, style: { anchor: 'top-center' } },
      lookup(transcripts),
      counter('one'),
    );
    const doc = applyOps(currentDoc, one.ops);
    const texts = (doc.tracks[1]?.clips ?? []).map((c) => (c.kind === 'text' ? c.text : ''));
    expect(texts).toEqual(['first part of it', 'second', 'part', 'here']);
  });

  it('skips sources with no transcript, and says so when none has one', async () => {
    currentDoc = applyOps(cutRecording(), [
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'c', mediaId: N, sourceOutSec: 1, startSec: 4 }),
      },
    ]);
    const plan = await planCaptions(currentDoc, {}, lookup(new Map([[M, RECORDING]])), counter());
    expect(plan.clipIds).toEqual(['a', 'b']);
    await expect(planCaptions(currentDoc, {}, lookup(new Map()), counter())).rejects.toThrow(
      CaptionError,
    );
    await expect(
      planCaptions(currentDoc, { clipId: 'c' }, lookup(new Map()), counter()),
    ).rejects.toThrow(/no transcript yet/);
  });

  it('leaves a later word cut free to run before the captions are made again', async () => {
    currentDoc = cutRecording();
    const transcripts = new Map([[M, RECORDING]]);
    currentDoc = applyOps(
      currentDoc,
      (await planCaptions(currentDoc, {}, lookup(transcripts), counter())).ops,
    );
    const b = findClip(currentDoc, 'b')?.clip;
    if (b?.kind !== 'media') throw new Error('expected clip b');
    const media = new Map([[M, { path: '/a.mp4', hasAudio: true }]]);
    // "here" ends clip b's speech; cutting it pulls the picture's end in under
    // the caption that held it.
    const op = planWordCut(currentDoc, b, RECORDING, [{ fromIndex: 6, toIndex: 6 }], { media });
    const after = applyOps(currentDoc, op ? [op] : []);
    expect(checkExportable(after, media, '.').blockers.join(' ')).toMatch(
      /make the captions again/,
    );
  });

  it('replaces the captions a trim left past the clip when captioning it again', async () => {
    currentDoc = applyOps(cutRecording(), [{ op: 'removeClip', clipId: 'b' }]);
    const long = transcriptOf(M, spoken('one two three four five six seven eight nine ten'));
    const transcripts = new Map([[M, long]]);
    currentDoc = applyOps(
      currentDoc,
      (await planCaptions(currentDoc, { maxWords: 2 }, lookup(transcripts), counter())).ops,
    );
    currentDoc = applyOps(currentDoc, [{ op: 'setTrim', clipId: 'a', sourceOutSec: 1 }]);
    const again = await planCaptions(
      currentDoc,
      { clipId: 'a', maxWords: 2 },
      lookup(transcripts),
      counter('again'),
    );
    const doc = applyOps(currentDoc, again.ops);
    const captions = doc.tracks.find((t) => t.id === 'captions')?.clips ?? [];
    expect(captions.every((c) => c.id.startsWith('again'))).toBe(true);
    expect(checkExportable(doc, new Map([[M, { path: '/a.mp4', hasAudio: true }]]), '.')).toEqual({
      exportable: true,
      blockers: [],
    });
  });

  it('captions a word a plain split runs through on both clips, so it stays up', async () => {
    // "of" (0.8–1.15) runs across a split at 1 s that removes nothing.
    currentDoc = applyOps(emptyComposition(), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M, sourceInSec: 0, sourceOutSec: 1, startSec: 0 }),
      },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'b', mediaId: M, sourceInSec: 1, sourceOutSec: 2, startSec: 1 }),
      },
    ]);
    const plan = await planCaptions(
      currentDoc,
      { maxWords: 1 },
      lookup(new Map([[M, RECORDING]])),
      counter(),
    );
    const captions = applyOps(currentDoc, plan.ops).tracks[1]?.clips ?? [];
    expect(captions.map((c) => [c.kind === 'text' ? c.text : '', c.startSec])).toEqual([
      ['first', 0],
      ['part', 0.4],
      ['of', 0.8],
      ['of', 1],
      ['it', 1.2],
    ]);
  });

  it('adds no word to a plain split that the clip before it left out', async () => {
    // A cut left only the end of "part" (0.4–0.75) on x, which then split at 0.7.
    currentDoc = applyOps(emptyComposition(), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'x', mediaId: M, sourceInSec: 0.6, sourceOutSec: 0.7, startSec: 0 }),
      },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'y', mediaId: M, sourceInSec: 0.7, sourceOutSec: 2, startSec: 0.1 }),
      },
    ]);
    const plan = await planCaptions(
      currentDoc,
      { maxWords: 1 },
      lookup(new Map([[M, RECORDING]])),
      counter(),
    );
    const captions = applyOps(currentDoc, plan.ops).tracks[1]?.clips ?? [];
    expect(captions.map((c) => [c.kind === 'text' ? c.text : '', c.startSec])).toEqual([
      ['of', 0.2],
      ['it', 0.6],
    ]);
  });

  it('lifts a caption track left under the picture back on top', async () => {
    currentDoc = applyOps(cutRecording(), [
      { op: 'addTrack', track: videoTrack({ id: 'captions' }), index: 0 },
    ]);
    const plan = await planCaptions(currentDoc, {}, lookup(new Map([[M, RECORDING]])), counter());
    const doc = applyOps(currentDoc, plan.ops);
    expect(doc.tracks.map((t) => t.id)).toEqual(['v0', 'captions']);
    expect(doc.tracks[1]?.clips).toHaveLength(2);
    expect(
      checkExportable(doc, new Map([[M, { path: '/a.mp4', hasAudio: true }]]), '.').exportable,
    ).toBe(true);
  });

  it('refuses a caption track that holds video', async () => {
    currentDoc = applyOps(cutRecording(), [
      { op: 'addTrack', track: videoTrack({ id: 'captions' }) },
      {
        op: 'addClip',
        trackId: 'captions',
        clip: colorClip({ id: 'k', durationSec: 1, startSec: 0 }),
      },
    ]);
    await expect(
      planCaptions(currentDoc, {}, lookup(new Map([[M, RECORDING]])), counter()),
    ).rejects.toThrow(/captions need a track of their own/);
  });

  it('plans nothing when there is nothing to say and nothing to replace', async () => {
    currentDoc = cutRecording();
    const silent = transcriptOf(M, []);
    const plan = await planCaptions(currentDoc, {}, lookup(new Map([[M, silent]])), counter());
    expect(plan.ops).toEqual([]);
  });
});

describe('caption_speech verb', () => {
  const verbCtx = (): VerbContext => ({
    ingest: async () => {
      throw new Error('not used');
    },
    analyzeSilence: async () => {
      throw new Error('not used');
    },
    transcript: async (comp, clipId, transcriptId) => {
      currentDoc = comp;
      if (transcriptId === 'stale') throw new TranscriptError('transcribed again');
      const { clip, transcript } = await lookup(new Map([[M, RECORDING]]))(clipId);
      return { clip, transcript, media: new Map() };
    },
    speechLevels: async () => null,
    readTimeline: async () => {
      throw new Error('not used');
    },
    defaultTrack: 'v0',
  });

  it('takes a margin from the edge, keeping the safe sides', async () => {
    const vertical = applyOps(cutRecording(), [{ op: 'setCanvas', width: 1080, height: 1920 }]);
    const ops = await lowerVerb(
      vertical,
      { verb: 'caption_speech', clipId: 'a', margin: 300 },
      verbCtx(),
    );
    expect(ops[1]).toMatchObject({ clip: { style: { margin: { x: 163, y: 300 } } } });
    expect(() => EditableVerbSchema.parse({ verb: 'caption_speech', margin: -1 })).toThrow();
  });

  it('starts from a caption look, which the other options and maxWords override', async () => {
    const vertical = applyOps(cutRecording(), [{ op: 'setCanvas', width: 1080, height: 1920 }]);
    const captionsOf = async (verb: Record<string, unknown>) =>
      (
        await lowerVerb(vertical, { verb: 'caption_speech', clipId: 'a', ...verb }, verbCtx())
      ).flatMap((op) => (op.op === 'addClip' && op.clip.kind === 'text' ? [op.clip] : []));
    const bold = await captionsOf({ style: 'bold-yellow', color: 'white', uppercase: true });
    expect(bold.map((c) => c.text)).toEqual(['first part of', 'it']);
    expect(bold[0]?.style).toMatchObject({
      fontFamily: 'Montserrat',
      fontWeight: 700,
      color: 'white',
      background: null,
      outline: { width: 6, color: 'black' },
      shadow: { x: 6, y: 6, color: 'black' },
      uppercase: true,
      margin: { x: 163, y: 492 },
    });
    expect((await captionsOf({ style: 'bold-yellow', maxWords: 7 })).map((c) => c.text)).toEqual([
      'first part of it',
    ]);
    expect((await captionsOf({ style: 'clean-box' }))[0]?.style).toMatchObject({
      color: 'white',
      background: 'black@0.6',
      padding: 18,
      margin: { x: 169, y: 498 },
    });
    expect(() => EditableVerbSchema.parse({ verb: 'caption_speech', style: 'neon' })).toThrow();
  });

  it('lowers style options onto the caption clips', async () => {
    const ops = await lowerVerb(
      cutRecording(),
      { verb: 'caption_speech', clipId: 'a', color: 'yellow', background: null, fontSize: 40 },
      verbCtx(),
    );
    expect(ops[0]).toMatchObject({ op: 'addTrack', track: { id: 'captions' } });
    expect(ops[1]).toMatchObject({
      op: 'addClip',
      trackId: 'captions',
      clip: { kind: 'text', style: { color: 'yellow', background: null, fontSize: 40 } },
    });
  });

  it('passes the transcriptId through so a changed transcript is refused', async () => {
    await expect(
      lowerVerb(
        cutRecording(),
        { verb: 'caption_speech', clipId: 'a', transcriptId: 'stale' },
        verbCtx(),
      ),
    ).rejects.toThrow(/transcribed again/);
  });

  describe('as one undoable edit', () => {
    let workspace: string;
    let saved: string | undefined;
    beforeEach(async () => {
      workspace = await mkdtemp(join(tmpdir(), 'mmc-captions-'));
      saved = process.env.MAKEMYCLIP_WORKSPACE;
      process.env.MAKEMYCLIP_WORKSPACE = workspace;
    });
    afterEach(async () => {
      if (saved === undefined) delete process.env.MAKEMYCLIP_WORKSPACE;
      else process.env.MAKEMYCLIP_WORKSPACE = saved;
      await rm(workspace, { recursive: true, force: true });
    });

    it('adds the track and captions in one step that one undo takes back', async () => {
      await writeComposition(cutRecording());
      const { doc } = await applyVerbs([{ verb: 'caption_speech' }], verbCtx());
      expect(doc.tracks.find((t) => t.id === 'captions')?.clips).toHaveLength(2);
      await undoLastDocOp();
      expect((await readComposition()).tracks.map((t) => t.id)).toEqual(['v0']);
    });
  });
});

describe('captions on a vertical canvas', () => {
  const vertical = emptyComposition({ width: 1080, height: 1920 });
  const landscape = emptyComposition({ width: 1920, height: 1080 });

  it('keep clear of the bottom quarter and 14% at each side on a portrait canvas', () => {
    expect(safeArea(vertical)).toEqual({ side: 151, bottom: 480 });
    expect(safeArea(emptyComposition({ width: 720, height: 1280 }))).toEqual({
      side: 101,
      bottom: 320,
    });
    expect(safeArea(landscape)).toEqual({ side: 40, bottom: 40 });
    expect(safeArea(emptyComposition({ width: 1080, height: 1080 }))).toEqual({
      side: 40,
      bottom: 40,
    });
  });

  it('get that margin by default there, box included, and none on landscape (unchanged documents)', () => {
    expect(defaultCaptionStyle(vertical)).toEqual({
      fontSize: 54,
      color: 'white',
      background: 'black@0.6',
      anchor: 'bottom-center',
      margin: { x: 163, y: 492 },
    });
    expect('margin' in defaultCaptionStyle(landscape)).toBe(false);
  });

  it('size each look to the canvas and keep its outline, shadow or box inside the safe area', () => {
    expect(captionLook('bold-yellow', vertical)).toEqual({
      maxWords: 3,
      style: {
        fontFamily: 'Montserrat',
        fontWeight: 700,
        fontSize: 74,
        color: '#FFE600',
        background: null,
        outline: { width: 6, color: 'black' },
        shadow: { x: 6, y: 6, color: 'black' },
      },
    });
    // 6 px of outline and 6 of shadow reach as far as the default's 12 px box.
    expect(
      defaultCaptionStyle(vertical, captionLook('bold-yellow', vertical).style).margin,
    ).toEqual({ x: 163, y: 492 });
    // clean-box's 18 px box keeps its text 6 px further in.
    expect(defaultCaptionStyle(vertical, captionLook('clean-box', vertical).style)).toMatchObject({
      fontSize: 54,
      padding: 18,
      margin: { x: 169, y: 498 },
    });
    const small = emptyComposition({ width: 720, height: 1280 });
    expect(captionLook('bold-yellow', small).style).toMatchObject({
      fontSize: 49,
      outline: { width: 4 },
      shadow: { x: 4, y: 4 },
    });
    expect(captionLook('clean-box', landscape).style.fontSize).toBe(54);
  });

  it('fit their width to the room between the side margins, at the font size', () => {
    // Text keeps 163 px from each side (151 + the 12 px box): (1080 − 326) / 54 px
    // = 13.96 em; landscape keeps 40 px: (1920 − 80) / 54 = 34.1 em.
    expect(captionWidthBudget(vertical, defaultCaptionStyle(vertical))).toBeCloseTo(13.963, 3);
    expect(captionWidthBudget(landscape, defaultCaptionStyle(landscape))).toBeCloseTo(34.07, 2);
    // A larger font leaves room for less, on any canvas.
    expect(
      captionWidthBudget(vertical, { ...defaultCaptionStyle(vertical), fontSize: 96 }),
    ).toBeCloseTo(7.854, 3);
  });

  it('estimate a line wide, so capitals and W or M take more room than lowercase', () => {
    expect(textWidthEm('WOW WOW WOW')).toBeGreaterThan(textWidthEm('wow wow wow'));
    // Arial draws W at 0.94 em and DejaVu Sans at 1.0: the estimate takes 1.
    expect(textWidthEm('W')).toBe(1);
    expect(textWidthEm('MOM')).toBeCloseTo(2.8, 6);
    // DejaVu Sans draws m at 0.97 em, Щ and Ю at about 1.1, ж and ш under 0.95.
    expect(textWidthEm('mm')).toBe(2);
    expect(textWidthEm('ЩЮ')).toBeCloseTo(2.2, 6);
    expect(textWidthEm('жш')).toBeCloseTo(1.9, 6);
    // Math signs are about 0.84 em in DejaVu: 2+2=4 is 3 digits and 2 signs.
    expect(textWidthEm('2+2=4')).toBeCloseTo(3 * 0.64 + 2 * 0.85, 6);
    // Accented Latin counts as its base letter.
    expect(textWidthEm('é')).toBe(textWidthEm('e'));
  });

  it('break a line before it passes the width budget, even all in capitals', () => {
    const budget = captionWidthBudget(vertical, { ...defaultCaptionStyle(vertical), fontSize: 96 });
    // 11 characters, within a count of 12, but about 9.6 em of W and O at 96 px: too wide.
    const wow = groupCaptions(spoken('WOW WOW WOW'), 30, 12, budget);
    expect(wow.map((c) => c.text)).toEqual(['WOW WOW', 'WOW']);
    const words = spoken('these words make a caption longer than twenty two');
    const narrow = groupCaptions(
      words,
      30,
      12,
      captionWidthBudget(vertical, defaultCaptionStyle(vertical)),
    );
    expect(narrow.length).toBeGreaterThan(groupCaptions(words, 30, 12).length);
    for (const cue of narrow) expect(textWidthEm(cue.text)).toBeLessThanOrEqual(13.97);
  });

  it('shrink the font of a single word too wide for the room', () => {
    const big = { ...defaultCaptionStyle(vertical), fontSize: 96 };
    // 754 px of room; "UNBELIEVABLE" is about 9.4 em, 900 px at 96 px.
    const fitted = fitCaptionStyle('UNBELIEVABLE', big, vertical);
    expect(fitted.fontSize).toBeLessThan(96);
    expect(textWidthEm('UNBELIEVABLE') * fitted.fontSize).toBeLessThanOrEqual(754);
    // 13 of Cyrillic's widest capital (about 1.1 em each in DejaVu) are fitted too.
    const shch = fitCaptionStyle('ЩЩЩЩЩЩЩЩЩЩЩЩЩ', defaultCaptionStyle(vertical), vertical);
    expect(13 * 1.095 * shch.fontSize).toBeLessThanOrEqual(754);
    // A word that fits keeps the style as it is.
    expect(fitCaptionStyle('YES', big, vertical)).toBe(big);
  });

  it('use the font widths where they are wider than the estimate, and keep the estimate where they are narrower', () => {
    // A font that draws W at 1.5 em and everything else narrow.
    const wide: GlyphWidths = (cp) => (cp === 0x57 ? 1.5 : 0.1);
    expect(textWidthEm('W', wide)).toBe(1.5);
    expect(textWidthEm('WOW', wide)).toBeCloseTo(1.5 + 0.8 + 1.5, 6);
    expect(textWidthEm('i', wide)).toBe(0.4);
    expect(textWidthEm('W', () => undefined)).toBe(1);
  });

  it('break a line before it passes the width budget in the font widths', () => {
    const budget = captionWidthBudget(vertical, defaultCaptionStyle(vertical));
    // 10 Ws fit the estimate (10 em + 9 spaces at 0.32 = 12.88 em); 11 do not.
    const words = spoken('W '.repeat(20).trim());
    expect(groupCaptions(words, 30, 20, budget).map((c) => c.text)).toEqual([
      'W W W W W W W W W W',
      'W W W W W W W W W W',
    ]);
    // At 1.5 em per W, 7 fit (12.42 em) and the 8th would pass the budget.
    const wide: GlyphWidths = (cp) => (cp === 0x57 ? 1.5 : undefined);
    expect(groupCaptions(words, 30, 20, budget, () => wide).map((c) => c.text)).toEqual([
      'W W W W W W W',
      'W W W W W W W',
      'W W W W W W',
    ]);
  });

  it('shrink the font of a single word the font draws wider than the estimate', () => {
    const big = { ...defaultCaptionStyle(vertical), fontSize: 96 };
    // Room is 754 px; at 1.5 em per W, 'WWWWWW' is 9 em — 864 px at 96 px, so it shrinks.
    const wide: GlyphWidths = (cp) => (cp === 0x57 ? 1.5 : undefined);
    const fitted = fitCaptionStyle('WWWWWW', big, vertical, wide);
    expect(fitted.fontSize).toBeLessThan(96);
    expect(textWidthEm('WWWWWW', wide) * fitted.fontSize).toBeLessThanOrEqual(754);
    // Without the widths the same word fits at 96 px (6 em = 576 px).
    expect(fitCaptionStyle('WWWWWW', big, vertical)).toBe(big);
  });

  it('are planned with the safe margin and the narrow budget on a portrait timeline', async () => {
    currentDoc = applyOps(cutRecording(), [{ op: 'setCanvas', width: 1080, height: 1920 }]);
    const plan = await planCaptions(currentDoc, {}, lookup(new Map([[M, RECORDING]])), counter());
    const doc = applyOps(currentDoc, plan.ops);
    for (const clip of doc.tracks[1]?.clips ?? []) {
      expect(clip.kind === 'text' && clip.style.margin).toEqual({ x: 163, y: 492 });
    }
  });
});

/** A minimal font: A–Z map to glyphs 1–26, W advances 1.5 em at 1000 units per em. */
function wideFont(): Buffer {
  const sub = Buffer.alloc(16 + 12);
  sub.writeUInt16BE(12, 0);
  sub.writeUInt32BE(sub.length, 4);
  sub.writeUInt32BE(1, 12);
  sub.writeUInt32BE(0x41, 16);
  sub.writeUInt32BE(0x5a, 20);
  sub.writeUInt32BE(1, 24);
  const cmap = Buffer.concat([Buffer.alloc(12), sub]);
  cmap.writeUInt16BE(1, 2);
  cmap.writeUInt16BE(3, 4);
  cmap.writeUInt16BE(10, 6);
  cmap.writeUInt32BE(12, 8);
  const head = Buffer.alloc(54);
  head.writeUInt16BE(1000, 18);
  const hhea = Buffer.alloc(36);
  hhea.writeUInt16BE(26, 34);
  const hmtx = Buffer.alloc(26 * 4);
  for (let g = 0; g < 26; g++) hmtx.writeUInt16BE(g === 23 ? 1500 : 640, g * 4);
  const tables: [string, Buffer][] = [
    ['cmap', cmap],
    ['head', head],
    ['hhea', hhea],
    ['hmtx', hmtx],
  ];
  const header = Buffer.alloc(12 + tables.length * 16);
  header.writeUInt32BE(0x00010000, 0);
  header.writeUInt16BE(tables.length, 4);
  let offset = header.length;
  const parts: Buffer[] = [header];
  tables.forEach(([tag, table], i) => {
    header.write(tag, 12 + i * 16, 'latin1');
    header.writeUInt32BE(offset, 12 + i * 16 + 8);
    header.writeUInt32BE(table.length, 12 + i * 16 + 12);
    parts.push(table);
    offset += table.length;
  });
  return Buffer.concat(parts);
}

describe('glyphWidthsFor', () => {
  let dir: string;
  let saved: string | undefined;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mmc-caption-widths-'));
    saved = process.env.MAKEMYCLIP_FALLBACK_FONT;
    process.env.MAKEMYCLIP_FALLBACK_FONT = join(dir, 'wide.ttf');
    await writeFile(process.env.MAKEMYCLIP_FALLBACK_FONT, wideFont());
  });

  afterEach(async () => {
    if (saved === undefined) delete process.env.MAKEMYCLIP_FALLBACK_FONT;
    else process.env.MAKEMYCLIP_FALLBACK_FONT = saved;
    await rm(dir, { recursive: true, force: true });
  });

  it('reads the widths of the font the captions are drawn with', () => {
    const widths = glyphWidthsFor('WOW');
    expect(widths?.(0x57)).toBeCloseTo(1.5, 6);
    expect(widths?.(0x4f)).toBeCloseTo(0.64, 6);
  });

  it('falls back to the estimate when no font has the glyphs', () => {
    // U+10FFFE is unassigned: no font on any system has a glyph for it.
    expect(glyphWidthsFor('\u{10FFFE}')).toBeUndefined();
  });
});

describe('captions in a transcript that mixes scripts', () => {
  let dir: string;
  let saved: string | undefined;
  let wideLatin: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mmc-caption-mixed-'));
    saved = process.env.MAKEMYCLIP_FALLBACK_FONT;
    // Latin only, and wider than the estimate for every character: a line the
    // estimate (or a CJK font's narrower Latin) lets through overflows in it.
    wideLatin = join(dir, 'wide-latin.ttf');
    await writeFile(wideLatin, metricFont([[0x20, 0x7e, 0.9]]));
    process.env.MAKEMYCLIP_FALLBACK_FONT = wideLatin;
  });

  afterEach(async () => {
    if (saved === undefined) delete process.env.MAKEMYCLIP_FALLBACK_FONT;
    else process.env.MAKEMYCLIP_FALLBACK_FONT = saved;
    await rm(dir, { recursive: true, force: true });
  });

  it('fit each line by the font export draws it with, so none leaves the safe area', async () => {
    currentDoc = applyOps(emptyComposition({ width: 1080, height: 1920 }), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M, sourceInSec: 0, sourceOutSec: 30, startSec: 0 }),
      },
    ]);
    const mixed = transcriptOf(M, [
      ...spoken('these words make a caption that runs much longer than it should.'),
      ...spoken('今日は 晴れ です。', 6),
      ...spoken('and then more words follow after the japanese line here', 8),
    ]);
    const plan = await planCaptions(currentDoc, {}, lookup(new Map([[M, mixed]])), counter());
    const captions = (applyOps(currentDoc, plan.ops).tracks[1]?.clips ?? []).flatMap((c) =>
      c.kind === 'text' ? [c] : [],
    );
    expect(captions.filter((c) => c.text.includes('晴れ')).map((c) => c.text)).toEqual([
      '今日は晴れです。',
    ]);
    for (const { text, style } of captions) {
      // The Latin lines are drawn in the wide font; the Japanese one in
      // whatever font has its glyphs on this system.
      if (/^[\x20-\x7e]+$/.test(text)) expect(fontFileFor(text, { always: true })).toBe(wideLatin);
      const room = 1080 - 2 * (style.margin?.x ?? 0);
      expect(textWidthEm(text, drawnWidths(text)) * style.fontSize).toBeLessThanOrEqual(room);
    }
  });
});
