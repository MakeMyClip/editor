import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { probe } from '../../src/ffmpeg/probe.js';
import { listFilters, runFfmpeg } from '../../src/ffmpeg/run.js';
import { compileTimeline } from '../../src/timeline/compile.js';
import { emptyComposition, findClip } from '../../src/timeline/composition.js';
import { applyOps, mediaClip, videoTrack } from '../../src/timeline/ops.js';
import { measureSpeechLevels } from '../../src/timeline/pauses.js';
import { planRecipe } from '../../src/timeline/recipes.js';
import { runPlan } from '../../src/timeline/run-plan.js';
import type { MediaId } from '../../src/timeline/schema.js';
import type { Transcript } from '../../src/timeline/transcript.js';

// A starter recipe exported by real FFmpeg: its zooms, captions and cards all
// render, and the end card plays after the picture. Runs where FFmpeg can draw
// text (CI's Linux build can't).
const IS_CI = process.env.CI === 'true';
const HAS_DRAWTEXT = IS_CI && (await listFilters()).has('drawtext');

const W = 540;
const H = 960;
const FPS = 30;
const A = 'm_aaaaaaaaaaaa' as MediaId;
/** The lines spoken, in seconds; the tone is silent between them. */
const LINES: Array<[string, number, number]> = [
  ['Stop editing by hand.', 0.3, 1.8],
  ['It takes one command.', 2.1, 2.9],
  ['Here is the key line.', 3.1, 4.6],
  ['Follow for more.', 4.9, 5.7],
];

let workspace: string;
beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'mmc-recipe-'));
});
afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

/** 6 s of gray with a 100 px white square above the middle, and a tone while each line is said. */
async function talkingSource(path: string): Promise<void> {
  const spoken = LINES.map(([, from, to]) => `between(t\\,${from}\\,${to})`).join('+');
  await runFfmpeg([
    ...['-hide_banner', '-loglevel', 'error'],
    ...['-f', 'lavfi', '-i', `color=c=0x808080:s=${W}x${H}:r=${FPS}:d=6`],
    ...['-f', 'lavfi', '-i', `aevalsrc=0.3*sin(2*PI*220*t)*(${spoken}):s=48000:c=stereo:d=6`],
    ...['-vf', 'drawbox=x=220:y=250:w=100:h=100:color=white:t=fill'],
    ...['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-t', '6', path],
  ]);
}

function transcript(): Transcript {
  return {
    version: 1,
    mediaId: A,
    language: 'en',
    source: 'whisper-cpp',
    model: 'fixture',
    modelKey: 'fixture',
    requestedLanguage: 'auto',
    sourceSize: 1,
    sourceMtimeMs: 1,
    words: LINES.flatMap(([text, from, to]) => {
      const words = text.split(' ');
      const step = (to - from) / words.length;
      return words.map((word, i) => ({
        text: word,
        startSec: Math.round((from + i * step) * 100) / 100,
        endSec: Math.round((from + (i + 1) * step - 0.03) * 100) / 100,
      }));
    }),
  };
}

/** One frame of the video as RGB pixels. */
async function pixels(file: string, frame: number): Promise<Buffer> {
  const raw = join(workspace, `frame-${frame}.rgb`);
  await runFfmpeg([
    ...['-v', 'error', '-i', file],
    ...['-vf', `select=eq(n\\,${frame})`, '-frames:v', '1'],
    ...['-f', 'rawvideo', '-pix_fmt', 'rgb24', '-y', raw],
  ]);
  return readFile(raw);
}

/** Pixels in rows [y1, y2) that pass `is`. */
function count(
  rgb: Buffer,
  [y1, y2]: [number, number],
  is: (r: number, g: number, b: number) => boolean,
): number {
  let n = 0;
  for (let i = y1 * W * 3; i < Math.min(y2 * W, rgb.length / 3) * 3; i += 3) {
    if (is(rgb[i] ?? 0, rgb[i + 1] ?? 0, rgb[i + 2] ?? 0)) n++;
  }
  return n;
}

/** The white square's width: its widest run of white in the top half. */
function squareWidth(rgb: Buffer): number {
  let widest = 0;
  for (let y = 0; y < H / 2; y++) {
    let run = 0;
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 3;
      run = (rgb[i] ?? 0) > 230 && (rgb[i + 2] ?? 0) > 230 ? run + 1 : 0;
      widest = Math.max(widest, run);
    }
  }
  return widest;
}

const isYellow = (r: number, g: number, b: number): boolean => r > 200 && g > 200 && b < 80;
const isWhite = (r: number, g: number, b: number): boolean => r > 220 && g > 220 && b > 220;

describe.skipIf(!HAS_DRAWTEXT)('a starter recipe exported by real FFmpeg', () => {
  it('renders the talking-head zooms, captions and cards, then the end card', async () => {
    const source = join(workspace, 'talk.mp4');
    await talkingSource(source);
    const comp = applyOps(emptyComposition({ width: W, height: H, fps: FPS, fit: 'cover' }), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: A, sourceOutSec: 6, startSec: 0 }),
      },
    ]);
    const plan = await planRecipe(
      comp,
      {
        recipe: 'talking-head',
        hook: { fromSec: 0.3, toSec: 1.95 },
        key: { fromSec: 3.1, toSec: 4.6 },
        tag: { fromSec: 2.1, toSec: 2.9 },
        endCardSec: 1.5,
        name: 'Alex Rivera',
      },
      {
        transcript: async (doc, clipId) => {
          const clip = findClip(doc, clipId)?.clip;
          if (clip?.kind !== 'media') throw new Error(`no media clip ${clipId}`);
          return { clip, transcript: transcript() };
        },
        levels: async (_doc, _clipId, aroundSec) => measureSpeechLevels(source, aroundSec),
      },
    );
    // The zooms' cuts found the pauses the tone leaves.
    expect(
      plan.warnings.filter(
        (warning) =>
          !/isn't installed|variable font|No .* file at weight|first font of a collection|has no glyphs/.test(
            warning,
          ),
      ),
    ).toEqual([]);
    const doc = applyOps(comp, plan.ops);
    const output = join(workspace, 'out.mp4');
    await runPlan(
      compileTimeline(doc, {
        media: new Map([[A, { path: source, hasAudio: true }]]),
        dir: workspace,
        output,
      }),
    );
    expect((await probe(output)).durationSec).toBeCloseTo(7.5, 1);

    const wide = await pixels(output, Math.round(5.2 * FPS));
    const pushStart = await pixels(output, Math.round(0.35 * FPS));
    const pushEnd = await pixels(output, Math.round(1.85 * FPS));
    const punched = await pixels(output, Math.round(3.8 * FPS));
    expect(Math.abs(squareWidth(wide) - 100)).toBeLessThanOrEqual(2);
    expect(squareWidth(pushStart)).toBeLessThan(squareWidth(pushEnd));
    expect(squareWidth(pushEnd) / squareWidth(wide)).toBeGreaterThan(1.08);
    expect(Math.abs(squareWidth(punched) / squareWidth(wide) - 1.3)).toBeLessThan(0.03);

    // Bold yellow captions under the picture's middle, while the lines are said.
    expect(count(punched, [H / 2, H], isYellow)).toBeGreaterThan(200);
    // The name tag's white letters show over its range and not after it.
    const tagged = await pixels(output, Math.round(2.5 * FPS));
    expect(count(tagged, [H / 2, H], isWhite)).toBeGreaterThan(200);
    expect(count(wide, [H / 2, H], isWhite)).toBeLessThan(20);

    const card = await pixels(output, Math.round(7 * FPS));
    expect(Math.abs((card[0] ?? 0) - 0x11)).toBeLessThanOrEqual(4);
    expect(count(card, [0, H], isWhite)).toBeGreaterThan(200);
  }, 120_000);
});
