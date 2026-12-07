import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { execa } from 'execa';
import ffmpegStatic from 'ffmpeg-static';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runTimeline } from '../../src/cli-timeline.js';
import { probe } from '../../src/ffmpeg/probe.js';
import { runFfmpeg } from '../../src/ffmpeg/run.js';
import { buildMcpServer } from '../../src/mcp/server.js';

const ffmpegPath = (): string => process.env.MAKEMYCLIP_FFMPEG_PATH ?? ffmpegStatic ?? 'ffmpeg';

// Unit tests assert the filter graph; this checks that the exported picture is
// the right shape and shows the part of the source the position asks for.
const IS_CI = process.env.CI === 'true';

let workspace: string;
let saved: string | undefined;

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'mmc-reframe-'));
  saved = process.env.MAKEMYCLIP_WORKSPACE;
  process.env.MAKEMYCLIP_WORKSPACE = workspace;
});

afterEach(async () => {
  if (saved === undefined) delete process.env.MAKEMYCLIP_WORKSPACE;
  else process.env.MAKEMYCLIP_WORKSPACE = saved;
  await rm(workspace, { recursive: true, force: true });
});

/** Which of red/blue dominates the first frame of a video. */
async function dominant(video: string): Promise<'red' | 'blue'> {
  const { stdout } = await execa(
    ffmpegPath(),
    [
      ...['-hide_banner', '-loglevel', 'error', '-i', video, '-frames:v', '1'],
      ...['-vf', 'scale=1:1:flags=area', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
    ],
    { encoding: 'buffer' },
  );
  const [r = 0, , b = 0] = [...stdout];
  return r >= b ? 'red' : 'blue';
}

/** The color of a block of a video's (or picture's) first frame, 4 rows
 *  tall and `width` columns wide, at x/y. */
async function colorAt(
  file: string,
  x: number,
  y: number,
  width = 4,
): Promise<[number, number, number]> {
  const { stdout } = await execa(
    ffmpegPath(),
    [
      ...['-hide_banner', '-loglevel', 'error', '-i', file, '-frames:v', '1'],
      ...['-vf', `crop=${width}:4:${x}:${y}:exact=1,scale=1:1:flags=area`],
      ...['-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
    ],
    { encoding: 'buffer' },
  );
  const [r = 0, g = 0, b = 0] = [...stdout];
  return [r, g, b];
}

/** How many frames a video decodes to. */
async function frameCount(video: string): Promise<number> {
  const { stdout } = await execa(
    ffmpegPath(),
    [
      ...['-hide_banner', '-loglevel', 'error', '-i', video, '-map', '0:v'],
      ...['-vf', 'scale=2:2', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'],
    ],
    { encoding: 'buffer' },
  );
  return stdout.length / 4;
}

/** Run a `clip timeline` subcommand, keeping its JSON out of the test output. */
async function cli(args: string[]): Promise<void> {
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  try {
    await runTimeline(args);
  } finally {
    spy.mockRestore();
  }
}

function payload(result: unknown): Record<string, unknown> {
  const content = (result as { content: { type: string; text?: string }[] }).content;
  return JSON.parse(content.find((c) => c.type === 'text')?.text ?? '{}');
}

describe.skipIf(!IS_CI)('timeline reframe against real FFmpeg', () => {
  it('exports a 16:9 clip as 9:16 showing the left, then the right, of the source', async () => {
    // 1s of 16:9 video: red left half, blue right half.
    const source = join(workspace, 'halves.mp4');
    await runFfmpeg([
      ...['-hide_banner', '-loglevel', 'error'],
      ...['-f', 'lavfi', '-i', 'color=c=red:s=320x360:r=30:d=1'],
      ...['-f', 'lavfi', '-i', 'color=c=blue:s=320x360:r=30:d=1'],
      ...['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1'],
      ...['-filter_complex', '[0:v][1:v]hstack=inputs=2[v]', '-map', '[v]', '-map', '2:a'],
      ...['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', source],
    ]);

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = buildMcpServer();
    await server.connect(serverTransport);
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(clientTransport);
    try {
      const edit = payload(
        await client.callTool({
          name: 'timeline_edit',
          arguments: {
            verbs: [
              { verb: 'add_media', id: 'a', path: source },
              { verb: 'reframe', aspect: '9:16', x: 0 },
            ],
          },
        }),
      );
      expect((edit.document as { exportable: boolean }).exportable).toBe(true);

      const left = join(workspace, 'left.mp4');
      await client.callTool({ name: 'timeline_export', arguments: { output: left } });
      const info = await probe(left);
      expect(info.video).toMatchObject({ width: 1080, height: 1920 });
      expect(await dominant(left)).toBe('red');

      await client.callTool({
        name: 'timeline_edit',
        arguments: { verbs: [{ verb: 'set_framing', clipId: 'a', x: 1 }] },
      });
      const right = join(workspace, 'right.mp4');
      await client.callTool({ name: 'timeline_export', arguments: { output: right } });
      expect(await dominant(right)).toBe('blue');

      // The editor-project export refuses the crop instead of dropping it.
      const project = payload(
        await client.callTool({
          name: 'timeline_export',
          arguments: { format: 'fcpxml', output: join(workspace, 'cut.fcpxml') },
        }),
      );
      expect(String(project.error)).toMatch(/reframed/);
    } finally {
      await client.close();
      await server.close();
    }
  }, 60_000);
});

describe.skipIf(!IS_CI)('blurred fill against real FFmpeg', () => {
  it('shows a landscape clip whole in 9:16 over its own blurred, dimmed copy, in export and frame', async () => {
    // 16:9: red left half, blue right half.
    const source = join(workspace, 'halves.mp4');
    await runFfmpeg([
      ...['-hide_banner', '-loglevel', 'error'],
      ...['-f', 'lavfi', '-i', 'color=c=red:s=320x360:r=30:d=1'],
      ...['-f', 'lavfi', '-i', 'color=c=blue:s=320x360:r=30:d=1'],
      ...['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1'],
      ...['-filter_complex', '[0:v][1:v]hstack=inputs=2[v]', '-map', '[v]', '-map', '2:a'],
      ...['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', source],
    ]);
    // A magenta canvas, so bars would show as magenta.
    await cli(['new', '--width', '360', '--height', '640', '--background', '#ff00ff']);
    await cli(['add-media', source]);
    await cli(['reframe', '360x640', '--fit', 'blur']);
    const video = join(workspace, 'blur.mp4');
    await cli(['export', video]);
    expect((await probe(video)).video).toMatchObject({ width: 360, height: 640 });
    // Every source frame, the last one too, which the overlay's end would drop.
    expect(await frameCount(video)).toBe(30);
    const frame = join(workspace, 'blur.jpg');
    await cli(['frame', '0.5', frame]);
    const last = join(workspace, 'last.jpg');
    await cli(['frame', String(29 / 30), last]);
    expect(await frameCount(last)).toBe(1);

    for (const file of [video, frame]) {
      // The picture, whole and sharp, across the middle (rows 219–421).
      const [red] = await colorAt(file, 40, 318);
      const [, , blue] = await colorAt(file, 316, 318);
      expect(red, file).toBeGreaterThan(220);
      expect(blue, file).toBeGreaterThan(220);
      // Above it, the copy covering the frame: red on the left, blue on the
      // right, dimmed to about 75%, and no magenta bar.
      const left = await colorAt(file, 20, 40);
      const right = await colorAt(file, 336, 600);
      expect(left[0], file).toBeGreaterThan(150);
      expect(left[0], file).toBeLessThan(red - 25);
      expect(left[2], file).toBeLessThan(60);
      expect(right[2], file).toBeGreaterThan(150);
      expect(right[2], file).toBeLessThan(blue - 25);
      expect(right[0], file).toBeLessThan(60);
    }

    // An odd canvas side exports a pixel short, as the other fits do,
    // instead of failing in the encoder.
    await cli(['new', '--width', '360', '--height', '641', '--fit', 'blur']);
    await cli(['add-media', source]);
    const odd = join(workspace, 'odd.mp4');
    await cli(['export', odd]);
    expect((await probe(odd)).video).toMatchObject({ width: 360, height: 640 });

    // A picture fitted to under 2 px tall (a 256x108 clip on a 2x2 canvas is
    // 2x1) still exports, as default contain does, instead of rounding to 0.
    const wide = join(workspace, 'wide.mp4');
    await runFfmpeg([
      ...['-hide_banner', '-loglevel', 'error'],
      ...['-f', 'lavfi', '-i', 'color=c=red:s=256x108:r=30:d=1'],
      ...['-c:v', 'libx264', '-pix_fmt', 'yuv420p', wide],
    ]);
    await cli(['new', '--width', '2', '--height', '2', '--fit', 'blur']);
    await cli(['add-media', wide]);
    const tiny = join(workspace, 'tiny.mp4');
    await cli(['export', tiny]);
    expect(await frameCount(tiny)).toBe(30);
  }, 60_000);

  it('fills 16:9 beside a 10-bit vertical clip without a color cast, and refuses the editor export', async () => {
    // 9:16, 10-bit, no sound: gray top half, white bottom half.
    const source = join(workspace, 'phone.mkv');
    await runFfmpeg([
      ...['-hide_banner', '-loglevel', 'error'],
      ...['-f', 'lavfi', '-i', 'color=c=0x808080:s=360x320:r=30:d=1'],
      ...['-f', 'lavfi', '-i', 'color=c=white:s=360x320:r=30:d=1'],
      ...['-filter_complex', '[0:v][1:v]vstack=inputs=2,format=yuv420p10le[v]', '-map', '[v]'],
      ...['-c:v', 'ffv1', source],
    ]);
    expect((await probe(source)).video).toMatchObject({ width: 360, height: 640 });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = buildMcpServer();
    await server.connect(serverTransport);
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(clientTransport);
    try {
      await client.callTool({
        name: 'timeline_edit',
        arguments: {
          verbs: [
            { verb: 'add_media', id: 'a', path: source },
            { verb: 'reframe', width: 640, height: 360, fit: 'blur' },
          ],
        },
      });
      const video = join(workspace, 'wide.mp4');
      await client.callTool({ name: 'timeline_export', arguments: { output: video } });
      expect((await probe(video)).video).toMatchObject({ width: 640, height: 360 });

      // The picture in the middle (columns 219–421), gray over white.
      const [gray] = await colorAt(video, 318, 90);
      expect(gray).toBeGreaterThan(115);
      expect(gray).toBeLessThan(140);
      // Beside it, the dimmed copy: still gray (a 10-bit picture dimmed by
      // 8-bit gray points would turn green), darker, and not a black bar.
      for (const [x, y] of [
        [20, 40],
        [620, 40],
      ] as const) {
        const [r, g, b] = await colorAt(video, x, y);
        expect(Math.max(r, g, b) - Math.min(r, g, b), `${x},${y}`).toBeLessThan(12);
        expect(g, `${x},${y}`).toBeGreaterThan(70);
        expect(g, `${x},${y}`).toBeLessThan(gray - 15);
      }

      // Laid against the right edge, the picture reaches the last column:
      // its fitted width stays even, as the overlay's 4:2:0 offset does.
      await client.callTool({
        name: 'timeline_edit',
        arguments: { verbs: [{ verb: 'reframe', width: 640, height: 360, fit: 'blur', x: 1 }] },
      });
      const right = join(workspace, 'right.mp4');
      await client.callTool({ name: 'timeline_export', arguments: { output: right } });
      const [edge] = await colorAt(right, 639, 90, 1);
      expect(edge).toBeGreaterThan(gray - 8);

      const project = payload(
        await client.callTool({
          name: 'timeline_export',
          arguments: { format: 'xmeml', output: join(workspace, 'cut.xml') },
        }),
      );
      expect(String(project.error)).toMatch(/fit blur.*--fit contain/);
    } finally {
      await client.close();
      await server.close();
    }
  }, 60_000);
});
