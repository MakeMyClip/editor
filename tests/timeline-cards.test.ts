import { describe, expect, it } from 'vitest';
import { captionLook, defaultCaptionStyle } from '../src/timeline/captions.js';
import { CARD_TRACK, type CardPlan } from '../src/timeline/cards.js';
import { type CompileContext, compileTimeline } from '../src/timeline/compile.js';
import {
  type Composition,
  emptyComposition,
  type TextClip,
  type TextStyle,
} from '../src/timeline/composition.js';
import {
  applyOps,
  type CompositionOp,
  mediaClip,
  textClip,
  videoTrack,
} from '../src/timeline/ops.js';
import { type PresetRequest, planPreset } from '../src/timeline/presets.js';
import type { MediaId } from '../src/timeline/schema.js';
import { EditableVerbSchema, lowerVerb, type VerbContext } from '../src/timeline/verbs.js';
import { parseFilter } from './ffmpeg-parse.js';

const A = 'm_aaaaaaaaaaaa' as MediaId;
const PORTRAIT = { width: 1080, height: 1920 };

/** A 10 s shot on track v0, on a canvas of the given size. */
function shot(canvas: Partial<Composition> = PORTRAIT, extra: CompositionOp[] = []): Composition {
  return applyOps(emptyComposition(canvas), [
    { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
    {
      op: 'addClip',
      trackId: 'v0',
      clip: mediaClip({ id: 'a', mediaId: A, sourceOutSec: 10, startSec: 0 }),
    },
    ...extra,
  ]);
}

const ids = (): (() => string) => {
  let n = 0;
  return () => `new${++n}`;
};

async function card(
  comp: Composition,
  request: Omit<PresetRequest, 'fromSec' | 'toSec'> & { fromSec?: number; toSec?: number },
): Promise<CardPlan> {
  return (await planPreset(
    comp,
    { fromSec: 1, toSec: 4, ...request } as PresetRequest,
    undefined,
    ids(),
  )) as CardPlan;
}

const TAG = { preset: 'name-tag', name: 'Alex Rivera', role: 'Founder, Northwind Labs' } as const;
const END = {
  preset: 'end-card',
  fromSec: 10,
  toSec: 13,
  name: 'Alex Rivera',
  handle: '@alexrivera',
  cta: 'Follow for part 2',
} as const;

/** The style of each text clip a plan adds, in order. */
function styles(plan: CardPlan): Array<Partial<TextStyle> & { text: string }> {
  return plan.ops.flatMap((op) =>
    op.op === 'addClip' && op.clip.kind === 'text'
      ? [{ text: op.clip.text, ...op.clip.style }]
      : [],
  );
}

/** Warnings other than notes about an uninstalled font, which vary by machine. */
const own = (plan: CardPlan): string[] =>
  plan.warnings.filter(
    (w) => !/isn't installed|variable font|No .* file at weight|has no glyphs/.test(w),
  );

const fontCtx = (): CompileContext => ({
  media: new Map([[A, { path: '/ws/a.mp4', hasAudio: true }]]),
  dir: '/ws',
  output: '/ws/out.mp4',
  fontFor: () => undefined,
});

/** Every drawtext in a compiled timeline, parsed the way FFmpeg reads it. */
function drawtexts(comp: Composition): Record<string, string>[] {
  return compileTimeline(comp, fontCtx()).steps.flatMap((step) => {
    const fc = step.args[step.args.indexOf('-filter_complex') + 1] ?? '';
    return fc
      .split('drawtext=')
      .slice(1)
      .map((rest) => parseFilter(`drawtext=${rest}`).options);
  });
}

describe('name-tag', () => {
  it('puts the name and role on boxes at the safe side, just above the caption line', async () => {
    const plan = await card(shot(), TAG);
    expect(plan).toMatchObject({
      preset: 'name-tag',
      fromSec: 1,
      toSec: 4,
      track: CARD_TRACK,
      clipIds: ['new1', 'new2'],
    });
    expect(plan.ops[0]).toMatchObject({ op: 'addTrack', track: { id: 'cards', kind: 'video' } });
    expect(plan.ops.slice(1)).toMatchObject([
      { op: 'addClip', trackId: 'cards', clip: { id: 'new1', startSec: 1, durationSec: 3 } },
      { op: 'addClip', trackId: 'cards', clip: { id: 'new2', startSec: 1, durationSec: 3 } },
    ]);
    // The picked mock's values on 1080×1920: x 163, baselines 1180 and 1262.
    expect(styles(plan)).toEqual([
      {
        text: 'Alex Rivera',
        fontFamily: 'Montserrat',
        fontWeight: 800,
        fontSize: 62,
        color: 'white',
        background: 'black@0.65',
        padding: 16,
        anchor: 'top-left',
        margin: { x: 163, y: 480 },
        baselineY: 1180,
      },
      {
        text: 'Founder, Northwind Labs',
        fontFamily: 'Montserrat',
        fontWeight: 700,
        fontSize: 38,
        color: '#FFE600',
        background: 'black@0.65',
        padding: 14,
        anchor: 'top-left',
        margin: { x: 163, y: 480 },
        baselineY: 1262,
      },
    ]);
    expect(own(plan)).toEqual([]);
  });

  it('draws each line with its baseline at baselineY, on a box', async () => {
    const plan = await card(shot(), TAG);
    const filters = drawtexts(applyOps(shot(), plan.ops));
    expect(
      filters.map((f) => [f.x, f.y, f.fontsize, f.fontcolor, f.boxcolor, f.boxborderw]),
    ).toEqual([
      ['163', '1180-ascent', '62', 'white', 'black@0.65', '16'],
      ['163', '1262-ascent', '38', '#FFE600', 'black@0.65', '14'],
    ]);
  });

  it('shows the name alone where no role is given', async () => {
    const plan = await card(shot(), { preset: 'name-tag', name: 'Alex Rivera' });
    expect(styles(plan).map((s) => [s.text, s.baselineY])).toEqual([['Alex Rivera', 1180]]);
  });

  it('scales with the short side and keeps above the caption line on other shapes', async () => {
    const wide = await card(shot({ width: 1920, height: 1080 }), TAG);
    // Landscape keeps text 40 px from the edges: x 40 + 12, the role 178 above 1040.
    expect(styles(wide).map((s) => [s.fontSize, s.margin?.x, s.baselineY])).toEqual([
      [62, 52, 780],
      [38, 52, 862],
    ]);
    const small = await card(shot({ width: 720, height: 1280 }), TAG);
    expect(styles(small).map((s) => [s.fontSize, s.padding, s.margin?.x, s.baselineY])).toEqual([
      [41, 11, 109, 786],
      [25, 9, 109, 841],
    ]);
  });

  it('takes another font family for every line', async () => {
    const plan = await card(shot(), { ...TAG, fontFamily: 'Inter' });
    expect(styles(plan).map((s) => s.fontFamily)).toEqual(['Inter', 'Inter']);
  });

  it('shrinks a line too wide for the safe area, and says so', async () => {
    const plan = await card(shot(), { preset: 'name-tag', name: 'W'.repeat(30) });
    const [name] = styles(plan);
    // At least 1 em a letter, in 1080 − 151 − 163 − 16 = 750 px.
    expect(name?.fontSize).toBeLessThanOrEqual(25);
    expect(own(plan)).toEqual([
      expect.stringMatching(
        /^The name is too wide for the safe area at 62 px, so it is drawn at \d+ px/,
      ),
    ]);
  });

  it('warns when one-word captions show at its height, not when captions sit on their line', async () => {
    const captioned = (look: 'one-word' | 'word-highlight'): Composition => {
      const comp = shot();
      const { margin, ...rest } = captionLook(look, comp).style;
      const style = defaultCaptionStyle(comp, rest, margin);
      return applyOps(comp, [
        { op: 'addTrack', track: videoTrack({ id: 'captions' }) },
        {
          op: 'addClip',
          trackId: 'captions',
          clip: textClip({ id: 'c1', text: 'TRICK', startSec: 2, durationSec: 0.5, style }),
        },
      ]);
    };
    expect(own(await card(captioned('one-word'), TAG))).toEqual([
      expect.stringMatching(
        /^The name tag sits at the height of the text on track "captions" \(clip "c1"/,
      ),
    ]);
    expect(own(await card(captioned('word-highlight'), TAG))).toEqual([]);
  });

  it('lifts a cards track left under the picture above it', async () => {
    const comp = applyOps(emptyComposition(PORTRAIT), [
      { op: 'addTrack', track: videoTrack({ id: 'cards' }) },
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: A, sourceOutSec: 10, startSec: 0 }),
      },
      {
        op: 'addClip',
        trackId: 'cards',
        clip: textClip({ id: 'old', text: 'Earlier', startSec: 6, durationSec: 2 }),
      },
    ]);
    const plan = await card(comp, TAG);
    expect(plan.ops.slice(0, 2)).toMatchObject([
      { op: 'removeTrack', trackId: 'cards' },
      { op: 'addTrack', track: { id: 'cards' } },
    ]);
    const after = applyOps(comp, plan.ops);
    expect(after.tracks.map((t) => t.id)).toEqual(['v0', 'cards']);
    expect(after.tracks[1]?.clips.map((c) => c.id)).toEqual(['new1', 'new2', 'old']);
  });
});

describe('end-card', () => {
  it('adds a dark card after the picture, with the lines centered over it', async () => {
    const plan = await card(shot(), END);
    expect(plan).toMatchObject({
      fromSec: 10,
      toSec: 13,
      clipIds: ['new1', 'new2', 'new3', 'new4'],
    });
    expect(plan.ops.slice(0, 2)).toMatchObject([
      { op: 'addTrack', track: { id: 'cards' } },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: { id: 'new1', kind: 'color', color: '#111318', startSec: 10, durationSec: 3 },
      },
    ]);
    // The picked mock's values on 1080×1920: baselines 900, 1010 and 1110.
    expect(
      styles(plan).map((s) => [
        s.text,
        s.fontSize,
        s.fontWeight,
        s.color,
        s.anchor,
        s.baselineY,
        s.background,
      ]),
    ).toEqual([
      ['Alex Rivera', 104, 900, 'white', 'top-center', 900, null],
      ['@alexrivera', 60, 800, '#FFE600', 'top-center', 1010, null],
      ['Follow for part 2', 46, 700, '#B8BCC6', 'top-center', 1110, null],
    ]);
  });

  it('compiles to a color source with the lines drawn over it', async () => {
    const comp = applyOps(shot(), (await card(shot(), END)).ops);
    const plan = compileTimeline(comp, fontCtx());
    expect(plan.durationSec).toBe(13);
    expect(plan.steps.some((s) => s.args.join(' ').includes('color=c=0x111318'))).toBe(true);
    expect(drawtexts(comp).map((f) => [f.x, f.y, f.fontsize])).toEqual([
      ['(w-text_w)/2', '900-ascent', '104'],
      ['(w-text_w)/2', '1010-ascent', '60'],
      ['(w-text_w)/2', '1110-ascent', '46'],
    ]);
  });

  it('centers the lines around the middle of a landscape frame', async () => {
    const plan = await card(shot({ width: 1920, height: 1080 }), END);
    expect(styles(plan).map((s) => s.baselineY)).toEqual([480, 590, 690]);
  });

  it('leaves out a line not given, keeping the others in place', async () => {
    const plan = await card(shot(), { ...END, handle: undefined });
    expect(styles(plan).map((s) => [s.text, s.baselineY])).toEqual([
      ['Alex Rivera', 900],
      ['Follow for part 2', 1110],
    ]);
  });
});

describe('author card refusals', () => {
  const refuses = async (
    request: Parameters<typeof card>[1],
    message: RegExp,
    comp: Composition = shot(),
  ): Promise<void> => {
    await expect(card(comp, request)).rejects.toThrow(message);
  };

  it('refuses a card without a name, a blank line, or a line break', async () => {
    await refuses({ preset: 'name-tag' }, /A name-tag needs a name to show/);
    await refuses({ preset: 'name-tag', name: '  ' }, /A name-tag's name can't be blank/);
    await refuses({ ...END, cta: '' }, /An? end-card's call to action can't be blank/);
    await refuses({ preset: 'name-tag', name: 'Alex\nRivera' }, /name is one line/);
  });

  it("refuses the other card's lines, a scale, and text on a zoom preset", async () => {
    await refuses({ ...TAG, handle: '@a' }, /A name-tag takes a name and a role, not a handle/);
    await refuses(
      { ...END, role: 'CEO' },
      /takes a name, a handle and a call to action \(cta\), not a role/,
    );
    await refuses({ ...TAG, scale: 1.3 }, /A name-tag has no scale/);
    await refuses(
      { preset: 'punch-in', name: 'Alex' },
      /A punch-in frames the picture and shows no text, so it takes no name/,
    );
  });

  it('refuses a short range, a name tag past the picture, and an end card not at its end', async () => {
    await refuses({ ...TAG, toSec: 1.2 }, /needs a range of at least 0.5 s/);
    await refuses({ ...TAG, toSec: 11 }, /The picture ends at 10.000 s, before the range does/);
    await refuses({ ...END, fromSec: 8 }, /goes right after the picture, which ends at 10.000 s/);
    await refuses(
      TAG,
      /no picture track/,
      applyOps(emptyComposition(PORTRAIT), [{ op: 'addTrack', track: videoTrack({ id: 'v0' }) }]),
    );
  });

  it('refuses a range over another card, and a cards track that holds video', async () => {
    const tagged = applyOps(shot(), (await card(shot(), TAG)).ops);
    await refuses(
      { ...TAG, fromSec: 3, toSec: 6 },
      /Track "cards" already shows clip "new1" from 1.00 to 4.00 s/,
      tagged,
    );
    await expect(card(tagged, { ...TAG, fromSec: 4, toSec: 6 })).resolves.toBeDefined();
    const misused = shot(PORTRAIT, [
      { op: 'addTrack', track: videoTrack({ id: 'cards' }) },
      {
        op: 'addClip',
        trackId: 'cards',
        clip: mediaClip({ id: 'b', mediaId: A, sourceOutSec: 2, startSec: 0 }),
      },
    ]);
    await expect(planPreset(misused, { ...TAG, fromSec: 1, toSec: 4 })).rejects.toThrow(
      /Track "cards" holds more than text/,
    );
  });
});

describe('apply_preset verb with a card', () => {
  const ctx: VerbContext = {
    ingest: async () => {
      throw new Error('not used');
    },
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
  };

  it('takes the lines and font family, and lowers to the card ops', async () => {
    const verb = EditableVerbSchema.parse({
      verb: 'apply_preset',
      preset: 'end-card',
      fromSec: 10,
      toSec: 13,
      name: 'Alex Rivera',
      handle: '@alexrivera',
      cta: 'Follow for part 2',
      fontFamily: 'Montserrat',
    });
    const ops = await lowerVerb(shot(), verb, ctx);
    const texts = ops.flatMap((op) =>
      op.op === 'addClip' && op.clip.kind === 'text' ? [(op.clip as TextClip).text] : [],
    );
    expect(texts).toEqual(['Alex Rivera', '@alexrivera', 'Follow for part 2']);
    expect(ops.some((op) => op.op === 'addClip' && op.clip.kind === 'color')).toBe(true);
  });

  it('refuses an empty line at the boundary', () => {
    expect(
      EditableVerbSchema.safeParse({
        verb: 'apply_preset',
        preset: 'name-tag',
        fromSec: 1,
        toSec: 4,
        name: '',
      }).success,
    ).toBe(false);
  });
});
