import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runFfmpeg } from '../../src/ffmpeg/run.js';
import { compileTimeline } from '../../src/timeline/compile.js';
import { emptyComposition } from '../../src/timeline/composition.js';
import {
  applyOps,
  type CompositionOp,
  colorClip,
  mediaClip,
  videoTrack,
} from '../../src/timeline/ops.js';
import { runPlan } from '../../src/timeline/run-plan.js';
import type { MediaId } from '../../src/timeline/schema.js';

// Unit tests assert the fold args; these check that joins off the frame and
// AAC grids land where the timeline puts them instead of adding up round-ups.
const IS_CI = process.env.CI === 'true';
const FPS = 30;
const RATE = 48000;
const AAC_FRAME = 1024;
const M = 'm_aaaaaaaaaaaa' as MediaId;

let dir: string;
let decodes = 0;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mmc-drift-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Raw output of decoding a file's first video or audio stream. */
async function decode(path: string, args: string[]): Promise<Buffer> {
  const raw = join(dir, `decoded-${decodes++}.raw`);
  await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-i', path, ...args, '-y', raw]);
  return readFile(raw);
}

/** How many frames the file holds, as decoded (no frames added for gaps). */
async function frameCount(path: string): Promise<number> {
  const raw = await decode(path, [
    ...['-map', '0:v:0', '-fps_mode', 'passthrough', '-vf', 'scale=1:1'],
    ...['-f', 'rawvideo', '-pix_fmt', 'gray'],
  ]);
  return raw.length;
}

/** Mean brightness (0-255) of each video frame, one per frame time from zero. */
async function frameLuma(path: string): Promise<number[]> {
  const raw = await decode(path, [
    ...['-map', '0:v:0', '-vf', 'scale=1:1'],
    ...['-f', 'rawvideo', '-pix_fmt', 'gray'],
  ]);
  return [...raw];
}

/** The first audio stream as mono float samples from time zero (a late start
 *  or a gap comes back as silence, so sample n is at n / RATE). */
async function samples(path: string): Promise<Float32Array> {
  const raw = await decode(path, [
    ...['-map', '0:a:0', '-af', 'aresample=async=1:min_hard_comp=0.001:first_pts=0'],
    ...['-ac', '1', '-f', 'f32le'],
  ]);
  return new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
}

/** Seconds to the first white frame at or after `fromSec`. */
async function flashSec(path: string, fromSec = 0): Promise<number> {
  const i = (await frameLuma(path)).findIndex((y, n) => n / FPS >= fromSec && y > 128);
  expect(i, 'no flash').toBeGreaterThanOrEqual(0);
  return i / FPS;
}

/** Seconds to the first beep sample at or after `fromSec`. */
async function beepSec(path: string, fromSec = 0): Promise<number> {
  const i = (await samples(path)).findIndex((x, n) => n / RATE >= fromSec && Math.abs(x) > 0.1);
  expect(i, 'no beep').toBeGreaterThanOrEqual(0);
  return i / RATE;
}

describe.skipIf(!IS_CI)('joins against real FFmpeg', () => {
  it('exports seventy off-grid clips at the planned length', async () => {
    const source = join(dir, 'source.mp4');
    await runFfmpeg([
      ...['-hide_banner', '-loglevel', 'error'],
      ...['-f', 'lavfi', '-i', `testsrc=size=160x120:rate=${FPS}:duration=20`],
      ...['-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=${RATE}:duration=20`],
      ...['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', source],
    ]);
    // Lengths between 0.3 and 0.6 s that fall between frames, as cuts at
    // pauses do. Before the fix each cut kept its frame or AAC round-up
    // (about 20 ms), so thirty clips ran about 0.4 s long. Seventy take three
    // folds, one of them from the middle of the timeline.
    const ops: CompositionOp[] = [{ op: 'addTrack', track: videoTrack({ id: 'v0' }) }];
    let start = 0;
    for (let i = 0; i < 70; i++) {
      const length = 0.3 + 0.0371 * (i % 9);
      const sourceInSec = i * 0.28;
      ops.push({
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({
          id: `c${i}`,
          mediaId: M,
          sourceInSec,
          sourceOutSec: Math.round((sourceInSec + length) * 1e6) / 1e6,
          startSec: start,
        }),
      });
      start = Math.round((start + length) * 1e6) / 1e6;
    }
    const doc = applyOps(emptyComposition({ width: 160, height: 120, fps: FPS }), ops);
    const output = join(dir, 'cuts.mp4');
    const media = new Map([[M, { path: source, hasAudio: true }]]);
    const plan = compileTimeline(doc, { media, dir, output });
    await runPlan(plan);

    expect(await frameCount(output)).toBe(Math.round(plan.durationSec * FPS));
    // The decoder pads the last AAC frame, so allow up to one frame of samples.
    const planned = Math.round(plan.durationSec * RATE);
    const { length } = await samples(output);
    expect(length).toBeGreaterThanOrEqual(planned);
    expect(length - planned).toBeLessThan(AAC_FRAME);
  }, 120_000);

  it('exports short clips joined with dissolves at the planned length', async () => {
    const source = join(dir, 'source.mp4');
    await runFfmpeg([
      ...['-hide_banner', '-loglevel', 'error'],
      ...['-f', 'lavfi', '-i', `testsrc=size=160x120:rate=${FPS}:duration=15`],
      ...['-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=${RATE}:duration=15`],
      ...['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', source],
    ]);
    // Clips this short are read to their end before their dissolve starts,
    // where FFmpeg 7's acrossfade can stop with no sound out. Seventy take
    // three folds, one of them from the middle of the timeline.
    const ops: CompositionOp[] = [{ op: 'addTrack', track: videoTrack({ id: 'v0' }) }];
    for (let i = 0; i < 70; i++) {
      const sourceInSec = i * 0.2;
      ops.push({
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({
          id: `c${i}`,
          mediaId: M,
          sourceInSec,
          sourceOutSec: sourceInSec + 0.3,
          startSec: i * 0.3,
        }),
      });
    }
    for (let i = 0; i < 69; i++) {
      ops.push({
        op: 'addTransition',
        trackId: 'v0',
        transition: { afterClipId: `c${i}`, kind: 'fade', durationSec: 0.2 },
      });
    }
    const doc = applyOps(emptyComposition({ width: 160, height: 120, fps: FPS }), ops);
    const output = join(dir, 'dissolves.mp4');
    const media = new Map([[M, { path: source, hasAudio: true }]]);
    const plan = compileTimeline(doc, { media, dir, output });
    await runPlan(plan);

    expect(await frameCount(output)).toBe(Math.round(plan.durationSec * FPS));
    const planned = Math.round(plan.durationSec * RATE);
    const { length } = await samples(output);
    expect(length).toBeGreaterThanOrEqual(planned);
    expect(length - planned).toBeLessThan(AAC_FRAME);
  }, 120_000);

  it('keeps the color of a clip that dissolves in from a card', async () => {
    // A card has no color tags. FFmpeg 7 converts what it joins to the first
    // picture's color space, so a fold of the card and the clip after it must
    // not lose the clip's, or the next fold converts the clip once more.
    const source = join(dir, 'green.mp4');
    await runFfmpeg([
      ...['-hide_banner', '-loglevel', 'error'],
      ...['-f', 'lavfi', '-i', `color=c=0x1E9632:s=160x120:r=${FPS}:d=3`],
      ...['-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=${RATE}:duration=3`],
      ...['-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p'],
      ...['-c:v', 'libx264', '-colorspace', 'bt709', '-color_primaries', 'bt709'],
      ...['-color_trc', 'bt709', '-color_range', 'tv', '-c:a', 'aac', '-shortest', source],
    ]);
    const clip = (id: string, startSec: number) => ({
      op: 'addClip' as const,
      trackId: 'v0',
      clip: mediaClip({ id, mediaId: M, sourceInSec: 1, sourceOutSec: 2, startSec }),
    });
    const doc = applyOps(emptyComposition({ width: 160, height: 120, fps: FPS }), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      clip('a', 0),
      {
        op: 'addClip',
        trackId: 'v0',
        clip: colorClip({ id: 'card', color: '#202020', durationSec: 1, startSec: 1 }),
      },
      clip('b', 2),
      {
        op: 'addTransition',
        trackId: 'v0',
        transition: { afterClipId: 'card', kind: 'fade', durationSec: 0.3 },
      },
    ]);
    const output = join(dir, 'card.mp4');
    const media = new Map([[M, { path: source, hasAudio: true }]]);
    const plan = compileTimeline(doc, { media, dir, output });
    await runPlan(plan);

    const raw = await decode(output, [
      ...['-map', '0:v:0', '-f', 'rawvideo', '-pix_fmt', 'yuv420p'],
    ]);
    const frameBytes = (160 * 120 * 3) / 2;
    expect(raw.length / frameBytes).toBe(Math.round(plan.durationSec * FPS));
    const colorAt = (sec: number): number[] => {
      const at = Math.round(sec * FPS) * frameBytes;
      return [0, 160 * 120, 160 * 120 * 1.25].map((plane) => raw[at + plane] ?? 0);
    };
    const [before, after] = [colorAt(0.5), colorAt(2.4)];
    for (const [i, value] of before.entries()) {
      expect(Math.abs(value - (after[i] ?? 0)), `plane ${i}`).toBeLessThanOrEqual(1);
    }
  }, 120_000);

  it('keeps a flash and its beep together, on time, after two transitions', async () => {
    // Black picture and silence, with one white frame and a 3 kHz beep
    // together at 1.5 s into every 2 s.
    const source = join(dir, 'markers.mp4');
    await runFfmpeg([
      ...['-hide_banner', '-loglevel', 'error'],
      ...['-f', 'lavfi', '-i', `color=c=black:s=160x120:r=${FPS}:d=12`],
      ...[
        '-f',
        'lavfi',
        '-i',
        `aevalsrc='0.5*sin(2*PI*3000*t)*between(mod(t,2),1.5,1.6)':s=${RATE}:d=12`,
      ],
      ...['-vf', "drawbox=w=iw:h=ih:color=white:t=fill:enable='eq(mod(n,60),45)'"],
      ...['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', source],
    ]);
    // 96257 samples: one past a whole AAC block, so each of these segments
    // decodes with 1023 samples of padding, which pushed the sound after a
    // transition later (about 50 ms here) before the fix.
    const length = 96257 / RATE;
    const d = 0.5;
    const clip = (id: string, sourceInSec: number, startSec: number, sec = length) => ({
      op: 'addClip' as const,
      trackId: 'v0',
      clip: mediaClip({ id, mediaId: M, sourceInSec, sourceOutSec: sourceInSec + sec, startSec }),
    });
    const doc = applyOps(emptyComposition({ width: 160, height: 120, fps: FPS }), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      clip('a', 0, 0),
      clip('b', 6, length),
      // The marker at 5.5 s in the source is 0.6 s into c, after the blend.
      clip('c', 4.9, 2 * length, 2),
      ...['a', 'b'].map((afterClipId) => ({
        op: 'addTransition' as const,
        trackId: 'v0',
        transition: { afterClipId, kind: 'fade' as const, durationSec: d },
      })),
    ]);
    const output = join(dir, 'transitions.mp4');
    const media = new Map([[M, { path: source, hasAudio: true }]]);
    const plan = compileTimeline(doc, { media, dir, output });
    await runPlan(plan);

    // The last join is a blend, so its picture ends on the timeline's last frame too.
    expect(await frameCount(output)).toBe(Math.round(plan.durationSec * FPS));
    const planned = 2 * length - 2 * d + 0.6;
    const flash = await flashSec(output, planned - 0.3);
    const beep = await beepSec(output, planned - 0.3);
    // The picture lands on the frame nearest the plan, the sound on the sample.
    expect(Math.abs(flash - planned)).toBeLessThanOrEqual(0.5 / FPS + 1e-6);
    expect(Math.abs(beep - planned)).toBeLessThan(0.005);
  }, 120_000);

  it('keeps the sound of a source that starts late under its picture', async () => {
    // The sound starts 0.3 s after the picture; its beep sits under the flash
    // at 1.5 s.
    const sound = join(dir, 'late.wav');
    await runFfmpeg([
      ...['-hide_banner', '-loglevel', 'error'],
      ...[
        '-f',
        'lavfi',
        '-i',
        `aevalsrc='0.5*sin(2*PI*3000*t)*between(t,1.2,1.3)':s=${RATE}:d=5.7`,
      ],
      sound,
    ]);
    const source = join(dir, 'late.mp4');
    await runFfmpeg([
      ...['-hide_banner', '-loglevel', 'error'],
      ...['-f', 'lavfi', '-i', `color=c=black:s=160x120:r=${FPS}:d=6`],
      ...['-itsoffset', '0.3', '-i', sound],
      ...['-vf', "drawbox=w=iw:h=ih:color=white:t=fill:enable='eq(n,45)'"],
      ...['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', source],
    ]);
    // The first clip's sound begins 0.3 s in: counted as samples rather than
    // time, it ran 0.3 s long and pushed the beep after the cut that late.
    const doc = applyOps(emptyComposition({ width: 160, height: 120, fps: FPS }), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M, sourceInSec: 0, sourceOutSec: 1.01, startSec: 0 }),
      },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({
          id: 'b',
          mediaId: M,
          sourceInSec: 1.01,
          sourceOutSec: 2.5,
          startSec: 1.01,
        }),
      },
    ]);
    const output = join(dir, 'late-cut.mp4');
    const media = new Map([[M, { path: source, hasAudio: true }]]);
    await runPlan(compileTimeline(doc, { media, dir, output }));

    const flash = await flashSec(output);
    const beep = await beepSec(output);
    // The cut falls between frames, so the picture inside b may sit a frame
    // off (FFmpeg 6 and 7 seek to different sides of it).
    expect(Math.abs(flash - 1.5)).toBeLessThanOrEqual(1 / FPS + 1e-6);
    expect(Math.abs(beep - 1.5)).toBeLessThan(0.005);
  }, 120_000);

  it('keeps the picture of a source that starts late over its sound', async () => {
    // The picture starts 0.3 s after the sound; its flash sits over the beep
    // at 0.8 s, in the first clip, whose segment may keep that late start.
    const picture = join(dir, 'late.mp4');
    await runFfmpeg([
      ...['-hide_banner', '-loglevel', 'error'],
      ...['-f', 'lavfi', '-i', `color=c=black:s=160x120:r=${FPS}:d=5.7`],
      ...['-vf', "drawbox=w=iw:h=ih:color=white:t=fill:enable='eq(n,15)'"],
      ...['-c:v', 'libx264', '-pix_fmt', 'yuv420p', picture],
    ]);
    const source = join(dir, 'late-picture.mp4');
    await runFfmpeg([
      ...['-hide_banner', '-loglevel', 'error'],
      ...['-f', 'lavfi', '-i', `aevalsrc='0.5*sin(2*PI*3000*t)*between(t,0.8,0.9)':s=${RATE}:d=6`],
      ...['-itsoffset', '0.3', '-i', picture],
      ...['-map', '1:v', '-map', '0:a', '-c:v', 'copy', '-c:a', 'aac', source],
    ]);
    const doc = applyOps(emptyComposition({ width: 160, height: 120, fps: FPS }), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M, sourceInSec: 0, sourceOutSec: 1.01, startSec: 0 }),
      },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({
          id: 'b',
          mediaId: M,
          sourceInSec: 1.01,
          sourceOutSec: 2.5,
          startSec: 1.01,
        }),
      },
    ]);
    const output = join(dir, 'late-picture-cut.mp4');
    const media = new Map([[M, { path: source, hasAudio: true }]]);
    await runPlan(compileTimeline(doc, { media, dir, output }));

    const flash = await flashSec(output);
    const beep = await beepSec(output);
    // Joining must not move the picture against its sound. (FFmpeg 7 also
    // cuts such a segment's sound short at the start, which moves both.)
    expect(Math.abs(flash - beep)).toBeLessThanOrEqual(1 / FPS);
  }, 120_000);

  it('keeps the sound after a short gap in it under its picture', async () => {
    // The sound skips 3200 samples (67 ms) at 0.512 s, so its beep, made at
    // 0.733 s, plays at 0.8 s under the flash. Closing the gap instead would
    // play everything after it early.
    const source = join(dir, 'gap.mp4');
    await runFfmpeg([
      ...['-hide_banner', '-loglevel', 'error'],
      ...['-f', 'lavfi', '-i', `color=c=black:s=160x120:r=${FPS}:d=3`],
      ...[
        '-f',
        'lavfi',
        '-i',
        `aevalsrc='0.5*sin(2*PI*3000*t)*between(t,0.7333,0.8333)':s=${RATE}:d=3`,
      ],
      ...[
        '-filter_complex',
        "[0:v]drawbox=w=iw:h=ih:color=white:t=fill:enable='eq(n,24)'[v];" +
          "[1:a]asetnsamples=1024,asetpts='if(gte(T,0.5),PTS+3200,PTS)'[a]",
      ],
      ...['-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
      source,
    ]);
    const doc = applyOps(emptyComposition({ width: 160, height: 120, fps: FPS }), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M, sourceInSec: 0, sourceOutSec: 1.01, startSec: 0 }),
      },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({
          id: 'b',
          mediaId: M,
          sourceInSec: 1.01,
          sourceOutSec: 2.5,
          startSec: 1.01,
        }),
      },
    ]);
    const output = join(dir, 'gap-cut.mp4');
    const media = new Map([[M, { path: source, hasAudio: true }]]);
    await runPlan(compileTimeline(doc, { media, dir, output }));

    expect(Math.abs((await flashSec(output)) - 0.8)).toBeLessThanOrEqual(0.5 / FPS + 1e-6);
    expect(Math.abs((await beepSec(output)) - 0.8)).toBeLessThan(0.005);
  }, 120_000);

  it('keeps every frame at a fractional rate when one side has no picture', async () => {
    // At 23.976023976024 fps the frame time base is a hair over 1/fps, so a
    // frame number recomputed from a timestamp can land on the tick before.
    const rate = 23.976023976024;
    const source = join(dir, 'fractional.mp4');
    await runFfmpeg([
      ...['-hide_banner', '-loglevel', 'error'],
      ...['-f', 'lavfi', '-i', `testsrc=size=160x120:rate=${rate}:duration=5`],
      ...['-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=${RATE}:duration=5`],
      ...['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', source],
    ]);
    // The first clip is too short for a frame, so the second one's picture
    // joins on its own: 90 frames.
    const doc = applyOps(emptyComposition({ width: 160, height: 120, fps: rate }), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M, sourceInSec: 0, sourceOutSec: 0.02, startSec: 0 }),
      },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({
          id: 'b',
          mediaId: M,
          sourceInSec: 1,
          sourceOutSec: 4.754,
          startSec: 0.02,
        }),
      },
    ]);
    const output = join(dir, 'fractional-cut.mp4');
    const media = new Map([[M, { path: source, hasAudio: true }]]);
    const plan = compileTimeline(doc, { media, dir, output });
    await runPlan(plan);

    expect(Math.round(plan.durationSec * rate)).toBe(90);
    expect(await frameCount(output)).toBe(90);
  }, 120_000);
});
