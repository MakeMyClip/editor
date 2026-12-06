import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runTimeline } from '../src/cli-timeline.js';
import { CaptionError, CaptionStyleNameSchema } from '../src/timeline/captions.js';
import {
  type Clip,
  type Composition,
  clipEndSec,
  emptyComposition,
  findClip,
  type MediaClip,
  type TextClip,
} from '../src/timeline/composition.js';
import { readComposition, readDocOpLog, writeComposition } from '../src/timeline/document-store.js';
import * as registry from '../src/timeline/media-registry.js';
import { applyOps, mediaClip, textClip, videoTrack } from '../src/timeline/ops.js';
import type { SpeechLevels } from '../src/timeline/pauses.js';
import { PRESET_CATALOG, PresetError, PresetNameSchema } from '../src/timeline/presets.js';
import {
  planRecipe,
  RECIPE_CATALOG,
  RecipeError,
  type RecipeRequest,
  recipeListing,
  recipesUsing,
} from '../src/timeline/recipes.js';
import type { MediaId } from '../src/timeline/schema.js';
import type { ShortTranscriptLookup, SpeechLevelsLookup } from '../src/timeline/shorts.js';
import * as transcripts from '../src/timeline/transcript.js';
import { NoTranscriptError, type Transcript } from '../src/timeline/transcript.js';
import { EditableVerbSchema, lowerVerb, type VerbContext } from '../src/timeline/verbs.js';

const A = 'm_aaaaaaaaaaaa' as MediaId;

/** One 12 s portrait shot that fills the frame, as a reframed talking head is. */
function talk(canvas: Partial<Composition> = { fit: 'cover' }): Composition {
  return applyOps(emptyComposition({ width: 1080, height: 1920, ...canvas }), [
    { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
    {
      op: 'addClip',
      trackId: 'v0',
      clip: mediaClip({ id: 'a', mediaId: A, sourceOutSec: 12, startSec: 0 }),
    },
  ]);
}

/** Four spoken lines, the words spread evenly over each. */
function sentence(text: string, fromSec: number, toSec: number): Transcript['words'] {
  const words = text.split(' ');
  const step = (toSec - fromSec) / words.length;
  return words.map((word, i) => ({
    text: word,
    startSec: Math.round((fromSec + i * step) * 100) / 100,
    endSec: Math.round((fromSec + (i + 1) * step - 0.04) * 100) / 100,
  }));
}

const TRANSCRIPT: Transcript = {
  version: 1,
  mediaId: A,
  language: 'en',
  source: 'whisper-cpp',
  model: 'fixture',
  modelKey: 'fixture',
  requestedLanguage: 'auto',
  sourceSize: 1,
  sourceMtimeMs: 1,
  words: [
    ...sentence('Stop editing your videos by hand.', 0.3, 2.6),
    ...sentence('One command lays the captions, the zooms and the cards.', 3.1, 6.2),
    ...sentence('Here is the line that matters most.', 6.8, 9.4),
    ...sentence('Follow for part two.', 9.9, 11.6),
  ],
};

/** Source A's stored transcript for any of its clips in the document asked about. */
function storedTranscripts(): ShortTranscriptLookup {
  return async (doc, clipId) => {
    const clip = findClip(doc, clipId)?.clip;
    if (clip?.kind !== 'media') throw new NoTranscriptError(`No clip "${clipId}".`);
    return { clip, transcript: TRANSCRIPT };
  };
}

/** Speech except in the pauses between the lines, in source seconds. */
const levels: SpeechLevelsLookup = async (_comp, _clipId, aroundSec): Promise<SpeechLevels> => {
  const pauses = [
    [0, 0.3],
    [2.6, 3.1],
    [6.2, 6.8],
    [9.4, 9.9],
    [11.6, 12],
  ];
  const fromSec = Math.max(0, aroundSec - 1.5);
  const frames = Math.round((aroundSec + 1 - fromSec) / 0.01);
  const db = Array.from({ length: frames }, (_, i) => {
    const sec = fromSec + i * 0.01;
    return pauses.some(([s = 0, e = 0]) => sec >= s && sec < e) ? -70 : -20;
  });
  return { fromSec, frameSec: 0.01, db };
};

const ids = (): (() => string) => {
  let n = 0;
  return () => `new${++n}`;
};

const LINES = {
  endCardSec: 3,
  name: 'Alex Rivera',
  handle: '@alexrivera',
  cta: 'Follow for part 2',
} as const;

const TALKING_HEAD: RecipeRequest = {
  recipe: 'talking-head',
  hook: { fromSec: 0.3, toSec: 2.85 },
  key: { fromSec: 6.8, toSec: 9.4 },
  tag: { fromSec: 3.1, toSec: 6.2 },
  role: 'Founder, Northwind',
  ...LINES,
};

function trackClips(doc: Composition, trackId: string): Clip[] {
  return [...(doc.tracks.find((t) => t.id === trackId)?.clips ?? [])].sort(
    (a, b) => a.startSec - b.startSec,
  );
}

const texts = (clips: Clip[]): string[] => clips.map((c) => (c as TextClip).text);

const nonFontWarnings = (warnings: string[]): string[] =>
  warnings.filter(
    (warning) =>
      !/isn't installed|variable font|No .* file at weight|first font of a collection|has no glyphs/.test(
        warning,
      ),
  );

describe('recipe catalog', () => {
  it('lays only ready presets and caption styles, and lists each beat', () => {
    const ready = PRESET_CATALOG.filter((p) => p.status === 'ready').map((p) => p.name);
    for (const recipe of RECIPE_CATALOG) {
      for (const beat of recipe.beats) {
        if (beat.kind === 'zoom') expect(ready).toContain(beat.preset);
        if (beat.kind === 'captions') expect(CaptionStyleNameSchema.options).toContain(beat.style);
      }
      expect(recipeListing(recipe).beats).toHaveLength(recipe.beats.length);
      expect(recipe.when.length).toBeGreaterThan(20);
      expect(PresetNameSchema.safeParse(recipe.name).success).toBe(false);
    }
  });

  it('never puts a name tag with one-word captions, which sit where it goes', () => {
    for (const recipe of RECIPE_CATALOG) {
      const isOneWord = recipe.beats.some((b) => b.kind === 'captions' && b.style === 'one-word');
      const hasTag = recipe.beats.some((b) => b.kind === 'name-tag');
      expect(isOneWord && hasTag).toBe(false);
    }
  });

  it('says what each recipe takes, and which recipes use a range', () => {
    const [talkingHead, explainer, wordPop] = RECIPE_CATALOG.map(recipeListing);
    expect(talkingHead?.takes).toEqual([
      'hook',
      'key',
      'tag',
      'endCardSec',
      'name',
      'role (optional)',
      'handle (optional)',
      'cta (optional)',
      'fontFamily (optional)',
    ]);
    expect(explainer?.beats).toEqual([
      'pull-back on reveal (zoom 1.4)',
      'captions in clean-box',
      'name-tag on tag: name and role',
      'end-card for endCardSec after the picture: name, handle and cta',
    ]);
    expect(wordPop?.takes).not.toContain('role (optional)');
    expect(recipesUsing('hook')).toEqual(['talking-head', 'word-pop']);
    expect(recipesUsing('tag')).toEqual(['talking-head', 'explainer']);
    expect(recipesUsing('reveal')).toEqual(['explainer']);
  });
});

describe('planRecipe — talking-head', () => {
  it('lays zooms, then captions over the pieces they cut, then the cards, in one batch', async () => {
    const comp = talk();
    const plan = await planRecipe(
      comp,
      TALKING_HEAD,
      { transcript: storedTranscripts(), levels },
      ids(),
    );
    expect(nonFontWarnings(plan.warnings)).toEqual([]);
    expect(plan.beats.map((b) => [b.beat, b.on])).toEqual([
      ['push-in', 'hook'],
      ['punch-in', 'key'],
      ['captions', undefined],
      ['name-tag', 'tag'],
      ['end-card', undefined],
    ]);
    // Each cut moved into the pause after or before its line, on the frame grid.
    expect(plan.beats[0]?.cuts).toEqual([2.867]);
    expect(plan.beats[1]?.cuts).toEqual([6.567, 9.667]);

    const doc = applyOps(comp, plan.ops);
    expect(doc.tracks.map((t) => t.id)).toEqual(['v0', 'captions', 'cards']);
    const picture = trackClips(doc, 'v0');
    expect(
      picture.map((c) => [
        Math.round(c.startSec * 1000) / 1000,
        c.kind === 'media' ? (c.transform?.motion ?? c.transform?.scale ?? 1) : c.kind,
      ]),
    ).toEqual([
      [0, { scale: 1.15, fromSec: 0.3, toSec: 2.867 }],
      [2.867, 1],
      [6.567, 1.3],
      [9.667, 1],
      [12, 'color'],
    ]);
    expect(picture[0]?.kind === 'media' && picture[0].transform?.fit).toBe('cover');

    // Captions were made over every piece the zooms left.
    expect(plan.beats[2]).toMatchObject({ style: 'bold-yellow', track: 'captions' });
    expect(plan.beats[2]?.clipIds).toEqual(['a', 'new1', 'new2', 'new3']);
    const captions = trackClips(doc, 'captions') as TextClip[];
    expect(captions).toHaveLength(plan.beats[2]?.captions ?? 0);
    expect(captions[0]).toMatchObject({ text: 'Stop editing your', style: { color: '#FFE600' } });

    const cards = trackClips(doc, 'cards');
    expect(cards.map((c) => [c.startSec, clipEndSec(c)])).toEqual([
      [3.1, 6.2],
      [3.1, 6.2],
      [12, 15],
      [12, 15],
      [12, 15],
    ]);
    expect(texts(cards)).toEqual([
      'Alex Rivera',
      'Founder, Northwind',
      'Alex Rivera',
      '@alexrivera',
      'Follow for part 2',
    ]);
  });

  it('starts the end card where the picture ends after the beats before it', async () => {
    const plan = await planRecipe(
      talk(),
      { ...TALKING_HEAD, endCardSec: 2.5 },
      { transcript: storedTranscripts() },
      ids(),
    );
    expect(plan.beats.at(-1)).toMatchObject({ beat: 'end-card', fromSec: 12, toSec: 14.5 });
  });

  it('names the beat in front of each warning', async () => {
    const plan = await planRecipe(
      talk({ fit: 'contain' }),
      TALKING_HEAD,
      { transcript: storedTranscripts(), levels },
      ids(),
    );
    expect(nonFontWarnings(plan.warnings)).toEqual([
      expect.stringMatching(/^push-in on hook: A moving zoom fills the frame/),
    ]);
  });

  it('draws the captions and cards in the font family given', async () => {
    const plan = await planRecipe(
      talk(),
      { ...TALKING_HEAD, fontFamily: 'Noto Sans' },
      { transcript: storedTranscripts() },
      ids(),
    );
    const doc = applyOps(talk(), plan.ops);
    const families = [...trackClips(doc, 'captions'), ...trackClips(doc, 'cards')].map(
      (c) => (c as TextClip).style.fontFamily,
    );
    expect(new Set(families)).toEqual(new Set(['Noto Sans']));
  });
});

describe('planRecipe — explainer and word-pop', () => {
  it('explainer pulls back at the reveal and boxes its captions', async () => {
    const plan = await planRecipe(
      talk(),
      {
        recipe: 'explainer',
        reveal: { fromSec: 3.1, toSec: 6.2 },
        tag: { fromSec: 0.3, toSec: 2.6 },
        ...LINES,
      },
      { transcript: storedTranscripts(), levels },
      ids(),
    );
    expect(plan.beats.map((b) => b.beat)).toEqual([
      'pull-back',
      'captions',
      'name-tag',
      'end-card',
    ]);
    const doc = applyOps(talk(), plan.ops);
    const pulled = trackClips(doc, 'v0').find((c) => c.id === 'new1') as MediaClip;
    expect(pulled.transform).toMatchObject({ scale: 1.4, motion: { scale: 1 } });
    const captions = trackClips(doc, 'captions') as TextClip[];
    expect(captions.every((c) => c.style.background !== null)).toBe(true);
  });

  it('word-pop punches in twice and shows one word at a time, with no name tag', async () => {
    const { tag: _tag, role: _role, ...request } = TALKING_HEAD;
    const plan = await planRecipe(
      talk(),
      { ...request, recipe: 'word-pop' },
      { transcript: storedTranscripts(), levels },
      ids(),
    );
    expect(plan.beats.map((b) => b.beat)).toEqual(['punch-in', 'punch-in', 'captions', 'end-card']);
    const doc = applyOps(talk(), plan.ops);
    const zooms = trackClips(doc, 'v0').flatMap((c) =>
      c.kind === 'media' && c.transform?.scale ? [c.transform.scale] : [],
    );
    expect(zooms).toEqual([1.3, 1.3]);
    const captions = trackClips(doc, 'captions') as TextClip[];
    expect(captions.length).toBeGreaterThan(20);
    expect(captions.every((c) => !c.text.includes(' '))).toBe(true);
    expect(texts(trackClips(doc, 'cards'))).toEqual([
      'Alex Rivera',
      '@alexrivera',
      'Follow for part 2',
    ]);
  });
});

describe('planRecipe — refusals', () => {
  const plan = (request: Partial<RecipeRequest>, lookup = storedTranscripts()) =>
    planRecipe(
      talk(),
      { ...TALKING_HEAD, ...request } as RecipeRequest,
      { transcript: lookup },
      ids(),
    );

  it('refuses a missing range, naming what goes there', async () => {
    await expect(plan({ key: undefined })).rejects.toThrow(
      new RecipeError('The talking-head recipe needs a key range: where its punch-in goes.'),
    );
    await expect(plan({ tag: undefined })).rejects.toThrow(
      /needs a tag range: where its name tag goes/,
    );
  });

  it('refuses a range the recipe has no beat on', async () => {
    await expect(plan({ reveal: { fromSec: 1, toSec: 2 } })).rejects.toThrow(
      'The talking-head recipe has no beat on a reveal range, so it takes none. Its ranges: hook, key, tag.',
    );
  });

  it('refuses a missing end card length or name, and a role with no name tag', async () => {
    await expect(plan({ endCardSec: undefined })).rejects.toThrow(
      /end card's length .*endCardSec, --end-card/,
    );
    await expect(plan({ name: undefined })).rejects.toThrow(/needs a name .*never make one up/);
    await expect(plan({ recipe: 'word-pop', tag: undefined })).rejects.toThrow(
      'The word-pop recipe has no name tag, so it takes no role.',
    );
  });

  it('refuses the whole recipe when a beat cannot apply, naming the beat and keeping its error', async () => {
    const overlap = plan({ key: { fromSec: 1, toSec: 2.5 } });
    await expect(overlap).rejects.toThrow(PresetError);
    await expect(plan({ key: { fromSec: 1, toSec: 2.5 } })).rejects.toThrow(
      /^punch-in on key: The range overlaps the zoom move/,
    );
    await expect(plan({ endCardSec: 0.2 })).rejects.toThrow(
      /^end-card: An end-card needs a range of at least 0.5 s/,
    );
  });

  it('refuses captions with no stored transcript, with the fix', async () => {
    const none: ShortTranscriptLookup = async (_doc, clipId) => {
      throw new NoTranscriptError(`Clip "${clipId}" has no transcript yet.`);
    };
    const refused = plan({}, none);
    await expect(refused).rejects.toThrow(CaptionError);
    await expect(plan({}, none)).rejects.toThrow(
      /^captions \(bold-yellow\): No clip has a transcript yet\. Transcribe one first \(`clip timeline transcribe`/,
    );
  });

  it('names the beat when its operations fail validation', async () => {
    await expect(
      planRecipe(
        talk(),
        {
          recipe: 'explainer',
          reveal: { fromSec: 0, toSec: 2 },
          tag: { fromSec: 3.1, toSec: 6.2 },
          ...LINES,
        },
        { transcript: storedTranscripts() },
        () => 'a',
      ),
    ).rejects.toMatchObject({
      name: 'CompositionOpError',
      message: 'captions (clean-box): Clip "a" already exists.',
    });
  });
});

describe('apply_recipe verb', () => {
  const ctx = (warnings: string[] = []): VerbContext => ({
    ingest: async () => {
      throw new Error('not used');
    },
    analyzeSilence: async () => {
      throw new Error('not used');
    },
    transcript: async (doc, clipId) => ({
      ...(await storedTranscripts()(doc, clipId)),
      media: new Map(),
    }),
    speechLevels: levels,
    readTimeline: async () => {
      throw new Error('not used');
    },
    defaultTrack: 'v0',
    warn: (w) => warnings.push(w),
  });
  const { recipe: _recipe, ...fields } = TALKING_HEAD;
  const VERB = { verb: 'apply_recipe', recipe: 'talking-head', ...fields };

  it('lowers to the recipe plan, passing its warnings on', async () => {
    const warnings: string[] = [];
    const ops = await lowerVerb(
      talk({ fit: 'contain' }),
      EditableVerbSchema.parse(VERB),
      ctx(warnings),
    );
    const planned = await planRecipe(talk({ fit: 'contain' }), TALKING_HEAD, {
      transcript: storedTranscripts(),
      levels,
    });
    expect(ops.map((o) => o.op)).toEqual(planned.ops.map((o) => o.op));
    expect(warnings).toEqual(planned.warnings);
  });

  it('takes ranges as objects and needs the end card length and a name', () => {
    expect(EditableVerbSchema.safeParse(VERB).success).toBe(true);
    for (const missing of ['endCardSec', 'name'] as const) {
      const { [missing]: _gone, ...rest } = VERB;
      expect(EditableVerbSchema.safeParse(rest).success).toBe(false);
    }
    expect(EditableVerbSchema.safeParse({ ...VERB, name: '' }).success).toBe(false);
    expect(EditableVerbSchema.safeParse({ ...VERB, hook: '0.3-2.85' }).success).toBe(false);
    expect(EditableVerbSchema.safeParse({ ...VERB, recipe: 'punch-in' }).success).toBe(false);
  });

  it('rejects unknown arguments instead of discarding them', () => {
    expect(EditableVerbSchema.safeParse({ ...VERB, fontFamly: 'Noto Sans' }).success).toBe(false);
    expect(
      EditableVerbSchema.safeParse({
        ...VERB,
        hook: { ...VERB.hook, startSec: 9 },
      }).success,
    ).toBe(false);
  });
});

describe('clip timeline recipe', () => {
  let workspace: string;
  const ARGS = [
    'recipe',
    'talking-head',
    '--hook',
    '0.3-2.85',
    '--key',
    '6.8-9.4',
    '--tag',
    '3.1-6.2',
    '--end-card',
    '3',
    '--name',
    'Alex Rivera',
    '--role',
    'Founder, Northwind',
  ];

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), 'mmc-recipe-cli-'));
    vi.stubEnv('MAKEMYCLIP_WORKSPACE', workspace);
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(registry, 'buildMediaMap').mockResolvedValue(
      new Map([[A, { path: join(workspace, 'talk.mp4'), hasAudio: false }]]),
    );
    vi.spyOn(transcripts, 'storedTranscriptForClip').mockImplementation(async (doc, clipId) => {
      const clip = findClip(doc, clipId)?.clip as MediaClip;
      return { clip, transcript: TRANSCRIPT };
    });
    await writeComposition(talk());
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(workspace, { recursive: true, force: true });
  });

  it('applies the whole recipe as one edit that one undo takes back', async () => {
    const before = await readComposition();
    const entries = (await readDocOpLog()).entries.length;
    await runTimeline(ARGS);
    const after = await readComposition();
    expect(after.tracks.map((t) => [t.id, t.clips.length])).toEqual([
      ['v0', 5],
      ['captions', expect.any(Number)],
      ['cards', 3],
    ]);
    expect((await readDocOpLog()).entries).toHaveLength(entries + 1);
    await runTimeline(['undo']);
    expect({ ...(await readComposition()), rev: 0 }).toEqual({ ...before, rev: 0 });
  });

  it('writes nothing on a dry run, and reports each beat', async () => {
    const before = await readComposition();
    const write = vi.mocked(process.stdout.write);
    await runTimeline([...ARGS, '--dry-run']);
    expect(await readComposition()).toEqual(before);
    const reply = JSON.parse(String(write.mock.calls.at(-1)?.[0]));
    expect(reply).toMatchObject({ recipe: 'talking-head', applied: false, dryRun: true });
    expect(reply.beats.map((b: { beat: string }) => b.beat)).toEqual([
      'push-in',
      'punch-in',
      'captions',
      'name-tag',
      'end-card',
    ]);
  });

  it('leaves existing captions and history intact when the transcript supplies no cues', async () => {
    const doc = applyOps(talk(), [
      { op: 'addTrack', track: videoTrack({ id: 'captions' }) },
      {
        op: 'addClip',
        trackId: 'captions',
        clip: textClip({
          id: 'existing-caption',
          text: 'Keep this caption',
          startSec: 1,
          durationSec: 1,
        }),
      },
    ]);
    await writeComposition(doc);
    const before = await readComposition();
    const history = await readDocOpLog();
    vi.mocked(transcripts.storedTranscriptForClip).mockImplementation(async (current, clipId) => ({
      clip: findClip(current, clipId)?.clip as MediaClip,
      transcript: { ...TRANSCRIPT, words: [] },
    }));

    await expect(runTimeline(ARGS)).rejects.toThrow(/^captions \(bold-yellow\): No caption cues/);
    expect(await readComposition()).toEqual(before);
    expect(await readDocOpLog()).toEqual(history);
  });

  it('refuses a malformed range or a missing value before writing', async () => {
    const before = await readComposition();
    await expect(runTimeline([...ARGS, '--reveal', '3.1'])).rejects.toThrow(
      '--reveal takes <fromSec>-<toSec>, such as 0.3-2.85, got "3.1".',
    );
    await expect(runTimeline(['recipe', 'talking-head', '--hook', '--dry-run'])).rejects.toThrow(
      '--hook needs a value.',
    );
    await expect(runTimeline(['recipe', 'punch-in'])).rejects.toThrow(
      /^Usage: clip timeline recipe/,
    );
    await expect(runTimeline(['preset', 'word-pop', '1', '2'])).rejects.toThrow(
      'word-pop is a recipe: run clip timeline recipe word-pop',
    );
    expect(await readComposition()).toEqual(before);
  });

  it.each([
    { extra: ['--font-famly', 'Noto Sans'], error: 'Unknown recipe option "--font-famly".' },
    { extra: ['--dry-rnu'], error: 'Unknown recipe option "--dry-rnu".' },
    { extra: ['--__proto__'], error: 'Unknown recipe option "--__proto__".' },
    { extra: ['unused'], error: 'Usage: clip timeline recipe' },
  ])('refuses extra recipe arguments $extra before writing', async ({ extra, error }) => {
    const before = await readComposition();
    const history = await readDocOpLog();
    await expect(runTimeline([...ARGS, ...extra])).rejects.toThrow(error);
    expect(await readComposition()).toEqual(before);
    expect(await readDocOpLog()).toEqual(history);
  });

  it.each(['--dry-rnu', '-h'])('refuses %s in place of a recipe option value', async (typo) => {
    const before = await readComposition();
    const history = await readDocOpLog();
    await expect(runTimeline([...ARGS, '--cta', typo])).rejects.toThrow('--cta needs a value.');
    expect(await readComposition()).toEqual(before);
    expect(await readDocOpLog()).toEqual(history);
  });

  it('keeps a multiword card line that starts with a hyphen', async () => {
    const cta = '-Follow for part 2';
    await runTimeline([...ARGS, '--cta', cta]);
    expect(texts(trackClips(await readComposition(), 'cards'))).toContain(cta);
  });

  it('accepts decimal ranges without a leading zero and with spaces around the dash', async () => {
    const args = ARGS.map((arg) => (arg === '0.3-2.85' ? '.3 - 2.85' : arg));
    await runTimeline([...args, '--dry-run']);
    const reply = JSON.parse(String(vi.mocked(process.stdout.write).mock.calls.at(-1)?.[0]));
    expect(reply.beats[0]).toMatchObject({
      beat: 'push-in',
      on: 'hook',
      fromSec: 0.3,
      toSec: 2.867,
    });
  });

  it('lists recipes next to the presets, and shows one by name', async () => {
    const write = vi.mocked(process.stdout.write);
    await runTimeline(['presets']);
    const list = JSON.parse(String(write.mock.calls.at(-1)?.[0]));
    expect(list.recipes.map((r: { name: string }) => r.name)).toEqual([
      'talking-head',
      'explainer',
      'word-pop',
    ]);
    await runTimeline(['presets', 'explainer']);
    expect(JSON.parse(String(write.mock.calls.at(-1)?.[0]))).toMatchObject({
      name: 'explainer',
      takes: expect.arrayContaining(['reveal', 'tag', 'endCardSec', 'name']),
    });
  });
});
