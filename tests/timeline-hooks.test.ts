import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { runTimeline } from '../src/cli-timeline.js';
import * as fonts from '../src/ffmpeg/font.js';
import * as editor from '../src/index.js';
import * as captions from '../src/timeline/captions.js';
import {
  CARD_TRACK,
  CardError,
  type CardPlan,
  HOOK_TRACK,
  type HookPlan,
  planCard,
} from '../src/timeline/cards.js';
import { type CompileContext, compileTimeline } from '../src/timeline/compile.js';
import {
  type Composition,
  emptyComposition,
  type TextClip,
  type TextStyle,
} from '../src/timeline/composition.js';
import { readComposition, writeComposition } from '../src/timeline/document-store.js';
import * as registry from '../src/timeline/media-registry.js';
import {
  applyOps,
  type CompositionOp,
  mediaClip,
  textClip,
  videoTrack,
} from '../src/timeline/ops.js';
import { PRESET_CATALOG, type PresetRequest, planPreset } from '../src/timeline/presets.js';
import type { MediaId } from '../src/timeline/schema.js';
import { EditableVerbSchema, lowerVerb, type VerbContext } from '../src/timeline/verbs.js';
import { parseFilter } from './ffmpeg-parse.js';

const A = 'm_aaaaaaaaaaaa' as MediaId;
const PORTRAIT = { width: 1080, height: 1920 };
const HOOK = 'Stop editing your videos like this';

// Line breaks follow the per-letter width estimate, not the fonts this
// machine has, so the tests read the same everywhere.
beforeEach(() => {
  vi.spyOn(captions, 'captionFonts').mockReturnValue(() => undefined);
  vi.spyOn(fonts, 'fontPicker').mockReturnValue(() => '/test.ttf');
  vi.spyOn(fonts, 'glyphVerticalBoundsOf').mockReturnValue(() => ({ ascent: 0.72, descent: 0 }));
});
afterEach(() => {
  vi.restoreAllMocks();
});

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

async function hook(
  comp: Composition,
  request: Omit<PresetRequest, 'fromSec' | 'toSec'> & { fromSec?: number; toSec?: number },
): Promise<HookPlan> {
  return (await planPreset(
    comp,
    { fromSec: 0, toSec: 3, ...request } as PresetRequest,
    undefined,
    ids(),
  )) as HookPlan;
}

const TITLE = { preset: 'hook-title', text: HOOK } as const;
const CARD = { preset: 'hook-card', text: HOOK } as const;

function mockAccentedBounds(): void {
  vi.mocked(fonts.glyphVerticalBoundsOf).mockReturnValue((cp) => {
    if (cp === 'Ç'.codePointAt(0)) return { ascent: 0.72, descent: 0.24 };
    if (cp === 'Ǻ'.codePointAt(0)) return { ascent: 1.11, descent: 0 };
    return { ascent: 0.72, descent: 0 };
  });
}

/** The style of each text clip a plan adds, in order. */
function styles(plan: { ops: CompositionOp[] }): Array<Partial<TextStyle> & { text: string }> {
  return plan.ops.flatMap((op) =>
    op.op === 'addClip' && op.clip.kind === 'text'
      ? [{ text: op.clip.text, ...op.clip.style }]
      : [],
  );
}

const lines = (plan: HookPlan): [string, number | undefined, number | undefined][] =>
  styles(plan).map((s) => [s.text, s.fontSize, s.baselineY]);

/** Warnings other than notes about an uninstalled font, which vary by machine. */
const own = (plan: { warnings: string[] }): string[] =>
  plan.warnings.filter(
    (w) => !/isn't installed|variable font|No .* file at weight|has no glyphs/.test(w),
  );

const fontCtx = (): CompileContext => ({
  media: new Map([[A, { path: '/ws/a.mp4', hasAudio: true }]]),
  dir: '/ws',
  output: '/ws/out.mp4',
  fontFor: () => undefined,
});

/** Every drawtext in a compiled timeline, parsed the way FFmpeg reads it, and
 *  the text it draws. */
function drawtexts(comp: Composition): (Record<string, string> & { drawn: string })[] {
  const plan = compileTimeline(comp, fontCtx());
  const files = new Map(plan.steps.flatMap((s) => s.textFiles).map((f) => [f.path, f.content]));
  return plan.steps.flatMap((step) => {
    const fc = step.args[step.args.indexOf('-filter_complex') + 1] ?? '';
    return fc
      .split('drawtext=')
      .slice(1)
      .map((rest) => {
        const { options } = parseFilter(`drawtext=${rest}`);
        return { ...options, drawn: files.get(options.textfile ?? '') ?? '' };
      });
  });
}

describe('hook-title', () => {
  it('puts the hook in outlined capitals below the top bar, in balanced lines', async () => {
    const plan = await hook(shot(), TITLE);
    expect(plan).toMatchObject({
      preset: 'hook-title',
      fromSec: 0,
      toSec: 3,
      track: HOOK_TRACK,
      clipIds: ['new1', 'new2', 'new3'],
    });
    expect(plan.ops[0]).toMatchObject({ op: 'addTrack', track: { id: 'hooks', kind: 'video' } });
    // The picked mock's values on 1080×1920: the top 240 px clear, baselines
    // 360, 454 and 548, the text as typed and drawn in capitals.
    const look = {
      fontFamily: 'Montserrat',
      fontWeight: 900,
      fontSize: 84,
      color: 'white',
      background: null,
      uppercase: true,
      outline: { width: 7, color: 'black' },
      shadow: { x: 0, y: 6, color: 'black@0.55' },
      anchor: 'top-center',
      margin: { x: 151, y: 240 },
    };
    expect(styles(plan)).toEqual([
      { text: 'Stop editing', ...look, baselineY: 360 },
      { text: 'your videos', ...look, baselineY: 454 },
      { text: 'like this', ...look, baselineY: 548 },
    ]);
    expect(own(plan)).toEqual([]);
  });

  it('compiles each line to a centered drawtext on its baseline, in capitals', async () => {
    const plan = await hook(shot(), TITLE);
    const filters = drawtexts(applyOps(shot(), plan.ops));
    expect(
      filters.map((f) => [
        f.drawn,
        f.x,
        f.y,
        f.fontsize,
        f.fontcolor,
        f.borderw,
        f.bordercolor,
        f.shadowy,
        f.box,
      ]),
    ).toEqual([
      ['STOP EDITING', '(w-text_w)/2', '360-ascent', '84', 'white', '7', 'black', '6', undefined],
      ['YOUR VIDEOS', '(w-text_w)/2', '454-ascent', '84', 'white', '7', 'black', '6', undefined],
      ['LIKE THIS', '(w-text_w)/2', '548-ascent', '84', 'white', '7', 'black', '6', undefined],
    ]);
    expect(new Set(filters.map((f) => f.enable))).toEqual(new Set(['gte(t,0)*lt(t,3)']));
  });

  it('adds space for the ink above and below adjacent outlined rows', async () => {
    mockAccentedBounds();
    const comp = shot();
    const plan = await hook(comp, { ...TITLE, text: 'ç\nǻ\nOK' });
    expect(drawtexts(applyOps(comp, plan.ops)).map((f) => [f.drawn, f.y, f.fontsize])).toEqual([
      ['Ç', '360-ascent', '84'],
      ['Ǻ', '496-ascent', '84'],
      ['OK', '590-ascent', '84'],
    ]);
  });

  it('clears the outlined tail and shadow of an ASCII capital Q', async () => {
    vi.mocked(fonts.glyphVerticalBoundsOf).mockReturnValue((cp) => ({
      ascent: 0.72,
      descent: cp === 0x51 ? 0.17 : 0,
    }));
    const comp = shot();
    const plan = await hook(comp, { ...TITLE, text: 'QUICK FAQ\nON EDITING' });
    expect(drawtexts(applyOps(comp, plan.ops)).map((f) => [f.drawn, f.y, f.fontsize])).toEqual([
      ['QUICK FAQ', '360-ascent', '84'],
      ['ON EDITING', '457-ascent', '84'],
    ]);
  });

  it('keeps the outline and shadow when outlined capitals shrink, spacing rows by them', async () => {
    const rows = styles(
      await hook(shot(), { ...TITLE, text: 'Stop editing your videos\nlike this' }),
    );
    expect(
      rows.map(({ outline, shadow, baselineY }) => [outline?.width, shadow?.y, baselineY]),
    ).toEqual([
      [7, 6, 322],
      [7, 6, 377],
    ]);
  });

  it('keeps the canvas-scaled outline when both rows fit at the preset size', async () => {
    const comp = shot({ width: 240, height: 426 });
    const rows = styles(await hook(comp, { ...TITLE, text: 'WATCH\nTHIS' }));
    expect(
      rows.map(({ fontSize, outline, baselineY }) => [fontSize, outline?.width, baselineY]),
    ).toEqual([
      [19, 2, 80],
      [19, 2, 101],
    ]);
  });

  it('reserves space for stacked combining marks when the font has no outline bounds', async () => {
    vi.mocked(fonts.glyphVerticalBoundsOf).mockReturnValue(null);
    const rows = styles(await hook(shot(), { ...TITLE, text: 'A\nA\u0302\u0303' }));
    expect(rows.map((row) => row.fontSize)).toEqual([84, 84]);
    expect(rows[1]?.baselineY).toBeGreaterThan(454);
  });

  it('keeps a short hook on one line, and the lines the text breaks itself', async () => {
    expect(lines(await hook(shot(), { ...TITLE, text: 'Watch this' }))).toEqual([
      ['Watch this', 84, 360],
    ]);
    expect(
      lines(await hook(shot(), { ...TITLE, text: 'Stop editing your videos\nlike this' })),
    ).toEqual([
      // Too wide as given, so both lines shrink together.
      ['Stop editing your videos', 46, 322],
      ['like this', 46, 377],
    ]);
    expect(lines(await hook(shot(), { ...TITLE, text: '  Stop  \r\n  like   this ' }))).toEqual([
      ['Stop', 84, 360],
      ['like this', 84, 454],
    ]);
  });

  it('takes a line more only when it narrows the widest line', async () => {
    // The long word is the widest line however the rest breaks.
    const plan = await hook(shot(), { ...TITLE, text: 'Overwhelmingly is it' });
    expect(styles(plan).map((s) => s.text)).toEqual(['Overwhelmingly', 'is it']);
  });

  it('shrinks a hook too long for three lines, all lines alike, and says so', async () => {
    const plan = await hook(shot(), {
      ...TITLE,
      text: 'Why nobody tells you the real reason your videos never get past two hundred views',
    });
    const sizes = new Set(styles(plan).map((s) => s.fontSize));
    expect(styles(plan)).toHaveLength(3);
    expect(sizes.size).toBe(1);
    expect([...sizes][0]).toBeLessThan(84);
    expect(own(plan)).toEqual([
      expect.stringMatching(
        /^The hook-title's text is too wide for the safe area in 3 lines at 84 px, so it is drawn at \d+ px\. Shorten it to keep the size\.$/,
      ),
    ]);
  });

  it('measures the capitals it draws, not the letters typed', async () => {
    // Twelve a's fit at 84 px (0.64 em each), twelve A's don't (0.8 em).
    const plan = await hook(shot(), { ...TITLE, text: 'a'.repeat(12) });
    expect(lines(plan)).toEqual([['a'.repeat(12), 79, 355]]);
    expect(own(plan)).toHaveLength(1);
  });

  it('keeps the mock size when a line fits the width exactly', async () => {
    const comp = shot({ width: 1174, height: 1080 });
    const text = 'I'.repeat(15);
    // Fifteen glyphs at 6/7 em take exactly 1080 px at 84 px.
    vi.mocked(captions.captionFonts).mockReturnValue(() => () => 1080 / 84 / 15);
    expect(lines(await hook(comp, { ...TITLE, text }))).toEqual([[text, 84, 160]]);
  });

  it.each(['Watch this\nここです', 'Watch this ここです'])(
    'uses the fonts of separate lines when no one font can draw %j',
    async (text) => {
      const japanese = /[\u3040-\u30ff]/u;
      vi.mocked(captions.captionFonts).mockReturnValue((line) =>
        japanese.test(line) && /[A-Z]/.test(line) ? null : undefined,
      );
      const comp = shot();
      const plan = await hook(comp, { ...TITLE, text });
      const ctx = {
        ...fontCtx(),
        fontFor: (line: string) => (japanese.test(line) ? '/japanese.ttf' : '/latin.ttf'),
      };
      expect(lines(plan)).toEqual([
        ['Watch this', 84, 360],
        ['ここです', 84, 454],
      ]);
      expect(compileTimeline(applyOps(comp, plan.ops), ctx).steps[0]?.textFiles).toEqual([
        expect.objectContaining({ content: 'WATCH THIS' }),
        expect.objectContaining({ content: 'ここです' }),
      ]);
    },
  );

  it('sizes and positions the whole block using the widest line in its own font', async () => {
    const latin = (): number => 1.4;
    const fallback = (): number => 0.5;
    vi.mocked(captions.captionFonts).mockReturnValue((line) =>
      line.includes('右') ? fallback : latin,
    );
    const plan = await hook(shot(), { ...TITLE, text: 'XXXXXXXX\n右' });
    expect(lines(plan)).toEqual([
      ['XXXXXXXX', 68, 344],
      ['右', 68, 420],
    ]);
    expect(own(plan)).toEqual([expect.stringMatching(/too wide.*in 2 lines.*68 px/)]);
  });

  it('keeps invisible characters within visible lines when wrapping', async () => {
    const word = 'A'.repeat(12);
    const plan = await hook(shot(), { ...TITLE, text: `${word} \u200B ${word}` });
    expect(styles(plan).map((s) => s.text)).toEqual([word, `\u200B ${word}`]);
  });

  it('wraps at ideographic spaces and retains any spaces inside a row', async () => {
    const plan = await hook(shot(), { ...TITLE, text: 'Watch\u3000this\u3000now' });
    expect(lines(plan)).toEqual([
      ['Watch', 84, 360],
      ['this\u3000now', 84, 454],
    ]);
  });

  it.each([
    ['動画編集はここから始めよう', ['動画編集はここ', 'から始めよう']],
    ['影片剪輯，從這裡開始', ['影片剪輯，', '從這裡開始']],
    ['動画編集は「ここから」始めよう', ['動画編集は「ここ', 'から」始めよう']],
  ])('wraps %s at word boundaries without inserting spaces', async (text, expected) => {
    const plan = await hook(shot(), { ...TITLE, text });
    expect(styles(plan).map((line) => [line.text, line.fontSize])).toEqual(
      expected.map((line) => [line, 84]),
    );
  });

  it.each([
    ['WATCHING 。 開始', ['WATCHING 。', '開始']],
    ['剪輯 「 WATCHING', ['剪輯', '「 WATCHING']],
  ])('keeps spaced CJK punctuation with its word in %s', async (text, expected) => {
    const plan = await hook(shot(), { ...TITLE, text });
    expect(styles(plan).map((line) => line.text)).toEqual(expected);
  });

  it('leaves explicit CJK line breaks in place', async () => {
    const first = '動画編集はここから始めよう';
    const plan = await hook(shot(), { ...TITLE, text: `${first}\n今すぐ` });
    expect(styles(plan).map((line) => line.text)).toEqual([first, '今すぐ']);
    expect(styles(plan)[0]?.fontSize).toBeLessThan(84);
  });

  it.each(['one-two-three-four', 'редактирование', '영상편집은여기에서시작하세요'])(
    'keeps %s unbroken',
    async (text) => {
      const plan = await hook(shot(), { ...TITLE, text });
      expect(styles(plan).map((line) => line.text)).toEqual([text]);
    },
  );

  it('reuses a shared font when balancing repeated words', async () => {
    const glyphWidth = (cp: number): number => (cp === 32 ? 0.32 : 0.4);
    const fontFor = vi.fn(() => glyphWidth);
    vi.mocked(captions.captionFonts).mockReturnValue(fontFor);
    const word = 'I';
    const text = Array(99).fill(word).join(' ');
    const plan = await hook(shot(), { ...TITLE, text });
    expect(styles(plan).map((line) => [line.text.split(' ').length, line.fontSize])).toEqual([
      [33, 32],
      [33, 32],
      [33, 32],
    ]);
    expect(fontFor.mock.calls.length).toBeLessThan(10);
  });

  it('keeps outlines and shadows apart when three long lines shrink to 1 px', async () => {
    vi.mocked(captions.captionFonts).mockReturnValue(() => () => 20);
    const plan = await hook(shot(), { ...TITLE, text: Array(3).fill('W'.repeat(25)).join('\n') });
    expect(lines(plan).map(([, size, baseline]) => [size, baseline])).toEqual([
      [1, 277],
      [1, 299],
      [1, 321],
    ]);
  });

  it('scales with the short side and keeps 40 px from the top off portrait', async () => {
    const wide = await hook(shot({ width: 1920, height: 1080 }), TITLE);
    expect(lines(wide)).toEqual([
      ['Stop editing your', 84, 160],
      ['videos like this', 84, 254],
    ]);
    expect(styles(wide)[0]?.margin).toEqual({ x: 40, y: 40 });
    const small = await hook(shot({ width: 720, height: 1280 }), { ...TITLE, text: 'Watch this' });
    expect(styles(small).map((s) => [s.fontSize, s.outline?.width, s.baselineY])).toEqual([
      [56, 5, 240],
    ]);
  });
});

describe('hook-card', () => {
  it('centers capitals on dark boxes a little above the middle of the frame', async () => {
    const plan = await hook(shot(), CARD);
    expect(plan).toMatchObject({ preset: 'hook-card', track: HOOK_TRACK });
    const look = {
      fontFamily: 'Montserrat',
      fontWeight: 900,
      fontSize: 80,
      color: '#FFE600',
      background: 'black@0.65',
      padding: 24,
      uppercase: true,
      anchor: 'top-center',
      margin: { x: 151, y: 240 },
    };
    expect(styles(plan)).toEqual([
      { text: 'Stop editing', ...look, baselineY: 710 },
      { text: 'your videos', ...look, baselineY: 848 },
      { text: 'like this', ...look, baselineY: 986 },
    ]);
    const filters = drawtexts(applyOps(shot(), plan.ops));
    expect(filters.map((f) => [f.drawn, f.x, f.y, f.boxcolor, f.boxborderw])).toEqual([
      ['STOP EDITING', '(w-text_w)/2', '710-ascent', 'black@0.65', '24'],
      ['YOUR VIDEOS', '(w-text_w)/2', '848-ascent', 'black@0.65', '24'],
      ['LIKE THIS', '(w-text_w)/2', '986-ascent', 'black@0.65', '24'],
    ]);
  });

  it('keeps the block centered whatever its line count', async () => {
    expect(lines(await hook(shot(), { ...CARD, text: 'Watch this' }))).toEqual([
      ['Watch this', 80, 848],
    ]);
    expect(lines(await hook(shot(), { ...CARD, text: 'Watch\nthis' }))).toEqual([
      ['Watch', 80, 779],
      ['this', 80, 917],
    ]);
  });

  it('keeps boxes apart when adjacent rows have deep and tall accented capitals', async () => {
    mockAccentedBounds();
    const plan = await hook(shot(), { ...CARD, text: 'Ç\nǺ\nOK' });
    expect(lines(plan)).toEqual([
      ['Ç', 80, 700],
      ['Ǻ', 80, 858],
      ['OK', 80, 996],
    ]);
  });

  it('warns when one-word captions show at its height, not word-highlight captions', async () => {
    const captioned = (look: 'one-word' | 'word-highlight'): Composition => {
      const comp = shot();
      const { margin, ...rest } = captions.captionLook(look, comp).style;
      const style = captions.defaultCaptionStyle(comp, rest, margin);
      return applyOps(comp, [
        { op: 'addTrack', track: videoTrack({ id: 'captions' }) },
        {
          op: 'addClip',
          trackId: 'captions',
          clip: textClip({ id: 'c1', text: 'TRICK', startSec: 1, durationSec: 0.5, style }),
        },
      ]);
    };
    expect(own(await hook(captioned('one-word'), CARD))).toEqual([
      expect.stringMatching(
        /^The hook card sits at the height of the text on track "captions" \(clip "c1", 1\.00–1\.50 s\), so the two may overlap\./,
      ),
    ]);
    expect(own(await hook(captioned('word-highlight'), CARD))).toEqual([]);
    expect(own(await hook(captioned('one-word'), TITLE))).toEqual([]);
  });
});

describe('hooks with the other cards', () => {
  it('shows a hook and a name tag over the same seconds, each on its own track', async () => {
    const hooked = applyOps(shot(), (await hook(shot(), CARD)).ops);
    const tag = await planPreset(hooked, {
      preset: 'name-tag',
      fromSec: 0,
      toSec: 3,
      name: 'Alex Rivera',
      role: 'Founder at Northwind',
    });
    expect(own(tag)).toEqual([]);
    const both = applyOps(hooked, tag.ops);
    expect(both.tracks.map((t) => t.id)).toEqual(['v0', HOOK_TRACK, CARD_TRACK]);
    // And the other way round.
    const title = await hook(both, { ...TITLE, fromSec: 3, toSec: 5 });
    expect(own(title)).toEqual([]);
    const tagged = applyOps(
      shot(),
      (await planPreset(shot(), { preset: 'name-tag', fromSec: 0, toSec: 3, name: 'Alex' })).ops,
    );
    expect(own(await hook(tagged, TITLE))).toEqual([]);
  });

  it('raises a hook card above the name tag on a 4:5 canvas', async () => {
    const comp = shot({ width: 1080, height: 1350 });
    const tag = await planPreset(comp, {
      preset: 'name-tag',
      fromSec: 0,
      toSec: 3,
      name: 'Alex Rivera',
    });
    const plan = await hook(applyOps(comp, tag.ops), CARD);
    // Centered, the block would end at 745 px, past the tag's box top at
    // 686; raised, it ends 24 px above it.
    expect(lines(plan)).toEqual([
      ['Stop editing', 80, 342],
      ['your videos', 80, 480],
      ['like this', 80, 618],
    ]);
    expect(own(plan)).toEqual([]);
  });

  it('limits the raise on a 1080 by 1200 canvas and keeps the full font size', async () => {
    const plan = await hook(shot({ width: 1080, height: 1200 }), CARD);
    expect(lines(plan)).toEqual([
      ['Stop editing', 80, 238],
      ['your videos', 80, 376],
      ['like this', 80, 514],
    ]);
  });

  it('fits a short canvas when the boxes fit and the usual inset cushion does not', async () => {
    const plan = await hook(shot({ width: 1920, height: 128 }), {
      ...CARD,
      text: 'ONE\nTWO\nTHREE',
    });
    expect(lines(plan)).toEqual([
      ['ONE', 9, 50],
      ['TWO', 9, 66],
      ['THREE', 9, 82],
    ]);
  });

  it('warns about a name tag when the last hook box reaches it on a short canvas', async () => {
    vi.mocked(fonts.glyphVerticalBoundsOf).mockReturnValue((cp) =>
      cp === 'Ậ'.codePointAt(0) ? { ascent: 0.9, descent: 0.48 } : { ascent: 0.72, descent: 0 },
    );
    const comp = shot({ width: 1080, height: 1200 });
    const tag = await planPreset(comp, {
      preset: 'name-tag',
      fromSec: 0,
      toSec: 3,
      name: 'Alex Rivera',
    });
    const plan = await hook(applyOps(comp, tag.ops), { ...CARD, text: 'ONE\nTWO\nẬ' });
    expect(lines(plan).map(([, size, baseline]) => [size, baseline])).toEqual([
      [80, 238],
      [80, 376],
      [80, 514],
    ]);
    expect(own(plan)).toEqual([expect.stringMatching(/hook card.*track "cards".*may overlap/)]);
  });

  it('refuses a hook over another hook, and a hooks track that holds video', async () => {
    const hooked = applyOps(shot(), (await hook(shot(), TITLE)).ops);
    await expect(hook(hooked, { ...CARD, fromSec: 2, toSec: 4 })).rejects.toThrow(
      /Track "hooks" already shows clip "new1" from 0.00 to 3.00 s\. Pick a range clear of it, or remove that hook first\./,
    );
    await expect(hook(hooked, { ...CARD, fromSec: 3, toSec: 4 })).resolves.toBeDefined();
    const misused = shot(PORTRAIT, [
      { op: 'addTrack', track: videoTrack({ id: 'hooks' }) },
      {
        op: 'addClip',
        trackId: 'hooks',
        clip: mediaClip({ id: 'b', mediaId: A, sourceOutSec: 2, startSec: 0 }),
      },
    ]);
    await expect(hook(misused, TITLE)).rejects.toThrow(
      /Track "hooks" holds more than text; hooks need it for their text/,
    );
  });

  it('places a hook again after a reframe once the old one is removed', async () => {
    const comp = shot();
    const request = { ...TITLE, text: 'Watch this' };
    const plan = await hook(comp, request);
    const reframed = applyOps(applyOps(comp, plan.ops), [
      { op: 'setCanvas', width: 720, height: 1280 },
    ]);
    expect(reframed.tracks.at(-1)?.clips[0]).toMatchObject({ style: { baselineY: 360 } });
    await expect(hook(reframed, request)).rejects.toThrow(/remove that hook first/);
    const cleared = applyOps(
      reframed,
      plan.clipIds.map((clipId) => ({ op: 'removeClip', clipId })),
    );
    expect(lines(await hook(cleared, request))).toEqual([['Watch this', 56, 240]]);
  });
});

describe('hook coverage across cuts', () => {
  it.each([TITLE, CARD])(
    'plans $preset across a cut that export treats as abutting',
    async (request) => {
      const comp = applyOps(emptyComposition(PORTRAIT), [
        { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
        {
          op: 'addClip',
          trackId: 'v0',
          clip: mediaClip({ id: 'a', mediaId: A, sourceOutSec: 1.9999996, startSec: 0 }),
        },
        {
          op: 'addClip',
          trackId: 'v0',
          clip: mediaClip({ id: 'b', mediaId: A, sourceOutSec: 2, startSec: 2 }),
        },
      ]);
      expect(() => compileTimeline(comp, fontCtx())).not.toThrow();
      const plan = await hook(comp, request);
      expect(plan).toMatchObject({ fromSec: 0, toSec: 3, track: HOOK_TRACK });
      expect(plan.ops.filter((op) => op.op === 'addClip')).toEqual(
        plan.clipIds.map((id) =>
          expect.objectContaining({
            trackId: HOOK_TRACK,
            clip: expect.objectContaining({ id, startSec: 0, durationSec: 3, kind: 'text' }),
          }),
        ),
      );
    },
  );
});

describe('hook refusals', () => {
  const refuses = async (
    request: Parameters<typeof hook>[1],
    message: RegExp,
    comp: Composition = shot(),
  ): Promise<void> => {
    await expect(hook(comp, request)).rejects.toThrow(message);
  };

  it('refuses a hook with no text, a blank line, more than three lines or a control character', async () => {
    await refuses({ preset: 'hook-title' }, /A hook-title needs the text to show/);
    await refuses({ ...CARD, text: '   ' }, /A hook-card's text can't be blank/);
    await refuses({ ...TITLE, text: 'One\n\nTwo' }, /has a blank line/);
    await refuses({ ...TITLE, text: 'One\nTwo\nThree\nFour' }, /up to 3 lines.*has 4/);
    await refuses({ ...TITLE, text: 'Stop\tediting' }, /control character/);
  });

  it.each(['\tWatch this', 'Watch this\t', '\uFEFF\tWatch this'])(
    'refuses a control character at the edge of %j',
    async (text) => {
      await refuses({ ...TITLE, text }, /control character/);
    },
  );

  it.each(['\nWatch this', 'Watch this\r\n'])(
    'refuses a blank line at the edge of %j',
    async (text) => {
      await refuses({ ...TITLE, text }, /has a blank line/);
    },
  );

  it.each(['\u200B\u200D', 'Watch\n\u200B'])(
    'refuses an invisible hook line in %j',
    async (text) => {
      await refuses({ ...TITLE, text }, /can't be blank|has a blank line/);
    },
  );

  it.each(['Watch\uFFFE', 'Watch\uFFFF', 'Watch\uD800'])(
    'refuses characters that cannot be written to a valid FCPXML title in %j',
    async (text) => {
      await refuses({ ...TITLE, text }, /invalid Unicode character/);
    },
  );

  it("refuses other cards' lines on a hook, a hook's text elsewhere, and a scale", async () => {
    await refuses({ ...TITLE, name: 'Alex' }, /A hook-title takes the hook's text, not a name/);
    await refuses({ ...CARD, cta: 'Follow' }, /A hook-card takes the hook's text, not a cta/);
    await expect(
      planPreset(shot(), { preset: 'name-tag', fromSec: 0, toSec: 3, name: 'A', text: 'B' }),
    ).rejects.toThrow(/A name-tag takes a name and a role, not text/);
    await expect(
      planPreset(shot(), { preset: 'punch-in', fromSec: 1, toSec: 3, text: 'B' }),
    ).rejects.toThrow(/A punch-in frames the picture and shows no text, so it takes no text/);
    await refuses({ ...TITLE, scale: 1.3 }, /A hook-title has no scale; it takes the text/);
  });

  it('refuses a range past the picture or with a gap in it', async () => {
    await refuses({ ...TITLE, toSec: 11 }, /before the range does, and a hook title shows over/);
    const gap = shot(PORTRAIT, [{ op: 'moveClip', clipId: 'a', startSec: 2 }]);
    await refuses(TITLE, /no picture for the full hook title range/i, gap);
  });

  it('refuses a gap smaller than a millisecond that MP4 export rejects', async () => {
    const gap = shot(PORTRAIT, [
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'b', mediaId: A, sourceOutSec: 2, startSec: 10.0005 }),
      },
    ]);
    expect(() => compileTimeline(gap, fontCtx())).toThrow(/Timeline gap/);
    await refuses(
      { ...TITLE, fromSec: 9, toSec: 11 },
      /no picture for the full hook title range/i,
      gap,
    );
  });

  it('measures the whole gap when the hook starts just before its far edge', async () => {
    const comp = shot(PORTRAIT, [
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'b', mediaId: A, sourceOutSec: 2, startSec: 10.0005 }),
      },
    ]);
    expect(() => compileTimeline(comp, fontCtx())).toThrow(/Timeline gap/);
    await refuses(
      { ...TITLE, fromSec: 10.00045, toSec: 11 },
      /no picture for the full hook title range/i,
      comp,
    );
  });

  it('refuses when adding the first hook would activate a transition on an empty hooks track', async () => {
    const comp = shot(PORTRAIT, [
      {
        op: 'addTrack',
        track: {
          ...videoTrack({ id: HOOK_TRACK }),
          transitions: [{ afterClipId: 'former-hook', durationSec: 1, kind: 'fade' }],
        },
      },
    ]);
    expect(() => compileTimeline(comp, fontCtx())).not.toThrow();
    await refuses(TITLE, /Track "hooks" has transitions.*Remove/i, comp);
  });

  it.each(['Font\uFFFF', 'Font\uDFFF'])(
    'refuses a font family that would break an FCPXML attribute in %j',
    async (fontFamily) => {
      await refuses({ ...TITLE, fontFamily }, /font family.*invalid Unicode character/i);
    },
  );

  it('refuses a hook no font covers, and one that cannot fit even at one pixel', async () => {
    vi.mocked(captions.captionFonts).mockReturnValue(() => null);
    await refuses(CARD, /No font tried has every character in the hook-card's text/);
    vi.mocked(captions.captionFonts).mockReturnValue(() => undefined);
    await refuses(
      { ...TITLE, text: 'W'.repeat(200) },
      /cannot fit in the safe area even at 1 px/,
      shot({ width: 192, height: 1080 }),
    );
  });

  it('refuses an unrenderable word before searching candidate lines', async () => {
    const missing = '\u{10FFFF}';
    const fontFor = vi.fn((text: string) => (text.includes(missing) ? null : undefined));
    vi.mocked(captions.captionFonts).mockReturnValue(fontFor);
    await refuses({ ...TITLE, text: `A B C D E ${missing} F G H I` }, /No font tried/);
    expect(fontFor.mock.calls.slice(1).every(([text]) => !text.includes(' '))).toBe(true);
  });

  it('refuses a paste longer than 200 characters in the card planner', () => {
    expect(() =>
      planCard(shot(), { card: 'hook-card', fromSec: 0, toSec: 3, text: 'A'.repeat(201) }),
    ).toThrow(new CardError("A hook-card's text is limited to 200 characters."));
    expect(captions.captionFonts).not.toHaveBeenCalled();
  });

  it('refuses a canvas too short for the lines inside the safe area', async () => {
    await refuses(
      { ...CARD, text: 'One\nTwo\nThree' },
      /canvas is too short for the hook-card's 3 lines inside the safe area/,
      shot({ width: 1920, height: 120 }),
    );
  });
});

describe('hooks in the catalog, the verb and the CLI', () => {
  it('lists both hooks as ready presets', () => {
    expect(
      PRESET_CATALOG.filter((p) => p.name.startsWith('hook-')).map((p) => [p.name, p.status]),
    ).toEqual([
      ['hook-title', 'ready'],
      ['hook-card', 'ready'],
    ]);
  });

  it('exposes the hook track and plan type and keeps the author-card return type', () => {
    expect(editor).toHaveProperty('HOOK_TRACK', 'hooks');
    expectTypeOf<editor.HookPlan>().toEqualTypeOf<HookPlan>();
    expectTypeOf(planCard<'hook-title'>).returns.toEqualTypeOf<HookPlan>();
    expectTypeOf(planCard<'end-card'>).returns.toEqualTypeOf<CardPlan>();
  });

  it('takes the text over MCP and lowers to the hook ops', async () => {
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
    const verb = EditableVerbSchema.parse({
      verb: 'apply_preset',
      preset: 'hook-title',
      fromSec: 0,
      toSec: 3,
      text: 'Watch\nthis',
    });
    const ops = await lowerVerb(shot(), verb, ctx);
    expect(
      ops.flatMap((op) =>
        op.op === 'addClip' && op.clip.kind === 'text' ? [(op.clip as TextClip).text] : [],
      ),
    ).toEqual(['Watch', 'this']);
    expect(
      EditableVerbSchema.safeParse({
        verb: 'apply_preset',
        preset: 'hook-card',
        fromSec: 0,
        toSec: 3,
        text: '',
      }).success,
    ).toBe(false);
  });

  it('accepts 200 characters over MCP and rejects 201 at the text field', () => {
    const verb = { verb: 'apply_preset', preset: 'hook-title', fromSec: 0, toSec: 3 };
    expect(EditableVerbSchema.safeParse({ ...verb, text: 'A'.repeat(200) }).success).toBe(true);
    const result = EditableVerbSchema.safeParse({ ...verb, text: 'A'.repeat(201) });
    expect(result.error?.issues).toEqual([
      expect.objectContaining({ code: 'too_big', maximum: 200, path: ['text'] }),
    ]);
  });

  describe('clip timeline preset', () => {
    let workspace: string;

    beforeEach(async () => {
      workspace = await mkdtemp(join(tmpdir(), 'mmc-hook-cli-'));
      vi.stubEnv('MAKEMYCLIP_WORKSPACE', workspace);
      vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      await writeComposition(shot());
    });

    afterEach(async () => {
      vi.unstubAllEnvs();
      await rm(workspace, { recursive: true, force: true });
    });

    it('plans a hook from --text without reading the media registry', async () => {
      const lookup = vi
        .spyOn(registry, 'buildMediaMap')
        .mockRejectedValue(new Error('unexpected media lookup'));
      await runTimeline(['preset', 'hook-card', '0', '2.5', '--text', 'Watch this']);
      expect(lookup).not.toHaveBeenCalled();
      expect((await readComposition()).tracks.at(-1)).toMatchObject({
        id: HOOK_TRACK,
        clips: [{ text: 'Watch this', startSec: 0, durationSec: 2.5 }],
      });
    });

    it('refuses --text with no value, keeping --dry-run, before writing', async () => {
      const before = await readComposition();
      await expect(
        runTimeline(['preset', 'hook-title', '0', '3', '--text', '--dry-run']),
      ).rejects.toThrow(/--text needs a value/);
      expect(await readComposition()).toEqual(before);
    });

    it('refuses a misspelled option in any --text slot before writing', async () => {
      const before = await readComposition();
      await expect(
        runTimeline([
          'preset',
          'hook-title',
          '0',
          '3',
          '--text',
          '--dry-rnu',
          '--text',
          'Watch this',
        ]),
      ).rejects.toThrow(/--text needs a value/);
      expect(await readComposition()).toEqual(before);
    });

    it.each([
      ['preset', 'hook-title', '0', '3', '--text=--dry-run'],
      ['--text=--dry-run', 'preset', 'hook-title', '0', '3'],
    ])('takes option-like hook text literally in the equals form (%s …)', async (...args) => {
      await runTimeline(args);
      expect((await readComposition()).tracks.at(-1)).toMatchObject({
        id: HOOK_TRACK,
        clips: [{ text: '--dry-run' }],
      });
    });

    it('takes --text as a literal value for an author-card field in the equals form', async () => {
      await runTimeline(['preset', 'name-tag', '0', '3', '--name=--text']);
      expect((await readComposition()).tracks.at(-1)).toMatchObject({
        id: CARD_TRACK,
        clips: [{ text: '--text' }],
      });
    });

    it('refuses when an earlier hook option would swallow --text', async () => {
      const before = await readComposition();
      await expect(
        runTimeline([
          'preset',
          'hook-title',
          '0',
          '3',
          '--text',
          'Watch',
          '--font-family',
          '--text',
          'Now',
        ]),
      ).rejects.toThrow(/--font-family needs a value/);
      expect(await readComposition()).toEqual(before);
    });
  });
});
