import { describe, expect, it } from 'vitest';
import { planCaptions } from '../src/timeline/captions.js';
import { checkExportable } from '../src/timeline/compile.js';
import {
  type Composition,
  clipEndSec,
  emptyComposition,
  findClip,
  type TextClip,
} from '../src/timeline/composition.js';
import { followPicture } from '../src/timeline/follow-picture.js';
import {
  applyOps,
  applyOpsTracked,
  type CompositionOp,
  colorClip,
  mediaClip,
  textClip,
  videoTrack,
} from '../src/timeline/ops.js';
import type { MediaId } from '../src/timeline/schema.js';
import { NoTranscriptError, type Transcript } from '../src/timeline/transcript.js';
import { type CompositionVerb, lowerVerbs, type VerbContext } from '../src/timeline/verbs.js';

const A = 'm_aaaaaaaaaaaa' as MediaId;
const B = 'm_bbbbbbbbbbbb' as MediaId;
const MEDIA = new Map([
  [A, { path: '/a.mp4', hasAudio: true, durationSec: 60 }],
  [B, { path: '/b.mp4', hasAudio: true, durationSec: 60 }],
]);

/** Words of 0.4 s said one after another, `|` standing for a one-second pause. */
function transcriptOf(mediaId: MediaId, line: string): Transcript {
  const words: Transcript['words'] = [];
  let sec = 0;
  for (const text of line.split(' ')) {
    if (text === '|') {
      sec += 1;
      continue;
    }
    const startSec = Math.round(sec * 1000) / 1000;
    words.push({ text, startSec, endSec: Math.round((sec + 0.4) * 1000) / 1000 });
    sec += 0.4;
  }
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
    words,
  };
}

// a: 0–4.4 s of speech with a pause at 1.6–2.6; b: 4 s without one.
const SAID_A = transcriptOf(A, 'one two um three. | four five six seven.');
const SAID_B = transcriptOf(B, 'red orange yellow green. blue pink black white. gray gold');
const SPOKEN = new Map([
  [A, SAID_A],
  [B, SAID_B],
]);

function recording(): Composition {
  return applyOps(emptyComposition(), [
    { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
    {
      op: 'addClip',
      trackId: 'v0',
      clip: mediaClip({ id: 'a', mediaId: A, startSec: 0, sourceOutSec: 4.4 }),
    },
    {
      op: 'addClip',
      trackId: 'v0',
      clip: mediaClip({ id: 'b', mediaId: B, startSec: 4.4, sourceOutSec: 4 }),
    },
  ]);
}

function context(
  spoken: Map<MediaId, Transcript> = SPOKEN,
  warnings: string[] = [],
): VerbContext & { warnings: string[] } {
  const refuse = async (): Promise<never> => {
    throw new Error('not in this test');
  };
  return {
    warnings,
    warn: (message) => warnings.push(message),
    defaultTrack: 'v0',
    ingest: refuse,
    readTimeline: refuse,
    speechLevels: async () => null,
    media: async () => MEDIA,
    transcript: async (comp, clipId) => {
      const clip = findClip(comp, clipId)?.clip;
      if (clip?.kind !== 'media') throw new Error(`no media clip ${clipId}`);
      const transcript = spoken.get(clip.mediaId);
      if (!transcript) throw new NoTranscriptError('none');
      return { clip, transcript, media: MEDIA };
    },
    // Cuts the pause of `a` with 0.1 s kept on each side.
    analyzeSilence: async (comp, clipId) => {
      const clip = findClip(comp, clipId)?.clip;
      if (clip?.kind !== 'media') throw new Error(`no media clip ${clipId}`);
      const keepRegions = [
        { sourceInSec: clip.sourceInSec, sourceOutSec: 1.7 },
        { sourceInSec: 2.5, sourceOutSec: clip.sourceOutSec },
      ];
      return {
        op: { op: 'silenceCut', clipId, keepRegions, newClipIds: [`${clipId}2`] },
        silenceCount: 1,
        removedSec: 0.8,
        keepRegions,
      };
    },
  };
}

async function captioned(
  options: { maxWords?: number; preset?: 'word-highlight' | 'one-word' } = { maxWords: 4 },
  comp = recording(),
): Promise<Composition> {
  let n = 0;
  const plan = await planCaptions(comp, options, context().transcript.bind(null, comp), () => {
    n++;
    return `cap${n}`;
  });
  return applyOps(comp, plan.ops);
}

async function edit(
  comp: Composition,
  verbs: CompositionVerb[],
  ctx: VerbContext = context(),
): Promise<Composition> {
  return applyOps(comp, await lowerVerbs(comp, verbs, ctx));
}

function texts(comp: Composition, trackId = 'captions'): TextClip[] {
  const clips = comp.tracks.find((t) => t.id === trackId)?.clips ?? [];
  return clips.filter((c): c is TextClip => c.kind === 'text');
}

/** Each text as `text start-end`, to the hundredth. */
function shown(comp: Composition, trackId = 'captions'): string[] {
  const sec = (value: number): string => String(Math.round(value * 100) / 100);
  return texts(comp, trackId).map((c) => `${c.text} ${sec(c.startSec)}-${sec(clipEndSec(c))}`);
}

const cutWords = (fromIndex: number, toIndex = fromIndex, clipId = 'a'): CompositionVerb => ({
  verb: 'cut_words',
  clipId,
  fromIndex,
  toIndex,
  transcriptId: 't',
});

/** `comp` with an end card after the picture: a background and two lines. */
function withEndCard(comp: Composition): Composition {
  const line = (id: string, text: string): CompositionOp => ({
    op: 'addClip',
    trackId: 'cards',
    clip: textClip({ id, text, startSec: 8.4, durationSec: 3, style: { baselineY: 500 } }),
  });
  return applyOps(comp, [
    { op: 'addClip', trackId: 'v0', clip: colorClip({ id: 'bg', startSec: 8.4, durationSec: 3 }) },
    { op: 'addTrack', track: videoTrack({ id: 'cards' }) },
    line('line1', 'Alex Rivera'),
    line('line2', '@alex'),
  ]);
}

describe('captions follow a cut', () => {
  it('starts from captions on the speech', async () => {
    expect(shown(await captioned())).toEqual([
      'one two um three. 0-2',
      'four five six seven. 2.6-4.4',
      'red orange yellow green. 4.4-6',
      'blue pink black white. 6-7.6',
      'gray gold 7.6-8.4',
    ]);
  });

  it('moves them up with the footage when a pause is cut, their words untouched', async () => {
    const after = await edit(await captioned(), [{ verb: 'remove_silence', clipId: 'a' }]);
    expect(shown(after)).toEqual([
      'one two um three. 0-1.7',
      'four five six seven. 1.8-3.6',
      'red orange yellow green. 3.6-5.2',
      'blue pink black white. 5.2-6.8',
      'gray gold 6.8-7.6',
    ]);
    expect(checkExportable(after, MEDIA, '.').blockers).toEqual([]);
  });

  it('takes a cut word out of its caption and leaves the rest of the line', async () => {
    const ctx = context();
    const after = await edit(await captioned(), [cutWords(2)], ctx);
    expect(shown(after).slice(0, 3)).toEqual([
      'one two three. 0-1.6',
      'four five six seven. 2.2-4',
      'red orange yellow green. 4-5.6',
    ]);
    expect(ctx.warnings.filter((w) => /[Cc]aption/.test(w))).toEqual([]);
    expect(checkExportable(after, MEDIA, '.').blockers).toEqual([]);
  });

  it('removes a caption whose words were all cut', async () => {
    const after = await edit(await captioned(), [cutWords(4, 7)]);
    expect(shown(after).slice(0, 2)).toEqual([
      'one two um three. 0-2',
      'red orange yellow green. 2.8-4.4',
    ]);
  });

  it('keeps each word lit when it is said, after a word before it was cut', async () => {
    const before = await captioned({ preset: 'word-highlight', maxWords: 4 });
    const after = await edit(before, [cutWords(0)]);
    const [first] = texts(after);
    expect(first?.text).toBe('two um three.');
    expect(first?.words).toEqual([
      { text: 'two', startSec: 0 },
      { text: 'um', startSec: 0.4 },
      { text: 'three.', startSec: 0.8 },
    ]);
  });

  it('waits out a pause left before the first word it keeps', async () => {
    const words = [
      { text: 'one', startSec: 0, endSec: 0.4 },
      { text: 'um', startSec: 0.4, endSec: 0.8 },
      { text: 'two', startSec: 1.4, endSec: 1.8 },
      { text: 'three.', startSec: 1.8, endSec: 2.2 },
    ];
    const ctx = context(new Map([[A, { ...SAID_A, words }]]));
    const before = applyOps(emptyComposition(), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: A, startSec: 0, sourceOutSec: 3 }),
      },
    ]);
    const plan = await planCaptions(before, { maxWords: 4 }, (id) => ctx.transcript(before, id));
    const after = await edit(applyOps(before, plan.ops), [cutWords(0, 1)], ctx);
    expect(shown(after)).toEqual(['two three. 0.6-1.8']);
  });

  it('gives each side of a cut its own words when their clips part', async () => {
    // 5.2 + 0.8 s is a float just past where the third word starts.
    const comp = applyOps(recording(), [{ op: 'moveClip', clipId: 'b', startSec: 4.4 }]);
    const cut = await edit(await captioned({ maxWords: 4 }, comp), [cutWords(2, 2, 'b')]);
    const second = cut.tracks[0]?.clips.at(-1)?.id as string;
    expect(shown(cut)[2]).toBe('red orange green. 4.4-5.6');
    const parted = await edit(cut, [{ verb: 'move', clipId: second, startSec: 20 }]);
    expect(shown(parted).filter((t) => /red|green/.test(t))).toEqual([
      'red orange 4.4-5.2',
      'green. 20-20.4',
    ]);
  });

  it('says when a caption goes with the pause its words were timed in', async () => {
    const words = [
      { text: 'one', startSec: 0, endSec: 0.4 },
      { text: 'yes.', startSec: 1.8, endSec: 2 },
      { text: 'two', startSec: 2.6, endSec: 3 },
    ];
    const ctx = context(new Map([[A, { ...SAID_A, words }]]));
    const comp = applyOps(recording(), [{ op: 'removeClip', clipId: 'b' }]);
    const plan = await planCaptions(comp, { maxWords: 1 }, (id) => ctx.transcript(comp, id));
    const after = await edit(
      applyOps(comp, plan.ops),
      [{ verb: 'remove_silence', clipId: 'a' }],
      ctx,
    );
    expect(texts(after).map((c) => c.text)).toEqual(['one', 'two']);
    expect(ctx.warnings.join(' ')).toMatch(/removed with the pause .*"yes\."/);
  });

  it('skips an edit to a caption the same batch cut, and says so', async () => {
    const ctx = context();
    const after = await edit(
      await captioned(),
      [cutWords(4, 7), { verb: 'edit_text', clipId: 'cap2', text: 'Four' }],
      ctx,
    );
    expect(shown(after)).toHaveLength(4);
    expect(ctx.warnings.join(' ')).toMatch(/Skipped edit_text on "cap2"/);
  });

  it('says when it cannot follow because two tracks hold clips', async () => {
    const before = applyOps(await captioned(), [
      { op: 'addTrack', track: videoTrack({ id: 'broll' }) },
      { op: 'moveClip', clipId: 'b', toTrackId: 'broll' },
    ]);
    const ctx = context();
    const after = await edit(before, [{ verb: 'remove_silence', clipId: 'a' }], ctx);
    expect(shown(after)).toEqual(shown(before));
    expect(ctx.warnings.join(' ')).toMatch(/didn't follow this edit/);

    // An edit to the text itself leaves nothing to follow.
    const ops: CompositionOp[] = [{ op: 'removeClip', clipId: 'cap1' }];
    const { warnings } = await followPicture(
      before,
      applyOps(before, ops),
      [{ ops }],
      ctx.transcript,
    );
    expect(warnings).toEqual([]);
  });

  it('records a moved caption by its start alone, so a long history stays small', async () => {
    const ops = await lowerVerbs(await captioned(), [cutWords(2)], context());
    const update = ops.find((o) => o.op === 'updateClips');
    expect(update?.move.map((m) => m.clipId)).toEqual(['cap2', 'cap3', 'cap4', 'cap5']);
    expect(update?.add.map((c) => c.id)).toEqual(['cap1']);
  });

  it('keeps a correction made to the caption', async () => {
    const before = applyOps(await captioned(), [
      { op: 'setText', clipId: 'cap1', text: 'Won two um tree.' },
    ]);
    const after = await edit(before, [cutWords(2)]);
    expect(texts(after)[0]?.text).toBe('Won two tree.');
  });

  it('says which caption may show cut words when its text was rewritten', async () => {
    const before = applyOps(await captioned(), [
      { op: 'setText', clipId: 'cap1', text: 'My intro' },
    ]);
    const ctx = context();
    const after = await edit(before, [cutWords(2)], ctx);
    expect(shown(after)[0]).toBe('My intro 0-1.6');
    expect(ctx.warnings.join(' ')).toMatch(/may still show words .*"My intro" \(cap1\)/);
  });

  it('leaves a caption in other words alone, though it has as many as were said', async () => {
    const before = applyOps(await captioned(), [
      { op: 'setText', clipId: 'cap1', text: 'Uno dos eh tres.' },
    ]);
    const ctx = context();
    const cut = await edit(before, [cutWords(1)], ctx);
    expect(shown(cut)[0]).toBe('Uno dos eh tres. 0-1.6');
    expect(ctx.warnings.join(' ')).toMatch(/may still show words .*"Uno dos eh tres\." \(cap1\)/);

    // Nor is it split between clips that part.
    const [, second] = cut.tracks.find((t) => t.id === 'v0')?.clips ?? [];
    ctx.warnings.length = 0;
    const parted = await edit(cut, [{ verb: 'move', clipId: second?.id ?? '', startSec: 20 }], ctx);
    expect(shown(parted)[0]).toBe('Uno dos eh tres. 0-1.6');
    expect(ctx.warnings.join(' ')).toMatch(/stayed where it was: "Uno dos eh tres\." \(cap1\)/);
  });

  it('keeps corrections side by side when the cut is elsewhere in the caption', async () => {
    const before = applyOps(await captioned(), [
      { op: 'setText', clipId: 'cap1', text: 'Won too um, three.' },
    ]);
    const ctx = context();
    const after = await edit(before, [cutWords(2)], ctx);
    expect(texts(after)[0]?.text).toBe('Won too three.');
    expect(ctx.warnings.filter((w) => /[Cc]aption/.test(w))).toEqual([]);
  });

  it('keeps a word said across a split when the first piece goes, as a trim does', async () => {
    // "two" is said from 0.4 to 0.8 s.
    const split = applyOps(await captioned(), [
      { op: 'splitClip', clipId: 'a', atSec: 0.5, newClipId: 'a2' },
    ]);
    const removed = await edit(split, [
      { verb: 'remove', clipId: 'a' },
      { verb: 'move', clipId: 'a2', startSec: 0 },
    ]);
    const trimmed = await edit(await captioned(), [
      { verb: 'trim', clipId: 'a', sourceInSec: 0.5 },
    ]);
    expect(shown(removed)[0]).toBe('two um three. 0-1.5');
    expect(shown(trimmed)[0]).toBe(shown(removed)[0]);
  });

  it('keeps two words written as one when another word is cut', async () => {
    const before = applyOps(await captioned(), [
      { op: 'setText', clipId: 'cap1', text: 'onetwo um\nthree.' },
    ]);
    expect(texts(await edit(before, [cutWords(2)]))[0]?.text).toBe('onetwo\nthree.');

    // Half of it can't be taken out.
    const ctx = context();
    const after = await edit(before, [cutWords(0)], ctx);
    expect(texts(after)[0]?.text).toBe('onetwo um\nthree.');
    expect(ctx.warnings.join(' ')).toMatch(/may still show words .*\(cap1\)/);
  });

  it('keeps the line break beside a word that was cut', async () => {
    const before = applyOps(await captioned(), [
      { op: 'setText', clipId: 'cap1', text: 'one two\num three.' },
    ]);
    expect(texts(await edit(before, [cutWords(2)]))[0]?.text).toBe('one two\nthree.');
  });

  it('leaves no space between Chinese words when one beside them was cut', async () => {
    const spoken = new Map([[A, transcriptOf(A, '早 um 安 好 | 四 五 六 七')]]);
    const comp = recording();
    const plan = await planCaptions(comp, { clipId: 'a', maxWords: 4 }, (id) =>
      context(spoken).transcript(comp, id),
    );
    const before = applyOps(comp, plan.ops);
    expect(texts(before)[0]?.text).toBe('早 um 安好');
    expect(texts(await edit(before, [cutWords(1)], context(spoken)))[0]?.text).toBe('早安好');
  });

  it('keeps a word said twice that the caption shows once, whichever one is cut', async () => {
    const spoken = new Map([[A, transcriptOf(A, 'I I think so. | four five six seven.')]]);
    const comp = recording();
    const plan = await planCaptions(comp, { clipId: 'a', maxWords: 4 }, (id) =>
      context(spoken).transcript(comp, id),
    );
    const id = plan.ops.flatMap((op) => (op.op === 'addClip' ? [op.clip.id] : []))[0] ?? '';
    const before = applyOps(comp, [
      ...plan.ops,
      { op: 'setText', clipId: id, text: 'I think so.' },
    ]);
    for (const index of [0, 1]) {
      const after = await edit(before, [cutWords(index)], context(spoken));
      expect(texts(after)[0]?.text).toBe('I think so.');
    }
    // With both gone, so is the word.
    const after = await edit(before, [cutWords(0, 1)], context(spoken));
    expect(texts(after)[0]?.text).toBe('think so.');
  });

  it('leaves a caption with the same words in another order alone', async () => {
    const before = applyOps(await captioned(), [
      { op: 'setText', clipId: 'cap1', text: 'three. two um one' },
    ]);
    const ctx = context();
    const after = await edit(before, [cutWords(0)], ctx);
    expect(texts(after)[0]?.text).toBe('three. two um one');
    expect(ctx.warnings.join(' ')).toMatch(/may still show words .*\(cap1\)/);
    // The word cut sits where it was said.
    expect(texts(await edit(before, [cutWords(2)]))[0]?.text).toBe('three. two one');
  });

  it('is undone with the cut, to the same document', async () => {
    const before = withEndCard(await captioned());
    const ops = await lowerVerbs(before, [cutWords(2)], context());
    const { doc, inverse } = applyOpsTracked(before, ops);
    expect(shown(doc)).not.toEqual(shown(before));
    expect(applyOps(doc, inverse)).toEqual(before);
  });

  it('adds nothing to an edit with no text over the picture', async () => {
    const ops = await lowerVerbs(recording(), [cutWords(2)], context());
    expect(ops.map((o) => o.op)).toEqual(['silenceCut']);
  });
});

describe('captions follow a trim, a move and a removal', () => {
  it('drops the trimmed words and moves the rest with the clip', async () => {
    const after = await edit(await captioned(), [{ verb: 'trim', clipId: 'b', sourceInSec: 0.8 }]);
    expect(shown(after).slice(2)).toEqual([
      'yellow green. 4.4-5.2',
      'blue pink black white. 5.2-6.8',
      'gray gold 6.8-7.6',
    ]);
  });

  it('closes the gap with the clips moved up after a trim, one edit at a time', async () => {
    const trimmed = await edit(await captioned(), [{ verb: 'trim', clipId: 'a', sourceOutSec: 2 }]);
    expect(shown(trimmed)[1]).toBe('red orange yellow green. 4.4-6');
    const after = await edit(trimmed, [{ verb: 'move', clipId: 'b', startSec: 2 }]);
    expect(shown(after)).toEqual([
      'one two um three. 0-2',
      'red orange yellow green. 2-3.6',
      'blue pink black white. 3.6-5.2',
      'gray gold 5.2-6',
    ]);
    expect(checkExportable(after, MEDIA, '.').blockers).toEqual([]);
  });

  it('trims without a transcript, shortening the text over the cut', async () => {
    const after = await edit(
      await captioned(),
      [{ verb: 'trim', clipId: 'b', sourceOutSec: 2 }],
      context(new Map()),
    );
    expect(shown(after).slice(2)).toEqual([
      'red orange yellow green. 4.4-6',
      'blue pink black white. 6-6.4',
    ]);
  });

  it('says when a longer clip plays words with no caption', async () => {
    const short = await edit(recording(), [{ verb: 'trim', clipId: 'b', sourceOutSec: 1.6 }]);
    const ctx = context();
    await edit(
      await captioned({ maxWords: 4 }, short),
      [{ verb: 'trim', clipId: 'b', sourceOutSec: 2.4 }],
      ctx,
    );
    expect(ctx.warnings).toEqual([
      'Clip "b" now plays words that have no caption yet ("blue pink"). Make the captions again (caption_speech without a clipId).',
    ]);
  });

  it('removes the captions of a removed clip', async () => {
    const ctx = context();
    const after = await edit(
      await captioned(),
      [
        { verb: 'remove', clipId: 'a' },
        { verb: 'move', clipId: 'b', startSec: 0 },
      ],
      ctx,
    );
    expect(shown(after)).toEqual([
      'red orange yellow green. 0-1.6',
      'blue pink black white. 1.6-3.2',
      'gray gold 3.2-4',
    ]);
    expect(ctx.warnings).toEqual([]);
  });

  describe('when the edit gives the id to another clip', () => {
    /** A context that ingests every file as `b`'s. */
    const ingesting = () => ({
      ...context(),
      ingest: (async () => ({ mediaId: B, durationSec: 60 })) as unknown as VerbContext['ingest'],
    });
    const media = (sourceInSec: number): CompositionVerb => ({
      verb: 'add_media',
      id: 'a',
      path: '/b.mp4',
      startSec: 0,
      sourceInSec,
      sourceOutSec: sourceInSec + 4.4,
    });

    it.each<[string, CompositionVerb[]]>([
      ['a card', [{ verb: 'add_color', id: 'a', color: 'red', durationSec: 4.4, startSec: 0 }]],
      ['a file', [media(0)]],
      ['a later part of a file', [media(10)]],
      ['a file cut at once', [media(0), { verb: 'remove_silence', clipId: 'a' }]],
    ])('removes the captions and says so: %s', async (_name, added) => {
      const before = await captioned();
      const ctx = ingesting();
      const after = await edit(before, [{ verb: 'remove', clipId: 'a' }, ...added], ctx);
      const captionsOfB = texts(before)
        .slice(2)
        .map((c) => c.text);
      expect(texts(after).map((c) => c.text)).toEqual(captionsOfB);
      expect(ctx.warnings).toEqual([
        expect.stringMatching(/^Clip "a" was replaced, so its captions were removed\./),
      ]);
    });

    it('keeps the captions when it is the same file', async () => {
      const before = await captioned();
      const ctx = ingesting();
      const again = { ...media(0), id: 'b', startSec: 4.4, sourceOutSec: 4 } as CompositionVerb;
      const after = await edit(before, [{ verb: 'remove', clipId: 'b' }, again], ctx);
      expect(shown(after)).toEqual(shown(before));
      expect(ctx.warnings).toEqual([]);
    });

    it('keeps a title that runs on into the next clip', async () => {
      const before = applyOps(recording(), [
        { op: 'addTrack', track: videoTrack({ id: 'titles' }) },
        {
          op: 'addClip',
          trackId: 'titles',
          clip: textClip({ id: 't', text: 'Hi', durationSec: 6, startSec: 0 }),
        },
      ]);
      const after = await edit(before, [{ verb: 'remove', clipId: 'a' }, media(0)], ingesting());
      expect(shown(after, 'titles')).toEqual(['Hi 0-6']);
    });
  });

  it('edits a new text that has the id of one the edit removed', async () => {
    const before = applyOps(recording(), [
      { op: 'addTrack', track: videoTrack({ id: 'titles' }) },
      {
        op: 'addClip',
        trackId: 'titles',
        clip: textClip({ id: 't', text: 'Hi', durationSec: 1, startSec: 5 }),
      },
    ]);
    const ctx = context();
    const after = await edit(
      before,
      [
        { verb: 'remove', clipId: 'b' },
        { verb: 'add_text', id: 't', track: 'titles', text: 'New', durationSec: 1, startSec: 0 },
        { verb: 'edit_text', clipId: 't', text: 'Newer' },
      ],
      ctx,
    );
    expect(findClip(after, 't')?.clip).toMatchObject({ text: 'Newer', startSec: 0 });
    expect(ctx.warnings.join()).not.toContain('Skipped');
  });

  it('removes every clip and then their captions in one edit', async () => {
    const remove = (clipId: string): CompositionVerb => ({ verb: 'remove', clipId });
    const before = await captioned();
    const ids = before.tracks.flatMap((t) => t.clips).map((c) => c.id);
    const after = await edit(before, ids.map(remove));
    expect(after.tracks.flatMap((t) => t.clips)).toEqual([]);
  });

  const reordered = [
    'red orange yellow green. 0-1.6',
    'blue pink black white. 1.6-3.2',
    'gray gold 3.2-4',
    'one two um three. 4-6',
    'four five six seven. 6.6-8.4',
  ];

  it('takes captions along when clips swap places in one edit', async () => {
    const after = await edit(await captioned(), [
      { verb: 'move', clipId: 'b', startSec: 0 },
      { verb: 'move', clipId: 'a', startSec: 4 },
    ]);
    expect(shown(after)).toEqual(reordered);
  });

  it('keeps captions apart when they were rounded past the edge of their clip', async () => {
    const between = applyOps(recording(), [
      { op: 'setTrim', clipId: 'a', sourceOutSec: 4.4004 },
      { op: 'moveClip', clipId: 'b', startSec: 4.4004 },
    ]);
    const after = await edit(await captioned({ maxWords: 4 }, between), [
      { verb: 'move', clipId: 'b', startSec: 0 },
      { verb: 'move', clipId: 'a', startSec: 4 },
    ]);
    const clips = texts(after);
    expect(clips).toHaveLength(5);
    for (const [i, clip] of clips.entries()) {
      const limit = clips[i + 1]?.startSec ?? 8.4004;
      expect(clipEndSec(clip)).toBeLessThanOrEqual(limit + 1e-6);
    }
  });

  it('tells overlapping clips apart by their words when they swap in two edits', async () => {
    const half = await edit(await captioned(), [{ verb: 'move', clipId: 'b', startSec: 0 }]);
    const after = await edit(half, [{ verb: 'move', clipId: 'a', startSec: 4 }]);
    expect(shown(after)).toEqual(reordered);
  });

  it('ends a caption with its clip once the clip after it has moved off', async () => {
    // With "um three." cut, "one two" stays up into the clip after the cut.
    const cut = await edit(await captioned(), [cutWords(2, 3)]);
    const second = cut.tracks.find((t) => t.id === 'v0')?.clips[1]?.id as string;
    expect(shown(cut)[0]).toBe('one two 0-1.2');
    let after = cut;
    for (const [clipId, startSec] of [
      ['b', 0],
      [second, 4],
      ['a', 6.8],
    ] as const) {
      after = await edit(after, [{ verb: 'move', clipId, startSec }]);
    }
    expect(shown(after)).toEqual([
      'red orange yellow green. 0-1.6',
      'blue pink black white. 1.6-3.2',
      'gray gold 3.2-4',
      'four five six seven. 5-6.8',
      'one two 6.8-7.6',
    ]);
    expect(checkExportable(after, MEDIA, '.').blockers).toEqual([]);

    // Another clip that passes over the two leaves it up.
    const over = await edit(cut, [{ verb: 'move', clipId: 'b', startSec: 0.5 }]);
    const back = await edit(over, [{ verb: 'move', clipId: 'b', startSec: 3.6 }]);
    expect(shown(back)).toEqual(shown(cut));
    const gone = await edit(over, [{ verb: 'move', clipId: 'a', startSec: 20 }]);
    expect(shown(gone).at(-1)).toBe('one two 20-20.8');
  });

  it('gives each clip its own words of a caption across them when they part', async () => {
    // Cutting "um" leaves "one two three." across the new cut.
    const cut = await edit(await captioned({ preset: 'word-highlight', maxWords: 4 }), [
      cutWords(2),
    ]);
    const [, second] = cut.tracks.find((t) => t.id === 'v0')?.clips ?? [];
    const after = await edit(cut, [{ verb: 'move', clipId: second?.id ?? '', startSec: 20 }]);
    const parts = texts(after).filter((c) => /one|three/.test(c.text));
    expect(parts.map((c) => [c.text, c.startSec, c.words])).toEqual([
      [
        'one two',
        0,
        [
          { text: 'one', startSec: 0 },
          { text: 'two', startSec: 0.4 },
        ],
      ],
      ['three.', 20, [{ text: 'three.', startSec: 0 }]],
    ]);
    expect(new Set(texts(after).map((c) => c.id)).size).toBe(texts(after).length);
  });
});

describe('cards and other text follow the picture', () => {
  it("moves an end card's lines with its background, so the timeline still exports", async () => {
    const after = await edit(withEndCard(await captioned()), [
      { verb: 'remove_silence', clipId: 'a' },
    ]);
    expect(findClip(after, 'bg')?.clip.startSec).toBeCloseTo(7.6, 9);
    expect(shown(after, 'cards')).toEqual(['Alex Rivera 7.6-10.6', '@alex 7.6-10.6']);
    expect(checkExportable(after, MEDIA, '.').blockers).toEqual([]);
  });

  it("removes an end card's lines with its background, however the rest is removed", async () => {
    const before = withEndCard(recording());
    const ctx = context();
    const after = await edit(before, [{ verb: 'remove', clipId: 'bg' }], ctx);
    expect(texts(after, 'cards')).toEqual([]);
    expect(ctx.warnings).toEqual([
      'Text removed with the picture under it: "Alex Rivera" (line1), "@alex" (line2).',
    ]);
    const oneByOne = await edit(before, [
      { verb: 'remove', clipId: 'bg' },
      { verb: 'remove', clipId: 'line1' },
      { verb: 'remove', clipId: 'line2' },
    ]);
    expect(oneByOne).toEqual(after);
  });

  it('shortens text that runs over a cut and keeps text over the whole video whole', async () => {
    const before = applyOps(recording(), [
      { op: 'addTrack', track: videoTrack({ id: 'titles' }) },
      {
        op: 'addClip',
        trackId: 'titles',
        clip: textClip({ id: 'tag', text: 'Alex', startSec: 1, durationSec: 2 }),
      },
      { op: 'addTrack', track: videoTrack({ id: 'mark' }) },
      {
        op: 'addClip',
        trackId: 'mark',
        clip: textClip({ id: 'mark1', text: 'demo', startSec: 0, durationSec: 8.4 }),
      },
    ]);
    const ctx = context();
    const cut = await edit(before, [{ verb: 'remove_silence', clipId: 'a' }], ctx);
    expect(shown(cut, 'titles')).toEqual(['Alex 1-2.2']);
    expect(shown(cut, 'mark')).toEqual(['demo 0-7.6']);
    expect(ctx.warnings).toEqual([]);

    const swapped = context();
    const after = await edit(
      before,
      [
        { verb: 'move', clipId: 'b', startSec: 0 },
        { verb: 'move', clipId: 'a', startSec: 4 },
      ],
      swapped,
    );
    expect(shown(after, 'titles')).toEqual(['Alex 5-7']);
    expect(shown(after, 'mark')).toEqual(['demo 0-8.4']);
    expect(swapped.warnings.join(' ')).toMatch(/stayed where it was: "demo" \(mark1\)/);
  });

  it('says when a cut leaves a card little of its time', async () => {
    const before = applyOps(recording(), [
      { op: 'addTrack', track: videoTrack({ id: 'cards' }) },
      {
        op: 'addClip',
        trackId: 'cards',
        clip: textClip({ id: 'tag', text: 'Alex', startSec: 1.5, durationSec: 1.2 }),
      },
    ]);
    const ctx = context();
    await edit(before, [{ verb: 'remove_silence', clipId: 'a' }], ctx);
    expect(ctx.warnings).toEqual([
      'Text now shown for less than half as long, since the picture under it was cut: "Alex" (tag).',
    ]);
  });

  it('never rewords a hook or a name tag that says what the speaker does', async () => {
    const before = applyOps(recording(), [
      { op: 'addTrack', track: videoTrack({ id: 'hooks' }) },
      {
        op: 'addClip',
        trackId: 'hooks',
        clip: textClip({ id: 'hook', text: 'one two um three.', startSec: 0, durationSec: 2 }),
      },
      { op: 'addTrack', track: videoTrack({ id: 'titles' }) },
      {
        op: 'addClip',
        trackId: 'titles',
        clip: textClip({ id: 'title', text: 'um three.', startSec: 0, durationSec: 2 }),
      },
    ]);
    const ctx = context();
    const after = await edit(before, [cutWords(2)], ctx);
    expect(shown(after, 'hooks')).toEqual(['one two um three. 0-1.6']);
    expect(shown(after, 'titles')).toEqual(['um three. 0-1.6']);
    expect(ctx.warnings.filter((w) => /[Cc]aption/.test(w))).toEqual([]);
  });

  const titled = (comp: Composition, text: string, durationSec: number): Composition =>
    applyOps(comp, [
      { op: 'addTrack', track: videoTrack({ id: 'titles' }) },
      {
        op: 'addClip',
        trackId: 'titles',
        clip: textClip({ id: 'title', text, startSec: 0, durationSec }),
      },
    ]);

  it('leaves a title that quotes the speech as written, and says when its words are cut', async () => {
    // Without captions, and though it quotes nearly all that is said.
    const alone = await edit(recording(), [
      { verb: 'remove', clipId: 'b' },
      { verb: 'trim', clipId: 'a', sourceOutSec: 1.8 },
    ]);
    for (const comp of [await captioned(), alone]) {
      for (const text of ['one two um three.', 'One two um', 'ONE TWO\nUM THREE']) {
        const ctx = context();
        const after = await edit(titled(comp, text, 1.6), [cutWords(2)], ctx);
        expect(shown(after, 'titles')).toEqual([`${text} 0-1.2`]);
        expect(ctx.warnings.join(' ')).toMatch(/quotes words the edit cut.*\(title\)/);
      }

      const gone = context();
      const after = await edit(titled(comp, 'one two', 0.8), [cutWords(0, 1)], gone);
      expect(shown(after, 'titles')).toEqual([]);
      expect(gone.warnings.join(' ')).toMatch(/removed with the picture under it: "one two"/);
      expect(gone.warnings.join(' ')).not.toMatch(/left as written/);
    }
  });

  it('says nothing of a title whose line is still said by another take', async () => {
    const spoken = new Map([[A, transcriptOf(A, 'this is it. this is it. so here')]]);
    const cut = async (fromIndex: number, toIndex: number): Promise<string> => {
      const ctx = context(spoken);
      const after = await edit(
        titled(recording(), 'This is it', 2.4),
        [cutWords(fromIndex, toIndex)],
        ctx,
      );
      expect(texts(after, 'titles')[0]?.text).toBe('This is it');
      return ctx.warnings.join(' ');
    };
    expect(await cut(0, 2)).not.toMatch(/quotes/);
    expect(await cut(3, 5)).not.toMatch(/quotes/);
    // What is left of the two makes one.
    expect(await cut(1, 3)).not.toMatch(/quotes/);
    expect(await cut(2, 5)).toMatch(/quotes words the edit cut/);
  });

  it("says nothing of a card's name when the words that say it are cut", async () => {
    const named = applyOps(await captioned(), [
      { op: 'addTrack', track: videoTrack({ id: 'cards' }) },
      {
        op: 'addClip',
        trackId: 'cards',
        clip: textClip({ id: 'name', text: 'One Two', startSec: 0, durationSec: 3 }),
      },
    ]);
    const ctx = context();
    expect(shown(await edit(named, [cutWords(0, 1)], ctx), 'cards')).toEqual(['One Two 0-2.2']);
    expect(ctx.warnings).toEqual([]);
  });

  it('takes captions on a track with a name of its own along like any others', async () => {
    const on = async (comp: Composition, track: string, clipId: string): Promise<Composition> => {
      const request = { maxWords: 4, track, clipId };
      const plan = await planCaptions(comp, request, (id) => context().transcript(comp, id));
      return applyOps(comp, plan.ops);
    };
    // On a wide canvas and a tall one, over part of the speech or beside
    // captions on the usual track.
    const tall = { ...recording(), width: 1080, height: 1920 };
    const only = [await on(recording(), 'subs', 'a'), await on(tall, 'subs', 'a')];
    const both = await on(await on(recording(), 'captions', 'b'), 'subs', 'a');
    for (const before of [...only, both]) {
      const ctx = context();
      const after = await edit(before, [cutWords(2)], ctx);
      expect(texts(after, 'subs')[0]?.text).toBe('one two three.');
      expect(ctx.warnings).toEqual([]);

      const id = texts(before, 'subs')[0]?.id ?? '';
      const corrected = applyOps(before, [
        { op: 'setText', clipId: id, text: 'One too, um three.' },
      ]);
      expect(texts(await edit(corrected, [cutWords(2)]), 'subs')[0]?.text).toBe('One too, three.');
    }

    // One with a highlight, which an older version gave no margin.
    const { tracks, ...rest } = await captioned({ preset: 'word-highlight', maxWords: 4 });
    const before = {
      ...rest,
      tracks: tracks.map((t) => ({ ...t, id: t.id === 'captions' ? 'subs' : t.id })),
    };
    const id = texts(before, 'subs')[0]?.id ?? '';
    expect(texts(before, 'subs')[0]?.style.margin).toBeUndefined();
    const corrected = applyOps(before, [{ op: 'setText', clipId: id, text: 'One too, um three.' }]);
    expect(texts(await edit(corrected, [cutWords(2)]), 'subs')[0]?.text).toBe('One too, three.');
  });

  it('keeps the words of a hook moved to another track, whenever its anchor changed', async () => {
    const hook = textClip({
      id: 'hook',
      text: 'one two',
      startSec: 0,
      durationSec: 3,
      style: { anchor: 'top-center', margin: { x: 151, y: 240 }, baselineY: 400 },
    });
    const before = applyOps(recording(), [
      { op: 'addTrack', track: videoTrack({ id: 'titles' }) },
      { op: 'addTrack', track: videoTrack({ id: 'hooks' }) },
      { op: 'addClip', trackId: 'hooks', clip: hook },
    ]);
    const move: CompositionVerb = { verb: 'move', clipId: 'hook', toTrack: 'titles' };
    const anchor: CompositionVerb = { verb: 'edit_text', clipId: 'hook', anchor: 'bottom-center' };
    for (const verbs of [
      [move, anchor],
      [anchor, move],
    ]) {
      const moved = await edit(before, verbs);
      const [title] = texts(moved, 'titles');
      expect(title).toMatchObject({ title: true, style: { margin: hook.style.margin } });
      // The anchor alone places it, so it stays in the frame when that changes.
      expect(title?.style.anchor).toBe('bottom-center');
      expect(title?.style).not.toHaveProperty('baselineY');
      const ctx = context();
      expect(texts(await edit(moved, [cutWords(1)], ctx), 'titles')[0]?.text).toBe('one two');
      expect(ctx.warnings.join(' ')).toMatch(/quotes words the edit cut/);
      // Nor is it a caption of a clip replaced under the same id.
      const replaced = await edit(moved, [
        { verb: 'remove', clipId: 'a' },
        { verb: 'add_color', id: 'a', color: 'red', durationSec: 4.4, startSec: 0 },
      ]);
      expect(texts(replaced, 'titles')[0]?.text).toBe('one two');
    }
    // On its own track nothing has to tell it from a caption.
    const [own] = texts(await edit(before, [anchor]), 'hooks');
    expect(own?.style).not.toHaveProperty('baselineY');
    expect(own).not.toHaveProperty('title');
  });

  it('keeps a word that a pause cut runs through as one word', async () => {
    const words = [
      { text: 'one', startSec: 0, endSec: 0.4 },
      { text: 'two', startSec: 0.4, endSec: 1.6 },
      { text: 'three.', startSec: 1.6, endSec: 2 },
    ];
    const spoken = new Map([[A, { ...SAID_A, words }]]);
    const comp = applyOps(recording(), [{ op: 'removeClip', clipId: 'b' }]);
    const plan = await planCaptions(comp, { maxWords: 2 }, (id) =>
      context(spoken).transcript(comp, id),
    );
    const op: CompositionOp = {
      op: 'silenceCut',
      clipId: 'a',
      keepRegions: [
        { sourceInSec: 0, sourceOutSec: 0.5 },
        { sourceInSec: 0.9, sourceOutSec: 4.4 },
      ],
      newClipIds: ['a2'],
    };
    const cut = await edit(applyOps(comp, plan.ops), [{ verb: 'remove_silence', clipId: 'a' }], {
      ...context(spoken),
      analyzeSilence: async () => ({ op, silenceCount: 1, removedSec: 0.4, keepRegions: [] }),
    });
    expect(shown(cut)[0]).toBe('one two 0-1.2');
    const after = await edit(cut, [{ verb: 'remove', clipId: 'a' }], context(spoken));
    expect(shown(after)[0]).toBe('two 0.5-1.2');
  });

  it('keeps the word two clips of the same footage both say on each of them', async () => {
    const again = applyOps(recording(), [
      { op: 'removeClip', clipId: 'b' },
      { op: 'setTrim', clipId: 'a', sourceOutSec: 1.6 },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({
          id: 'a2',
          mediaId: A,
          startSec: 1.6,
          sourceInSec: 1.2,
          sourceOutSec: 4.4,
        }),
      },
    ]);
    const said = await captioned({ maxWords: 4 }, again);
    expect(shown(said)).toEqual([
      'one two um three. 0-1.6',
      'three. 1.6-2.4',
      'four five six seven. 3-4.8',
    ]);
    // The first caption stays up into the second clip.
    const before = applyOps(said, [
      { op: 'moveClip', clipId: 'cap2', startSec: 1.8 },
      { op: 'setDuration', clipId: 'cap2', durationSec: 0.7 },
      { op: 'setDuration', clipId: 'cap1', durationSec: 1.8 },
    ]);
    const parted = await edit(before, [{ verb: 'move', clipId: 'a2', startSec: 10 }]);
    expect(texts(parted).map((c) => c.text)).toEqual([
      'one two um three.',
      'three.',
      'four five six seven.',
    ]);
    expect(texts(parted)[0]?.startSec).toBe(0);
    const removed = await edit(before, [{ verb: 'remove', clipId: 'a2' }]);
    expect(texts(removed).map((c) => c.text)).toEqual(['one two um three.']);
  });

  it('keeps a word split across two clips that overlap a little on the one that is left', async () => {
    // "two" runs from 0.4 to 0.8 s. The first part goes on 0.05 s into the second.
    const parted = (said: Composition): Composition =>
      applyOps(said, [
        { op: 'splitClip', clipId: 'a', atSec: 0.45, newClipId: 'a2' },
        { op: 'setTrim', clipId: 'a', sourceOutSec: 0.5 },
        { op: 'moveClip', clipId: 'a2', startSec: 0.5 },
      ]);
    const remove: CompositionVerb[] = [{ verb: 'remove', clipId: 'a' }];
    const cases: [maxWords: number, corrected: string | undefined, left: string][] = [
      [2, undefined, 'two'],
      [2, 'One, 2', '2'],
      [4, undefined, 'two um three.'],
    ];
    for (const [maxWords, text, left] of cases) {
      const said = parted(await captioned({ maxWords }));
      const before = text ? applyOps(said, [{ op: 'setText', clipId: 'cap1', text }]) : said;
      const ctx = context();
      expect(texts(await edit(before, remove, ctx))[0]).toMatchObject({
        text: left,
        startSec: 0.5,
      });
      expect(ctx.warnings).toEqual([]);
    }
  });

  it('moves a caption with the part of a split clip that says most of its first word', async () => {
    // "um" runs from 0.8 to 1.2 s, and the first part plays 0.15 s of it.
    const parted = applyOps(await captioned({ maxWords: 2 }), [
      { op: 'splitClip', clipId: 'a', atSec: 0.9, newClipId: 'a2' },
      { op: 'setTrim', clipId: 'a', sourceOutSec: 0.95 },
    ]);
    const before = await edit(parted, [{ verb: 'move', clipId: 'a2', startSec: 0.95 }]);
    for (const text of ['um three.', 'um 3.']) {
      const said = applyOps(before, [{ op: 'setText', clipId: 'cap2', text }]);
      const ctx = context();
      const moved = await edit(said, [{ verb: 'move', clipId: 'a2', startSec: 10 }], ctx);
      expect(findClip(moved, 'cap2')?.clip).toMatchObject({ text, startSec: 10 });
      const left = await edit(said, [{ verb: 'remove', clipId: 'a' }], ctx);
      expect(findClip(left, 'cap2')?.clip).toMatchObject({ text, startSec: 0.95 });
      expect(ctx.warnings).toEqual([]);
    }
  });

  it('keeps a corrected word that the other part of a split clip says a little later', async () => {
    // The first part plays "three" to its middle, and the second one all of it.
    const parted = applyOps(await captioned({ maxWords: 4 }), [
      { op: 'splitClip', clipId: 'a', atSec: 1, newClipId: 'a2' },
      { op: 'setTrim', clipId: 'a', sourceOutSec: 1.45 },
      { op: 'setText', clipId: 'cap1', text: 'one two um 3.' },
    ]);
    const ctx = context();
    const before = await edit(parted, [{ verb: 'move', clipId: 'a2', startSec: 1.45 }]);
    const after = await edit(before, [{ verb: 'remove', clipId: 'a' }], ctx);
    expect(findClip(after, 'cap1')?.clip).toMatchObject({ text: 'um 3.' });
    expect(ctx.warnings).toEqual([]);
  });

  it('keeps a caption with its clip when the clip before plays its second word too', async () => {
    const parted = applyOps(await captioned({ maxWords: 4 }), [
      { op: 'splitClip', clipId: 'a', atSec: 0.2, newClipId: 'a2' },
      { op: 'setTrim', clipId: 'a', sourceOutSec: 0.65 },
    ]);
    const ctx = context();
    const before = await edit(parted, [{ verb: 'move', clipId: 'a2', startSec: 0.65 }]);
    const after = await edit(before, [{ verb: 'move', clipId: 'a2', startSec: 10 }], ctx);
    expect(findClip(after, 'cap1')?.clip).toMatchObject({
      text: 'one two um three.',
      startSec: 10,
    });
    expect(ctx.warnings).toEqual([]);
  });

  it("keeps an end card's lines when its background is replaced in one edit", async () => {
    const ctx = context();
    const before = withEndCard(recording());
    const after = await edit(
      before,
      [
        { verb: 'remove', clipId: 'bg' },
        { verb: 'add_color', color: 'navy', durationSec: 3, startSec: 8.4 },
        { verb: 'edit_text', clipId: 'line1', text: 'Sam Rivera' },
      ],
      ctx,
    );
    expect(shown(after, 'cards')).toEqual(['Sam Rivera 8.4-11.4', '@alex 8.4-11.4']);
    expect(ctx.warnings).toEqual([]);
    expect(checkExportable(after, MEDIA, '.').blockers).toEqual([]);
  });

  it('keeps text up as long as the picture lets it when the gap it started in closes', async () => {
    const titled = (durationSec: number): Composition =>
      applyOps(recording(), [
        { op: 'removeClip', clipId: 'b' },
        { op: 'moveClip', clipId: 'a', startSec: 1 },
        { op: 'addTrack', track: videoTrack({ id: 'titles' }) },
        {
          op: 'addClip',
          trackId: 'titles',
          clip: textClip({ id: 'title', text: 'Day one', startSec: 0.2, durationSec }),
        },
      ]);
    const closed = async (durationSec: number): Promise<Composition> =>
      edit(titled(durationSec), [{ verb: 'move', clipId: 'a', startSec: 0 }]);
    expect(shown(await closed(1), 'titles')).toEqual(['Day one 0-1']);
    const after = await closed(5.2);
    expect(shown(after, 'titles')).toEqual(['Day one 0-4.4']);
    expect(checkExportable(after, MEDIA, '.').blockers).toEqual([]);
  });

  it('leaves text where a move puts it, whatever else the edit cuts', async () => {
    const after = await edit(await captioned(), [
      { verb: 'remove_silence', clipId: 'a' },
      { verb: 'move', clipId: 'cap2', startSec: 1.7 },
    ]);
    expect(shown(after)[1]).toBe('four five six seven. 1.7-3.5');
  });
});

describe('the same cut made two ways', () => {
  /** Numbers from 0 to 1, the same for a seed every time. */
  function randomOf(seed: number): () => number {
    let state = seed * 7919;
    return () => {
      state = (state * 1103515245 + 12345) & 0x7fffffff;
      return state / 0x7fffffff;
    };
  }

  /** Words of any length, some with a pause after them. */
  function speech(random: () => number): Transcript {
    const words: Transcript['words'] = [];
    let sec = 0;
    for (let i = 0; i < 14; i++) {
      const endSec = sec + 0.12 + random() * 0.5;
      const round = (value: number): number => Math.round(value * 1000) / 1000;
      words.push({ text: `word${i}`, startSec: round(sec), endSec: round(endSec) });
      sec = endSec + (random() < 0.2 ? 0.3 + random() : 0);
    }
    return { ...SAID_A, words };
  }

  const REWRITES: ((words: string[], random: () => number) => string)[] = [
    (words) => words.join(' '),
    // One word corrected, two written as one, all of them in another order or
    // another language, and one said twice.
    (words, random) => words.with(Math.floor(random() * words.length), 'corrected').join(' '),
    (words) => words.join(' ').replace(' ', ''),
    (words) => words.toReversed().join(' '),
    (words) => words.map((_, i) => `otra${i}`).join(' '),
    (words) => [...words, words[0]].join(' '),
  ];

  it.each(Array.from({ length: 150 }, (_, i) => i + 1))('agrees, seed %i', async (seed) => {
    const random = randomOf(seed);
    const said = speech(random);
    const lengthSec = Math.min(8, said.words.at(-1)?.endSec ?? 0);
    const spoken = new Map([[A, said]]);
    const comp = applyOps(emptyComposition(), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: A, startSec: 0, sourceOutSec: lengthSec }),
      },
    ]);
    const plan = await planCaptions(comp, { maxWords: 1 + Math.floor(random() * 5) }, (id) =>
      context(spoken).transcript(comp, id),
    );
    let before = applyOps(comp, plan.ops);
    for (const caption of texts(before)) {
      const rewrite = REWRITES[Math.floor(random() * REWRITES.length)] ?? REWRITES[0];
      const text = rewrite?.(caption.text.split(' '), random) ?? caption.text;
      before = applyOps(before, [{ op: 'setText', clipId: caption.id, text }]);
    }

    const [from = 0, to = 0] = [random(), random()]
      .map((r) => Math.round((0.1 + r * (lengthSec - 0.2)) * 1000) / 1000)
      .sort((x, y) => x - y);
    const split = (clipId: string, atSec: number): CompositionVerb => ({
      verb: 'split',
      clipId,
      atSec,
    });
    const cut = async (verbs: CompositionVerb[][]): Promise<[string[], string[]]> => {
      const ctx = context(spoken);
      let doc = before;
      for (const step of verbs) {
        const ids = doc.tracks[0]?.clips.map((c) => c.id) ?? [];
        const named = step.map((v) =>
          'clipId' in v && v.clipId ? { ...v, clipId: ids[Number(v.clipId)] ?? '' } : v,
        ) as CompositionVerb[];
        doc = await edit(doc, named, ctx);
      }
      return [shown(doc), ctx.warnings];
    };

    // Clips by their place on the track at each step.
    const start = await cut([[{ verb: 'trim', clipId: '0', sourceInSec: from }]]);
    expect(
      await cut([
        [split('0', from)],
        [{ verb: 'remove', clipId: '0' }],
        [{ verb: 'move', clipId: '0', startSec: 0 }],
      ]),
    ).toEqual(start);

    const end = await cut([[{ verb: 'trim', clipId: '0', sourceOutSec: to }]]);
    expect(await cut([[split('0', to)], [{ verb: 'remove', clipId: '1' }]])).toEqual(end);

    if (to - from < 0.1) return;
    const middle = await cut([
      [split('0', from)],
      [{ verb: 'trim', clipId: '1', sourceInSec: to }],
    ]);
    expect(
      await cut([
        [split('0', from)],
        [split('1', to)],
        [{ verb: 'remove', clipId: '1' }],
        [{ verb: 'move', clipId: '1', startSec: from }],
      ]),
    ).toEqual(middle);
  });
});
