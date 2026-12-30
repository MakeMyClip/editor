import { describe, expect, it } from 'vitest';
import { checkExportable, type MediaInfo } from '../src/timeline/compile.js';
import { type Composition, emptyComposition, findClip } from '../src/timeline/composition.js';
import {
  applyOps,
  applyOpsTracked,
  type CompositionOp,
  mediaClip,
  textClip,
  videoTrack,
} from '../src/timeline/ops.js';
import type { MediaId } from '../src/timeline/schema.js';
import {
  planSplitEdit,
  type SplitEditRequest,
  type SplitEditSources,
} from '../src/timeline/split-edit.js';
import { NoTranscriptError, type Transcript } from '../src/timeline/transcript.js';
import { lowerVerbs, type VerbContext } from '../src/timeline/verbs.js';

const A = 'm_aaaaaaaaaaaa' as MediaId;
const B = 'm_bbbbbbbbbbbb' as MediaId;

function transcript(mediaId: MediaId, words: Array<[string, number, number]>): Transcript {
  return {
    version: 1,
    mediaId,
    language: 'en',
    source: 'whisper-cpp',
    model: 'test',
    modelKey: 'test',
    requestedLanguage: 'auto',
    sourceSize: 0,
    sourceMtimeMs: 0,
    words: words.map(([text, startSec, endSec]) => ({ text, startSec, endSec })),
  };
}

/** A talks, then says "And here's what it built." and stops; later in the same
 *  recording it says "Now let's ship it. First we…". Source seconds. */
const SPEECH_A = transcript(A, [
  ['So', 9.0, 9.2],
  ["that's", 9.2, 9.5],
  ['the', 9.5, 9.6],
  ['thing.', 9.6, 10.0],
  ['And', 10.6, 10.8],
  ["here's", 11.0, 11.3],
  ['what', 11.3, 11.5],
  ['it', 11.5, 11.6],
  ['built.', 11.6, 12.1],
  ['Now', 20.2, 20.4],
  ["let's", 20.4, 20.6],
  ['ship', 20.6, 20.9],
  ['it.', 20.9, 21.2],
  ['First', 21.8, 22.1],
  ['we', 22.1, 22.2],
]);

/** a: A 0–12.5 s at 0; b (a screen recording, B 3–13 s) at 12.5; c: A 20–25 s at 22.5. */
function doc(bIn = 3): Composition {
  return applyOps(emptyComposition(), [
    { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
    {
      op: 'addClip',
      trackId: 'v0',
      clip: mediaClip({ id: 'a', mediaId: A, sourceInSec: 0, sourceOutSec: 12.5, startSec: 0 }),
    },
    {
      op: 'addClip',
      trackId: 'v0',
      clip: mediaClip({
        id: 'b',
        mediaId: B,
        sourceInSec: bIn,
        sourceOutSec: bIn + 10,
        startSec: 12.5,
      }),
    },
    {
      op: 'addClip',
      trackId: 'v0',
      clip: mediaClip({ id: 'c', mediaId: A, sourceInSec: 20, sourceOutSec: 25, startSec: 22.5 }),
    },
  ]);
}

function sources(
  over: { speechB?: Transcript; durations?: Partial<Record<MediaId, number>> } = {},
): SplitEditSources {
  return {
    transcript: async (comp, clipId) => {
      const found = findClip(comp, clipId);
      if (found?.clip.kind !== 'media') throw new Error(`no media clip ${clipId}`);
      const clip = found.clip;
      if (clip.mediaId === A) return { clip, transcript: SPEECH_A };
      if (over.speechB) return { clip, transcript: over.speechB };
      throw new NoTranscriptError(`Clip "${clipId}" has no transcript yet.`);
    },
    media: async () =>
      new Map<MediaId, MediaInfo>(
        Object.entries(over.durations ?? {}).map(([id, durationSec]) => [
          id as MediaId,
          { path: `/ws/${id}.mp4`, hasAudio: true, durationSec },
        ]),
      ),
  };
}

/** `comp` (from `doc()`) with clip a cut to A `from`–`to` and the clips after it moved up. */
function shortA(comp: Composition, from: number, to: number): Composition {
  const shift = 12.5 - (to - from);
  return applyOps(comp, [
    { op: 'setTrim', clipId: 'a', sourceInSec: from, sourceOutSec: to },
    { op: 'moveClip', clipId: 'b', startSec: 12.5 - shift },
    { op: 'moveClip', clipId: 'c', startSec: 22.5 - shift },
  ]);
}

async function plan(request: SplitEditRequest, comp = doc(), src = sources()) {
  return planSplitEdit(comp, request, src);
}

describe('planSplitEdit — L-cut', () => {
  it('brings the picture in just before the last phrase, keeping the sound cut', async () => {
    const result = await plan({ clipId: 'b', kind: 'L' });
    // "And" starts at 10.6 s after a 0.6 s pause: the picture cuts 0.1 s before it.
    expect(result.ops).toEqual([{ op: 'setSplitEdit', clipId: 'b', pictureOffsetSec: -2 }]);
    expect(result.notes[0]).toBe(
      'L-cut into "b": its picture comes in at 10.5s, before "And"; the sound cuts at 12.5s.',
    );
  });

  it('cuts before a named word, in the gap before it', async () => {
    const result = await plan({ clipId: 'b', kind: 'L', wordIndex: 5 });
    // "here's" at 11.0 s, 0.2 s after "And": half the gap is 0.1 s.
    expect(result.ops).toEqual([{ op: 'setSplitEdit', clipId: 'b', pictureOffsetSec: -1.6 }]);
    expect(result.notes[0]).toContain(`before "here's"`);
  });

  it('refuses a named word that is not in the outgoing clip', async () => {
    await expect(plan({ clipId: 'b', kind: 'L', wordIndex: 10 })).rejects.toThrow(
      /Word 10 isn't in "a" \(its words are 0–8\)/,
    );
  });

  it('falls back to a fixed lead without a transcript, and says so', async () => {
    // c follows b, whose source (B) has no transcript.
    const result = await plan({ clipId: 'c', kind: 'L' });
    expect(result.ops).toEqual([{ op: 'setSplitEdit', clipId: 'c', pictureOffsetSec: -0.5 }]);
    expect(result.notes[1]).toMatch(/"b" has no transcript, so the picture cut is a fixed 0.5s/);
  });

  it('falls back to the fixed lead when the outgoing clip is one phrase', async () => {
    // a holds only "And here's what it built." (A 10.5–12.5 s).
    const result = await plan({ clipId: 'b', kind: 'L' }, shortA(doc(), 10.5, 12.5));
    expect(result.ops).toEqual([{ op: 'setSplitEdit', clipId: 'b', pictureOffsetSec: -0.5 }]);
    expect(result.notes[1]).toMatch(/"a" is one phrase, so the picture cut is a fixed 0.5s/);
  });

  it('keeps a second of the outgoing picture when the speech would leave less', async () => {
    // a: "So that's the thing." (A 9–10.3 s), 1.3 s of picture.
    const result = await plan({ clipId: 'b', kind: 'L' }, shortA(doc(), 9, 10.3));
    const op = result.ops[0] as Extract<CompositionOp, { op: 'setSplitEdit' }>;
    expect(op.pictureOffsetSec).toBeCloseTo(-0.3, 9);
    expect(result.notes.at(-1)).toMatch(/would leave "a" 0.8s of its own picture/);
    expect(result.notes[0]).toContain(`keeping 1s of "a"'s picture`);
  });

  it('refuses a speech-timed split edit on a clip under a second', async () => {
    await expect(plan({ clipId: 'b', kind: 'L' }, shortA(doc(), 9, 9.9))).rejects.toThrow(
      /"a" shows only 0.9s of its own picture, too little/,
    );
  });

  it('uses an explicit offset, snapped to whole frames', async () => {
    const result = await plan({ clipId: 'b', kind: 'L', offsetSec: 0.75 });
    const op = result.ops[0] as Extract<CompositionOp, { op: 'setSplitEdit' }>;
    expect(op.pictureOffsetSec).toBeCloseTo(-23 / 30, 9);
    expect(result.notes[0]).toContain('as asked');
  });

  it('takes the missing picture from the start of a clip that has no earlier picture', async () => {
    // b starts 0.5 s into its source: 1.5 s short of the 2 s lead.
    const result = await plan({ clipId: 'b', kind: 'L' }, doc(0.5));
    expect(result.ops).toEqual([
      { op: 'setTrim', clipId: 'b', sourceInSec: 2 },
      { op: 'moveClip', clipId: 'c', startSec: 21 },
      { op: 'setSplitEdit', clipId: 'b', pictureOffsetSec: -2 },
    ]);
    expect(result.notes[1]).toMatch(
      /"b" has only 0.5s of picture past its start, so it gives up 1.5s/,
    );
    // B has no transcript: say the sound it gave up went unchecked.
    expect(result.notes[1]).toContain(`"b" has no transcript, so that sound wasn't checked`);
  });

  it('refuses to take that picture when it would cut words from the clip', async () => {
    const speechB = transcript(B, [['click', 1.0, 1.2]]);
    await expect(plan({ clipId: 'b', kind: 'L' }, doc(0.5), sources({ speechB }))).rejects.toThrow(
      /would cut "click"\. Pass a shorter offsetSec \(at most 0.5s\)/,
    );
  });

  it('refuses it for a word the clip holds only the end of', async () => {
    // b starts 0.5 s into its source, through "click" (0–0.8 s).
    const speechB = transcript(B, [['click', 0, 0.8]]);
    await expect(plan({ clipId: 'b', kind: 'L' }, doc(0.5), sources({ speechB }))).rejects.toThrow(
      /would cut "click"/,
    );
  });
});

describe('planSplitEdit — J-cut', () => {
  it('holds the outgoing picture until the first pause in the incoming speech', async () => {
    const result = await plan(
      { clipId: 'c', kind: 'J' },
      doc(),
      sources({ durations: { [B]: 30 } }),
    );
    // c's speech: "Now let's ship it." then a pause; "First" starts at 24.3 s on the timeline.
    expect(result.ops).toEqual([{ op: 'setSplitEdit', clipId: 'c', pictureOffsetSec: 1.7 }]);
    expect(result.notes[0]).toBe(
      'J-cut into "c": its sound comes in at 22.5s; the picture cuts at 24.2s, before "First".',
    );
  });

  it('pulls the incoming clip under the outgoing picture when that source ends at the cut', async () => {
    const result = await plan(
      { clipId: 'c', kind: 'J' },
      doc(),
      sources({ durations: { [B]: 13 } }),
    );
    const [trim, move, split] = result.ops as [
      Extract<CompositionOp, { op: 'setTrim' }>,
      Extract<CompositionOp, { op: 'moveClip' }>,
      CompositionOp,
    ];
    expect(trim).toMatchObject({ op: 'setTrim', clipId: 'b' });
    expect(trim.sourceOutSec).toBeCloseTo(11.3, 9);
    expect(move).toMatchObject({ op: 'moveClip', clipId: 'c' });
    expect(move.startSec).toBeCloseTo(20.8, 9);
    expect(split).toEqual({ op: 'setSplitEdit', clipId: 'c', pictureOffsetSec: 1.7 });
  });

  it('refuses to borrow sound that a transition into the outgoing clip needs', async () => {
    const comp = applyOps(emptyComposition(), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      ...[
        { id: 'a', sourceInSec: 2, sourceOutSec: 5, startSec: 0 },
        { id: 'b', sourceInSec: 6.5, sourceOutSec: 8, startSec: 3 },
        { id: 'c', sourceInSec: 0, sourceOutSec: 3, startSec: 4.5 },
      ].map(
        (clip): CompositionOp => ({
          op: 'addClip',
          trackId: 'v0',
          clip: mediaClip({ ...clip, mediaId: A }),
        }),
      ),
      {
        op: 'addTransition',
        trackId: 'v0',
        transition: { afterClipId: 'a', kind: 'fade', durationSec: 1 },
      },
    ]);
    const src = sources({ durations: { [A]: 8 } });
    for (const offsetSec of [2, 1, 0.5, 0.49]) {
      await expect(plan({ clipId: 'c', kind: 'J', offsetSec }, comp, src)).rejects.toThrow(
        /would leave "b" .* of its own sound.*transition into it.*offsetSec \(at most 0\.467s\), or shorten the transition/,
      );
    }
    const shorter = await plan({ clipId: 'c', kind: 'J', offsetSec: 0.467 }, comp, src);
    const media = await src.media?.(comp);
    expect(checkExportable(applyOps(comp, shorter.ops), media ?? new Map(), '.').exportable).toBe(
      true,
    );
  });
});

describe('planSplitEdit — refusals and none', () => {
  it('refuses a clip with no clip right before it', async () => {
    await expect(plan({ clipId: 'a', kind: 'L' })).rejects.toThrow(
      /No clip on track "v0" ends where "a" starts/,
    );
  });

  it('refuses a cut that has a transition', async () => {
    const comp = applyOps(doc(), [
      {
        op: 'addTransition',
        trackId: 'v0',
        transition: { afterClipId: 'a', kind: 'fade', durationSec: 1 },
      },
    ]);
    await expect(plan({ clipId: 'b', kind: 'L' }, comp)).rejects.toThrow(/has a transition/);
  });

  it('refuses an offset that is not positive and finite', async () => {
    for (const offsetSec of [-1, 0, Number.POSITIVE_INFINITY, 11]) {
      await expect(plan({ clipId: 'b', kind: 'L', offsetSec })).rejects.toThrow(
        /offsetSec must be more than 0 and at most 10s/,
      );
    }
  });

  it('refuses a split edit that leaves a clip no picture', async () => {
    const comp = applyOps(emptyComposition(), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'x', mediaId: A, sourceInSec: 0, sourceOutSec: 0.3, startSec: 0 }),
      },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'y', mediaId: A, sourceInSec: 20, sourceOutSec: 25, startSec: 0.3 }),
      },
    ]);
    await expect(plan({ clipId: 'y', kind: 'L', offsetSec: 0.5 }, comp)).rejects.toThrow(
      /would leave "x" less than a frame of its own picture\. Pass an offsetSec under 0\.3s/,
    );
  });

  it('refuses a split edit that leaves a sliver under a frame', async () => {
    // a keeps 0.01 s of its 1.01 s picture: preview would show it, export couldn't.
    await expect(
      plan({ clipId: 'b', kind: 'L', offsetSec: 1 }, shortA(doc(), 9, 10.01)),
    ).rejects.toThrow(/would leave "a" less than a frame of its own picture/);
  });

  it('refuses a split edit that leaves too little picture for the transition into it', async () => {
    // A 2 s transition into b (10 s), then a 9 s L-cut out of b into c.
    const comp = applyOps(doc(), [
      {
        op: 'addTransition',
        trackId: 'v0',
        transition: { afterClipId: 'a', kind: 'fade', durationSec: 2 },
      },
    ]);
    await expect(plan({ clipId: 'c', kind: 'L', offsetSec: 9 }, comp)).rejects.toThrow(
      /would leave "b" 1s of its own picture, no longer than the 2s transition into it\. Pass an offsetSec under 8s/,
    );
  });

  it('clears a split edit whose clip before it was removed', async () => {
    const comp = applyOps(doc(), [
      { op: 'setSplitEdit', clipId: 'b', pictureOffsetSec: -1 },
      { op: 'removeClip', clipId: 'a' },
    ]);
    expect((await plan({ clipId: 'b', kind: 'none' }, comp)).ops).toEqual([
      { op: 'setSplitEdit', clipId: 'b', pictureOffsetSec: null },
    ]);
  });

  it('makes a split cut straight again, and does nothing to a straight one', async () => {
    const comp = applyOps(doc(), [{ op: 'setSplitEdit', clipId: 'b', pictureOffsetSec: -1 }]);
    expect((await plan({ clipId: 'b', kind: 'none' }, comp)).ops).toEqual([
      { op: 'setSplitEdit', clipId: 'b', pictureOffsetSec: null },
    ]);
    expect((await plan({ clipId: 'b', kind: 'none' })).ops).toEqual([]);
  });
});

describe('split_edit verb', () => {
  const verbCtx = (warnings: string[]): VerbContext => ({
    ingest: async () => {
      throw new Error('not used');
    },
    analyzeSilence: async () => {
      throw new Error('not used');
    },
    transcript: async (comp, clipId) => ({
      ...(await sources().transcript(comp, clipId)),
      media: new Map(),
    }),
    speechLevels: async () => null,
    readTimeline: async () => {
      throw new Error('not used');
    },
    defaultTrack: 'v0',
    warn: (message) => warnings.push(message),
  });

  it('reads source lengths from the context, so a J-cut rolls', async () => {
    const ctx: VerbContext = {
      ...verbCtx([]),
      media: async () => new Map([[B, { path: '/ws/b.mp4', hasAudio: true, durationSec: 30 }]]),
    };
    const ops = await lowerVerbs(doc(), [{ verb: 'split_edit', clipId: 'c', kind: 'J' }], ctx);
    expect(ops).toEqual([{ op: 'setSplitEdit', clipId: 'c', pictureOffsetSec: 1.7 }]);
  });

  it('lowers to undoable ops and reports where the cuts landed', async () => {
    const warnings: string[] = [];
    const before = doc(0.5);
    const ops = await lowerVerbs(
      before,
      [{ verb: 'split_edit', clipId: 'b', kind: 'L' }],
      verbCtx(warnings),
    );
    const { doc: after, inverse } = applyOpsTracked(before, ops);
    expect(findClip(after, 'b')?.clip).toMatchObject({ pictureOffsetSec: -2, sourceInSec: 2 });
    expect(applyOps(after, inverse)).toEqual(before);
    expect(warnings[0]).toContain('L-cut into "b"');
  });

  it('moves captions up with the clips under them', async () => {
    const comp = applyOps(doc(0.5), [
      { op: 'addTrack', track: videoTrack({ id: 'captions' }) },
      {
        op: 'addClip',
        trackId: 'captions',
        clip: textClip({ id: 'cap', text: 'hi', durationSec: 2, startSec: 23 }),
      },
    ]);
    const ops = await lowerVerbs(
      comp,
      [{ verb: 'split_edit', clipId: 'b', kind: 'L' }],
      verbCtx([]),
    );
    // b gives up 1.5 s of its sound, so what follows it plays that much sooner.
    expect(findClip(applyOps(comp, ops), 'cap')?.clip.startSec).toBeCloseTo(21.5, 9);
  });
});
