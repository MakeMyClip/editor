import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listFilters, runFfmpeg } from '../../src/ffmpeg/run.js';
import { buildFrameAtPlan } from '../../src/timeline/compile.js';
import { type Composition, emptyComposition } from '../../src/timeline/composition.js';
import { applyOps, type CompositionOp, colorClip, videoTrack } from '../../src/timeline/ops.js';
import { type PresetRequest, planPreset } from '../../src/timeline/presets.js';
import { runPlan } from '../../src/timeline/run-plan.js';

// Hook titles drawn by real FFmpeg: each line's capitals sit on the baseline
// the look gives it, centered, below the top bar; a hook card shows with a
// name tag without the two meeting. Runs where FFmpeg can draw text (CI's
// Linux build can't).
const IS_CI = process.env.CI === 'true';
const HAS_DRAWTEXT = IS_CI && (await listFilters()).has('drawtext');

const W = 1080;
const H = 1920;
const HOOK = 'Stop editing your videos like this';

let workspace: string;
beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'mmc-hooks-'));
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
const isDark = (r: number, g: number, b: number): boolean => r < 70 && g < 70 && b < 70;

/** 3 s of mid gray on a portrait canvas, with the presets planned over it in turn. */
async function dressed(requests: Partial<PresetRequest>[]): Promise<{
  doc: Composition;
  baselines: number[];
}> {
  let doc = applyOps(emptyComposition({ width: W, height: H, background: 'black' }), [
    { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
    {
      op: 'addClip',
      trackId: 'v0',
      clip: colorClip({ id: 'bg', color: '#808080', durationSec: 3, startSec: 0 }),
    },
  ]);
  const baselines: number[] = [];
  for (const request of requests) {
    const plan = await planPreset(doc, { fromSec: 0, toSec: 3, ...request } as PresetRequest);
    if (request.preset?.startsWith('hook-')) {
      for (const op of plan.ops as CompositionOp[]) {
        if (op.op === 'addClip' && op.clip.kind === 'text') {
          baselines.push(op.clip.style.baselineY ?? -1);
        }
      }
    }
    doc = applyOps(doc, plan.ops);
  }
  return { doc, baselines };
}

async function frameAt(doc: Composition, sec: number, name: string): Promise<Buffer> {
  const output = join(workspace, `${name}.png`);
  await runPlan(
    buildFrameAtPlan(doc, { media: new Map(), dir: workspace, output, tag: name }, sec),
  );
  const raw = `${output}.rgb`;
  await runFfmpeg(['-v', 'error', '-i', output, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-y', raw]);
  return readFile(raw);
}

describe.skipIf(!HAS_DRAWTEXT)('hook titles drawn by real FFmpeg', () => {
  it('puts the hook-title capitals on their baselines, centered, below the top bar', async () => {
    const { doc, baselines } = await dressed([{ preset: 'hook-title', text: HOOK }]);
    const rgb = await frameAt(doc, 1, 'title');
    const letters = boxOf(rgb, isWhite);
    if (!letters) throw new Error('the hook title is missing');
    // Capitals with no descenders end on the row above the last baseline.
    expect(baselines[0]).toBe(360);
    expect(Math.abs(letters.y2 - ((baselines.at(-1) ?? 0) - 1))).toBeLessThanOrEqual(1);
    // The first line's capitals start about 0.7 em above its baseline.
    expect(letters.y1).toBeGreaterThan(360 - 0.8 * 84);
    expect(letters.y1).toBeLessThan(360 - 0.6 * 84);
    // Its black outline stays below the 240 px top inset.
    expect(boxOf(rgb, isDark)?.y1).toBeGreaterThanOrEqual(240);
    expect(Math.abs(letters.x1 - (W - 1 - letters.x2))).toBeLessThanOrEqual(12);
  }, 60_000);

  it('shows a hook card on its dark boxes above a name tag, the two apart', async () => {
    const { doc, baselines } = await dressed([
      { preset: 'hook-card', text: HOOK },
      { preset: 'name-tag', name: 'Alex Rivera' },
    ]);
    const rgb = await frameAt(doc, 1, 'card');
    const hook = boxOf(rgb, isYellow);
    const name = boxOf(rgb, isWhite);
    if (!hook || !name) throw new Error('a line is missing');
    expect(Math.abs(hook.y2 - ((baselines.at(-1) ?? 0) - 1))).toBeLessThanOrEqual(1);
    expect(Math.abs(hook.x1 - (W - 1 - hook.x2))).toBeLessThanOrEqual(12);
    // The name tag's letters end on the row above its baseline at 1180, and
    // its box starts below the hook card's last box (24 px past the letters).
    expect(Math.abs(name.y2 - 1179)).toBeLessThanOrEqual(1);
    expect(name.y1 - 16).toBeGreaterThan(hook.y2 + 24);
  }, 60_000);

  it('keeps the boxes apart around accented capitals', async () => {
    const { doc } = await dressed([{ preset: 'hook-card', text: 'ÇQQ\nǺỄA\nTOP' }]);
    const rgb = await frameAt(doc, 1, 'accented-card');
    const edges: number[] = [];
    let wasInside = false;
    for (let y = 0; y < H; y++) {
      const i = (y * W + W / 2) * 3;
      const isInside = rgb.subarray(i, i + 3).some((channel) => Math.abs(channel - 128) > 20);
      if (isInside && !wasInside) edges.push(y);
      wasInside = isInside;
    }
    expect(edges).toHaveLength(3);
  }, 60_000);
});
