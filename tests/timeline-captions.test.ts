import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runTimeline } from '../src/cli-timeline.js';
import { fontFileFor, type GlyphWidths } from '../src/ffmpeg/font.js';
import {
  CaptionError,
  type CaptionStyleName,
  captionFonts,
  captionFrameMs,
  captionLook,
  captionWidthBudget,
  defaultCaptionStyle,
  endsSentence,
  fitCaptionStyle,
  groupCaptions,
  joinWords,
  PAUSE_SEC,
  planCaptions,
  safeArea,
  type TranscriptLookup,
  textWidthEm,
} from '../src/timeline/captions.js';
import { checkExportable, MAX_HIGHLIGHTED_WORDS } from '../src/timeline/compile.js';
import {
  type Composition,
  drawnText,
  type Effect,
  emptyComposition,
  findClip,
  TextStyleSchema,
} from '../src/timeline/composition.js';
import {
  applyVerbs,
  readComposition,
  undoLastDocOp,
  writeComposition,
} from '../src/timeline/document-store.js';
import { buildLayout } from '../src/timeline/interchange-layout.js';
import { applyOps, colorClip, mediaClip, textClip, videoTrack } from '../src/timeline/ops.js';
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
    // Eight words take two captions of up to seven, evened out to four each.
    expect(cues.map((c) => c.text)).toEqual(['a b c d', 'e f g h.', 'i j']);
  });

  it('evens out the lines between the breaks it must make, leaving no word alone', () => {
    const texts = (text: string, maxWords: number): string[] =>
      groupCaptions(spoken(text), 10, maxWords).map((c) => c.text);
    expect(texts('one two three four', 3)).toEqual(['one two', 'three four']);
    // Where lines come out as even either way, the earlier ones stay full.
    expect(texts('aa bb cc dd ee hh kk', 3)).toEqual(['aa bb cc', 'dd ee', 'hh kk']);
  });

  it('breaks where the speech pauses or a clause ends', () => {
    // A breath after "bb", shorter than a pause that starts a caption.
    const breath = [...spoken('aa bb'), ...spoken('cc dd ee', 1.1)];
    expect(groupCaptions(breath, 10, 3).map((c) => c.text)).toEqual(['aa bb', 'cc dd ee']);
    expect(groupCaptions(spoken('aa bb, cc dd ee'), 10, 3).map((c) => c.text)).toEqual([
      'aa bb,',
      'cc dd ee',
    ]);
  });

  it('recognizes a clause ending before nested closing punctuation', () => {
    expect(groupCaptions(spoken('aa bb,”) cc the ee'), 10, 3).map((c) => c.text)).toEqual([
      'aa bb,”)',
      'cc the ee',
    ]);
  });

  it('keeps a closing quote with the words before it', () => {
    expect(groupCaptions(spoken('aa bb, ” cc dd'), 10, 3).map((c) => c.text)).toEqual([
      'aa bb, ”',
      'cc dd',
    ]);
  });

  it.each(['“', '‘', '(', '¿', '¡', '“['])(
    'keeps the opening marks %s with the following word',
    (mark) => {
      const cues = groupCaptions(spoken(`he ${mark} said hello`), 10, 3);
      expect(cues).toHaveLength(2);
      expect(cues.some((cue) => cue.text.includes(`${mark} said`))).toBe(true);
    },
  );

  it('keeps combining accents when checking for English leading words', () => {
    const words = [...spoken('bb a\u0308'), ...spoken('cc dd ee', 1.08)];
    expect(groupCaptions(words, 10, 3).map((c) => c.text)).toEqual(['bb a\u0308', 'cc dd ee']);
  });

  it('balances at the greedy line count even when a fallback font could fit fewer lines', () => {
    // Adding Ω chooses a font in which even "one two Ω," fits on one line.
    const fontFor = (text: string): GlyphWidths | undefined =>
      text.includes('Ω') ? undefined : (cp) => (cp === 32 ? undefined : 1.1);
    const cues = groupCaptions(spoken('one two Ω, go now'), 10, 3, 6.5, fontFor);
    expect(cues.map((c) => c.text)).toEqual(['one', 'two Ω,', 'go now']);
  });

  it('does not isolate a word that only fits in the font of a longer line', () => {
    const fontFor = (text: string): GlyphWidths | undefined =>
      text.includes('Ω') ? undefined : (cp) => (cp === 114 ? 1.05 : undefined);
    const cues = groupCaptions(spoken('rrrr, Ω hey'), 10, 2, 4.5, fontFor);
    expect(cues.map((c) => c.text)).toEqual(['rrrr, Ω', 'hey']);
  });

  it('keeps a word in the cue that is on screen when it starts in the last frame', () => {
    const fontFor = (text: string): GlyphWidths | undefined =>
      text.includes('Ω') ? undefined : (cp) => (cp === 32 ? undefined : 1.1);
    const words = [
      word(0, 'one', 0, 0.35),
      word(1, 'two', 0.4, 0.8),
      word(2, 'Ω,', 0.98, 0.985),
      word(3, 'go', 0.99, 1),
    ];
    // Putting "go" on its own would start it at 0.966, before "Ω," is spoken.
    const cues = groupCaptions(words, 1, 3, 6.5, fontFor, captionFrameMs(30));
    expect(cues).toMatchObject([
      { text: 'one', startSec: 0, endSec: 0.4 },
      { text: 'two Ω, go', startSec: 0.4, endSec: 1 },
    ]);
  });

  it('moves a break only when the preceding word gets a full frame', () => {
    const frameMs = captionFrameMs(30);
    const oneFrameLater = (400 + frameMs) / 1000;
    const cuesAt = (startSec: number): ReturnType<typeof groupCaptions> =>
      groupCaptions(
        [
          word(0, 'aa', 0, 0.35),
          word(1, 'bb,', 0.4, 0.65),
          word(2, 'cc', startSec, 0.75),
          word(3, 'dd', 0.8, 1.15),
        ],
        2,
        3,
        Number.POSITIVE_INFINITY,
        undefined,
        frameMs,
      );
    for (const startSec of [0.4, oneFrameLater - 0.0001]) {
      expect(cuesAt(startSec)).toMatchObject([
        { text: 'aa bb, cc', endSec: 0.8 },
        { text: 'dd', startSec: 0.8 },
      ]);
    }
    expect(cuesAt(oneFrameLater)).toMatchObject([
      { text: 'aa bb,', endSec: oneFrameLater },
      { text: 'cc dd', startSec: oneFrameLater },
    ]);
  });

  it('keeps a clause break from turning a readable caption into a flash', () => {
    const words = [
      word(0, 'No,', 0, 0.02),
      word(1, 'no,', 0.02, 0.05),
      word(2, 'look', 0.054, 0.4),
      word(3, 'here.', 0.8, 1.1),
    ];
    const cues = groupCaptions(
      words,
      2,
      3,
      Number.POSITIVE_INFINITY,
      undefined,
      captionFrameMs(30),
    );
    expect(cues).toMatchObject([
      { text: 'No, no, look', startSec: 0, endSec: 0.8 },
      { text: 'here.', startSec: 0.8 },
    ]);
  });

  it('keeps a short final cue from allowing a flash earlier in the phrase', () => {
    const words = [
      word(0, 'No,', 0, 0.02),
      word(1, 'no,', 0.02, 0.05),
      word(2, 'look', 0.054, 0.36),
      word(3, 'here.', 0.4, 0.44),
    ];
    const cues = groupCaptions(
      words,
      0.44,
      3,
      Number.POSITIVE_INFINITY,
      undefined,
      captionFrameMs(30),
    );
    expect(cues).toMatchObject([
      { text: 'No, no, look', startSec: 0, endSec: 0.4 },
      { text: 'here.', startSec: 0.4, endSec: 0.44 },
    ]);
  });

  it('keeps a word out of a moved caption that starts after the word ends', () => {
    const cuesWith = (dd: ClipWord): ReturnType<typeof groupCaptions> =>
      groupCaptions(
        [
          word(0, 'aa', 0, 0.35),
          word(1, 'bb,', 0.4, 0.75),
          word(2, 'cc', 0.8, 1.05),
          dd,
          word(4, 'ee', 1.2, 1.55),
        ],
        2,
        4,
        Number.POSITIVE_INFINITY,
        undefined,
        captionFrameMs(30),
      );
    expect(cuesWith(word(3, 'dd', 0.6, 0.7))).toMatchObject([
      { text: 'aa bb, cc dd', startSec: 0 },
      { text: 'ee', startSec: 1.2 },
    ]);
    expect(cuesWith(word(3, 'dd', 0.8, 0.8))).toMatchObject([
      { text: 'aa bb,', startSec: 0 },
      { text: 'cc dd ee', startSec: 0.8 },
    ]);
  });

  it('keeps the greedy cue for a zero-length word in the last frame', () => {
    const words = [
      word(0, 'aa', 1.2, 1.55),
      word(1, 'bb,', 1.6, 1.9),
      word(2, 'cc', 2.002, 2.034),
      word(3, 'dd', 2.001, 2.001),
    ];
    const cues = groupCaptions(
      words,
      2.035,
      3,
      Number.POSITIVE_INFINITY,
      undefined,
      captionFrameMs(30),
    );
    expect(cues).toMatchObject([
      { text: 'aa bb, cc', startSec: 1.2, endSec: 2.001 },
      { text: 'dd', startSec: 2.001, endSec: 2.035 },
    ]);
  });

  it.each(['שלום', 'a\tb', 'a\nb', '♡\uFE0F'])(
    'keeps highlightable words off a line that cannot highlight %j',
    (text) => {
      const cues = groupCaptions(
        spoken(`I am ready ${text}`),
        2,
        3,
        Number.POSITIVE_INFINITY,
        undefined,
        1,
        undefined,
        0,
        true,
      );
      expect(cues.map((c) => c.text)).toEqual(['I am ready', text]);
    },
  );

  it('leaves a full frame for the latest word when timestamps are out of order', () => {
    const words = [
      word(0, 'aa', 0, 0.35),
      word(1, 'bb', 0.4, 0.45),
      word(2, 'cc,', 0.31, 0.4),
      word(3, 'dd', 0.41, 0.75),
      word(4, 'wideword', 0.8, 1.15),
    ];
    const cues = groupCaptions(words, 2, 4, 8, undefined, captionFrameMs(30));
    expect(cues).toMatchObject([
      { text: 'aa bb cc, dd', endSec: 0.8 },
      { text: 'wideword', startSec: 0.8 },
    ]);
  });

  it('checks the held cue duration as well as the time to the next cue', () => {
    const words = [
      word(0, 'aa', 0, 0.02),
      word(1, 'bb,', 0.04, 0.07),
      word(2, 'cc', 0.6, 0.95),
      word(3, 'dd', 1, 1.25),
    ];
    const cues = groupCaptions(words, 3, 3, Number.POSITIVE_INFINITY, undefined, captionFrameMs(2));
    expect(cues).toMatchObject([
      { text: 'aa bb, cc', startSec: 0, endSec: 1 },
      { text: 'dd', startSec: 1, endSec: 1.65 },
    ]);
  });

  it('only moves a break beside a short font cue when the revised line gets 300 ms', () => {
    const fontFor = (text: string): null | undefined =>
      /[a-z]/u.test(text) && text.includes('Ж') ? null : undefined;
    const wordsAt = (startSec: number): ClipWord[] => [
      word(0, 'aa', 0, 0.25),
      word(1, 'bb,', 0.255, 0.36),
      word(2, 'cc', startSec, 0.62),
      word(3, 'dd', 0.644, 0.649),
      word(4, 'ee', 0.65, 0.654),
      word(5, 'Ж', 0.685, 0.705),
    ];
    const cuesAt = (startSec: number): ReturnType<typeof groupCaptions> =>
      groupCaptions(
        wordsAt(startSec),
        0.71,
        3,
        Number.POSITIVE_INFINITY,
        fontFor,
        captionFrameMs(30),
      );
    expect(cuesAt(0.386)).toMatchObject([
      { text: 'aa bb, cc', startSec: 0, endSec: 0.644 },
      { text: 'dd ee', startSec: 0.644, endSec: 0.685 },
      { text: 'Ж', startSec: 0.685, endSec: 0.71 },
    ]);
    expect(cuesAt(0.385)).toMatchObject([
      { text: 'aa bb,', startSec: 0, endSec: 0.385 },
      { text: 'cc dd ee', startSec: 0.385, endSec: 0.685 },
      { text: 'Ж', startSec: 0.685, endSec: 0.71 },
    ]);
  });

  it('keeps all captions in a stretch longer than the function argument limit', () => {
    const count = 150_000;
    const words = Array.from({ length: count }, (_, i) => word(i, 'aa', i * 0.4, i * 0.4 + 0.35));
    const cues = groupCaptions(words, count * 0.4, 2, textWidthEm('aa'));
    expect(cues).toHaveLength(count);
  });

  it('bounds the search in a long stretch with room for fewer lines in a fallback font', () => {
    const fontFor = (text: string): GlyphWidths | undefined =>
      text.includes('Ω') ? undefined : (cp) => (cp === 32 ? undefined : 1.1);
    // Greedy uses three lines per repetition, though the fallback fits longer lines.
    const repetitions = 6_000;
    const words = spoken('one two Ω go now '.repeat(repetitions).trimEnd());
    const start = performance.now();
    const cues = groupCaptions(words, words.length * 0.4, 3, 6.5, fontFor);
    expect(performance.now() - start).toBeLessThan(3_000);
    expect(cues).toHaveLength(repetitions * 3);
    expect(cues.flatMap((cue) => cue.words.map((w) => w.text))).toEqual(words.map((w) => w.text));
  });

  it('starts a line with a word that leads into the next rather than ending on one', () => {
    // The picked mock's words, timings and breaks, on lines as wide as "that changed".
    const mock = [
      word(0, 'This', 0.2, 0.42),
      word(1, 'is', 0.42, 0.58),
      word(2, 'the', 0.58, 0.72),
      word(3, 'one', 0.72, 1.02),
      word(4, 'trick', 1.02, 1.4),
      word(5, 'that', 1.55, 1.72),
      word(6, 'changed', 1.72, 2.1),
      word(7, 'everything', 2.1, 2.75),
    ];
    const room = textWidthEm('that changed');
    expect(groupCaptions(mock, 3.4, 3, room).map((c) => c.text)).toEqual([
      'This is',
      'the one trick',
      'that changed',
      'everything',
    ]);
  });

  it("keeps the first caption's start and the last one's end at the clip edges", () => {
    // A clip that starts and ends between milliseconds.
    const words = [
      word(0, 'one', 0.0004, 0.3),
      word(1, 'two', 0.4, 0.7),
      word(2, 'three', 0.8, 1.1),
      word(3, 'four', 1.2, 1.5),
    ];
    expect(
      groupCaptions(words, 1.6666667, 3, Number.POSITIVE_INFINITY, undefined, captionFrameMs(30)),
    ).toMatchObject([
      { text: 'one two', startSec: 0, endSec: 0.8 },
      { text: 'three four', startSec: 0.8, endSec: 1.666 },
    ]);
    // A line whose word starts in the clip's last frame still starts a frame early.
    const late = [
      word(0, 'aa', 4.8, 4.85),
      word(1, 'bb', 4.86, 4.9),
      word(2, 'cc', 4.97, 4.99),
      word(3, 'dd', 4.975, 5),
    ];
    expect(
      groupCaptions(late, 5, 3, Number.POSITIVE_INFINITY, undefined, captionFrameMs(30)),
    ).toMatchObject([
      { text: 'aa bb cc', startSec: 4.8, endSec: 4.966 },
      { text: 'dd', startSec: 4.966, endSec: 5 },
    ]);
  });

  it('preserves the final cue end with out-of-order timestamps', () => {
    const words = [
      word(0, 'aa', 0, 0.35),
      word(1, 'bb,', 0.4, 0.75),
      word(2, 'cc', 0.8, 1.05),
      word(3, 'dd', 1.1, 1.25),
      word(4, 'ee', 0.95, 0.96),
    ];
    const cues = groupCaptions(
      words,
      2,
      3,
      Number.POSITIVE_INFINITY,
      undefined,
      captionFrameMs(30),
    );
    expect(cues.at(-1)?.endSec).toBe(1.4);
  });

  it('keeps every word, the limits and a frame a caption, however the speech is timed', () => {
    let seed = 7;
    const random = (): number => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    const ms = (sec: number): number => Math.round(sec * 1000) / 1000;
    const floorMs = (sec: number): number => Math.floor(sec * 1000 + 1e-6) / 1000;
    const texts = ['so', 'the', 'trick', 'everything', 'I', 'changed', 'a', 'WOW'];
    for (let run = 0; run < 300; run++) {
      const maxWords = [2, 3, 5, 7][run % 4] as number;
      const frameMs = [1, 34, 42][run % 3] as number;
      const room = 3 + random() * 10;
      const words: ClipWord[] = [];
      let at = random();
      const count = 2 + Math.floor(random() * 30);
      for (let index = 0; index < count; index++) {
        const mark = random();
        const text = `${texts[Math.floor(random() * texts.length)]}${mark < 0.1 ? '.' : mark < 0.2 ? ',' : ''}`;
        const length = 0.05 + random() * 0.4;
        words.push(word(index, text, ms(at), ms(at + length)));
        // Starts at least 0.1 s apart, so no two words must share a caption.
        at += length + 0.05 + (random() < 0.15 ? random() : random() * 0.2);
      }
      const last = words[words.length - 1] as ClipWord;
      const endSec = last.startSec + 0.1 + random() * 0.6;
      const cues = groupCaptions(words, endSec, maxWords, room, undefined, frameMs);
      expect(cues.flatMap((c) => c.words.map((w) => w.text))).toEqual(words.map((w) => w.text));
      cues.forEach((cue, i) => {
        expect(Math.round((cue.endSec - cue.startSec) * 1000)).toBeGreaterThanOrEqual(frameMs);
        expect(cue.startSec).toBeGreaterThanOrEqual(cues[i - 1]?.endSec ?? 0);
        expect(cue.words.length).toBeLessThanOrEqual(maxWords);
        if (cue.words.length > 1) expect(textWidthEm(cue.text)).toBeLessThanOrEqual(room);
        // A sentence end or a pause always ends a caption.
        cue.words.slice(1).forEach((w, k) => {
          const before = words[words.findIndex((x) => x.startSec === w.startSec) - 1] as ClipWord;
          expect(endsSentence(cue.words[k]?.text ?? '')).toBe(false);
          expect(w.startSec - before.endSec).toBeLessThanOrEqual(PAUSE_SEC);
        });
      });
      expect(cues[0]?.startSec).toBe(ms(words[0]?.startSec ?? 0));
      expect(cues.at(-1)?.endSec).toBe(floorMs(Math.min(last.endSec + 0.4, endSec)));
    }
  });

  it('shows one word at a time with maxWords 1, holding each until the next', () => {
    const cues = groupCaptions(spoken('hello big world'), 10, 1);
    expect(cues).toMatchObject([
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
    expect(groupCaptions(words, 10, 7, room, () => undefined, 1, upper).map((c) => c.text)).toEqual(
      ['cab cab', 'cab'],
    );
  });

  it('gives a zero-length word a short caption instead of dropping it', () => {
    const cues = groupCaptions([{ index: 0, text: 'hm', startSec: 1, endSec: 1 }], 5, 7);
    expect(cues).toMatchObject([{ text: 'hm', startSec: 1, endSec: 1.4 }]);
  });

  it('keeps words that start together in one caption, even one word at a time', () => {
    // A break between them would leave the first caption no time on screen.
    const together = [word(0, 'over', 1, 1.3), word(1, 'lap', 1, 1.6), word(2, 'next', 2, 2.3)];
    expect(groupCaptions(together, 5, 1).map((c) => c.text)).toEqual(['over lap', 'next']);
    // The same after a sentence end.
    const sentence = [word(0, 'Done.', 1, 1.3), word(1, 'Next', 1, 1.6)];
    expect(groupCaptions(sentence, 5, 7)).toMatchObject([
      { text: 'Done. Next', startSec: 1, endSec: 2 },
    ]);
    // Starts 1.1 ms apart that round to the same millisecond: no
    // zero-length caption either.
    const rounded = groupCaptions([word(0, 'a', 1.0006, 1.3), word(1, 'b', 1.0017, 1.6)], 5, 1);
    expect(rounded).toMatchObject([{ text: 'a b', startSec: 1.001, endSec: 2 }]);
    // A millisecond apart is time on screen, so the words split.
    const apart = groupCaptions([word(0, 'a', 1, 1.3), word(1, 'b', 1.001, 1.6)], 5, 1);
    expect(apart.map((c) => c.text)).toEqual(['a', 'b']);
  });

  it('counts the wider gaps between the words of each line it measures', () => {
    const words = spoken('ab cd ab');
    const two = textWidthEm('ab cd');
    // Two words and their one gap fit, at any number of words a line.
    for (const maxWords of [3, 12]) {
      expect(
        groupCaptions(words, 10, maxWords, two + 0.15, undefined, 1, undefined, 0.1).map(
          (c) => c.text,
        ),
      ).toEqual(['ab cd', 'ab']);
    }
    // A gap wider than the room left splits them.
    expect(
      groupCaptions(words, 10, 12, two + 0.15, undefined, 1, undefined, 0.2).map((c) => c.text),
    ).toEqual(['ab', 'cd', 'ab']);
  });

  it('gives each caption at least a frame at the given rate', () => {
    const textsAt = (words: ClipWord[], maxWords: number, fps: number): string[] =>
      groupCaptions(
        words,
        5,
        maxWords,
        Number.POSITIVE_INFINITY,
        undefined,
        captionFrameMs(fps),
      ).map((c) => c.text);
    // 10 ms apart is under a frame at 30 fps: the words share a caption, past maxWords.
    const close = [word(0, 'Done.', 0, 0.3), word(1, 'And', 0, 0.4), word(2, 'then', 0.01, 0.5)];
    expect(textsAt(close, 2, 30)).toEqual(['Done. And then']);
    // A frame at 29.97 fps is 33.4 ms.
    const gap = (sec: number): ClipWord[] => [word(0, 'a', 1, 1.3), word(1, 'b', 1 + sec, 1.6)];
    expect(textsAt(gap(0.034), 1, 29.97)).toEqual(['a', 'b']);
    expect(textsAt(gap(0.033), 1, 29.97)).toEqual(['a b']);
    // A caption whose word starts in the clip's last frame starts a frame early.
    const end = [word(0, 'Done.', 0, 0.3), word(1, 'And', 0, 0.4), word(2, 'then', 0.503, 0.51)];
    expect(
      groupCaptions(end, 0.51, 2, Number.POSITIVE_INFINITY, undefined, captionFrameMs(30)),
    ).toMatchObject([
      { text: 'Done. And', startSec: 0, endSec: 0.476 },
      { text: 'then', startSec: 0.476, endSec: 0.51 },
    ]);
    const last = [word(0, 'a', 1, 1.3), word(1, 'b', 4.98, 5)];
    expect(
      groupCaptions(last, 5, 1, Number.POSITIVE_INFINITY, undefined, captionFrameMs(30)),
    ).toMatchObject([
      { text: 'a', startSec: 1, endSec: 1.7 },
      { text: 'b', startSec: 4.966, endSec: 5 },
    ]);
  });
});

describe('captionFrameMs', () => {
  it('is a frame in whole milliseconds, of playback over a clip with a speed', () => {
    expect([24, 25, 29.97, 30, 60].map((fps) => captionFrameMs(fps))).toEqual([42, 40, 34, 34, 17]);
    // Export rounds a sped-up or slowed caption's times to the millisecond.
    expect(captionFrameMs(30, 2)).toBe(70);
    expect(captionFrameMs(30, 0.5)).toBe(18);
  });
});

function word(index: number, text: string, startSec: number, endSec: number): ClipWord {
  return { index, text, startSec, endSec };
}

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

  it('keeps both words a cut lands inside, though they now start together', async () => {
    // whisper.cpp overlaps "over" and "lap", and the clip starts at 2 s, inside both.
    const overlapping: Transcript = {
      ...transcriptOf(M, []),
      words: [
        { text: 'over', startSec: 1.9, endSec: 2.3 },
        { text: 'lap', startSec: 1.95, endSec: 2.5 },
        { text: 'next', startSec: 3, endSec: 3.3 },
      ],
    };
    currentDoc = applyOps(emptyComposition(), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M, sourceInSec: 2, sourceOutSec: 6, startSec: 0 }),
      },
    ]);
    const plan = await planCaptions(
      currentDoc,
      { maxWords: 1 },
      lookup(new Map([[M, overlapping]])),
      counter(),
    );
    const captions = applyOps(currentDoc, plan.ops).tracks[1]?.clips ?? [];
    expect(captions.map((c) => (c.kind === 'text' ? [c.text, c.startSec] : []))).toEqual([
      ['over lap', 0],
      ['next', 1],
    ]);
  });

  it('plans captions an XML export can lay out, a frame or more each', async () => {
    const close: Transcript = {
      ...transcriptOf(M, []),
      words: [
        { text: 'Done.', startSec: 0, endSec: 0.3 },
        { text: 'And', startSec: 0, endSec: 0.4 },
        { text: 'then', startSec: 0.01, endSec: 0.5 },
        { text: 'more', startSec: 1, endSec: 1.3 },
      ],
    };
    const media = new Map([
      [
        M,
        {
          path: '/footage/take.mov',
          durationSec: 10,
          video: { codec: 'h264', width: 1920, height: 1080, fps: 30 },
          audio: null,
        },
      ],
    ]);
    for (const fps of [30, 29.97]) {
      currentDoc = applyOps(emptyComposition({ fps }), [
        { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
        {
          op: 'addClip',
          trackId: 'v0',
          clip: mediaClip({ id: 'a', mediaId: M, sourceInSec: 0, sourceOutSec: 5, startSec: 0 }),
        },
      ]);
      const plan = await planCaptions(
        currentDoc,
        { maxWords: 2 },
        lookup(new Map([[M, close]])),
        counter(),
      );
      const captioned = applyOps(currentDoc, plan.ops);
      expect(captioned.tracks[1]?.clips.map((c) => (c.kind === 'text' ? c.text : ''))).toEqual([
        'Done. And then',
        'more',
      ]);
      expect(() => buildLayout(captioned, media)).not.toThrow();
    }
  });

  it('gives captions over a sped-up clip a frame of its playback', async () => {
    const quick: Transcript = {
      ...transcriptOf(M, []),
      words: [
        { text: 'one', startSec: 1, endSec: 1.02 },
        { text: 'two', startSec: 1.02, endSec: 1.06 },
        { text: 'three', startSec: 1.06, endSec: 1.3 },
      ],
    };
    const texts = async (effects: Effect[]): Promise<string[]> => {
      currentDoc = applyOps(emptyComposition(), [
        { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
        {
          op: 'addClip',
          trackId: 'v0',
          clip: mediaClip({
            id: 'a',
            mediaId: M,
            sourceInSec: 0,
            sourceOutSec: 4,
            startSec: 0,
            effects,
          }),
        },
      ]);
      const plan = await planCaptions(
        currentDoc,
        { maxWords: 1 },
        lookup(new Map([[M, quick]])),
        counter(),
      );
      return (applyOps(currentDoc, plan.ops).tracks[1]?.clips ?? []).map((c) =>
        c.kind === 'text' ? c.text : '',
      );
    };
    // 20 ms is under a frame at 30 fps, and 60 ms over one; at 0.5x the 20 ms
    // play in 40, and at 2x the 60 ms in 30.
    expect(await texts([])).toEqual(['one two', 'three']);
    expect(await texts([{ type: 'speed', factor: 0.5 }])).toEqual(['one', 'two', 'three']);
    expect(await texts([{ type: 'speed', factor: 2 }])).toEqual(['one two three']);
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

  describe('recaptioning one of two clips that meet at a cut', () => {
    const twoClips = (at: number, resumeAt = at): Composition =>
      applyOps(emptyComposition({ fps: 30 }), [
        { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
        {
          op: 'addClip',
          trackId: 'v0',
          clip: mediaClip({ id: 'a', mediaId: M, sourceInSec: 0, sourceOutSec: at, startSec: 0 }),
        },
        {
          op: 'addClip',
          trackId: 'v0',
          clip: mediaClip({
            id: 'b',
            mediaId: M,
            sourceInSec: resumeAt,
            sourceOutSec: 5,
            startSec: at,
          }),
        },
      ]);
    const words = spoken('one two three four five six seven eight nine ten eleven twelve');
    const transcripts = lookup(new Map([[M, transcriptOf(M, words)]]));
    const shown = (comp: Composition) =>
      comp.tracks[1]?.clips
        .map((c) => ({ text: c.kind === 'text' && c.text, startSec: c.startSec }))
        .sort((x, y) => x.startSec - y.startSec);

    it.each([
      // The caption after the cut starts on 2.033 s, just before the cut itself.
      { side: 'after', clipId: 'a', at: 61 / 30 },
      // The same with a cut on half a millisecond, which can round either way.
      { side: 'after', clipId: 'a', at: 1.5015, resumeAt: 1.5015 + (7 * 1001) / 30000 },
      // The caption before the cut adds up to a hair past 2.767 s.
      { side: 'before', clipId: 'b', at: 2.767 },
    ])('keeps the caption just $side a cut at $at s', async ({ clipId, at, resumeAt }) => {
      currentDoc = twoClips(at, resumeAt);
      const all = await planCaptions(currentDoc, {}, transcripts, counter());
      currentDoc = applyOps(currentDoc, all.ops);
      const again = await planCaptions(currentDoc, { clipId }, transcripts, counter('again'));
      expect(shown(applyOps(currentDoc, again.ops))).toEqual(shown(currentDoc));
    });

    it('keeps a caption split by hand at a cut that rounds up', async () => {
      const at = 62 / 30;
      currentDoc = twoClips(at);
      const caption = textClip({ id: 'mine', text: 'mine', startSec: 1.6, durationSec: 0.8 });
      currentDoc = applyOps(currentDoc, [
        { op: 'addTrack', track: videoTrack({ id: 'captions' }) },
        { op: 'addClip', trackId: 'captions', clip: caption },
        { op: 'splitClip', clipId: 'mine', atSec: at, newClipId: 'mine-after' },
      ]);
      const again = await planCaptions(currentDoc, { clipId: 'a' }, transcripts, counter());
      expect(findClip(applyOps(currentDoc, again.ops), 'mine-after')?.clip.startSec).toBe(at);
      expect(findClip(applyOps(currentDoc, again.ops), 'mine')).toBeNull();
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

  it('carries a word through two splits and stops at a cut that removes footage', async () => {
    currentDoc = applyOps(emptyComposition({ fps: 30 }), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M, sourceInSec: 0, sourceOutSec: 1.1, startSec: 0 }),
      },
      { op: 'splitClip', clipId: 'a', atSec: 0.94, newClipId: 'b' },
      { op: 'splitClip', clipId: 'b', atSec: 1, newClipId: 'c' },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'd', mediaId: M, sourceInSec: 1.12, sourceOutSec: 2, startSec: 1.1 }),
      },
    ]);
    const transcripts = lookup(new Map([[M, RECORDING]]));
    const plan = await planCaptions(currentDoc, { maxWords: 1 }, transcripts, counter());
    const captions = applyOps(currentDoc, plan.ops).tracks[1]?.clips ?? [];
    expect(
      captions.filter((c) => c.kind === 'text' && c.text === 'of').map((c) => c.startSec),
    ).toEqual([0.8, 0.94, 1]);
    const third = await planCaptions(
      currentDoc,
      { clipId: 'c', maxWords: 1 },
      transcripts,
      counter(),
    );
    expect(applyOps(currentDoc, third.ops).tracks[1]?.clips).toMatchObject([
      { text: 'of', startSec: 1, durationSec: 0.1 },
    ]);
  });

  it('carries a pop on where a plain split runs through its word', async () => {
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
    const transcripts = lookup(new Map([[M, RECORDING]]));
    const plan = await planCaptions(currentDoc, { preset: 'one-word' }, transcripts, counter());
    const captions = applyOps(currentDoc, plan.ops).tracks[1]?.clips ?? [];
    // The second "of" pops as from 0.8 s, 0.2 s before its clip, so it doesn't pop again.
    expect(
      captions.map((c) => [c.kind === 'text' ? c.text : '', c.kind === 'text' && c.popStartSec]),
    ).toEqual([
      ['first', undefined],
      ['part', undefined],
      ['of', undefined],
      ['of', -0.2],
      ['it', undefined],
    ]);
    expect(captions.every((c) => c.kind === 'text' && c.style.pop)).toBe(true);
    // Captioned in a look that doesn't pop before the split, the word pops in
    // after it as a new caption would.
    const unpopped = applyOps(
      currentDoc,
      (await planCaptions(currentDoc, { preset: 'bold-yellow' }, transcripts, counter())).ops,
    );
    const after = await planCaptions(
      unpopped,
      { clipId: 'b', preset: 'one-word' },
      transcripts,
      counter('again'),
    );
    const firstAfter = after.ops.find((op) => op.op === 'addClip');
    expect(firstAfter?.op === 'addClip' && firstAfter.clip).toMatchObject({ text: 'of' });
    expect(
      firstAfter?.op === 'addClip' &&
        firstAfter.clip.kind === 'text' &&
        firstAfter.clip.popStartSec,
    ).toBeUndefined();
  });

  it('carries a pop by the word a plain split runs through when captions hold more than one word', async () => {
    // "dd." (1.5–2 s) runs across a split at 1.8 s; with two words per line the
    // caption before the split says "cc dd." rather than "dd." alone.
    currentDoc = applyOps(emptyComposition({ fps: 30 }), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M, sourceInSec: 0, sourceOutSec: 1.8, startSec: 0 }),
      },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'b', mediaId: M, sourceInSec: 1.8, sourceOutSec: 3, startSec: 1.8 }),
      },
    ]);
    const transcript = transcriptOf(M, [
      word(0, 'aa', 0.2, 0.5),
      word(1, 'bb', 0.5, 0.8),
      word(2, 'cc', 0.8, 1.2),
      word(3, 'dd.', 1.5, 2),
    ]);
    const plan = await planCaptions(
      currentDoc,
      { preset: 'one-word', maxWords: 2 },
      lookup(new Map([[M, transcript]])),
      counter(),
    );
    const captions = applyOps(currentDoc, plan.ops).tracks[1]?.clips ?? [];
    expect(
      captions.map((c) => [
        c.kind === 'text' ? c.text : '',
        c.startSec,
        c.kind === 'text' && c.popStartSec,
      ]),
    ).toEqual([
      ['aa bb', 0.2, undefined],
      ['cc dd.', 0.8, undefined],
      ['dd.', 1.8, -1],
    ]);
  });

  it('carries a pop to a kept caption after a split by the carried word', async () => {
    currentDoc = applyOps(emptyComposition({ fps: 30 }), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M, sourceInSec: 0, sourceOutSec: 1.8, startSec: 0 }),
      },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'b', mediaId: M, sourceInSec: 1.8, sourceOutSec: 3, startSec: 1.8 }),
      },
    ]);
    const transcript = transcriptOf(M, [
      word(0, 'aa', 0.2, 0.5),
      word(1, 'bb', 0.5, 0.8),
      word(2, 'cc', 0.8, 1.2),
      word(3, 'dd.', 1.5, 2),
    ]);
    const transcripts = lookup(new Map([[M, transcript]]));
    currentDoc = applyOps(
      currentDoc,
      (
        await planCaptions(
          currentDoc,
          { clipId: 'b', preset: 'one-word', maxWords: 2 },
          transcripts,
          counter('b'),
        )
      ).ops,
    );
    const kept = currentDoc.tracks[1]?.clips[0];
    const a = await planCaptions(
      currentDoc,
      { clipId: 'a', preset: 'one-word', maxWords: 2 },
      transcripts,
      counter('a'),
    );
    expect(a.ops).toContainEqual({ op: 'setText', clipId: kept?.id, popStartSec: -1 });
    const captions = applyOps(currentDoc, a.ops).tracks[1]?.clips ?? [];
    expect(captions.at(-1)).toMatchObject({ text: 'dd.', startSec: 1.8, popStartSec: -1 });
  });

  it('carries a kept pop before a split from the caption the carried word is in', async () => {
    currentDoc = applyOps(emptyComposition({ fps: 30 }), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M, sourceInSec: 0, sourceOutSec: 1.8, startSec: 0 }),
      },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'b', mediaId: M, sourceInSec: 1.8, sourceOutSec: 3, startSec: 1.8 }),
      },
    ]);
    const transcript = transcriptOf(M, [
      word(0, 'aa', 0.2, 0.5),
      word(1, 'bb', 0.5, 0.8),
      word(2, 'cc', 0.8, 1.2),
      word(3, 'dd.', 1.5, 2),
    ]);
    const transcripts = lookup(new Map([[M, transcript]]));
    currentDoc = applyOps(
      currentDoc,
      (
        await planCaptions(
          currentDoc,
          { clipId: 'a', preset: 'one-word', maxWords: 2 },
          transcripts,
          counter('a'),
        )
      ).ops,
    );
    const b = await planCaptions(
      currentDoc,
      { clipId: 'b', preset: 'one-word', maxWords: 2 },
      transcripts,
      counter('b'),
    );
    const added = b.ops.find((op) => op.op === 'addClip' && op.clip.kind === 'text');
    expect(added?.op === 'addClip' && added.clip).toMatchObject({
      text: 'dd.',
      startSec: 1.8,
      popStartSec: -1,
    });
  });

  it('carries a pop on over a plain split when the clip after it was captioned first', async () => {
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
    const transcripts = lookup(new Map([[M, RECORDING]]));
    const b = await planCaptions(
      currentDoc,
      { clipId: 'b', preset: 'one-word' },
      transcripts,
      counter('b'),
    );
    currentDoc = applyOps(currentDoc, b.ops);
    const a = await planCaptions(
      currentDoc,
      { clipId: 'a', preset: 'one-word' },
      transcripts,
      counter('a'),
    );
    const captions = applyOps(currentDoc, a.ops).tracks[1]?.clips ?? [];
    expect(
      captions
        .map((c) => [c.kind === 'text' ? c.text : '', c.kind === 'text' && c.popStartSec])
        .sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
    ).toEqual([
      ['first', undefined],
      ['it', undefined],
      ['of', undefined],
      ['of', -0.2],
      ['part', undefined],
    ]);
  });

  it('keeps a transition after a caption that carries a pop on', async () => {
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
    const transcripts = lookup(new Map([[M, RECORDING]]));
    const b = await planCaptions(
      currentDoc,
      { clipId: 'b', preset: 'one-word' },
      transcripts,
      counter('b'),
    );
    currentDoc = applyOps(currentDoc, b.ops);
    const of = currentDoc.tracks[1]?.clips.find((c) => c.kind === 'text' && c.text === 'of');
    currentDoc = applyOps(currentDoc, [
      { op: 'addTransition', trackId: b.track, transition: { afterClipId: of?.id ?? '' } },
    ]);
    const a = await planCaptions(
      currentDoc,
      { clipId: 'a', preset: 'one-word' },
      transcripts,
      counter('a'),
    );
    const track = applyOps(currentDoc, a.ops).tracks[1];
    expect(track?.clips.find((c) => c.id === of?.id)).toMatchObject({ popStartSec: -0.2 });
    expect(track?.transitions.map((t) => t.afterClipId)).toEqual([of?.id]);
  });

  it('drops a carried pop when the clip before the split is recaptioned without one', async () => {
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
    const transcripts = lookup(new Map([[M, RECORDING]]));
    const both = await planCaptions(currentDoc, { preset: 'one-word' }, transcripts, counter());
    currentDoc = applyOps(currentDoc, both.ops);
    const ofAfter = (doc: typeof currentDoc) =>
      doc.tracks[1]?.clips.find((c) => c.kind === 'text' && c.text === 'of' && c.startSec === 1);
    expect(ofAfter(currentDoc)).toMatchObject({ popStartSec: -0.2 });
    // Popping again before the split keeps the carried pop as it is.
    const again = await planCaptions(
      currentDoc,
      { clipId: 'a', preset: 'one-word' },
      transcripts,
      counter('again'),
    );
    expect(again.ops.some((op) => op.op === 'setText')).toBe(false);
    const boxed = await planCaptions(
      currentDoc,
      { clipId: 'a', preset: 'clean-box' },
      transcripts,
      counter('boxed'),
    );
    const of = ofAfter(applyOps(currentDoc, boxed.ops));
    expect(of).toBeDefined();
    expect(of?.kind === 'text' && of.popStartSec).toBeUndefined();
  });

  it('refreshes a carried pop through two splits in the same word', async () => {
    currentDoc = applyOps(emptyComposition(), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      ...[
        { id: 'a', start: 0, end: 0.835 },
        { id: 'b', start: 0.835, end: 0.875 },
        { id: 'c', start: 0.875, end: 2 },
      ].map(({ id, start, end }) => ({
        op: 'addClip' as const,
        trackId: 'v0',
        clip: mediaClip({ id, mediaId: M, sourceInSec: start, sourceOutSec: end, startSec: start }),
      })),
    ]);
    const transcripts = lookup(new Map([[M, RECORDING]]));
    const all = await planCaptions(currentDoc, { preset: 'one-word' }, transcripts, counter());
    currentDoc = applyOps(currentDoc, all.ops);
    const last = (comp: Composition) => comp.tracks[1]?.clips.find((c) => c.startSec === 0.875);
    expect(last(currentDoc)).toMatchObject({ text: 'of', popStartSec: -0.075 });

    const first = await planCaptions(
      currentDoc,
      { clipId: 'a', preset: 'clean-box' },
      transcripts,
      counter('boxed'),
    );
    expect(last(applyOps(currentDoc, first.ops))).toMatchObject({ text: 'of', popStartSec: -0.04 });
  });

  it.each([
    { words: ['aa', 'bb', 'cc'], maxWords: 2, text: 'bb cc' },
    { words: ['我们', '今天', '出发'], maxWords: 2, text: '今天出发' },
    { words: ['我们', '今天', '出发', 'AI'], maxWords: 3, text: '今天出发 AI' },
  ])(
    'refreshes a carried pop through two splits in the first word of "$text"',
    async ({ words: texts, maxWords, text }) => {
      // The second word (0.8–1.15) runs across both splits.
      currentDoc = applyOps(emptyComposition(), [
        { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
        ...[
          { id: 'a', start: 0, end: 0.835 },
          { id: 'b', start: 0.835, end: 0.875 },
          { id: 'c', start: 0.875, end: 2 },
        ].map(({ id, start, end }) => ({
          op: 'addClip' as const,
          trackId: 'v0',
          clip: mediaClip({
            id,
            mediaId: M,
            sourceInSec: start,
            sourceOutSec: end,
            startSec: start,
          }),
        })),
      ]);
      const transcripts = lookup(new Map([[M, transcriptOf(M, spoken(texts.join(' '), 0.4))]]));
      const all = await planCaptions(
        currentDoc,
        { preset: 'one-word', maxWords },
        transcripts,
        counter(),
      );
      currentDoc = applyOps(currentDoc, all.ops);
      const last = (comp: Composition) => comp.tracks[1]?.clips.find((c) => c.startSec === 0.875);
      expect(last(currentDoc)).toMatchObject({ text, popStartSec: -0.475 });

      const boxed = await planCaptions(
        currentDoc,
        { clipId: 'a', preset: 'clean-box' },
        transcripts,
        counter('boxed'),
      );
      expect(last(applyOps(currentDoc, boxed.ops))).toMatchObject({ text, popStartSec: -0.04 });
    },
  );

  it.each(['a', 'b'])(
    'keeps a carried pop between words joined without a space when clip %s is recaptioned',
    async (clipId) => {
      // "今天" (0.8–1.15) runs across a split at 1 s that removes nothing.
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
      const transcripts = lookup(new Map([[M, transcriptOf(M, spoken('我们 今天 出发', 0.4))]]));
      const request = { preset: 'one-word' as const, maxWords: 2 };
      const all = await planCaptions(currentDoc, request, transcripts, counter());
      currentDoc = applyOps(currentDoc, all.ops);
      const again = await planCaptions(
        currentDoc,
        { ...request, clipId },
        transcripts,
        counter('again'),
      );
      const after = applyOps(currentDoc, again.ops).tracks[1]?.clips.find((c) => c.startSec === 1);
      expect(after).toMatchObject({ text: '今天出发', popStartSec: -0.6 });
    },
  );

  it('clears a carried pop when refreshing an empty predecessor', async () => {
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
    const all = await planCaptions(
      currentDoc,
      { preset: 'one-word' },
      lookup(new Map([[M, transcriptOf(M, spoken('of', 0.8))]])),
      counter(),
    );
    currentDoc = applyOps(currentDoc, all.ops);
    const [before, after] = currentDoc.tracks[1]?.clips ?? [];
    if (!before || !after) throw new Error('the split needs two captions');
    expect(after).toMatchObject({ popStartSec: -0.2 });
    currentDoc = applyOps(currentDoc, [{ op: 'removeClip', clipId: before.id }]);
    const empty = await planCaptions(
      currentDoc,
      { clipId: 'a', preset: 'one-word' },
      lookup(new Map([[M, transcriptOf(M, [])]])),
      counter('empty'),
    );
    expect(empty.ops).toEqual([{ op: 'setText', clipId: after.id, popStartSec: null }]);
  });

  it("doesn't carry a pop on to the same word said again after a split", async () => {
    // "no" (0.6–0.95) ends before a split at 1 s, and the next "no" starts on it.
    const twice = transcriptOf(M, spoken('no no', 0.6));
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
    const transcripts = lookup(new Map([[M, twice]]));
    const b = await planCaptions(
      currentDoc,
      { clipId: 'b', preset: 'one-word' },
      transcripts,
      counter('b'),
    );
    currentDoc = applyOps(currentDoc, b.ops);
    const a = await planCaptions(
      currentDoc,
      { clipId: 'a', preset: 'one-word' },
      transcripts,
      counter('a'),
    );
    const captions = applyOps(currentDoc, a.ops).tracks[1]?.clips ?? [];
    expect(
      captions
        .map((c) => [c.startSec, c.kind === 'text' && c.text, c.kind === 'text' && c.popStartSec])
        .sort((x, y) => Number(x[0]) - Number(y[0])),
    ).toEqual([
      [0.6, 'no', undefined],
      [1, 'no', undefined],
    ]);
  });

  it('carries a pop on over a split between milliseconds', async () => {
    // At 29/30 s, the caption before ends on 0.966 s and the one after starts on 0.967 s.
    const at = 29 / 30;
    currentDoc = applyOps(emptyComposition(), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M, sourceInSec: 0, sourceOutSec: at, startSec: 0 }),
      },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'b', mediaId: M, sourceInSec: at, sourceOutSec: 2, startSec: at }),
      },
    ]);
    const plan = await planCaptions(
      currentDoc,
      { preset: 'one-word' },
      lookup(new Map([[M, RECORDING]])),
      counter(),
    );
    const of = applyOps(currentDoc, plan.ops)
      .tracks[1]?.clips.filter((c) => c.kind === 'text' && c.text === 'of')
      .map((c) => [c.startSec, c.kind === 'text' && c.popStartSec]);
    expect(of?.[1]?.[0]).toBe(0.967);
    expect(of?.[1]?.[1]).toBeCloseTo(0.8 - 0.967, 6);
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

  it.each(['cards', 'hooks'])(
    'refuses the %s track, whose text it would replace',
    async (track) => {
      currentDoc = cutRecording();
      await expect(
        planCaptions(currentDoc, { track }, lookup(new Map([[M, RECORDING]])), counter()),
      ).rejects.toThrow(new RegExp(`^Track "${track}" is for .* Pick another track\\.$`));
    },
  );

  describe('beside a clip whose source has no transcript', () => {
    /** cutRecording, then clip n (4–7) from another source, with old captions. */
    function withOutro(captions: { id: string; text: string; startSec: number }[]): Composition {
      return applyOps(cutRecording(), [
        {
          op: 'addClip',
          trackId: 'v0',
          clip: mediaClip({ id: 'n', mediaId: N, sourceInSec: 0, sourceOutSec: 3, startSec: 4 }),
        },
        { op: 'addTrack', track: videoTrack({ id: 'captions' }) },
        ...captions.map((c) => ({
          op: 'addClip' as const,
          trackId: 'captions',
          clip: textClip({ ...c, durationSec: 0.3 }),
        })),
      ]);
    }
    const plan = (doc: Composition, clipId?: string) => {
      currentDoc = doc;
      return planCaptions(doc, { clipId }, lookup(new Map([[M, RECORDING]])), counter());
    };
    const texts = (doc: Composition): string[] =>
      (doc.tracks.find((t) => t.id === 'captions')?.clips ?? []).flatMap((c) =>
        c.kind === 'text' ? [c.text] : [],
      );

    it('refuses to remove the captions over it, listing them', async () => {
      const doc = withOutro([
        { id: 'old', text: 'an old line', startSec: 0.5 },
        { id: 'n1', text: 'written by hand', startSec: 4 },
        { id: 'n2', text: 'and one more', startSec: 5 },
      ]);
      await expect(plan(doc)).rejects.toThrow(
        /^Captions over n would be removed, .*: n1 "written by hand", n2 "and one more"\. /,
      );
      expect(texts(applyOps(doc, (await plan(doc, 'a')).ops))).toEqual([
        'first part of it',
        'written by hand',
        'and one more',
      ]);
    });

    it('names a few of many', async () => {
      const lines = Array.from({ length: 7 }, (_, i) => ({
        id: `n${i}`,
        text: `line ${i}`,
        startSec: 4 + i * 0.3,
      }));
      const doc = withOutro(lines);
      await expect(plan(doc)).rejects.toThrow(/n4 "line 4" and 2 more\. /);
    });

    it('removes the captions a cut left over it, which say the words of a transcribed clip', async () => {
      const doc = withOutro([
        { id: 'late', text: 'part here', startSec: 4.2 },
        { id: 'past', text: 'written by hand', startSec: 8 },
      ]);
      const result = await plan(doc);
      expect(result.warnings).toEqual([]);
      expect(texts(applyOps(doc, result.ops))).toEqual(['first part of it', 'second part here']);
    });

    it('replaces a caption that also shows over a transcribed clip', async () => {
      const doc = withOutro([{ id: 'both', text: 'written by hand', startSec: 3.9 }]);
      const result = await plan(doc);
      expect(texts(applyOps(doc, result.ops))).toEqual(['first part of it', 'second part here']);
    });
  });

  it.each([undefined, 'a'])(
    'refuses to remove captions without making any (clip %s)',
    async (clipId) => {
      currentDoc = applyOps(cutRecording(), [
        { op: 'addTrack', track: videoTrack({ id: 'captions' }) },
        {
          op: 'addClip',
          trackId: 'captions',
          clip: textClip({ id: 'old', text: 'an old line', startSec: 0.5, durationSec: 1 }),
        },
      ]);
      const silent = lookup(new Map([[M, transcriptOf(M, [])]]));
      await expect(planCaptions(currentDoc, { clipId }, silent, counter())).rejects.toThrow(
        /^No caption cues can be made from the stored transcripts, so this would only remove/,
      );
    },
  );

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
    expect(bold.map((c) => c.text)).toEqual(['first part', 'of it']);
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
    const outlined = await captionsOf({ background: null, outline: { width: 20, color: 'black' } });
    expect(outlined[0]?.style.margin).toEqual({ x: 171, y: 500 });
    const unboxed = await captionsOf({ style: 'clean-box', background: null });
    expect(unboxed[0]?.style.margin).toEqual({ x: 151, y: 480 });
    const placed = await captionsOf({ style: 'bold-yellow', margin: 300 });
    expect(placed[0]?.style.margin).toEqual({ x: 163, y: 300 });
    // A margin from the edge keeps the side inset of what is drawn.
    const raised = await captionsOf({ style: 'clean-box', margin: 300 });
    expect(raised[0]?.style.margin).toEqual({ x: 169, y: 300 });
    // On a box, an outline and shadow that reach past it move the text in.
    const shadowed = await captionsOf({
      style: 'clean-box',
      shadow: { x: 0, y: 50, color: 'black' },
    });
    expect(shadowed[0]?.style.margin).toEqual({ x: 169, y: 530 });
    // A shadow straight down moves the text up, not in from the sides.
    const dropped = await captionsOf({
      style: 'bold-yellow',
      shadow: { x: 0, y: 50, color: 'black' },
    });
    expect(dropped[0]?.style.margin).toEqual({ x: 157, y: 536 });
    expect(() => EditableVerbSchema.parse({ verb: 'caption_speech', style: 'neon' })).toThrow();
  });

  it('times the word-timed looks to each word, from the caption start', async () => {
    const vertical = applyOps(cutRecording(), [{ op: 'setCanvas', width: 1080, height: 1920 }]);
    const captionsOf = async (comp: Composition, style: string) =>
      (await lowerVerb(comp, { verb: 'caption_speech', clipId: 'a', style }, verbCtx())).flatMap(
        (op) => (op.op === 'addClip' && op.clip.kind === 'text' ? [op.clip] : []),
      );
    const highlighted = await captionsOf(vertical, 'word-highlight');
    expect(highlighted.map((c) => [c.text, c.startSec, c.words])).toEqual([
      [
        'first part',
        0,
        [
          { text: 'first', startSec: 0 },
          { text: 'part', startSec: 0.4 },
        ],
      ],
      [
        'of it',
        0.8,
        [
          { text: 'of', startSec: 0 },
          { text: 'it', startSec: 0.4 },
        ],
      ],
    ]);
    expect(highlighted[0]?.style).toMatchObject({
      color: 'white',
      uppercase: true,
      highlight: { color: '#FFE600' },
    });
    expect((await captionsOf(vertical, 'word-box'))[0]?.style.highlight).toEqual({
      background: '#7C3AED',
      padding: 10,
    });
    // One word at a time, popping in, 40% of the way up, higher than a
    // caption line. It needs no word timings: each caption is one word.
    const single = await captionsOf(vertical, 'one-word');
    expect(single.map((c) => c.text)).toEqual(['first', 'part', 'of', 'it']);
    expect(single[0]?.style).toMatchObject({
      anchor: 'bottom-center',
      pop: true,
      margin: { x: 160, y: 768 },
    });
    expect(single[0]).not.toHaveProperty('words');
    expect((await captionsOf(cutRecording(), 'one-word'))[0]?.style).toMatchObject({
      anchor: 'bottom-center',
      margin: { x: 40, y: 432 },
    });
    // A margin asked for moves it, on any canvas.
    const lowered = await lowerVerb(
      cutRecording(),
      { verb: 'caption_speech', clipId: 'a', style: 'one-word', margin: 120 },
      verbCtx(),
    );
    expect(lowered[1]).toMatchObject({ clip: { style: { margin: { y: 120 } } } });
  });

  it('keeps sentence-highlight in the case it was spoken, the spoken word in yellow', async () => {
    currentDoc = applyOps(cutRecording(), [{ op: 'setCanvas', width: 1080, height: 1920 }]);
    const transcripts = lookup(new Map([[M, transcriptOf(M, spoken('Stop editing'))]]));
    const captionOf = async (preset: CaptionStyleName) => {
      const plan = await planCaptions(currentDoc, { clipId: 'a', preset }, transcripts, counter());
      const [clip] = applyOps(currentDoc, plan.ops).tracks[1]?.clips ?? [];
      if (clip?.kind !== 'text') throw new Error(`No ${preset} caption.`);
      return clip;
    };
    const sentence = await captionOf('sentence-highlight');
    expect(sentence).toMatchObject({
      text: 'Stop editing',
      startSec: 0,
      words: [
        { text: 'Stop', startSec: 0 },
        { text: 'editing', startSec: 0.4 },
      ],
      style: {
        fontFamily: 'Montserrat',
        fontWeight: 800,
        fontSize: 84,
        color: 'white',
        uppercase: false,
        highlight: { color: '#FFE600' },
      },
    });
    expect(drawnText(sentence.text, sentence.style)).toBe('Stop editing');
    const capitals = await captionOf('word-highlight');
    expect(drawnText(capitals.text, capitals.style)).toBe('STOP EDITING');
  });

  it.each(['word-highlight', 'sentence-highlight', 'word-box', 'one-word'] as const)(
    '%s attaches closing punctuation to the spoken word without using its time',
    async (preset) => {
      currentDoc = cutRecording();
      const transcripts = lookup(new Map([[M, transcriptOf(M, spoken('! Well , hello !)'))]]));
      const plan = await planCaptions(currentDoc, { clipId: 'a', preset }, transcripts, counter());
      const clips = applyOps(currentDoc, plan.ops).tracks[1]?.clips ?? [];
      if (preset === 'one-word') {
        expect(clips).toMatchObject([
          { text: 'Well,', startSec: 0.4, durationSec: 0.75 },
          { text: 'hello!)', startSec: 1.2, durationSec: 0.75 },
        ]);
      } else {
        expect(clips).toMatchObject([
          {
            text: 'Well, hello!)',
            startSec: 0.4,
            words: [
              { text: 'Well,', startSec: 0 },
              { text: 'hello!)', startSec: 0.8 },
            ],
          },
        ]);
      }
      const plain = await planCaptions(
        currentDoc,
        { clipId: 'a', preset: 'bold-yellow' },
        transcripts,
        counter(),
      );
      // A plain look keeps each token as a word with its own time, and breaks
      // after the comma rather than leave "!)" to start a line.
      expect(applyOps(currentDoc, plain.ops).tracks[1]?.clips).toMatchObject([
        { text: '!', startSec: 0 },
        { text: 'Well,', startSec: 0.4 },
        { text: 'hello!)', startSec: 1.2 },
      ]);
    },
  );

  it('attaches an ellipsis and closing quotes given as tokens of their own', async () => {
    currentDoc = cutRecording();
    const transcripts = lookup(new Map([[M, transcriptOf(M, spoken('Wait … really ” ok'))]]));
    const plan = await planCaptions(
      currentDoc,
      { clipId: 'a', preset: 'one-word' },
      transcripts,
      counter(),
    );
    expect(
      applyOps(currentDoc, plan.ops).tracks[1]?.clips.map((c) => c.kind === 'text' && c.text),
    ).toEqual(['Wait…', 'really”', 'ok']);
  });

  it('attaches punctuation across a source split and carries the spoken word’s pop', async () => {
    currentDoc = applyOps(cutRecording(), [
      { op: 'splitClip', clipId: 'a', atSec: 1, newClipId: 'a2' },
    ]);
    const transcript = transcriptOf(M, [
      word(0, 'Hello', 0.8, 1.15),
      word(1, '!', 1.2, 1.5),
      word(2, 'Again', 1.6, 1.95),
    ]);
    const plan = await planCaptions(
      currentDoc,
      { preset: 'one-word' },
      lookup(new Map([[M, transcript]])),
      counter(),
    );
    expect(applyOps(currentDoc, plan.ops).tracks[1]?.clips).toMatchObject([
      { text: 'Hello!', startSec: 0.8 },
      { text: 'Hello!', startSec: 1, popStartSec: -0.2 },
      { text: 'Again', startSec: 1.6 },
    ]);
  });

  it("lights a caption's first word from its start, and no word before the one ahead", async () => {
    currentDoc = cutRecording();
    // "late" is said 10 ms before the clip ends, so its caption starts a frame
    // earlier; "b" and "c" come back from the transcript out of order.
    const words = [
      word(0, 'a', 0, 0.3),
      word(1, 'b', 0.6, 0.8),
      word(2, 'c', 0.4, 0.9),
      word(3, 'late', 1.99, 2),
    ];
    const plan = await planCaptions(
      currentDoc,
      { clipId: 'a', preset: 'word-highlight' },
      lookup(new Map([[M, transcriptOf(M, words)]])),
      counter(),
    );
    const clips = plan.ops.flatMap((op) =>
      op.op === 'addClip' && op.clip.kind === 'text' ? [op.clip] : [],
    );
    expect(clips.map((c) => [c.text, c.startSec < 1.99, c.words])).toEqual([
      [
        'a b c',
        true,
        [
          { text: 'a', startSec: 0 },
          { text: 'b', startSec: 0.6 },
          { text: 'c', startSec: 0.6 },
        ],
      ],
      ['late', true, [{ text: 'late', startSec: 0 }]],
    ]);
  });

  it('fits a popping word at the size it pops to', () => {
    const vertical = emptyComposition({ width: 1080, height: 1920 });
    const style = defaultCaptionStyle(vertical, captionLook('one-word', vertical).style);
    const word = 'UNBELIEVABLY';
    const popped = fitCaptionStyle(word, style, vertical);
    const still = fitCaptionStyle(word, { ...style, pop: false }, vertical);
    expect(still.fontSize).toBeLessThan(style.fontSize);
    // The still fit is the room over the word's width, rounded down; the
    // popped one is that over 1.14, rounded down.
    expect(popped.fontSize).toBeGreaterThanOrEqual(Math.floor(still.fontSize / 1.14));
    expect(popped.fontSize).toBeLessThanOrEqual(Math.floor((still.fontSize + 1) / 1.14));
  });

  it('keeps the one-word landscape margin wide enough for an overridden shadow', async () => {
    const comp = cutRecording();
    const ops = await lowerVerb(
      comp,
      {
        verb: 'caption_speech',
        clipId: 'a',
        style: 'one-word',
        anchor: 'bottom-left',
        shadow: { x: -60, y: 0, color: 'black' },
      },
      verbCtx(),
    );
    expect(ops[1]).toMatchObject({ clip: { style: { margin: { x: 69, y: 432 } } } });
  });

  it('warns that right-to-left captions are drawn without the word highlight', async () => {
    currentDoc = cutRecording();
    const hebrew = lookup(new Map([[M, transcriptOf(M, spoken('שלום עולם'))]]));
    const highlighted = await planCaptions(
      currentDoc,
      { preset: 'word-highlight' },
      hebrew,
      counter(),
    );
    expect(highlighted.warnings).toContainEqual(
      expect.stringMatching(
        /script FFmpeg shapes or orders itself .* drawn without the word highlight/,
      ),
    );
    const plain = await planCaptions(currentDoc, { preset: 'bold-yellow' }, hebrew, counter());
    expect(plain.warnings.join(' ')).not.toMatch(/shapes or orders/);
    const latin = await planCaptions(
      currentDoc,
      { preset: 'word-highlight' },
      lookup(new Map([[M, RECORDING]])),
      counter(),
    );
    expect(latin.warnings.join(' ')).not.toMatch(/shapes or orders/);
  });

  it.each(['\t', '\n'])('warns that %j prevents a word highlight', async (separator) => {
    currentDoc = cutRecording();
    const transcript = transcriptOf(M, spoken(`hello${separator}there again`));
    const plan = await planCaptions(
      currentDoc,
      { preset: 'word-highlight' },
      lookup(new Map([[M, transcript]])),
      counter(),
    );
    expect(plan.warnings).toContainEqual(
      expect.stringMatching(/tabs or line breaks.*drawn without the word highlight/),
    );
  });

  it('warns when one clip has more highlighted words than export highlights', async () => {
    const long = (words: number) =>
      applyOps(emptyComposition(), [
        { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
        {
          op: 'addClip',
          trackId: 'v0',
          clip: mediaClip({
            id: 'a',
            mediaId: M,
            sourceInSec: 0,
            sourceOutSec: words * 0.4,
            startSec: 0,
          }),
        },
      ]);
    const talk = (words: number) =>
      lookup(new Map([[M, transcriptOf(M, spoken(Array(words).fill('word').join(' ')))]]));
    const over = MAX_HIGHLIGHTED_WORDS + 1;
    currentDoc = long(over);
    const highlighted = await planCaptions(
      currentDoc,
      { preset: 'word-highlight' },
      talk(over),
      counter(),
    );
    expect(highlighted.warnings).toContainEqual(
      expect.stringMatching(
        new RegExp(`clip "a" have ${over} highlighted words.*drawn whole.*timeline split`),
      ),
    );
    const plain = await planCaptions(currentDoc, { preset: 'bold-yellow' }, talk(over), counter());
    expect(plain.warnings.join(' ')).not.toMatch(/drawn whole/);
    currentDoc = long(MAX_HIGHLIGHTED_WORDS);
    const fits = await planCaptions(
      currentDoc,
      { preset: 'word-highlight' },
      talk(MAX_HIGHLIGHTED_WORDS),
      counter(),
    );
    expect(fits.warnings.join(' ')).not.toMatch(/drawn whole/);
    // Counted over every caption track on the clip.
    const half = Math.ceil(over / 2);
    currentDoc = long(half);
    const first = await planCaptions(
      currentDoc,
      { preset: 'word-highlight' },
      talk(half),
      counter(),
    );
    expect(first.warnings.join(' ')).not.toMatch(/drawn whole/);
    currentDoc = applyOps(currentDoc, first.ops);
    const second = await planCaptions(
      currentDoc,
      { preset: 'word-highlight', track: 'captions-2' },
      talk(half),
      counter('second'),
    );
    expect(second.warnings).toContainEqual(
      expect.stringMatching(new RegExp(`clip "a" have ${2 * half} highlighted words`)),
    );
    // Captions on a box of their own are drawn whole, so their words don't count.
    const boxed = await planCaptions(
      currentDoc,
      { preset: 'word-highlight', track: 'captions-2', style: { background: 'black@0.6' } },
      talk(half),
      counter('boxed'),
    );
    expect(boxed.warnings.join(' ')).not.toMatch(/highlighted words/);
  });

  it("warns for the picture a J-cut holds over the next clip's captions", async () => {
    // "a" says MAX - 2 words; its picture holds 1 s into "b", under b's first caption.
    const own = MAX_HIGHLIGHTED_WORDS - 2;
    currentDoc = applyOps(emptyComposition(), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({
          id: 'a',
          mediaId: M,
          sourceInSec: 0,
          sourceOutSec: own * 0.4,
          startSec: 0,
        }),
      },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: {
          ...mediaClip({
            id: 'b',
            mediaId: M,
            sourceInSec: 160,
            sourceOutSec: 164,
            startSec: own * 0.4,
          }),
          pictureOffsetSec: 1,
        },
      },
    ]);
    const talk = lookup(new Map([[M, transcriptOf(M, spoken(Array(500).fill('word').join(' ')))]]));
    const all = await planCaptions(currentDoc, { preset: 'word-highlight' }, talk, counter());
    expect(all.warnings).toContainEqual(
      expect.stringMatching(new RegExp(`clip "a" have ${own + 3} highlighted words`)),
    );
    // Captioning "b" alone warns for the picture its captions start under.
    currentDoc = applyOps(currentDoc, all.ops);
    const b = await planCaptions(
      currentDoc,
      { clipId: 'b', preset: 'word-highlight' },
      talk,
      counter('b'),
    );
    expect(b.warnings).toContainEqual(expect.stringMatching(/clip "a" have \d+ highlighted words/));
  });

  it('warns that captions on a box of their own are drawn without the word highlight', async () => {
    currentDoc = cutRecording();
    const transcripts = lookup(new Map([[M, RECORDING]]));
    const boxed = await planCaptions(
      currentDoc,
      { preset: 'word-highlight', style: { background: 'black@0.6' } },
      transcripts,
      counter(),
    );
    expect(boxed.warnings).toContainEqual(
      expect.stringMatching(/on a box of their own are drawn without the word highlight/),
    );
    const plain = await planCaptions(
      currentDoc,
      { preset: 'word-highlight' },
      transcripts,
      counter(),
    );
    expect(plain.warnings.join(' ')).not.toMatch(/box of their own/);
  });

  it('spreads word-box words by the box padding, so fewer may fit a line', async () => {
    const vertical = applyOps(cutRecording(), [{ op: 'setCanvas', width: 1080, height: 1920 }]);
    const lines = async (verb: Record<string, unknown>) =>
      (
        await lowerVerb(vertical, { verb: 'caption_speech', clipId: 'a', ...verb }, verbCtx())
      ).flatMap((op) => (op.op === 'addClip' && op.clip.kind === 'text' ? [op.clip.text] : []));
    // The same font, outline and side margins, so only the gaps differ: at
    // some sizes a line that fits word-highlight is too wide for word-box.
    const outline = { width: 10, color: 'black' };
    let narrower = 0;
    for (let fontSize = 60; fontSize <= 140; fontSize++) {
      const plain = await lines({ style: 'word-highlight', fontSize, outline });
      const boxed = await lines({ style: 'word-box', fontSize, outline });
      expect(boxed.length).toBeGreaterThanOrEqual(plain.length);
      if (boxed.length > plain.length) narrower++;
    }
    expect(narrower).toBeGreaterThan(0);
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

    it('refuses a --style with no name before changing the captions', async () => {
      await writeComposition(cutRecording());
      for (const args of [
        ['captions', '--style'],
        ['captions', '--style', ''],
      ]) {
        await expect(runTimeline(args)).rejects.toThrow(
          /^--style needs a value\. Usage: clip timeline captions .*\[--style bold-yellow\|clean-box\|/,
        );
      }
      await expect(runTimeline(['captions', '--style', 'bold'])).rejects.toThrow(
        '--style must be one of bold-yellow, clean-box, word-highlight, sentence-highlight, word-box, one-word, got "bold".',
      );
      for (const args of [
        ['captions', '--outline', '0'],
        ['captions', '--outline', '6,black,red'],
        ['captions', '--shadow', '4'],
        ['captions', '--shadow', '4,4,black,red'],
      ]) {
        await expect(runTimeline(args)).rejects.toThrow(/^--(outline|shadow) takes /);
      }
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
    // word-highlight in sentence case: lighter and larger, with the same
    // outline, shadow and yellow word.
    expect(captionLook('sentence-highlight', vertical)).toEqual({
      maxWords: 3,
      style: {
        fontFamily: 'Montserrat',
        fontWeight: 800,
        fontSize: 84,
        color: 'white',
        background: null,
        uppercase: false,
        outline: { width: 7, color: 'black' },
        shadow: { x: 0, y: 6, color: 'black@0.55' },
        highlight: { color: '#FFE600' },
      },
    });
    expect({
      ...captionLook('sentence-highlight', vertical).style,
      fontWeight: 900,
      fontSize: 78,
      uppercase: true,
    }).toEqual(captionLook('word-highlight', vertical).style);
    const small = emptyComposition({ width: 720, height: 1280 });
    expect(captionLook('bold-yellow', small).style).toMatchObject({
      fontSize: 49,
      outline: { width: 4 },
      shadow: { x: 4, y: 4 },
    });
    expect(captionLook('clean-box', landscape).style.fontSize).toBe(54);
    // Landscape text keeps 40 px from the edges, more where its drawing reaches further.
    expect(defaultCaptionStyle(landscape, captionLook('clean-box', landscape).style).margin).toBe(
      undefined,
    );
    const shadow = { x: 0, y: 62, color: 'black' };
    expect(defaultCaptionStyle(landscape, { background: null, shadow }).margin).toEqual({
      x: 40,
      y: 62,
    });
    // A shadow falling away from the anchored edge needs no more room there.
    const up = { x: 0, y: -62, color: 'black' };
    expect(defaultCaptionStyle(landscape, { background: null, shadow: up }).margin).toBe(undefined);
    expect(
      defaultCaptionStyle(landscape, { background: null, shadow: up, anchor: 'top-center' }).margin,
    ).toEqual({ x: 40, y: 62 });
    const eightK = emptyComposition({ width: 7680, height: 4320 });
    expect(defaultCaptionStyle(eightK, captionLook('clean-box', eightK).style).margin).toEqual({
      x: 72,
      y: 72,
    });
    // Scaled up for a big canvas, a look stays inside the style's limits.
    const huge = emptyComposition({ width: 20000, height: 20000 });
    const bold = captionLook('bold-yellow', huge).style;
    expect(bold).toMatchObject({ outline: { width: 40 }, shadow: { x: 100, y: 100 } });
    expect(captionLook('clean-box', huge).style.padding).toBe(200);
    expect(() => TextStyleSchema.parse(bold)).not.toThrow();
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

describe('captionFonts', () => {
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
    const widths = captionFonts()('WOW');
    expect(widths?.(0x57)).toBeCloseTo(1.5, 6);
    expect(widths?.(0x4f)).toBeCloseTo(0.64, 6);
  });

  it('says when no font has the glyphs, so planning can break the line first', () => {
    // U+10FFFE is unassigned: no font on any system has a glyph for it.
    expect(captionFonts()('\u{10FFFE}')).toBeNull();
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

  describe('when one font covers Latin and Hebrew', () => {
    beforeEach(async () => {
      const font = join(dir, 'latin-hebrew.ttf');
      await writeFile(
        font,
        metricFont([
          [0x20, 0x7e, 0.5],
          [0x5d0, 0x5ea, 0.5],
        ]),
      );
      process.env.MAKEMYCLIP_FALLBACK_FONT = font;
      currentDoc = cutRecording();
    });

    it('keeps a greedy break when moving it would lose Latin word highlights', async () => {
      const transcript = transcriptOf(M, [
        word(0, 'really', 0, 0.4),
        word(1, 'שלום', 0.78, 0.84),
        word(2, 'cc', 0.8, 1.15),
        word(3, 'dd', 1.2, 1.55),
      ]);
      const plan = await planCaptions(
        currentDoc,
        {
          clipId: 'a',
          preset: 'word-highlight',
          style: { fontSize: 200, fontFamily: undefined, fontWeight: 400 },
        },
        lookup(new Map([[M, transcript]])),
        counter(),
      );
      expect(applyOps(currentDoc, plan.ops).tracks[1]?.clips).toMatchObject([
        { text: 'really שלום', startSec: 0, durationSec: 0.8 },
        {
          text: 'cc dd',
          startSec: 0.8,
          words: [
            { text: 'cc', startSec: 0 },
            { text: 'dd', startSec: 0.4 },
          ],
        },
      ]);
    });

    it('balances plain captions without penalizing mixed scripts', async () => {
      const words = spoken('שלום my friends old and new').map((w) => ({
        ...w,
        startSec: w.startSec * 0.75,
        endSec: w.endSec * 0.75,
      }));
      const plan = await planCaptions(
        currentDoc,
        { clipId: 'a', maxWords: 5 },
        lookup(new Map([[M, transcriptOf(M, words)]])),
        counter(),
      );
      expect(applyOps(currentDoc, plan.ops).tracks[1]?.clips).toMatchObject([
        { text: 'שלום my friends old' },
        { text: 'and new' },
      ]);
    });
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

describe('captions no single font can draw', () => {
  let dir: string;
  let saved: string | undefined;
  /** A private-use character only the fallback font has: no system font maps it. */
  const ONLY_FALLBACK = '\u{100000}';

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mmc-caption-coverage-'));
    saved = process.env.MAKEMYCLIP_FALLBACK_FONT;
    process.env.MAKEMYCLIP_FALLBACK_FONT = join(dir, 'private-use.ttf');
    await writeFile(process.env.MAKEMYCLIP_FALLBACK_FONT, metricFont([[0x100000, 0x100000, 1]]));
  });

  afterEach(async () => {
    if (saved === undefined) delete process.env.MAKEMYCLIP_FALLBACK_FONT;
    else process.env.MAKEMYCLIP_FALLBACK_FONT = saved;
    await rm(dir, { recursive: true, force: true });
  });

  it('start a new caption where no font could draw the longer line', () => {
    // A font for Latin and 😀, another for Cyrillic, none for both.
    const fontFor = (text: string): null | undefined =>
      /😀/u.test(text) && /\p{Script=Cyrillic}/u.test(text) ? null : undefined;
    const words = spoken('hello 😀 Москва дом');
    expect(
      groupCaptions(words, 10, 7, Number.POSITIVE_INFINITY, fontFor).map((c) => c.text),
    ).toEqual(['hello 😀', 'Москва дом']);
    // A line no font draws even alone isn't split further: export refuses it either way.
    const none = (text: string): null | undefined => (/😀/u.test(text) ? null : undefined);
    expect(groupCaptions(words, 10, 7, Number.POSITIVE_INFINITY, none).map((c) => c.text)).toEqual([
      'hello',
      '😀 Москва дом',
    ]);
  });

  it('start a frame later when the words start within one', () => {
    const fontFor = (text: string): null | undefined =>
      /😀/u.test(text) && /\p{Script=Cyrillic}/u.test(text) ? null : undefined;
    const words = [word(0, '😀', 1, 1.3), word(1, 'дом', 1, 1.6), word(2, '😀', 1.01, 1.5)];
    expect(
      groupCaptions(words, 5, 7, Number.POSITIVE_INFINITY, fontFor, captionFrameMs(30)),
    ).toMatchObject([
      { text: '😀', startSec: 1, endSec: 1.034 },
      { text: 'дом', startSec: 1.034, endSec: 1.068 },
      { text: '😀', startSec: 1.068, endSec: 1.9 },
    ]);
    // Too near the clip's end for a frame each, the break falls at the word,
    // since no font could draw the two together.
    const late = [word(0, '😀', 4.933, 4.96), word(1, 'дом', 4.96, 5)];
    expect(
      groupCaptions(late, 5, 1, Number.POSITIVE_INFINITY, fontFor, captionFrameMs(30)),
    ).toMatchObject([
      { text: '😀', startSec: 4.933, endSec: 4.96 },
      { text: 'дом', startSec: 4.96, endSec: 5 },
    ]);
    // A millisecond after the caption before, for words that start together
    // or behind a caption a frame later.
    const frame = captionFrameMs(30);
    const together = [word(0, '😀', 4.99, 5), word(1, 'дом', 4.99, 5)];
    expect(groupCaptions(together, 5, 7, Number.POSITIVE_INFINITY, fontFor, frame)).toMatchObject([
      { text: '😀', startSec: 4.99, endSec: 4.991 },
      { text: 'дом', startSec: 4.991, endSec: 5 },
    ]);
    const chain = [word(0, 'hi', 4, 4.01), word(1, '😀', 4.01, 4.034), word(2, 'дом', 4.034, 4.09)];
    const scripts = (text: string): null | undefined =>
      [/[a-z]/u, /😀/u, /\p{Script=Cyrillic}/u].filter((re) => re.test(text)).length > 1
        ? null
        : undefined;
    expect(groupCaptions(chain, 4.09, 7, Number.POSITIVE_INFINITY, scripts, frame)).toMatchObject([
      { text: 'hi', startSec: 4, endSec: 4.034 },
      { text: '😀', startSec: 4.034, endSec: 4.035 },
      { text: 'дом', startSec: 4.035, endSec: 4.09 },
    ]);
    // Within 2 ms of the clip's end, the words stay together, and export
    // names the caption it has no font for.
    const last = [word(0, '😀', 4.999, 5), word(1, 'дом', 4.999, 5)];
    expect(groupCaptions(last, 5, 7, Number.POSITIVE_INFINITY, fontFor, frame)).toMatchObject([
      { text: '😀 дом', startSec: 4.999, endSec: 5 },
    ]);
  });

  it('are planned so export finds a font for every caption', async () => {
    currentDoc = applyOps(emptyComposition(), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M, sourceInSec: 0, sourceOutSec: 10, startSec: 0 }),
      },
    ]);
    const words = transcriptOf(M, spoken(`hello ${ONLY_FALLBACK} there`));
    const plan = await planCaptions(currentDoc, {}, lookup(new Map([[M, words]])), counter());
    const texts = (applyOps(currentDoc, plan.ops).tracks[1]?.clips ?? []).flatMap((c) =>
      c.kind === 'text' ? [c.text] : [],
    );
    expect(texts).toEqual(['hello', ONLY_FALLBACK, 'there']);
    for (const text of texts) expect(() => fontFileFor(text, { always: true })).not.toThrow();
  });
});
