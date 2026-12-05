import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildSpeechAudioArgs } from '../src/ffmpeg/args/speech-audio.js';
import type { MediaInfo } from '../src/timeline/compile.js';
import { emptyComposition } from '../src/timeline/composition.js';
import { applyOps, mediaClip, textClip, videoTrack } from '../src/timeline/ops.js';
import type { MediaId } from '../src/timeline/schema.js';
import {
  clipWords,
  findRetakes,
  planWordCut,
  planWordCutInPauses,
  type SourceLevels,
  storedTranscriptForClip,
  type Transcript,
  TranscriptError,
  transcribeClip,
  transcribeMedia,
  transcriptIdOf,
  transcriptPath,
} from '../src/timeline/transcript.js';
import {
  buildWhisperArgs,
  parseWhisperJson,
  resolveWhisper,
  runWhisper,
  TranscriptionUnavailableError,
  WhisperLanguageSchema,
} from '../src/transcribe/whisper.js';
import { WorkspaceBoundaryError } from '../src/workspace.js';

const M = 'm_aaaaaaaaaaaa' as MediaId;

let workspace: string;
const saved: Record<string, string | undefined> = {};
const ENV = ['MAKEMYCLIP_WORKSPACE', 'MAKEMYCLIP_WHISPER_MODEL', 'MAKEMYCLIP_WHISPER_PATH'];

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'mmc-transcript-'));
  for (const key of ENV) saved[key] = process.env[key];
  process.env.MAKEMYCLIP_WORKSPACE = workspace;
  delete process.env.MAKEMYCLIP_WHISPER_MODEL;
  delete process.env.MAKEMYCLIP_WHISPER_PATH;
});

afterEach(async () => {
  for (const key of ENV) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  await rm(workspace, { recursive: true, force: true });
});

// whisper.cpp 1.9.5 `-ml 1 -sow -oj` output for synthetic speech (macOS `say`).
const WHISPER_JSON = {
  params: { model: 'models/ggml-tiny.en.bin', language: 'en', translate: false },
  result: { language: 'en' },
  transcription: [
    {
      timestamps: { from: '00:00:00,000', to: '00:00:00,040' },
      offsets: { from: 0, to: 40 },
      text: '',
    },
    {
      timestamps: { from: '00:00:00,040', to: '00:00:00,360' },
      offsets: { from: 40, to: 360 },
      text: ' Hello',
    },
    {
      timestamps: { from: '00:00:00,360', to: '00:00:01,080' },
      offsets: { from: 360, to: 1080 },
      text: ' there,',
    },
    {
      timestamps: { from: '00:00:01,080', to: '00:00:01,350' },
      offsets: { from: 1080, to: 1350 },
      text: ' this',
    },
  ],
};

describe('whisper.cpp', () => {
  it('asks for one word per segment as JSON, nothing printed', () => {
    expect(
      buildWhisperArgs({
        model: '/m/base.bin',
        input: '/w/a.wav',
        outBase: '/w/a',
        language: 'auto',
      }),
    ).toEqual([
      '-m',
      '/m/base.bin',
      '-f',
      '/w/a.wav',
      '-l',
      'auto',
      '-ml',
      '1',
      '-sow',
      '-oj',
      '-of',
      '/w/a',
      '-np',
    ]);
  });

  it('parses words in seconds, dropping empty segments', () => {
    expect(parseWhisperJson(WHISPER_JSON)).toEqual({
      language: 'en',
      words: [
        { text: 'Hello', startSec: 0.04, endSec: 0.36 },
        { text: 'there,', startSec: 0.36, endSec: 1.08 },
        { text: 'this', startSec: 1.08, endSec: 1.35 },
      ],
    });
  });

  it('is unavailable, with setup steps, until a model is configured', async () => {
    expect(() => resolveWhisper()).toThrow(TranscriptionUnavailableError);
    expect(() => resolveWhisper()).toThrow(/brew install whisper-cpp/);
    expect(() => resolveWhisper('/nope/ggml.bin')).toThrow(/does not exist/);
    const model = join(workspace, 'ggml-tiny.en.bin');
    await writeFile(model, 'x');
    process.env.MAKEMYCLIP_WHISPER_MODEL = model;
    // An installed whisper-cli resolves to its full path (Homebrew's on a Mac).
    expect(resolveWhisper()).toEqual({
      binary: expect.stringMatching(/whisper-cli(\.exe)?$/),
      model,
    });
    process.env.MAKEMYCLIP_WHISPER_PATH = '/opt/whisper/bin/whisper-cli';
    expect(resolveWhisper().binary).toBe('/opt/whisper/bin/whisper-cli');
  });

  it('turns a missing binary into the setup error', async () => {
    await expect(runWhisper(join(workspace, 'no-whisper'), [])).rejects.toBeInstanceOf(
      TranscriptionUnavailableError,
    );
  });

  it('accepts language codes and auto, nothing else', () => {
    expect(WhisperLanguageSchema.parse('en')).toBe('en');
    expect(WhisperLanguageSchema.parse('auto')).toBe('auto');
    expect(() => WhisperLanguageSchema.parse('-m')).toThrow();
    expect(() => WhisperLanguageSchema.parse('english')).toThrow();
  });

  it('extracts the first audio stream as 16 kHz mono WAV', () => {
    expect(buildSpeechAudioArgs({ input: '/w/talk.mp4', output: '/w/a.wav' })).toEqual([
      ...['-y', '-hide_banner', '-loglevel', 'error', '-i', '/w/talk.mp4', '-map', '0:a:0'],
      ...['-af', 'aresample=async=1:first_pts=0'],
      ...['-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', '/w/a.wav'],
    ]);
  });
});

const transcript = (words: Transcript['words']): Transcript => ({
  version: 1,
  mediaId: M,
  language: 'en',
  source: 'whisper-cpp',
  model: 'ggml-tiny.en.bin',
  modelKey: '',
  requestedLanguage: 'auto',
  sourceSize: 0,
  sourceMtimeMs: 0,
  words,
});

const word = (index: number, text: string) => ({ index, text, startSec: index, endSec: index + 1 });

describe('findRetakes', () => {
  it('finds a phrase said twice in a row and reports the earlier take', () => {
    const words = [
      'So,',
      'today',
      'I',
      'want',
      'to',
      'show,',
      'I',
      'want',
      'to',
      'show',
      'you',
    ].map((t, i) => word(i, t));
    expect(findRetakes(words)).toEqual([{ fromIndex: 2, toIndex: 5, text: 'I want to show,' }]);
  });

  it('ignores a single repeated word, and matches across case and punctuation', () => {
    expect(findRetakes(['very', 'very', 'good'].map((t, i) => word(i, t)))).toEqual([]);
    expect(findRetakes(['no', 'no', 'no', 'no'].map((t, i) => word(i, t)))).toEqual([]);
    expect(findRetakes(['very', 'very', 'very', 'very', 'good'].map((t, i) => word(i, t)))).toEqual(
      [],
    );
    expect(findRetakes(['The', 'plan.', 'the', 'plan', 'works'].map((t, i) => word(i, t)))).toEqual(
      [{ fromIndex: 0, toIndex: 1, text: 'The plan.' }],
    );
  });

  it('keeps the transcript index of each word', () => {
    const words = [word(40, 'go'), word(41, 'now'), word(42, 'go'), word(43, 'now')];
    expect(findRetakes(words)).toEqual([{ fromIndex: 40, toIndex: 41, text: 'go now' }]);
  });
});

describe('planWordCut', () => {
  const t = transcript([
    { text: 'So,', startSec: 0, endSec: 0.4 },
    { text: 'today', startSec: 0.4, endSec: 0.8 },
    { text: 'I', startSec: 0.8, endSec: 1 },
    { text: 'want', startSec: 1, endSec: 1.4 },
    { text: 'more', startSec: 1.4, endSec: 2 },
  ]);
  const MEDIA = new Map<MediaId, MediaInfo>([[M, { path: '/ws/talk.mp4', hasAudio: true }]]);
  const clip = mediaClip({ id: 'c', mediaId: M, sourceOutSec: 2, startSec: 0 });
  let n = 0;
  const mint = () => `n${++n}`;
  const plan = (c: typeof clip, ranges: { fromIndex: number; toIndex: number }[]) =>
    planWordCut(
      applyOps(emptyComposition(), [
        { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
        { op: 'addClip', trackId: 'v0', clip: c },
      ]),
      c,
      t,
      ranges,
      { media: MEDIA, mintId: mint },
    );

  it('keeps the rest of the clip around the cut words', () => {
    expect(plan(clip, [{ fromIndex: 2, toIndex: 3 }])).toEqual({
      op: 'silenceCut',
      clipId: 'c',
      keepRegions: [
        { sourceInSec: 0, sourceOutSec: 0.8 },
        { sourceInSec: 1.4, sourceOutSec: 2 },
      ],
      newClipIds: ['n1'],
    });
  });

  it('merges overlapping ranges and clips them to the clip window', () => {
    const trimmed = { ...clip, sourceInSec: 0.4 };
    const ranges = [
      { fromIndex: 0, toIndex: 1 },
      { fromIndex: 1, toIndex: 2 },
    ];
    expect(plan(trimmed, ranges)).toMatchObject({
      keepRegions: [{ sourceInSec: 1, sourceOutSec: 2 }],
      newClipIds: [],
    });
  });

  it('returns null for words outside the clip, and refuses to cut everything', () => {
    const early = { ...clip, sourceInSec: 1.4 };
    expect(plan(early, [{ fromIndex: 0, toIndex: 1 }])).toBeNull();
    expect(() => plan(clip, [{ fromIndex: 0, toIndex: 4 }])).toThrow(/remove the clip/);
    expect(() => plan(clip, [{ fromIndex: 3, toIndex: 9 }])).toThrow(TranscriptError);
  });

  it('refuses a cut that leaves the clip shorter than its incoming transition', () => {
    const after = { ...clip, startSec: 2 };
    const comp = applyOps(emptyComposition(), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M, sourceOutSec: 2, startSec: 0 }),
      },
      { op: 'addClip', trackId: 'v0', clip: after },
      {
        op: 'addTransition',
        trackId: 'v0',
        transition: { afterClipId: 'a', kind: 'fade', durationSec: 0.5 },
      },
    ]);
    const cut = (fromIndex: number, toIndex: number) =>
      planWordCut(comp, after, t, [{ fromIndex, toIndex }], { media: MEDIA, mintId: mint });
    expect(() => cut(1, 4)).toThrow(/stop the timeline from exporting/);
    expect(cut(3, 3)).toMatchObject({ op: 'silenceCut', clipId: 'c' });
  });
});

describe('planWordCutInPauses', () => {
  const MEDIA = new Map<MediaId, MediaInfo>([[M, { path: '/ws/talk.mp4', hasAudio: true }]]);
  /** A source whose voice runs over the given stretches and is room tone
   *  elsewhere, measured as `measureSpeechLevels` would around a time. */
  const voiced = (voice: [number, number][], calls: number[] = []): SourceLevels => {
    return async (aroundSec) => {
      calls.push(aroundSec);
      const fromSec = Math.max(0, aroundSec - 1.5);
      const frames = Math.round((aroundSec + 1 - fromSec) / 0.01);
      const db = Array.from({ length: frames }, (_, i) => {
        const at = Math.round((fromSec + i * 0.01) * 1000) / 1000;
        return voice.some(([a, b]) => at >= a && at < b) ? -20 : -60;
      });
      return { fromSec, frameSec: 0.01, db };
    };
  };
  const cut = (
    words: { text: string; startSec: number; endSec: number }[],
    ranges: { fromIndex: number; toIndex: number }[],
    levels: SourceLevels,
    warnings: string[] = [],
    outSec?: number,
  ) => {
    const end = words[words.length - 1]?.endSec ?? 0;
    const c = mediaClip({ id: 'c', mediaId: M, sourceOutSec: outSec ?? end + 0.5, startSec: 0 });
    const comp = applyOps(emptyComposition(), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      { op: 'addClip', trackId: 'v0', clip: c },
    ]);
    return planWordCutInPauses(comp, c, transcript(words), ranges, {
      media: MEDIA,
      mintId: (() => {
        let n = 0;
        return () => `n${++n}`;
      })(),
      levels,
      warn: (m) => warnings.push(m),
    });
  };
  // whisper.cpp's timing: each pause goes to the word before it, and each
  // sentence's first word starts 0.2 s after its voice.
  const sentences = [
    { text: 'First', startSec: 0.5, endSec: 0.9 },
    { text: 'one.', startSec: 0.9, endSec: 2.3 },
    { text: 'Second', startSec: 2.3, endSec: 2.7 },
    { text: 'one.', startSec: 2.7, endSec: 3.95 },
    { text: 'Third', startSec: 3.95, endSec: 4.4 },
    { text: 'one.', startSec: 4.4, endSec: 5 },
  ];
  const sentenceVoice: [number, number][] = [
    [0.5, 1.6],
    [2.1, 3.2],
    [3.8, 5],
  ];

  it("cuts a sentence from the pause before it to 0.1 s before the next one's voice", async () => {
    const warnings: string[] = [];
    const op = await cut(
      sentences,
      [{ fromIndex: 2, toIndex: 3 }],
      voiced(sentenceVoice),
      warnings,
    );
    // The transcript would cut 2.3–3.95: the second sentence's first 0.2 s
    // kept, the third's first 0.15 s lost.
    expect(op).toMatchObject({
      keepRegions: [
        { sourceInSec: 0, sourceOutSec: 2 },
        { sourceInSec: 3.7, sourceOutSec: 5.5 },
      ],
    });
    expect(warnings).toEqual([]);
  });

  it('moves the end of a retake to the pause before the restart, not edges inside a sentence', async () => {
    const calls: number[] = [];
    const words = [
      { text: 'So', startSec: 0.2, endSec: 0.4 },
      { text: 'I', startSec: 0.4, endSec: 0.55 },
      { text: 'want', startSec: 0.55, endSec: 1.45 },
      { text: 'I', startSec: 1.45, endSec: 1.6 },
      { text: 'want', startSec: 1.6, endSec: 1.9 },
      { text: 'to', startSec: 1.9, endSec: 2.1 },
      { text: 'go.', startSec: 2.1, endSec: 2.4 },
    ];
    const voice: [number, number][] = [
      [0.2, 1],
      [1.3, 2.4],
    ];
    const op = await cut(
      words,
      findRetakes(words.map((w, index) => ({ ...w, index }))),
      voiced(voice, calls),
    );
    expect(op).toMatchObject({
      keepRegions: [
        { sourceInSec: 0, sourceOutSec: 0.4 },
        { sourceInSec: 1.2, sourceOutSec: 2.9 },
      ],
    });
    // "So I" runs on, so the start stays at "I" and isn't measured.
    expect(calls).toEqual([1.45]);
  });

  it('keeps 60 ms of a short pause on the kept side', async () => {
    const words = [
      { text: 'One.', startSec: 0, endSec: 1.2 },
      { text: 'Two.', startSec: 1.2, endSec: 2.5 },
      { text: 'Three.', startSec: 2.5, endSec: 3.4 },
    ];
    const voice: [number, number][] = [
      [0, 1],
      [1.08, 2],
      [2.6, 3.4],
    ];
    expect(await cut(words, [{ fromIndex: 1, toIndex: 1 }], voiced(voice))).toMatchObject({
      keepRegions: [
        { sourceInSec: 0, sourceOutSec: 1.06 },
        { sourceInSec: 2.5, sourceOutSec: 3.9 },
      ],
    });
  });

  it('ends a cut past the middle of a last word whisper placed in the pause, so it stays cut', async () => {
    const words = [
      { text: 'Start.', startSec: 0, endSec: 1.55 },
      { text: 'Middle', startSec: 1.55, endSec: 2.1 },
      { text: 'part.', startSec: 2.6, endSec: 3.2 },
      { text: 'End.', startSec: 3.2, endSec: 4 },
    ];
    const voice: [number, number][] = [
      [0, 1],
      [1.5, 2.5],
      [3, 4],
    ];
    const op = await cut(words, [{ fromIndex: 1, toIndex: 2 }], voiced(voice));
    expect(op).toMatchObject({
      keepRegions: [
        { sourceInSec: 0, sourceOutSec: 1.4 },
        { sourceInSec: 2.901, sourceOutSec: 4.5 },
      ],
    });
    const kept = mediaClip({
      id: 'k',
      mediaId: M,
      sourceInSec: 2.901,
      sourceOutSec: 4.5,
      startSec: 0,
    });
    expect(clipWords(transcript(words), kept).map((w) => w.text)).toEqual(['End.']);
  });

  it('keeps the transcript edges where the audio shows no pause, and says so', async () => {
    const words = [
      { text: 'One.', startSec: 0, endSec: 1 },
      { text: 'Two.', startSec: 1, endSec: 2 },
      { text: 'Three.', startSec: 2, endSec: 3 },
    ];
    const warnings: string[] = [];
    const op = await cut(words, [{ fromIndex: 1, toIndex: 1 }], voiced([[0, 3.5]]), warnings);
    expect(op).toMatchObject({
      keepRegions: [
        { sourceInSec: 0, sourceOutSec: 1 },
        { sourceInSec: 2, sourceOutSec: 3.5 },
      ],
    });
    expect(warnings).toEqual([
      expect.stringMatching(/^Words 1\.\.1: no clear pause before "Two\.".*end of "One\."/),
      expect.stringMatching(/^Words 1\.\.1: no clear pause after "Two\.".*start of "Three\."/),
    ]);
  });

  describe('a gap the transcript shows after the cut', () => {
    const words = (nextSec: number) => [
      { text: 'One.', startSec: 0, endSec: 1 },
      { text: 'Two.', startSec: 1, endSec: 2 },
      { text: 'Three.', startSec: nextSec, endSec: nextSec + 1 },
    ];

    it('ends the cut 0.1 s before the next voice when one read hears the gap', async () => {
      const voice: [number, number][] = [
        [0, 0.9],
        [1.1, 1.9],
        [3.4, 4.5],
      ];
      expect(await cut(words(3.5), [{ fromIndex: 1, toIndex: 1 }], voiced(voice))).toMatchObject({
        keepRegions: [
          { sourceInSec: 0, sourceOutSec: 1 },
          { sourceInSec: 3.3, sourceOutSec: 5 },
        ],
      });
    });

    it('keeps sound in the gap', async () => {
      const calls: number[] = [];
      const voice: [number, number][] = [
        [0, 0.9],
        [1.1, 1.9],
        [2.3, 2.8],
        [3.4, 4.5],
      ];
      expect(
        await cut(words(3.5), [{ fromIndex: 1, toIndex: 1 }], voiced(voice, calls)),
      ).toMatchObject({
        keepRegions: [
          { sourceInSec: 0, sourceOutSec: 1 },
          { sourceInSec: 2.2, sourceOutSec: 5 },
        ],
      });
      expect(calls).toEqual([1, 3.5, 2]);
    });

    it('keeps a long gap from just past the cut words when no read hears its end', async () => {
      const voice: [number, number][] = [
        [0, 0.9],
        [1.1, 1.9],
        [5.8, 7],
      ];
      expect(await cut(words(6), [{ fromIndex: 1, toIndex: 1 }], voiced(voice))).toMatchObject({
        keepRegions: [
          { sourceInSec: 0, sourceOutSec: 1 },
          { sourceInSec: 1.96, sourceOutSec: 7.5 },
        ],
      });
    });
  });

  it('warns when whisper times the first cut word too far into the pause before it to stay cut', async () => {
    const words = [
      { text: 'Hello.', startSec: 0.2, endSec: 1 },
      { text: 'Cut', startSec: 1, endSec: 1.6 },
      { text: 'this.', startSec: 1.6, endSec: 2.2 },
      { text: 'Next.', startSec: 2.2, endSec: 2.8 },
    ];
    const voice: [number, number][] = [
      [0.2, 0.98],
      [1.3, 2],
      [2.3, 2.8],
    ];
    const warnings: string[] = [];
    expect(await cut(words, [{ fromIndex: 1, toIndex: 2 }], voiced(voice), warnings)).toMatchObject(
      {
        keepRegions: [
          { sourceInSec: 0, sourceOutSec: 1.04 },
          { sourceInSec: 2.2, sourceOutSec: 3.3 },
        ],
      },
    );
    expect(warnings).toEqual([
      expect.stringMatching(/^Words 1\.\.2: the cut starts in the pause before "Cut", but whisper/),
    ]);
  });

  it('finds a restart at whichever edge of the cut the phrase repeats across', async () => {
    const words = [
      { text: 'So', startSec: 0.2, endSec: 0.4 },
      { text: 'I', startSec: 0.4, endSec: 0.55 },
      { text: 'want', startSec: 0.55, endSec: 1.45 },
      { text: 'I', startSec: 1.45, endSec: 1.6 },
      { text: 'want', startSec: 1.6, endSec: 1.9 },
      { text: 'to', startSec: 1.9, endSec: 2.1 },
      { text: 'go.', startSec: 2.1, endSec: 2.4 },
    ];
    const voice: [number, number][] = [
      [0.2, 1],
      [1.3, 2.4],
    ];
    const firstTake: number[] = [];
    expect(
      await cut(words, [{ fromIndex: 0, toIndex: 2 }], voiced(voice, firstTake)),
    ).toMatchObject({
      keepRegions: [
        { sourceInSec: 0, sourceOutSec: 0.1 },
        { sourceInSec: 1.2, sourceOutSec: 2.9 },
      ],
    });
    expect(firstTake).toEqual([0.2, 1.45]);
    const secondTake: number[] = [];
    expect(
      await cut(words, [{ fromIndex: 3, toIndex: 4 }], voiced(voice, secondTake)),
    ).toMatchObject({
      keepRegions: [
        { sourceInSec: 0, sourceOutSec: 1.2 },
        { sourceInSec: 1.9, sourceOutSec: 2.9 },
      ],
    });
    expect(secondTake).toEqual([1.45]);
  });

  it('keeps a gap between two retakes the transcript shows apart', async () => {
    const words = ['go', 'now', 'go', 'now', 'go', 'now.'].map((text, i) => {
      const startSec = [0.2, 0.5, 10, 10.3, 11, 11.3][i] as number;
      return { text, startSec, endSec: [0.5, 1, 10.3, 10.8, 11.3, 12][i] as number };
    });
    const voice: [number, number][] = [
      [0.2, 1],
      [10, 10.8],
      [11, 12],
    ];
    const ranges = findRetakes(words.map((w, index) => ({ ...w, index })));
    expect(ranges.map((r) => [r.fromIndex, r.toIndex])).toEqual([
      [0, 1],
      [2, 3],
    ]);
    expect(await cut(words, ranges, voiced(voice))).toMatchObject({
      keepRegions: [
        { sourceInSec: 0, sourceOutSec: 0.1 },
        { sourceInSec: 1.06, sourceOutSec: 9.9 },
        { sourceInSec: 10.9, sourceOutSec: 12.5 },
      ],
    });
  });

  it('keeps footage after the last word when no voice comes back', async () => {
    const words = [
      { text: 'Keep', startSec: 0.2, endSec: 0.6 },
      { text: 'this.', startSec: 0.6, endSec: 1.6 },
      { text: 'Cut.', startSec: 1.6, endSec: 2 },
    ];
    const voice: [number, number][] = [
      [0.2, 1.2],
      [1.6, 2],
    ];
    // The read around "Cut." ends at 3 s, which is no voice coming back.
    const warnings: string[] = [];
    expect(await cut(words, [{ fromIndex: 2, toIndex: 2 }], voiced(voice), warnings)).toMatchObject(
      {
        keepRegions: [
          { sourceInSec: 0, sourceOutSec: 1.5 },
          { sourceInSec: 2.06, sourceOutSec: 2.5 },
        ],
      },
    );
    expect(warnings).toEqual([]);
  });

  it('keeps the next word on the clip after the cut where the pause allows', async () => {
    // whisper puts "I" in the pause, 0.3 s before its voice.
    const words = [
      { text: 'Drop.', startSec: 0.2, endSec: 1 },
      { text: 'I', startSec: 1, endSec: 1.2 },
      { text: 'stay.', startSec: 1.2, endSec: 2 },
    ];
    const voice: [number, number][] = [
      [0.2, 0.8],
      [1.4, 2],
    ];
    const warnings: string[] = [];
    expect(await cut(words, [{ fromIndex: 0, toIndex: 0 }], voiced(voice), warnings)).toMatchObject(
      {
        keepRegions: [
          { sourceInSec: 0, sourceOutSec: 0.1 },
          { sourceInSec: 1.099, sourceOutSec: 2.5 },
        ],
      },
    );
    expect(warnings).toEqual([]);
    const late = words.map((w, i) => (i === 1 ? { ...w, endSec: 0.94, startSec: 0.9 } : w));
    late[0] = { text: 'Drop.', startSec: 0.2, endSec: 0.9 };
    late[2] = { text: 'stay.', startSec: 0.94, endSec: 2 };
    expect(
      await cut(
        late,
        [{ fromIndex: 0, toIndex: 0 }],
        voiced([
          [0.2, 0.93],
          [1.4, 2],
        ]),
        warnings,
      ),
    ).toMatchObject({
      keepRegions: [
        { sourceInSec: 0, sourceOutSec: 0.1 },
        { sourceInSec: 0.93, sourceOutSec: 2.5 },
      ],
    });
    expect(warnings).toEqual([
      expect.stringMatching(/^Words 0\.\.0: the cut ends in the pause before "I", but whisper/),
    ]);
  });

  it('finds a restart longer than the cut', async () => {
    const calls: number[] = [];
    const words = ['we', 'need', 'to', 'go', 'we', 'need', 'to', 'go.'].map((text, i) => ({
      text,
      startSec: [0.2, 0.4, 0.6, 0.8, 1.5, 1.7, 1.9, 2.1][i] as number,
      endSec: [0.4, 0.6, 0.8, 1.5, 1.7, 1.9, 2.1, 2.4][i] as number,
    }));
    const voice: [number, number][] = [
      [0.2, 1.1],
      [1.4, 2.4],
    ];
    expect(await cut(words, [{ fromIndex: 2, toIndex: 3 }], voiced(voice, calls))).toMatchObject({
      keepRegions: [
        { sourceInSec: 0, sourceOutSec: 0.6 },
        { sourceInSec: 1.3, sourceOutSec: 2.9 },
      ],
    });
    expect(calls).toEqual([1.5]);
  });

  it('cuts by the transcript when the only pause it finds is before the cut words', async () => {
    // "Go." starts the clip after a silence, and its voice runs on into the next words.
    const words = [
      { text: 'Go.', startSec: 0, endSec: 0.5 },
      { text: 'on', startSec: 0.5, endSec: 1 },
      { text: 'now.', startSec: 1, endSec: 1.5 },
    ];
    const warnings: string[] = [];
    expect(
      await cut(words, [{ fromIndex: 0, toIndex: 0 }], voiced([[0.4, 1.5]]), warnings),
    ).toMatchObject({ keepRegions: [{ sourceInSec: 0.5, sourceOutSec: 2 }] });
    expect(warnings).toEqual([expect.stringMatching(/shows no speech under these words/)]);
  });

  it('keeps the clip after the cut when the next voice is past its out-point', async () => {
    const words = [
      { text: 'Keep.', startSec: 0.2, endSec: 0.9 },
      { text: 'Cut.', startSec: 0.9, endSec: 1.1 },
      { text: 'Next.', startSec: 1.9, endSec: 2.4 },
    ];
    const voice: [number, number][] = [
      [0.2, 0.7],
      [0.95, 1.1],
      [1.9, 2.4],
    ];
    expect(await cut(words, [{ fromIndex: 1, toIndex: 1 }], voiced(voice), [], 1.8)).toMatchObject({
      keepRegions: [
        { sourceInSec: 0, sourceOutSec: 0.85 },
        { sourceInSec: 1.16, sourceOutSec: 1.8 },
      ],
    });
  });

  it('keeps the word before the cut on the clip before it where the pause allows', async () => {
    // whisper puts "it." in the pause, after its voice.
    const words = [
      { text: 'Say', startSec: 0.1, endSec: 0.4 },
      { text: 'it.', startSec: 1, endSec: 1.2 },
      { text: 'Cut.', startSec: 1.2, endSec: 1.8 },
      { text: 'Next.', startSec: 1.8, endSec: 2.5 },
    ];
    const voice: [number, number][] = [
      [0.1, 0.6],
      [1.06, 1.7],
      [2, 2.5],
    ];
    const warnings: string[] = [];
    expect(await cut(words, [{ fromIndex: 2, toIndex: 2 }], voiced(voice), warnings)).toMatchObject(
      {
        keepRegions: [
          { sourceInSec: 0, sourceOutSec: 1.001 },
          { sourceInSec: 1.9, sourceOutSec: 3 },
        ],
      },
    );
    expect(warnings).toEqual([]);
  });

  it('treats only a repeated phrase as a restart', async () => {
    const calls: number[] = [];
    const words = ['Look', 'at', 'the', 'price', 'of', 'the', 'car.'].map((text, i) => ({
      text,
      startSec: i * 0.3,
      endSec: (i + 1) * 0.3,
    }));
    const op = await cut(words, [{ fromIndex: 2, toIndex: 4 }], voiced([], calls));
    expect(op).toMatchObject({
      keepRegions: [
        { sourceInSec: 0, sourceOutSec: 0.6 },
        { sourceInSec: 1.5, sourceOutSec: 2.6 },
      ],
    });
    expect(calls).toEqual([]);
  });

  it('warns when whisper times the last cut word too far into the next words to stay cut', async () => {
    const words = [
      { text: 'Hello', startSec: 0.5, endSec: 1 },
      { text: 'there.', startSec: 1, endSec: 2.2 },
      { text: 'Cut', startSec: 2.2, endSec: 2.8 },
      { text: 'this.', startSec: 2.8, endSec: 3.4 },
      { text: 'Next', startSec: 3.4, endSec: 3.7 },
      { text: 'one.', startSec: 3.7, endSec: 4 },
    ];
    const voice: [number, number][] = [
      [0.5, 1.5],
      [2, 2.7],
      [3, 4],
    ];
    const warnings: string[] = [];
    expect(await cut(words, [{ fromIndex: 2, toIndex: 3 }], voiced(voice), warnings)).toMatchObject(
      {
        keepRegions: [
          { sourceInSec: 0, sourceOutSec: 1.9 },
          { sourceInSec: 2.94, sourceOutSec: 4.5 },
        ],
      },
    );
    expect(warnings).toEqual([
      expect.stringMatching(/^Words 2\.\.3: the cut ends in the pause after "this\.", but whisper/),
    ]);
  });

  it('keeps the transcript edges of words the audio shows no voice under', async () => {
    const words = [
      { text: 'One.', startSec: 0, endSec: 1 },
      { text: 'Two.', startSec: 1.2, endSec: 1.4 },
      { text: 'Three.', startSec: 2, endSec: 3 },
    ];
    const voice: [number, number][] = [
      [0, 1],
      [2, 3],
    ];
    const warnings: string[] = [];
    expect(await cut(words, [{ fromIndex: 1, toIndex: 1 }], voiced(voice), warnings)).toMatchObject(
      {
        keepRegions: [
          { sourceInSec: 0, sourceOutSec: 1.2 },
          { sourceInSec: 1.4, sourceOutSec: 3.5 },
        ],
      },
    );
    expect(warnings).toEqual([expect.stringMatching(/shows no speech under these words/)]);
  });

  it('follows the transcript quietly without sound, and with a warning when the audio is unreadable', async () => {
    const silent = await cut(sentences, [{ fromIndex: 2, toIndex: 3 }], async () => null);
    expect(silent).toMatchObject({
      keepRegions: [
        { sourceInSec: 0, sourceOutSec: 2.3 },
        { sourceInSec: 3.95, sourceOutSec: 5.5 },
      ],
    });
    const warnings: string[] = [];
    const unread = await cut(
      sentences,
      [{ fromIndex: 2, toIndex: 3 }],
      async () => {
        throw new Error('ffmpeg failed');
      },
      warnings,
    );
    expect(unread).toEqual(silent);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/its audio couldn't be measured/);
  });
});

describe('clipWords', () => {
  const t = transcript([
    { text: 'Hello', startSec: 0.04, endSec: 0.36 },
    { text: 'there,', startSec: 0.36, endSec: 1.08 },
    { text: 'this', startSec: 1.08, endSec: 1.35 },
    { text: 'test', startSec: 3.9, endSec: 4.3 },
    { text: 'later', startSec: 5, endSec: 5.5 },
  ]);

  it("places the clip's words on the timeline, clipping words at its edges", () => {
    const clip = mediaClip({
      id: 'c',
      mediaId: M,
      sourceInSec: 0.7,
      sourceOutSec: 4,
      startSec: 10,
    });
    expect(clipWords(t, clip)).toEqual([
      { index: 1, text: 'there,', startSec: 10, endSec: 10.38 },
      { index: 2, text: 'this', startSec: 10.38, endSec: 10.65 },
      { index: 3, text: 'test', startSec: 13.2, endSec: 13.3 },
    ]);
  });

  it('leaves out a word that starts before the clip with most of it outside', () => {
    // whisper.cpp stretches "there," over the pause after it, so a cut there
    // leaves only its tail on this clip.
    const clip = mediaClip({ id: 'c', mediaId: M, sourceInSec: 1, sourceOutSec: 4, startSec: 10 });
    expect(clipWords(t, clip).map((w) => w.index)).toEqual([2, 3]);
    expect(clipWords(t, clip, { anyOverlap: true })[0]).toEqual({
      index: 1,
      text: 'there,',
      startSec: 10,
      endSec: 10.08,
    });
  });
});

describe('transcribeMedia / transcribeClip', () => {
  async function setup(): Promise<{ info: MediaInfo; model: string }> {
    const source = join(workspace, 'talk.mp4');
    await writeFile(source, 'video bytes');
    const model = join(workspace, 'ggml-tiny.en.bin');
    await writeFile(model, 'model bytes');
    process.env.MAKEMYCLIP_WHISPER_MODEL = model;
    // Any run would fail: reuse must not run whisper at all.
    process.env.MAKEMYCLIP_WHISPER_PATH = join(workspace, 'no-whisper');
    return { info: { path: source, hasAudio: true }, model };
  }

  /** A stored transcript made from the current source with `model`, asked for `language`. */
  async function store(info: MediaInfo, model: string, language: string): Promise<Transcript> {
    const source = await stat(info.path);
    const m = await stat(model);
    const stored = {
      ...transcript([{ text: 'Hello', startSec: 0, endSec: 0.3 }]),
      modelKey: `${model}:${m.size}:${m.mtimeMs}`,
      requestedLanguage: language,
      sourceSize: source.size,
      sourceMtimeMs: source.mtimeMs,
    };
    await mkdir(join(workspace, 'transcripts'), { recursive: true });
    await writeFile(transcriptPath(M), JSON.stringify(stored));
    return stored;
  }

  it('reuses the stored transcript while the file, model and language request match', async () => {
    const { info, model } = await setup();
    const stored = await store(info, model, 'auto');
    await expect(transcribeMedia(M, info)).resolves.toEqual(stored);
  });

  // A miss tries to transcribe again; with this fake source the audio
  // extraction fails, which is how these tests see that nothing was reused.
  it('transcribes again for a different model file with the same name', async () => {
    const { info, model } = await setup();
    await store(info, model, 'auto');
    const other = join(workspace, 'other');
    await mkdir(other);
    await writeFile(join(other, 'ggml-tiny.en.bin'), 'other model bytes');
    await expect(
      transcribeMedia(M, info, { model: join(other, 'ggml-tiny.en.bin') }),
    ).rejects.toThrow();
  });

  it('transcribes again when the language request changes, auto included', async () => {
    const { info, model } = await setup();
    await store(info, model, 'en');
    await expect(transcribeMedia(M, info)).rejects.toThrow();
    await store(info, model, 'auto');
    await expect(transcribeMedia(M, info, { language: 'en' })).rejects.toThrow();
  });

  it('transcribes again when the source file changes', async () => {
    const { info, model } = await setup();
    await store(info, model, 'auto');
    await writeFile(info.path, 'edited video bytes');
    await expect(transcribeMedia(M, info)).rejects.toThrow();
  });

  // The fake source fails audio extraction: one shared run fails once, so both
  // callers see the same error; the next call after it starts a new run.
  it('shares one run between concurrent requests for the same transcription', async () => {
    const { info } = await setup();
    const [a, b] = await Promise.allSettled([transcribeMedia(M, info), transcribeMedia(M, info)]);
    expect(a.status).toBe('rejected');
    expect(b.status).toBe('rejected');
    const reason = (r: PromiseSettledResult<unknown>) =>
      r.status === 'rejected' ? r.reason : undefined;
    expect(reason(b)).toBe(reason(a));
    const [c] = await Promise.allSettled([transcribeMedia(M, info)]);
    expect(reason(c)).toBeInstanceOf(Error);
    expect(reason(c)).not.toBe(reason(a));
  });

  it('edits against the stored transcript whatever made it, and only that one', async () => {
    const { info, model } = await setup();
    const comp = applyOps(emptyComposition(), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'c', mediaId: M, sourceOutSec: 1, startSec: 0 }),
      },
    ]);
    const media = new Map([[M, info]]);
    await expect(storedTranscriptForClip(comp, 'c', media)).rejects.toThrow(/no transcript yet/);

    // Made with a forced language and no model configured now: still the one used.
    const stored = await store(info, model, 'de');
    delete process.env.MAKEMYCLIP_WHISPER_MODEL;
    await expect(storedTranscriptForClip(comp, 'c', media)).resolves.toMatchObject({
      transcript: stored,
    });
    await expect(
      storedTranscriptForClip(comp, 'c', media, transcriptIdOf(stored)),
    ).resolves.toMatchObject({ transcript: stored });
    // Words read from an earlier transcript of the same file are refused.
    await expect(storedTranscriptForClip(comp, 'c', media, 'feedfacecafe')).rejects.toThrow(
      /transcribed again/,
    );

    await writeFile(info.path, 'edited video bytes');
    await expect(storedTranscriptForClip(comp, 'c', media)).rejects.toThrow(/source changed/);
  });

  it('refuses a transcripts folder that is a symlink out of the workspace', async () => {
    const { info } = await setup();
    const outside = await mkdtemp(join(tmpdir(), 'mmc-outside-'));
    try {
      await symlink(outside, join(workspace, 'transcripts'));
      await expect(transcribeMedia(M, info)).rejects.toBeInstanceOf(WorkspaceBoundaryError);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('refuses clips that have no speech to transcribe', async () => {
    const { info } = await setup();
    const comp = applyOps(emptyComposition(), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: textClip({ id: 't', text: 'hi', durationSec: 1, startSec: 0 }),
      },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'c', mediaId: M, sourceOutSec: 1, startSec: 1 }),
      },
    ]);
    const silent = new Map([[M, { ...info, hasAudio: false }]]);
    await expect(transcribeClip(comp, 'nope', silent)).rejects.toBeInstanceOf(TranscriptError);
    await expect(transcribeClip(comp, 't', silent)).rejects.toThrow(/only media clips/);
    await expect(transcribeClip(comp, 'c', silent)).rejects.toThrow(/no audio/);
    await expect(transcribeClip(comp, 'c', new Map())).rejects.toThrow(/No media registered/);
  });
});
