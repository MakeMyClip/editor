import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveFfmpeg, runFfmpeg } from '../../src/ffmpeg/run.js';
import { compileTimeline } from '../../src/timeline/compile.js';
import { emptyComposition } from '../../src/timeline/composition.js';
import { applyOps, type CompositionOp, mediaClip, videoTrack } from '../../src/timeline/ops.js';
import { runPlan } from '../../src/timeline/run-plan.js';
import type { MediaId } from '../../src/timeline/schema.js';

// Unit tests assert that only the last step encodes lossily; this checks the
// result: a take split into eight clips exports as cleanly as the take whole.
// Each fold re-encodes everything joined before it, so a lossy codec there
// puts the first clip's sound and picture through one lossy encode per cut.
const IS_CI = process.env.CI === 'true';
const RATE = 48000;
const FPS = 30;
const SEC = 8;
const M = 'm_aaaaaaaaaaaa' as MediaId;

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mmc-generations-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A file's first audio stream as interleaved stereo float samples from time zero. */
function samples(path: string): Float32Array {
  const raw = execFileSync(
    resolveFfmpeg().path,
    [
      ...['-hide_banner', '-loglevel', 'error', '-i', path, '-map', '0:a:0'],
      ...['-af', 'aresample=async=1:min_hard_comp=0.001:first_pts=0'],
      ...['-ac', '2', '-ar', String(RATE), '-f', 'f32le', '-'],
    ],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  return new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
}

/** Signal-to-distortion ratio of `out` against `ref`, dB, over the reference's length. */
function sdr(ref: Float32Array, out: Float32Array): number {
  let signal = 0;
  let noise = 0;
  for (let i = 0; i < ref.length; i++) {
    const r = ref[i] ?? 0;
    const d = r - (out[i] ?? 0);
    signal += r * r;
    noise += d * d;
  }
  return 10 * Math.log10(signal / noise);
}

/** Mean PSNR of a file's picture against the source's, dB. */
async function psnr(path: string, source: string): Promise<number> {
  const { stderr } = await runFfmpeg([
    ...['-hide_banner', '-nostats', '-i', path, '-i', source],
    ...['-lavfi', '[0:v][1:v]psnr', '-f', 'null', '-'],
  ]);
  const match = /average:([\d.]+)/.exec(stderr);
  if (!match?.[1]) throw new Error(`No PSNR in:\n${stderr}`);
  return Number(match[1]);
}

describe.skipIf(!IS_CI)('generation loss against real FFmpeg', () => {
  it('exports a take cut into eight clips as cleanly as the take whole', async () => {
    // A voice-like sound: a wavering 140 Hz tone with eight harmonics, in
    // syllables, with a breath of noise, silent for 50 ms either side of each
    // whole second, where the cuts go, so the join fades take nothing from it.
    // Encoded the way a camera or a generator delivers it, as is the picture.
    const pitch = '2*PI*(140*t-30/(2*PI*0.7)*cos(2*PI*0.7*t))';
    const harmonics = Array.from({ length: 8 }, (_, k) => `sin(${k + 1}*${pitch})/${k + 1}`);
    const voice =
      `((${harmonics.join('+')})*0.25*(0.6+0.4*sin(2*PI*3.7*t))+0.01*(random(0)-0.5))` +
      `*between(mod(t,1),0.05,0.95)`;
    const source = join(dir, 'take.mp4');
    await runFfmpeg([
      ...['-hide_banner', '-loglevel', 'error'],
      ...['-f', 'lavfi', '-i', `testsrc2=size=320x240:rate=${FPS}:duration=${SEC}`],
      ...['-f', 'lavfi', '-i', `aevalsrc='${voice}|${voice}':s=${RATE}:d=${SEC}`],
      ...['-c:v', 'libx264', '-crf', '18', '-pix_fmt', 'yuv420p'],
      ...['-c:a', 'aac', '-b:a', '256k', '-shortest', source],
    ]);

    const media = new Map([[M, { path: source, hasAudio: true, durationSec: SEC }]]);
    const exportCut = async (name: string, clips: number): Promise<string> => {
      const ops: CompositionOp[] = [{ op: 'addTrack', track: videoTrack({ id: 'v0' }) }];
      const length = SEC / clips;
      for (let i = 0; i < clips; i++) {
        const at = i * length;
        ops.push({
          op: 'addClip',
          trackId: 'v0',
          clip: mediaClip({
            id: `c${i}`,
            mediaId: M,
            sourceInSec: at,
            sourceOutSec: at + length,
            startSec: at,
          }),
        });
      }
      const doc = applyOps(emptyComposition({ width: 320, height: 240, fps: FPS }), ops);
      const output = join(dir, `${name}.mp4`);
      await runPlan(compileTimeline(doc, { media, dir, output }));
      return output;
    };
    const whole = await exportCut('whole', 1);
    const cut = await exportCut('cut', 8);

    // With a lossy codec in the folds, the cut take's sound scored about 5 dB
    // below the whole one's, and its picture about 4 dB.
    const ref = samples(source);
    const sdrWhole = sdr(ref, samples(whole));
    const sdrCut = sdr(ref, samples(cut));
    expect(sdrWhole).toBeGreaterThan(20);
    expect(sdrCut).toBeGreaterThan(sdrWhole - 1);
    expect(await psnr(cut, source)).toBeGreaterThan((await psnr(whole, source)) - 0.5);
  }, 120_000);
});
