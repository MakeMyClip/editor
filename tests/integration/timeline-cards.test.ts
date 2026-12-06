import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { probe } from '../../src/ffmpeg/probe.js';
import { listFilters, resolveFfmpeg } from '../../src/ffmpeg/run.js';
import { buildFrameAtPlan, compileTimeline } from '../../src/timeline/compile.js';
import { type Composition, emptyComposition } from '../../src/timeline/composition.js';
import { applyOps, colorClip, videoTrack } from '../../src/timeline/ops.js';
import { type PresetRequest, planPreset } from '../../src/timeline/presets.js';
import { runPlan } from '../../src/timeline/run-plan.js';

// Author cards drawn by real FFmpeg: each line's baseline lands where the
// look puts it, whatever letters it holds, and an end card plays after the
// picture. Runs where FFmpeg can draw text (CI's Linux build can't).
const IS_CI = process.env.CI === 'true';
const HAS_DRAWTEXT = IS_CI && (await listFilters()).has('drawtext');

const W = 1080;
const H = 1920;

let workspace: string;
beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'mmc-cards-'));
});
afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

/** The RGB pixels of an image file, or of frame `frame` of a video. */
async function pixels(file: string, frame?: number): Promise<Buffer> {
  const select = frame === undefined ? [] : ['-vf', `select=eq(n\\,${frame})`, '-frames:v', '1'];
  const { stdout } = await execa(
    resolveFfmpeg().path,
    ['-v', 'error', '-i', file, ...select, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
    { encoding: 'buffer' },
  );
  return Buffer.from(stdout);
}

interface Box {
  x1: number;
  x2: number;
  y1: number;
  y2: number;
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

const isWhite = (r: number, g: number, b: number): boolean => r > 200 && g > 200 && b > 200;
const isYellow = (r: number, g: number, b: number): boolean => r > 200 && g > 200 && b < 80;

/** 3 s of mid gray on a portrait canvas, with a card planned over it. */
async function carded(request: Omit<PresetRequest, 'fromSec' | 'toSec'> & Partial<PresetRequest>) {
  const picture = applyOps(emptyComposition({ width: W, height: H, background: 'black' }), [
    { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
    {
      op: 'addClip',
      trackId: 'v0',
      clip: colorClip({ id: 'bg', color: '#808080', durationSec: 3, startSec: 0 }),
    },
  ]);
  const plan = await planPreset(picture, { fromSec: 0, toSec: 3, ...request } as PresetRequest);
  return applyOps(picture, plan.ops);
}

async function frameAt(doc: Composition, sec: number, name: string): Promise<Buffer> {
  const output = join(workspace, `${name}.png`);
  await runPlan(
    buildFrameAtPlan(doc, { media: new Map(), dir: workspace, output, tag: name }, sec),
  );
  return pixels(output);
}

describe.skipIf(!HAS_DRAWTEXT)('author cards drawn by real FFmpeg', () => {
  it('puts the name tag on its baselines at the safe side, each line on its box', async () => {
    // No descenders, so each line's letters end on the row above its baseline.
    const doc = await carded({
      preset: 'name-tag',
      name: 'Alex Rivera',
      role: 'Founder at Northwind',
    });
    const rgb = await frameAt(doc, 1, 'tag');
    const name = boxOf(rgb, isWhite);
    const role = boxOf(rgb, isYellow);
    if (!name || !role) throw new Error('a name tag line is missing');
    expect(Math.abs(name.y2 - 1179)).toBeLessThanOrEqual(1);
    expect(Math.abs(role.y2 - 1261)).toBeLessThanOrEqual(1);
    // Left-aligned at x 163, give or take the first letter's side bearing.
    for (const line of [name, role]) {
      expect(line.x1).toBeGreaterThanOrEqual(162);
      expect(line.x1).toBeLessThan(175);
    }
    // The boxes darken the gray from 16 px (name) and 14 px (role) left of x 163.
    const boxed = boxOf(rgb, (r, g, b) => r < 70 && g < 70 && b < 70);
    expect(boxed?.x1).toBe(147);
    expect(boxed && boxed.y2 > role.y2).toBe(true);
  }, 60_000);

  it('keeps a line with no tall letters on the same baseline', async () => {
    const tall = boxOf(
      await frameAt(await carded({ preset: 'name-tag', name: 'Alex Rivera' }), 1, 'tall'),
      isWhite,
    );
    const short = boxOf(
      await frameAt(await carded({ preset: 'name-tag', name: 'ace once' }), 1, 'short'),
      isWhite,
    );
    if (!tall || !short) throw new Error('a name is missing');
    expect(short.y1 - tall.y1).toBeGreaterThan(10);
    expect(Math.abs(short.y2 - tall.y2)).toBeLessThanOrEqual(1);
  }, 60_000);

  it('plays the end card after the picture, its lines centered on the dark card', async () => {
    const picture = applyOps(emptyComposition({ width: W, height: H, background: 'black' }), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: colorClip({ id: 'bg', color: '#808080', durationSec: 3, startSec: 0 }),
      },
    ]);
    const plan = await planPreset(picture, {
      preset: 'end-card',
      fromSec: 3,
      toSec: 5,
      name: 'Alex Rivera',
      handle: '@alexrivera',
      cta: 'Follow for part 2',
    });
    const doc = applyOps(picture, plan.ops);
    const output = join(workspace, 'end.mp4');
    await runPlan(compileTimeline(doc, { media: new Map(), dir: workspace, output }));
    expect((await probe(output)).durationSec).toBeCloseTo(5, 1);

    const before = await pixels(output, 45);
    expect([before[0], before[1], before[2]].every((v) => Math.abs((v ?? 0) - 128) < 8)).toBe(true);

    const card = await pixels(output, 120);
    // The corner shows the card's #111318.
    expect(Math.abs((card[0] ?? 0) - 0x11)).toBeLessThanOrEqual(4);
    expect(Math.abs((card[2] ?? 0) - 0x18)).toBeLessThanOrEqual(4);
    const name = boxOf(card, isWhite);
    const handle = boxOf(card, isYellow);
    if (!name || !handle) throw new Error('an end card line is missing');
    expect(Math.abs(name.y2 - 899)).toBeLessThanOrEqual(1);
    // Centered by advance width, so the letters' side bearings leave a few px either way.
    expect(Math.abs(name.x1 - (W - 1 - name.x2))).toBeLessThanOrEqual(12);
    expect(Math.abs(handle.x1 - (W - 1 - handle.x2))).toBeLessThanOrEqual(12);
    expect(handle.y1).toBeGreaterThan(name.y2);
  }, 60_000);
});
