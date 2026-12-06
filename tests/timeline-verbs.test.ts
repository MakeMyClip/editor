import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { emptyComposition, findClip } from '../src/timeline/composition.js';
import {
  applyVerbs,
  CompositionConflictError,
  mutateComposition,
  readComposition,
  readDocOpLog,
  undoLastDocOp,
} from '../src/timeline/document-store.js';
import {
  applyOps,
  type CompositionOp,
  mediaClip,
  textClip,
  videoTrack,
} from '../src/timeline/ops.js';
import { ReframeError } from '../src/timeline/reframe.js';
import type { MediaId } from '../src/timeline/schema.js';
import { type Transcript, TranscriptError } from '../src/timeline/transcript.js';
import {
  EditableVerbSchema,
  lowerVerb,
  lowerVerbs,
  type VerbContext,
} from '../src/timeline/verbs.js';

const M = 'm_aaaaaaaaaaaa' as MediaId;
const ctx = (durationSec = 10): VerbContext => ({
  ingest: async () => ({ mediaId: M, durationSec }),
  analyzeSilence: async () => {
    throw new Error('not used');
  },
  transcript: async () => {
    throw new Error('not used');
  },
  speechLevels: async () => null,
  readTimeline: async () => {
    throw new Error('not used');
  },
  defaultTrack: 'v0',
});

type AddClipOp = Extract<CompositionOp, { op: 'addClip' }>;
const addClips = (ops: CompositionOp[]): AddClipOp[] =>
  ops.filter((o): o is AddClipOp => o.op === 'addClip');

describe('lowerVerb', () => {
  const empty = emptyComposition();

  it('add_media ingests, creates the default track, and appends a media clip', async () => {
    const ops = await lowerVerb(empty, { verb: 'add_media', path: '/a.mp4' }, ctx());
    expect(ops).toMatchObject([
      { op: 'addTrack', track: { id: 'v0' } },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: { kind: 'media', mediaId: M, sourceInSec: 0, sourceOutSec: 10, startSec: 0 },
      },
    ]);
  });

  it('add_media honors explicit start/trim/track and skips addTrack when it exists', async () => {
    const doc = applyOps(empty, [{ op: 'addTrack', track: videoTrack({ id: 'v0' }) }]);
    const ops = await lowerVerb(
      doc,
      {
        verb: 'add_media',
        path: '/a.mp4',
        track: 'v0',
        startSec: 5,
        sourceInSec: 1,
        sourceOutSec: 4,
      },
      ctx(),
    );
    expect(ops).toMatchObject([
      { op: 'addClip', clip: { sourceInSec: 1, sourceOutSec: 4, startSec: 5 } },
    ]);
    expect(ops.some((o) => o.op === 'addTrack')).toBe(false);
  });

  it('add_text lowers style and appends after the last clip by default', async () => {
    const ops = await lowerVerb(
      empty,
      { verb: 'add_text', text: 'hi', durationSec: 3, color: 'red' },
      ctx(),
    );
    expect(ops).toMatchObject([
      { op: 'addTrack', track: { id: 'v0' } },
      {
        op: 'addClip',
        clip: { kind: 'text', text: 'hi', durationSec: 3, style: { color: 'red' } },
      },
    ]);
  });

  it('text verbs take a font family and weight, and warn when the family is not installed', async () => {
    const warnings: string[] = [];
    const warned: VerbContext = { ...ctx(), warn: (w) => warnings.push(w) };
    const family = 'Not An Installed Family';
    expect(
      await lowerVerb(
        empty,
        { verb: 'add_text', text: 'hi', durationSec: 3, fontFamily: family, fontWeight: 900 },
        warned,
      ),
    ).toMatchObject([
      { op: 'addTrack' },
      { op: 'addClip', clip: { style: { fontFamily: family, fontWeight: 900 } } },
    ]);
    expect(
      await lowerVerb(
        empty,
        { verb: 'edit_text', clipId: 't1', fontFamily: null, fontWeight: null },
        warned,
      ),
    ).toEqual([{ op: 'setText', clipId: 't1', style: { fontFamily: null, fontWeight: null } }]);
    expect(warnings).toEqual([expect.stringMatching(/^Not An Installed Family isn't installed/)]);
    // An edit of a clip that keeps its family warns from the clip's own font and text.
    const styled = applyOps(empty, [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: textClip({
          id: 't1',
          text: 'hi',
          startSec: 0,
          durationSec: 2,
          style: { fontFamily: family },
        }),
      },
    ]);
    warnings.length = 0;
    await lowerVerb(styled, { verb: 'edit_text', clipId: 't1', fontWeight: 900 }, warned);
    await lowerVerb(styled, { verb: 'edit_text', clipId: 't1', color: 'red' }, warned);
    await lowerVerb(styled, { verb: 'edit_text', clipId: 't1', fontFamily: null }, warned);
    expect(warnings).toEqual([expect.stringMatching(/^Not An Installed Family isn't installed/)]);
    expect(
      EditableVerbSchema.safeParse({ verb: 'edit_text', clipId: 't1', fontWeight: 950 }).success,
    ).toBe(false);
  });

  it('edit_text with an anchor drops the baseline a card line is placed by', async () => {
    const card = applyOps(empty, [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: textClip({
          id: 't1',
          text: 'Alex Rivera',
          startSec: 0,
          durationSec: 2,
          style: { anchor: 'top-left', baselineY: 1180 },
        }),
      },
    ]);
    const ops = await lowerVerb(
      card,
      { verb: 'edit_text', clipId: 't1', anchor: 'bottom-left' },
      ctx(),
    );
    expect(ops).toEqual([
      { op: 'setText', clipId: 't1', style: { anchor: 'bottom-left', baselineY: null } },
    ]);
    const edited = applyOps(card, ops).tracks[0]?.clips[0];
    expect(edited?.kind === 'text' && edited.style).toMatchObject({ anchor: 'bottom-left' });
    expect(edited?.kind === 'text' && 'baselineY' in edited.style).toBe(false);
    // Any other edit keeps it.
    expect(await lowerVerb(card, { verb: 'edit_text', clipId: 't1', color: 'red' }, ctx())).toEqual(
      [{ op: 'setText', clipId: 't1', style: { color: 'red' } }],
    );
  });

  it('warns when new text drops the word timings a highlight follows', async () => {
    const warnings: string[] = [];
    const warned: VerbContext = { ...ctx(), warn: (w) => warnings.push(w) };
    const timed = applyOps(empty, [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: textClip({
          id: 't1',
          text: 'hi there',
          startSec: 0,
          durationSec: 2,
          words: [
            { text: 'hi', startSec: 0 },
            { text: 'there', startSec: 0.4 },
          ],
          style: { highlight: { color: 'yellow' } },
        }),
      },
    ]);
    await lowerVerb(timed, { verb: 'edit_text', clipId: 't1', text: 'hi there' }, warned);
    await lowerVerb(timed, { verb: 'edit_text', clipId: 't1', color: 'red' }, warned);
    expect(warnings).toEqual([]);
    await lowerVerb(timed, { verb: 'edit_text', clipId: 't1', text: 'hello there' }, warned);
    expect(warnings).toEqual([expect.stringMatching(/drops its word timings.*timeline captions/)]);
    // A box of its own draws the line whole, without the highlight.
    warnings.length = 0;
    await lowerVerb(timed, { verb: 'edit_text', clipId: 't1', background: null }, warned);
    expect(warnings).toEqual([]);
    await lowerVerb(timed, { verb: 'edit_text', clipId: 't1', background: 'black@0.6' }, warned);
    expect(warnings).toEqual([expect.stringMatching(/box of its own.*without the word highlight/)]);
  });

  it('text verbs take an outline, a shadow and capitals, with colors checked', async () => {
    const look = {
      outline: { width: 6, color: 'black' },
      shadow: { x: 4, y: 4, color: 'black@0.5' },
      uppercase: true,
    };
    expect(
      await lowerVerb(empty, { verb: 'add_text', text: 'hi', durationSec: 1, ...look }, ctx()),
    ).toMatchObject([{ op: 'addTrack' }, { op: 'addClip', clip: { text: 'hi', style: look } }]);
    expect(
      await lowerVerb(
        empty,
        { verb: 'edit_text', clipId: 't1', outline: null, shadow: null, uppercase: false },
        ctx(),
      ),
    ).toEqual([
      { op: 'setText', clipId: 't1', style: { outline: null, shadow: null, uppercase: false } },
    ]);
    for (const bad of [
      { outline: { width: 6, color: 'not-a-color' } },
      { outline: { width: 0, color: 'black' } },
      { shadow: { x: 500, y: 0, color: 'black' } },
    ]) {
      expect(
        EditableVerbSchema.safeParse({ verb: 'edit_text', clipId: 't1', ...bad }).success,
      ).toBe(false);
    }
  });

  it('edit verbs lower 1:1 to ops', async () => {
    expect(
      await lowerVerb(
        empty,
        { verb: 'trim', clipId: 'c1', sourceInSec: 1, sourceOutSec: 3 },
        ctx(),
      ),
    ).toEqual([{ op: 'setTrim', clipId: 'c1', sourceInSec: 1, sourceOutSec: 3 }]);
    expect(
      await lowerVerb(empty, { verb: 'move', clipId: 'c1', startSec: 2, toTrack: 'v1' }, ctx()),
    ).toEqual([{ op: 'moveClip', clipId: 'c1', startSec: 2, toTrackId: 'v1' }]);
    expect(
      await lowerVerb(
        empty,
        { verb: 'edit_text', clipId: 't1', text: 'Hi', fontSize: 72, color: 'yellow' },
        ctx(),
      ),
    ).toEqual([
      { op: 'setText', clipId: 't1', text: 'Hi', style: { fontSize: 72, color: 'yellow' } },
    ]);
    expect(await lowerVerb(empty, { verb: 'edit_text', clipId: 't1' }, ctx())).toEqual([]);
    expect(
      await lowerVerb(empty, { verb: 'edit_text', clipId: 't1', fontSize: undefined }, ctx()),
    ).toEqual([]);
    // FFmpeg would refuse an unknown color at export, so the verb refuses it now.
    expect(
      EditableVerbSchema.safeParse({ verb: 'edit_text', clipId: 't1', color: 'not-a-color' })
        .success,
    ).toBe(false);
    expect(
      EditableVerbSchema.safeParse({ verb: 'edit_text', clipId: 't1', background: null }).success,
    ).toBe(true);
    expect(
      await lowerVerb(empty, { verb: 'set_duration', clipId: 't1', durationSec: 4 }, ctx()),
    ).toEqual([{ op: 'setDuration', clipId: 't1', durationSec: 4 }]);
    expect(await lowerVerb(empty, { verb: 'remove', clipId: 'c1' }, ctx())).toEqual([
      { op: 'removeClip', clipId: 'c1' },
    ]);
    expect(await lowerVerb(empty, { verb: 'transition', afterClipId: 'c1' }, ctx())).toEqual([
      {
        op: 'addTransition',
        trackId: 'v0',
        transition: { afterClipId: 'c1', kind: 'fade', durationSec: 1 },
      },
    ]);
    expect(
      await lowerVerb(
        empty,
        { verb: 'set_transform', clipId: 'c1', scale: 2, opacity: 0.5 },
        ctx(),
      ),
    ).toEqual([{ op: 'setTransform', clipId: 'c1', transform: { scale: 2, opacity: 0.5 } }]);
    const split = await lowerVerb(empty, { verb: 'split', clipId: 'c1', atSec: 2 }, ctx());
    expect(split[0]).toMatchObject({ op: 'splitClip', clipId: 'c1', atSec: 2 });
  });
});

describe('cut_words / remove_retakes', () => {
  const clip = mediaClip({ id: 'c1', mediaId: M, sourceOutSec: 3, startSec: 0 });
  const transcript: Transcript = {
    version: 1,
    mediaId: M,
    language: 'en',
    source: 'whisper-cpp',
    model: 'ggml-tiny.en.bin',
    modelKey: '',
    requestedLanguage: 'auto',
    sourceSize: 0,
    sourceMtimeMs: 0,
    words: ['go', 'now', 'go', 'now', 'please'].map((text, i) => ({
      text,
      startSec: i * 0.5,
      endSec: i * 0.5 + 0.5,
    })),
  };
  const seenIds: (string | undefined)[] = [];
  const words = (): VerbContext => ({
    ...ctx(),
    transcript: async (_comp, _clipId, transcriptId) => {
      seenIds.push(transcriptId);
      return { clip, transcript, media: new Map() };
    },
  });

  it('cut_words lowers to a silenceCut keeping the rest of the clip', async () => {
    const ops = await lowerVerb(
      emptyComposition(),
      { verb: 'cut_words', clipId: 'c1', fromIndex: 1, toIndex: 2, transcriptId: 't1' },
      words(),
    );
    expect(ops).toEqual([
      {
        op: 'silenceCut',
        clipId: 'c1',
        keepRegions: [
          { sourceInSec: 0, sourceOutSec: 0.5 },
          { sourceInSec: 1.5, sourceOutSec: 3 },
        ],
        newClipIds: [expect.any(String)],
      },
    ]);
    expect(seenIds.at(-1)).toBe('t1');
  });

  it("cut_words measures the clip's audio at an edge it moves, and passes warnings on", async () => {
    const calls: [string, number][] = [];
    const warnings: string[] = [];
    const ops = await lowerVerb(
      emptyComposition(),
      { verb: 'cut_words', clipId: 'c1', fromIndex: 0, toIndex: 1, transcriptId: 't1' },
      {
        ...words(),
        speechLevels: async (_comp, clipId, atSec) => {
          calls.push([clipId, atSec]);
          throw new Error('ffmpeg failed');
        },
        warn: (message) => warnings.push(message),
      },
    );
    // "go now" is said again right after, so its end looks for the pause
    // before the restart; its start is the clip's own.
    expect(calls).toEqual([['c1', 1]]);
    expect(warnings).toEqual([
      expect.stringMatching(/^Words 0\.\.1: its audio couldn't be measured/),
    ]);
    expect(ops[0]).toMatchObject({ keepRegions: [{ sourceInSec: 1, sourceOutSec: 3 }] });
  });

  it('cut_words refuses words outside the clip', async () => {
    const short: VerbContext = {
      ...ctx(),
      transcript: async () => ({
        clip: { ...clip, sourceOutSec: 1 },
        transcript,
        media: new Map(),
      }),
    };
    await expect(
      lowerVerb(
        emptyComposition(),
        { verb: 'cut_words', clipId: 'c1', fromIndex: 3, toIndex: 4, transcriptId: 't1' },
        short,
      ),
    ).rejects.toBeInstanceOf(TranscriptError);
  });

  it('remove_retakes cuts the earlier take, and lowers to nothing without one', async () => {
    const ops = await lowerVerb(
      emptyComposition(),
      { verb: 'remove_retakes', clipId: 'c1' },
      words(),
    );
    expect(ops[0]).toMatchObject({
      keepRegions: [{ sourceInSec: 1, sourceOutSec: 3 }],
      newClipIds: [],
    });
    const noRepeat: VerbContext = {
      ...ctx(),
      transcript: async () => ({
        clip,
        transcript: { ...transcript, words: transcript.words.slice(1, 3) },
        media: new Map(),
      }),
    };
    expect(
      await lowerVerb(emptyComposition(), { verb: 'remove_retakes', clipId: 'c1' }, noRepeat),
    ).toEqual([]);
  });
});

describe('remove_silence', () => {
  const cutOp: CompositionOp = {
    op: 'silenceCut',
    clipId: 'c1',
    keepRegions: [
      { sourceInSec: 0, sourceOutSec: 1.6 },
      { sourceInSec: 2.9, sourceOutSec: 4.6 },
    ],
    newClipIds: ['c1b'],
  };
  const silenceCtx = (op: CompositionOp | null, seen: unknown[] = []): VerbContext => ({
    ...ctx(),
    analyzeSilence: async (_comp, clipId, sensitivity) => {
      seen.push({ clipId, sensitivity });
      return { clipId, silenceCount: op ? 2 : 0, keepRegions: [], removedSec: 0, op };
    },
  });

  it('lowers to the planned silenceCut, passing the clip and sensitivity through', async () => {
    const seen: unknown[] = [];
    const ops = await lowerVerb(
      emptyComposition(),
      { verb: 'remove_silence', clipId: 'c1', sensitivity: 0.7 },
      silenceCtx(cutOp, seen),
    );
    expect(ops).toEqual([cutOp]);
    expect(seen).toEqual([{ clipId: 'c1', sensitivity: 0.7 }]);
  });

  it('lowers to nothing when no pause was found', async () => {
    const ops = await lowerVerb(
      emptyComposition(),
      { verb: 'remove_silence', clipId: 'c1' },
      silenceCtx(null),
    );
    expect(ops).toEqual([]);
  });

  it('is an editable verb with sensitivity bounded to 0..1', () => {
    expect(EditableVerbSchema.parse({ verb: 'remove_silence', clipId: 'c1' })).toEqual({
      verb: 'remove_silence',
      clipId: 'c1',
    });
    expect(() =>
      EditableVerbSchema.parse({ verb: 'remove_silence', clipId: 'c1', sensitivity: 1.5 }),
    ).toThrow();
  });
});

describe('reframe and set_framing', () => {
  const picture = applyOps(emptyComposition(), [
    { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
    {
      op: 'addClip',
      trackId: 'v0',
      clip: mediaClip({ id: 'c1', mediaId: M, sourceOutSec: 4, startSec: 0 }),
    },
  ]);

  it('reframe lowers to the canvas change and clip positions', async () => {
    expect(await lowerVerb(picture, { verb: 'reframe', aspect: '9:16', x: 0.2 }, ctx())).toEqual([
      { op: 'setCanvas', width: 1080, height: 1920, fit: 'cover' },
      { op: 'setTransform', clipId: 'c1', transform: { x: 0.2 } },
    ]);
  });

  it('reframe refuses contain when a moving clip inherits the canvas fit', async () => {
    const cover = applyOps(picture, [{ op: 'setCanvas', width: 640, height: 360, fit: 'cover' }]);
    const pushIn = applyOps(
      cover,
      await lowerVerb(
        cover,
        { verb: 'apply_preset', preset: 'push-in', fromSec: 0, toSec: 4 },
        ctx(),
      ),
    );
    const framing = { verb: 'set_framing', clipId: 'c1' } as const;
    const inherited = applyOps(
      pushIn,
      await lowerVerb(pushIn, { ...framing, fit: 'inherit' }, ctx()),
    );
    const reframe = { verb: 'reframe', aspect: '16:9' } as const;
    const contain = { ...reframe, fit: 'contain' } as const;
    const canvasChange = [{ op: 'setCanvas', fit: 'contain' }];

    await expect(lowerVerb(inherited, contain, ctx())).rejects.toThrow(ReframeError);
    await expect(lowerVerb(inherited, contain, ctx())).rejects.toThrow(
      /Clip "c1".*fit contain.*clip timeline framing c1 --fit cover.*--reset/,
    );
    await expect(lowerVerb(inherited, { ...reframe, aspect: '1:1' }, ctx())).resolves.toEqual([
      { op: 'setCanvas', width: 360 },
    ]);
    await expect(lowerVerb(pushIn, contain, ctx())).resolves.toEqual(canvasChange);
    const reset = applyOps(
      inherited,
      await lowerVerb(inherited, { ...framing, reset: true }, ctx()),
    );
    await expect(lowerVerb(reset, contain, ctx())).resolves.toEqual(canvasChange);
  });

  it('set_framing lowers to a transform on one media clip', async () => {
    expect(
      await lowerVerb(picture, { verb: 'set_framing', clipId: 'c1', scale: 1.3, y: 0 }, ctx()),
    ).toEqual([{ op: 'setTransform', clipId: 'c1', transform: { scale: 1.3, y: 0 } }]);
  });

  it('reframe allows cover on a saved move whose zoom needs a separate edit', async () => {
    const legacy = applyOps(picture, [
      {
        op: 'setTransform',
        clipId: 'c1',
        transform: { fit: 'cover', scale: 0.8, motion: { scale: 1.3, fromSec: 0, toSec: 4 } },
      },
    ]);
    await expect(
      lowerVerb(legacy, { verb: 'reframe', aspect: '1:1', fit: 'contain' }, ctx()),
    ).resolves.toEqual([{ op: 'setCanvas', width: 1080 }]);
  });

  it.each(['push-in', 'pull-back'] as const)(
    'set_framing keeps a %s frame-filling unless it resets the move',
    async (preset) => {
      const withMove = applyOps(
        picture,
        await lowerVerb(picture, { verb: 'apply_preset', preset, fromSec: 0, toSec: 4 }, ctx()),
      );
      const verb = { verb: 'set_framing', clipId: 'c1' } as const;
      for (const fit of ['contain', 'inherit'] as const) {
        await expect(lowerVerb(withMove, { ...verb, fit }, ctx())).rejects.toThrow(ReframeError);
        await expect(lowerVerb(withMove, { ...verb, fit }, ctx())).rejects.toThrow(
          /Set it to cover .* or remove the move \(--reset\)/,
        );
      }
      await expect(lowerVerb(withMove, { ...verb, scale: 0.8 }, ctx())).rejects.toThrow(
        /Start and end the move at 1 or tighter/,
      );
      expect(await lowerVerb(withMove, { ...verb, scale: 1, x: 0.1 }, ctx())).not.toHaveLength(0);
      const reset = await lowerVerb(
        withMove,
        { ...verb, reset: true, fit: 'contain', scale: 0.8 },
        ctx(),
      );
      const framed = findClip(applyOps(withMove, reset), 'c1')?.clip;
      expect(framed?.transform).toMatchObject({ fit: 'contain', scale: 0.8 });
      expect(framed?.transform?.motion).toBeUndefined();
    },
  );

  it('are editable verbs with bounded positions and zoom', () => {
    expect(EditableVerbSchema.parse({ verb: 'reframe', aspect: '4:5' })).toEqual({
      verb: 'reframe',
      aspect: '4:5',
    });
    expect(() => EditableVerbSchema.parse({ verb: 'reframe', aspect: '3:2' })).toThrow();
    expect(() => EditableVerbSchema.parse({ verb: 'reframe', aspect: '9:16', x: 2 })).toThrow();
    expect(() =>
      EditableVerbSchema.parse({ verb: 'set_framing', clipId: 'c1', scale: 8 }),
    ).toThrow();
    expect(() => EditableVerbSchema.parse({ verb: 'set_transform', clipId: 'c1' })).toThrow();
  });

  it('describes the background revealed by zooming out with blurred fill', () => {
    const { oneOf } = EditableVerbSchema.toJSONSchema();
    expect(oneOf).toContainEqual(
      expect.objectContaining({
        properties: expect.objectContaining({
          verb: expect.objectContaining({ const: 'set_framing' }),
          scale: expect.objectContaining({
            description: expect.stringMatching(/below 1.*blurred/i),
          }),
        }),
      }),
    );
  });
});

describe('set_loudness', () => {
  it('lowers to setLoudness, and to nothing when already set', async () => {
    const off = emptyComposition();
    expect(await lowerVerb(off, { verb: 'set_loudness', targetLufs: -14 }, ctx())).toEqual([
      { op: 'setLoudness', targetLufs: -14 },
    ]);
    expect(await lowerVerb(off, { verb: 'set_loudness', targetLufs: null }, ctx())).toEqual([]);
    const on = applyOps(off, [{ op: 'setLoudness', targetLufs: -14 }]);
    expect(await lowerVerb(on, { verb: 'set_loudness', targetLufs: -14 }, ctx())).toEqual([]);
    expect(await lowerVerb(on, { verb: 'set_loudness', targetLufs: null }, ctx())).toEqual([
      { op: 'setLoudness', targetLufs: null },
    ]);
  });

  it('takes -30..-9 LUFS or null', () => {
    expect(EditableVerbSchema.parse({ verb: 'set_loudness', targetLufs: null })).toEqual({
      verb: 'set_loudness',
      targetLufs: null,
    });
    expect(() => EditableVerbSchema.parse({ verb: 'set_loudness', targetLufs: -5 })).toThrow();
    expect(() => EditableVerbSchema.parse({ verb: 'set_loudness' })).toThrow();
  });
});

describe('lowerVerbs (state threads between verbs)', () => {
  it('the default append point shifts as earlier verbs add clips', async () => {
    const ops = await lowerVerbs(
      emptyComposition(),
      [
        { verb: 'add_media', path: '/a.mp4' }, // [0,5)
        { verb: 'add_color', durationSec: 2 }, // should append at 5
      ],
      ctx(5),
    );
    const color = addClips(ops).find((o) => o.clip.kind === 'color');
    expect(color?.clip.startSec).toBe(5);
  });
});

describe('intent-free verbs lower to no ops (no spurious undo entry)', () => {
  it('trim/move with no value fields, and an empty set_transform, return []', async () => {
    const c = ctx();
    expect(await lowerVerb(emptyComposition(), { verb: 'trim', clipId: 'c1' }, c)).toEqual([]);
    expect(await lowerVerb(emptyComposition(), { verb: 'move', clipId: 'c1' }, c)).toEqual([]);
    expect(await lowerVerb(emptyComposition(), { verb: 'set_transform', clipId: 'c1' }, c)).toEqual(
      [],
    );
  });
});

describe('optional clip id (mid-batch references)', () => {
  it('add_* honor a caller-supplied id so a later verb in the batch can target it', async () => {
    const ops = await lowerVerbs(
      emptyComposition(),
      [
        { verb: 'add_color', id: 'card', durationSec: 2 },
        { verb: 'set_transform', clipId: 'card', opacity: 0.5 },
      ],
      ctx(),
    );
    expect(addClips(ops)[0]?.clip.id).toBe('card');
    expect(ops.some((o) => o.op === 'setTransform' && o.clipId === 'card')).toBe(true);
  });
});

describe('applyVerbs (op-aware + undoable)', () => {
  let workspace: string;
  let saved: string | undefined;
  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), 'mmc-verbs-test-'));
    saved = process.env.MAKEMYCLIP_WORKSPACE;
    process.env.MAKEMYCLIP_WORKSPACE = workspace;
  });
  afterEach(async () => {
    if (saved === undefined) delete process.env.MAKEMYCLIP_WORKSPACE;
    else process.env.MAKEMYCLIP_WORKSPACE = saved;
    await rm(workspace, { recursive: true, force: true });
  });

  it('applies verbs through mutateComposition and records ONE undoable entry', async () => {
    const { doc, ops } = await applyVerbs([{ verb: 'add_media', path: '/a.mp4' }], ctx(6));
    expect(doc.tracks[0]?.clips[0]?.kind).toBe('media');
    expect(ops.length).toBeGreaterThan(0);

    const log = await readDocOpLog();
    expect(log.entries).toHaveLength(1);

    const undo = await undoLastDocOp();
    expect(undo.undone).toBe(true);
    expect((await readComposition()).tracks).toEqual([]);
  });

  it('mutateComposition rejects a stale expectedBaseRev (the guard applyVerbs retries on)', async () => {
    await mutateComposition([{ op: 'setCanvas', width: 1280 }]); // rev 1
    await expect(
      mutateComposition([{ op: 'setCanvas', height: 720 }], { expectedBaseRev: 0 }),
    ).rejects.toBeInstanceOf(CompositionConflictError);
    const doc = await mutateComposition([{ op: 'setCanvas', height: 720 }], { expectedBaseRev: 1 });
    expect(doc.rev).toBe(2);
  });

  it('a burst of concurrent applyVerbs all land — none lost to the retry cap', async () => {
    // All N writers read the same base rev (held at a barrier in `ingest` until
    // every writer has lowered), then race the commit. Each conflicts on the
    // stale expectedBaseRev and re-lowers, so writer k commits on attempt k —
    // forcing up to N attempts. N=6 exceeds the old hardcoded cap of 4 (which
    // dropped the 5th/6th with a CompositionConflictError) and stays within
    // MAX_COMMIT_ATTEMPTS, so the fix must land all six.
    const N = 6;
    const DUR = 5;
    await mutateComposition([{ op: 'addTrack', track: videoTrack({ id: 'v0' }) }]);

    let arrived = 0;
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    const barrierCtx: VerbContext = {
      speechLevels: async () => null,
      readTimeline: async () => {
        throw new Error('not used');
      },
      defaultTrack: 'v0',
      analyzeSilence: async () => {
        throw new Error('not used');
      },
      transcript: async () => {
        throw new Error('not used');
      },
      ingest: async () => {
        if (arrived < N) {
          arrived++;
          if (arrived === N) openGate();
        }
        await gate;
        return { mediaId: M, durationSec: DUR };
      },
    };

    const results = await Promise.all(
      Array.from({ length: N }, () =>
        applyVerbs([{ verb: 'add_media', path: '/a.mp4' }], barrierCtx),
      ),
    );
    expect(results).toHaveLength(N);

    const doc = await readComposition();
    const starts = (doc.tracks[0]?.clips ?? []).map((c) => c.startSec).sort((a, b) => a - b);
    // All six landed, abutting with no overlap or gap (proves no edit was lost).
    expect(starts).toEqual([0, 1, 2, 3, 4, 5].map((i) => i * DUR));
    // One undoable entry per landed edit, plus the seeding addTrack.
    expect((await readDocOpLog()).entries).toHaveLength(N + 1);
  });
});

describe('apply_preset', () => {
  const shot = applyOps(emptyComposition({ fit: 'cover' }), [
    { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
    {
      op: 'addClip',
      trackId: 'v0',
      clip: mediaClip({ id: 'a', mediaId: M, sourceOutSec: 10, startSec: 0 }),
    },
  ]);

  it('lowers a preset to its cuts and framing, passing its warnings on', async () => {
    const warnings: string[] = [];
    const ops = await lowerVerb(
      shot,
      { verb: 'apply_preset', preset: 'punch-in', fromSec: 2, toSec: 5 },
      { ...ctx(), warn: (w) => warnings.push(w) },
    );
    expect(ops.map((o) => o.op)).toEqual(['splitClip', 'splitClip', 'setTransform']);
    expect(ops[2]).toMatchObject({ transform: { scale: 1.3 } });
    expect(warnings).toEqual([]);
  });

  it('is in the MCP vocabulary for ready presets only', () => {
    const verb = { verb: 'apply_preset', fromSec: 1, toSec: 4 };
    expect(EditableVerbSchema.safeParse({ ...verb, preset: 'pull-back' }).success).toBe(true);
    expect(EditableVerbSchema.safeParse({ ...verb, preset: 'split-edit' }).success).toBe(false);
    expect(EditableVerbSchema.safeParse({ ...verb, preset: 'push-in', scale: 1 }).success).toBe(
      false,
    );
  });
});
