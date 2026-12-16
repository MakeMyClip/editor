import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runFfmpeg } from '../../src/ffmpeg/run.js';
import { buildFrameAtPlan, compileTimeline } from '../../src/timeline/compile.js';
import { emptyComposition } from '../../src/timeline/composition.js';
import { applyOps, mediaClip, videoTrack } from '../../src/timeline/ops.js';
import { runPlan } from '../../src/timeline/run-plan.js';
import type { MediaId } from '../../src/timeline/schema.js';

const top = 'm_aaaaaaaaaaaa' as MediaId;
const bottom = 'm_bbbbbbbbbbbb' as MediaId;

async function source(path: string, video: string, hz: number): Promise<void> {
  await runFfmpeg([
    ...['-f', 'lavfi', '-i', video],
    ...['-f', 'lavfi', '-i', `sine=frequency=${hz}:sample_rate=48000:duration=4`],
    ...['-c:v', 'libx264', '-g', '8', '-pix_fmt', 'yuv420p', '-c:a', 'aac', path],
  ]);
}

async function panels(path: string, atSec: number): Promise<number[][]> {
  const raw = `${path}.rgb`;
  await runFfmpeg([
    ...['-y', '-ss', String(atSec), '-i', path, '-frames:v', '1', '-an'],
    ...['-pix_fmt', 'rgb24', '-f', 'rawvideo', raw],
  ]);
  const data = await readFile(raw);
  expect(data.length).toBe(90 * 160 * 3);
  return [40, 120].map((y) => {
    const pixel = (90 * y + 45) * 3;
    return [...data.subarray(pixel, pixel + 3)].map((channel) => Math.round(channel / 255));
  });
}

async function tones(path: string): Promise<{ primary: number; secondary: number }> {
  const raw = `${path}.pcm`;
  await runFfmpeg([
    ...['-ss', '0.5', '-i', path, '-t', '1'],
    ...['-vn', '-ac', '1', '-ar', '48000', '-f', 'f32le', raw],
  ]);
  const data = await readFile(raw);
  expect(data.length).toBe(48000 * 4);
  // Measure each input tone independently, so a mix would also fail.
  const amplitude = (hz: number): number => {
    let re = 0;
    let im = 0;
    for (let i = 0; i < 48000; i++) {
      const sample = data.readFloatLE(i * 4);
      const phase = (2 * Math.PI * hz * i) / 48000;
      re += sample * Math.cos(phase);
      im += sample * Math.sin(phase);
    }
    return (2 * Math.hypot(re, im)) / 48000;
  };
  return { primary: amplitude(440), secondary: amplitude(880) };
}

describe.skipIf(process.env.CI !== 'true')('split screen against real FFmpeg', () => {
  it('seeks and frames two recordings independently while playing only the first', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mmc-stack-'));
    try {
      const a = join(dir, 'a.mp4');
      const b = join(dir, 'b.mp4');
      // Only the far right of A and the center of B carry the timed colors.
      await source(
        a,
        'color=black:s=300x100:r=24:d=4,' +
          'drawbox=x=180:y=0:w=120:h=100:color=red:t=fill,' +
          "drawbox=x=180:y=0:w=120:h=100:color=lime:t=fill:enable='gte(t,2.25)'," +
          "drawbox=x=180:y=0:w=120:h=100:color=blue:t=fill:enable='eq(n,24)'",
        440,
      );
      await source(
        b,
        'color=black:s=100x240:r=10:d=4,' +
          'drawbox=x=0:y=70:w=100:h=100:color=yellow:t=fill,' +
          "drawbox=x=0:y=70:w=100:h=100:color=blue:t=fill:enable='between(t,3.25,3.75)'",
        880,
      );
      const doc = applyOps(emptyComposition({ width: 90, height: 160, fit: 'cover' }), [
        { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
        {
          op: 'addClip',
          trackId: 'v0',
          clip: {
            ...mediaClip({
              mediaId: top,
              startSec: 0,
              sourceInSec: 1,
              sourceOutSec: 3,
              transform: { x: 1, y: 0 },
            }),
            bottom: { mediaId: bottom, offsetSec: 0.905 },
          },
        },
      ]);
      const media = new Map([
        [top, { path: a, hasAudio: true, durationSec: 4 }],
        [bottom, { path: b, hasAudio: true, durationSec: 4 }],
      ]);
      const output = join(dir, 'stack.mp4');
      await runPlan(compileTimeline(doc, { media, dir, output }));
      // B's first frame is 95 ms late. A must still start on its blue flash.
      const first = await panels(output, 0);
      expect(first).toEqual([
        [0, 0, 1],
        [1, 1, 0],
      ]);
      const frame = join(dir, 'preview.jpg');
      await runPlan(buildFrameAtPlan(doc, { media, dir, output: frame }, 0));
      expect(await panels(frame, 0)).toEqual(first);
      expect(await panels(output, 0.5)).toEqual([
        [1, 0, 0],
        [1, 1, 0],
      ]);
      await runPlan(buildFrameAtPlan(doc, { media, dir, output: frame }, 1.5));
      const late = await panels(output, 1.5);
      expect(late).toEqual([
        [0, 1, 0],
        [0, 0, 1],
      ]);
      expect(await panels(frame, 0)).toEqual(late);
      const sound = await tones(output);
      expect(sound.primary).toBeGreaterThan(0.05);
      expect(sound.secondary).toBeLessThan(0.001);

      const silent = join(dir, 'silent.mp4');
      await runFfmpeg(['-i', a, '-c:v', 'copy', '-an', silent]);
      media.set(top, { path: silent, hasAudio: false, durationSec: 4 });
      const muted = join(dir, 'muted.mp4');
      await runPlan(compileTimeline(doc, { media, dir, output: muted }));
      expect(await tones(muted)).toEqual({ primary: 0, secondary: 0 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
