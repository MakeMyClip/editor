import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listFilters, resolveFfmpeg } from '../../src/ffmpeg/run.js';
import {
  buildFrameAtPlan,
  compileTimeline,
  MAX_HIGHLIGHTED_WORDS,
} from '../../src/timeline/compile.js';
import {
  type Composition,
  emptyComposition,
  type TextStyle,
  type TextWord,
} from '../../src/timeline/composition.js';
import { resetComposition } from '../../src/timeline/document-store.js';
import { applyOps, colorClip, textClip, videoTrack } from '../../src/timeline/ops.js';
import { exportTimelines, runPlan } from '../../src/timeline/run-plan.js';
import { startUiServer } from '../../src/ui/server.js';

// Word-timed captions drawn by real FFmpeg: the highlight must sit on the word
// being spoken, every word on one baseline, and a frame preview must match the
// export around a word change. Runs where FFmpeg can draw text (CI's Linux
// build can't).
const IS_CI = process.env.CI === 'true';
const HAS_DRAWTEXT = IS_CI && (await listFilters()).has('drawtext');

const W = 1080;
const H = 1920;

let workspace: string;
beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'mmc-word-captions-'));
});
afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

interface Box {
  x1: number;
  x2: number;
  y1: number;
  y2: number;
}

/** The RGB pixels of an image file, or of frame `frame` of a video. */
async function pixels(file: string, frame?: number): Promise<Buffer> {
  const select = frame === undefined ? [] : ['-vf', `select=eq(n\\,${frame})`, '-frames:v', '1'];
  const { stdout } = await execa(
    // The FFmpeg export resolves, so frames are read by the one that drew them.
    resolveFfmpeg().path,
    ['-v', 'error', '-i', file, ...select, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
    { encoding: 'buffer' },
  );
  return Buffer.from(stdout);
}

/** The bounding box of the pixels that pass `is`, or null when none do. */
function boxOf(rgb: Buffer, is: (r: number, g: number, b: number) => boolean): Box | null {
  let box: Box | null = null;
  for (let i = 0; i < rgb.length; i += 3) {
    if (!is(rgb[i] ?? 0, rgb[i + 1] ?? 0, rgb[i + 2] ?? 0)) continue;
    const x = (i / 3) % W;
    const y = Math.floor(i / 3 / W);
    box = box
      ? {
          x1: Math.min(box.x1, x),
          x2: Math.max(box.x2, x),
          y1: Math.min(box.y1, y),
          y2: Math.max(box.y2, y),
        }
      : { x1: x, x2: x, y1: y, y2: y };
  }
  return box;
}

const isYellow = (r: number, g: number, b: number): boolean => r > 200 && g > 200 && b < 80;
const isWhite = (r: number, g: number, b: number): boolean => r > 200 && g > 200 && b > 200;

/** 3 s of black with one caption over it, all of it on screen the whole time. */
function captioned(text: string, style: Partial<TextStyle>, words?: TextWord[]): Composition {
  return applyOps(emptyComposition({ width: W, height: H, background: 'black' }), [
    { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
    {
      op: 'addClip',
      trackId: 'v0',
      clip: colorClip({ id: 'bg', color: 'black', durationSec: 3, startSec: 0 }),
    },
    { op: 'addTrack', track: videoTrack({ id: 'captions' }) },
    {
      op: 'addClip',
      trackId: 'captions',
      clip: textClip({
        id: 'c',
        text,
        durationSec: 3,
        startSec: 0,
        ...(words && { words }),
        style: { anchor: 'bottom-center', margin: { x: 60, y: 600 }, ...style },
      }),
    },
  ]);
}

async function frameAt(doc: Composition, sec: number, name: string): Promise<Buffer> {
  const output = join(workspace, `${name}.png`);
  // Its own tag, so frames rendered at once don't share segment files.
  await runPlan(
    buildFrameAtPlan(doc, { media: new Map(), dir: workspace, output, tag: name }, sec),
  );
  return pixels(output);
}

async function exported(doc: Composition, name = 'export'): Promise<string> {
  const output = join(workspace, `${name}.mp4`);
  await runPlan(compileTimeline(doc, { media: new Map(), dir: workspace, output }));
  return output;
}

describe.skipIf(!HAS_DRAWTEXT)('word-timed captions drawn by real FFmpeg', () => {
  const doc = captioned(
    'one big trick',
    { fontSize: 120, color: 'white', uppercase: true, highlight: { color: '#FFE600' } },
    [
      { text: 'one', startSec: 0 },
      { text: 'big', startSec: 1 },
      { text: 'trick', startSec: 2 },
    ],
  );

  it('puts the highlight on the word being spoken, every word on one baseline', async () => {
    const said = await Promise.all(
      [0.5, 1.5, 2.5].map(async (sec, i) => {
        const rgb = await frameAt(doc, sec, `word-${i}`);
        return { yellow: boxOf(rgb, isYellow), white: boxOf(rgb, isWhite) };
      }),
    );
    const [one, big, trick] = said.map((s) => s.yellow);
    if (!one || !big || !trick) throw new Error('a spoken word has no highlight');
    // Each highlight sits right of the last, and only one word is lit at a time.
    expect(big.x1).toBeGreaterThan(one.x2);
    expect(trick.x1).toBeGreaterThan(big.x2);
    // Capitals with no descenders: every word ends on the same row.
    expect(Math.abs(big.y2 - one.y2)).toBeLessThanOrEqual(1);
    expect(Math.abs(trick.y2 - one.y2)).toBeLessThanOrEqual(1);
    // The words not being spoken stay white, on the same row, around the lit one.
    const middle = said[1]?.white;
    expect(middle?.x1).toBeLessThan(big.x1);
    expect(middle?.x2).toBeGreaterThan(big.x2);
    expect(Math.abs((middle?.y2 ?? 0) - big.y2)).toBeLessThanOrEqual(1);
    // The line is centered: as far from the left edge as from the right.
    const line = { x1: middle?.x1 ?? 0, x2: middle?.x2 ?? 0 };
    expect(Math.abs(line.x1 - (W - 1 - line.x2))).toBeLessThanOrEqual(12);
  }, 60_000);

  it('keeps a short word on the baseline of a tall one, at every anchor', async () => {
    // "Hot" is cap height, "ace" x-height; neither has a descender, so both
    // end on one row however tall they are.
    for (const anchor of ['bottom-center', 'top-center', 'center'] as const) {
      const mixed = captioned(
        'Hot ace',
        { fontSize: 120, color: 'white', anchor, highlight: { color: '#FFE600' } },
        [
          { text: 'Hot', startSec: 0 },
          { text: 'ace', startSec: 1 },
        ],
      );
      const tall = boxOf(await frameAt(mixed, 0.5, `tall-${anchor}`), isYellow);
      const short = boxOf(await frameAt(mixed, 1.5, `short-${anchor}`), isYellow);
      if (!tall || !short) throw new Error(`a spoken word has no highlight (${anchor})`);
      expect(short.y1 - tall.y1, anchor).toBeGreaterThan(20);
      expect(Math.abs(short.y2 - tall.y2), anchor).toBeLessThanOrEqual(1);
    }
  }, 60_000);

  it("keeps a kerned line's words inside the line's box", async () => {
    // FFmpeg 7.1 kerns "AV" pairs, which narrows the box it sizes to the
    // line; words placed one by one by their advances would run past it.
    const kerned = captioned(
      'AVAVA I',
      {
        fontSize: 100,
        color: 'white',
        fontFamily: 'Times New Roman',
        fontWeight: 700,
        background: '#0000FF',
        padding: 12,
        highlight: { color: '#FFE600' },
      },
      [
        { text: 'AVAVA', startSec: 0 },
        { text: 'I', startSec: 1 },
      ],
    );
    const rgb = await frameAt(kerned, 1.5, 'kerned');
    const box = boxOf(rgb, (r, g, b) => b > 200 && r < 80 && g < 80);
    const letters = boxOf(rgb, (r, g, b) => isWhite(r, g, b) || isYellow(r, g, b));
    if (!box || !letters) throw new Error('the line or its box is missing');
    expect(letters.x1).toBeGreaterThan(box.x1);
    expect(letters.x2).toBeLessThan(box.x2);
    expect(letters.y1).toBeGreaterThan(box.y1);
    expect(letters.y2).toBeLessThan(box.y2);
  }, 60_000);

  it('matches the export on each side of a word change', async () => {
    const video = await exported(doc);
    // At 30 fps, frame 29 is the last of "one" and frame 30 the first of "big".
    for (const frame of [29, 30, 31]) {
      const inExport = boxOf(await pixels(video, frame), isYellow);
      const inPreview = boxOf(await frameAt(doc, frame / 30, `frame-${frame}`), isYellow);
      expect(inExport, `frame ${frame}`).not.toBeNull();
      for (const side of ['x1', 'x2', 'y1', 'y2'] as const) {
        expect(
          Math.abs((inExport?.[side] ?? 0) - (inPreview?.[side] ?? 0)),
          `frame ${frame} ${side}`,
        ).toBeLessThanOrEqual(2);
      }
    }
    const last = boxOf(await pixels(video, 29), isYellow);
    const first = boxOf(await pixels(video, 30), isYellow);
    expect(first?.x1).toBeGreaterThan(last?.x2 ?? Number.POSITIVE_INFINITY);
  }, 60_000);

  it('highlights the first word on the first frame even when the next starts a millisecond later', async () => {
    const quick = captioned(
      'one two',
      { fontSize: 120, color: 'white', highlight: { color: '#FFE600' } },
      [
        { text: 'one', startSec: 0 },
        { text: 'two', startSec: 0.001 },
      ],
    );
    const video = await exported(quick);
    const firstWord = boxOf(await pixels(video, 0), isYellow);
    const secondWord = boxOf(await pixels(video, 1), isYellow);
    if (!firstWord || !secondWord) throw new Error('a spoken word has no highlight');
    expect(firstWord.x2).toBeLessThan(secondWord.x1);
  }, 60_000);

  it('pops a word in and settles it, the same in the export and a frame preview', async () => {
    const popped = captioned('WOW', { fontSize: 160, color: 'white', pop: true });
    const video = await exported(popped);
    const width = (rgb: Buffer): number => {
      const box = boxOf(rgb, isWhite);
      return box ? box.x2 - box.x1 : 0;
    };
    const first = width(await pixels(video, 0));
    const settled = width(await pixels(video, 6));
    // 14% larger on the first frame, back to its size after 0.1 s.
    expect(first / settled).toBeGreaterThan(1.1);
    expect(first / settled).toBeLessThan(1.18);
    expect(width(await pixels(video, 9))).toBe(settled);
    expect(Math.abs(width(await frameAt(popped, 0, 'pop-0')) - first)).toBeLessThanOrEqual(2);
    expect(Math.abs(width(await frameAt(popped, 0.2, 'pop-6')) - settled)).toBeLessThanOrEqual(2);
  }, 60_000);

  it('warns in each export result when it draws captions whole past the highlight cap', async () => {
    const half = Math.ceil((MAX_HIGHLIGHTED_WORDS + 1) / 2);
    const many = (id: string, startSec: number) =>
      textClip({
        id,
        text: Array(half).fill('A').join(' '),
        durationSec: 1,
        startSec,
        words: Array.from({ length: half }, (_, i) => ({ text: 'A', startSec: i / half })),
        style: { fontSize: 40, color: 'white', highlight: { color: '#FFE600' } },
      });
    const crowded = applyOps(emptyComposition({ width: W, height: H, background: 'black' }), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: colorClip({ id: 'bg', color: 'black', durationSec: 3, startSec: 0 }),
      },
      { op: 'addTrack', track: videoTrack({ id: 'captions' }) },
      { op: 'addClip', trackId: 'captions', clip: many('c1', 0) },
      { op: 'addClip', trackId: 'captions', clip: many('c2', 1.5) },
    ]);
    const saved = process.env.MAKEMYCLIP_WORKSPACE;
    process.env.MAKEMYCLIP_WORKSPACE = workspace;
    try {
      await resetComposition(crowded, 'crowded');
      const warned = {
        warnings: [expect.stringMatching(`clip "bg" have ${2 * half} highlighted words`)],
      };
      const [result] = await exportTimelines(['crowded'], join(workspace, 'out'));
      expect(result).toMatchObject(warned);
      const server = await startUiServer({ openBrowser: false });
      try {
        const res = await fetch(`${server.url}/api/timeline/export?timeline=crowded`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
        expect(await res.json()).toMatchObject(warned);
      } finally {
        await server.stop();
      }
    } finally {
      if (saved === undefined) delete process.env.MAKEMYCLIP_WORKSPACE;
      else process.env.MAKEMYCLIP_WORKSPACE = saved;
    }
  }, 60_000);

  it('carries a pop on across a split of its caption', async () => {
    const popped = captioned('WOW', { fontSize: 160, color: 'white', pop: true });
    const split = applyOps(popped, [
      { op: 'splitClip', clipId: 'c', atSec: 0.05, newClipId: 'c2' },
    ]);
    const width = (rgb: Buffer): number => {
      const box = boxOf(rgb, isWhite);
      return box ? box.x2 - box.x1 : 0;
    };
    const whole = await exported(popped);
    const wholeWidths = await Promise.all(
      [1, 2, 3, 6].map(async (n) => width(await pixels(whole, n))),
    );
    const halves = await exported(split, 'split');
    // Frames 2 and 3 come after the split, still mid-pop and just settled.
    for (const [i, n] of [1, 2, 3, 6].entries()) {
      expect(
        Math.abs(width(await pixels(halves, n)) - (wholeWidths[i] ?? 0)),
        `frame ${n}`,
      ).toBeLessThanOrEqual(2);
    }
  }, 60_000);
});
