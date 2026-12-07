import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildPreviewFrameArgs } from '../../src/ffmpeg/args/preview.js';
import { runFfmpeg } from '../../src/ffmpeg/run.js';
import { buildFrameAtPlan, compileTimeline, type MediaInfo } from '../../src/timeline/compile.js';
import { emptyComposition, zoomAt } from '../../src/timeline/composition.js';
import { applyOps, mediaClip, videoTrack } from '../../src/timeline/ops.js';
import { planPreset } from '../../src/timeline/presets.js';
import { runPlan } from '../../src/timeline/run-plan.js';
import type { MediaId } from '../../src/timeline/schema.js';

// Unit tests assert the push-in's filter graph; this renders it with real
// FFmpeg and follows a marker: where the export puts it frame by frame, and
// that the frame preview puts it in the same place.
const IS_CI = process.env.CI === 'true';
const M = 'm_aaaaaaaaaaaa' as MediaId;

let workspace: string;
beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'mmc-presets-'));
});
afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

/** Center of the bright pixels of an image, in continuous pixel coordinates. */
async function brightCenter(image: string): Promise<{ x: number; y: number }> {
  const { stderr } = await runFfmpeg([
    ...['-hide_banner', '-i', image, '-vf', 'bbox=min_val=128', '-f', 'null', '-'],
  ]);
  const match = /x1:(\d+)\s+x2:(\d+)\s+y1:(\d+)\s+y2:(\d+)/.exec(stderr);
  if (!match) throw new Error(`no bbox in:\n${stderr.slice(-400)}`);
  const [x1, x2, y1, y2] = match.slice(1).map(Number) as [number, number, number, number];
  return { x: (x1 + x2 + 1) / 2, y: (y1 + y2 + 1) / 2 };
}

describe.skipIf(!IS_CI)('push-in preset against real FFmpeg', () => {
  it('moves an off-center marker the way the zoom says, in export and preview', async () => {
    // 4 s of black 640x360 with a white 20 px square centered at (430, 110).
    const source = join(workspace, 'marker.mp4');
    await runFfmpeg([
      ...['-hide_banner', '-loglevel', 'error'],
      ...[
        '-f',
        'lavfi',
        '-i',
        'color=c=black:s=640x360:r=30:d=4,drawbox=x=420:y=100:w=20:h=20:color=white:t=fill',
      ],
      ...['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=4'],
      ...['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'],
      ...['-c:a', 'aac', '-shortest', source],
    ]);
    const media = new Map<MediaId, MediaInfo>([[M, { path: source, hasAudio: true }]]);

    // On a 1280x720 canvas the source doubles: the marker sits at (860, 220),
    // 220 px right of and 140 px above the center (640, 360).
    const doc = applyOps(emptyComposition({ width: 1280, height: 720, fit: 'cover' }), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'c1', mediaId: M, sourceOutSec: 4, startSec: 0 }),
      },
    ]);
    const plan = await planPreset(doc, { preset: 'push-in', fromSec: 1, toSec: 3, scale: 1.5 });
    const pushed = applyOps(doc, plan.ops);
    const moving = pushed.tracks[0]?.clips[0];
    const motion = moving?.transform?.motion;
    expect(motion).toEqual({ scale: 1.5, fromSec: 1, toSec: 3 });

    const exported = join(workspace, 'push-in.mp4');
    await runPlan(compileTimeline(pushed, { media, dir: workspace, output: exported }));

    // Before the move, halfway, three-quarters, the last frame of the move, and
    // back on the wide frame after the cut at 3 s.
    for (const atSec of [0.5, 2, 2.5, 2.9, 3.5]) {
      const zoom = atSec < 3 ? zoomAt(1, motion, atSec) : 1;
      const want = { x: 640 + 220 * zoom, y: 360 - 140 * zoom };

      const frame = join(workspace, `export-${atSec}.png`);
      await runFfmpeg(buildPreviewFrameArgs({ input: exported, output: frame, atSec }));
      const got = await brightCenter(frame);
      expect(Math.abs(got.x - want.x), `export x at ${atSec}s`).toBeLessThanOrEqual(2);
      expect(Math.abs(got.y - want.y), `export y at ${atSec}s`).toBeLessThanOrEqual(2);

      const still = join(workspace, `preview-${atSec}.png`);
      await runPlan(buildFrameAtPlan(pushed, { media, dir: workspace, output: still }, atSec));
      const shown = await brightCenter(still);
      expect(Math.abs(shown.x - got.x), `preview x at ${atSec}s`).toBeLessThanOrEqual(2);
      expect(Math.abs(shown.y - got.y), `preview y at ${atSec}s`).toBeLessThanOrEqual(2);
    }

    // A fast push (1 to 2 in half a second of source) on a retimed clip: slow
    // motion repeats source frames and fast motion drops some, and the preview
    // must frame the zoom on the source frame export shows. Half a frame off
    // moves the marker about 10 px here.
    const fast = await planPreset(doc, { preset: 'push-in', fromSec: 1, toSec: 1.5, scale: 2 });
    for (const factor of [0.5, 1.5, 2]) {
      const retimed = applyOps(applyOps(doc, fast.ops), [
        { op: 'addEffect', clipId: 'c1', effect: { type: 'speed', factor } },
      ]);
      const out = join(workspace, `fast-${factor}x.mp4`);
      await runPlan(compileTimeline(retimed, { media, dir: workspace, output: out }));
      // Output frames inside the move; the timeline second is the frame's
      // output second times the speed.
      const frames = { 0.5: [67, 75, 83], 1.5: [23, 25, 27], 2: [17, 19, 21] }[factor] ?? [];
      for (const n of frames) {
        const frame = join(workspace, `fast-${factor}x-export-${n}.png`);
        await runFfmpeg(buildPreviewFrameArgs({ input: out, output: frame, atSec: n / 30 }));
        const got = await brightCenter(frame);
        const still = join(workspace, `fast-${factor}x-preview-${n}.png`);
        const atSec = (n / 30) * factor;
        await runPlan(buildFrameAtPlan(retimed, { media, dir: workspace, output: still }, atSec));
        const shown = await brightCenter(still);
        const tag = `${factor}x frame ${n}`;
        expect(Math.abs(shown.x - got.x), `preview x, ${tag}`).toBeLessThanOrEqual(2);
        expect(Math.abs(shown.y - got.y), `preview y, ${tag}`).toBeLessThanOrEqual(2);
      }
    }
  }, 60_000);
});
