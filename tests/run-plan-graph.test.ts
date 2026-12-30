import {
  chmod,
  link,
  lstat,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseFfmpegMajor } from '../src/ffmpeg/run.js';
import { emptyComposition } from '../src/timeline/composition.js';
import { applyOps, mediaClip, videoTrack } from '../src/timeline/ops.js';
import {
  compileExport,
  INLINE_COMMAND_MAX,
  spillLongGraph,
  writeSideFile,
} from '../src/timeline/run-plan.js';
import type { MediaId } from '../src/timeline/schema.js';

describe('parseFfmpegMajor', () => {
  it('reads release, tagged and unnamed builds', () => {
    expect(parseFfmpegMajor('ffmpeg version 6.0 Copyright (c) 2000-2023')).toBe(6);
    expect(parseFfmpegMajor('ffmpeg version n7.0.2-static https://johnvansickle.com')).toBe(7);
    expect(parseFfmpegMajor('ffmpeg version 7.1.1 Copyright (c) 2000-2025')).toBe(7);
    expect(parseFfmpegMajor('ffmpeg version N-118000-g1234abcd Copyright')).toBeNull();
  });
});

describe.skipIf(process.platform === 'win32')('writeSideFile', () => {
  it('replaces a link at its name instead of writing through it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mmc-side-'));
    try {
      const target = join(dir, 'elsewhere.txt');
      await writeFile(target, 'keep');
      const side = join(dir, 'tl-text.txt');
      await symlink(target, side);
      await writeSideFile(side, 'line');
      expect(await readFile(target, 'utf-8')).toBe('keep');
      expect((await lstat(side)).isSymbolicLink()).toBe(false);
      expect(await readFile(side, 'utf-8')).toBe('line');
      expect((await readdir(dir)).sort()).toEqual(['elsewhere.txt', 'tl-text.txt']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('writes a name as long as the file system allows', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mmc-side-'));
    try {
      const side = join(dir, `${'a'.repeat(251)}.txt`);
      await writeSideFile(side, 'line');
      expect(await readFile(side, 'utf-8')).toBe('line');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('spillLongGraph', () => {
  const args = (graph: string) => ['-y', '-i', 'in.mp4', '-filter_complex', graph, 'out.mp4'];

  it('keeps a short graph inline', () => {
    const short = args('[0:v]null[v]');
    expect(spillLongGraph(short, '/ws/g.txt', '-/filter_complex')).toEqual({
      args: short,
      graph: null,
    });
  });

  it('moves a long graph to the file option', () => {
    const graph = `[0:v]${'drawtext=text=x,'.repeat(INLINE_COMMAND_MAX / 10)}null[v]`;
    const spilled = spillLongGraph(args(graph), '/ws/g.txt', '-filter_complex_script');
    expect(spilled.graph).toBe(graph);
    expect(spilled.args).toEqual([
      '-y',
      '-i',
      'in.mp4',
      '-filter_complex_script',
      '/ws/g.txt',
      'out.mp4',
    ]);
  });
});

it('counts the whole command, not only the graph', () => {
  const graph = 'x'.repeat(INLINE_COMMAND_MAX - 1000);
  const inputs = Array.from({ length: 40 }, (_, i) => ['-i', `/a/long/folder/name/${i}.mp4`]);
  const args = ['-y', ...inputs.flat(), '-filter_complex', graph, 'out.mp4'];
  expect(spillLongGraph(args, '/ws/g.txt', '-/filter_complex').graph).toBe(graph);
});

describe.skipIf(process.platform === 'win32')('filterGraphFileOption', () => {
  const saved = process.env.MAKEMYCLIP_FFMPEG_PATH;
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mmc-graph-option-'));
    vi.resetModules();
  });

  afterEach(async () => {
    if (saved === undefined) delete process.env.MAKEMYCLIP_FFMPEG_PATH;
    else process.env.MAKEMYCLIP_FFMPEG_PATH = saved;
    await rm(dir, { recursive: true, force: true });
  });

  /** A fake FFmpeg printing `version` for -version and `help` for -h full. */
  async function option(version: string, help: string): Promise<string> {
    const bin = join(dir, 'ffmpeg');
    await writeFile(
      bin,
      `#!/bin/sh\nfor a in "$@"; do\n  [ "$a" = -version ] && { echo '${version}'; exit 0; }\n  [ "$a" = full ] && { echo '${help}'; exit 0; }\ndone\n`,
    );
    await chmod(bin, 0o755);
    process.env.MAKEMYCLIP_FFMPEG_PATH = bin;
    const { filterGraphFileOption } = await import('../src/ffmpeg/run.js');
    return filterGraphFileOption();
  }

  it('picks by version, and by the help text when the build has none', async () => {
    expect(await option('ffmpeg version 6.1.1', '')).toBe('-filter_complex_script');
    vi.resetModules();
    expect(await option('ffmpeg version 7.1.1', '')).toBe('-/filter_complex');
    vi.resetModules();
    expect(await option('ffmpeg version N-1-gabc', '-filter_complex_script <file>')).toBe(
      '-filter_complex_script',
    );
    vi.resetModules();
    expect(await option('ffmpeg version N-1-gabc', '-filter_complex <graph>')).toBe(
      '-/filter_complex',
    );
  });
});

describe('compileExport', () => {
  it('names every intermediate for its own run, so overlapping exports never share one', () => {
    const M = 'm_aaaaaaaaaaaa' as MediaId;
    const clip = (id: string, startSec: number) => ({
      op: 'addClip' as const,
      trackId: 'v0',
      clip: mediaClip({ id, mediaId: M, sourceOutSec: 2, startSec }),
    });
    const comp = applyOps(emptyComposition(), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      clip('a', 0),
      clip('b', 2),
      { op: 'setLoudness', targetLufs: -14 },
    ]);
    const media = new Map([[M, { path: '/media/a.mp4', hasAudio: true }]]);
    const written = (plan: ReturnType<typeof compileExport>): string[] =>
      plan.steps.map((step) => step.output);
    const first = compileExport(comp, media, '/out/a.mp4');
    const second = compileExport(comp, media, '/out/a.mp4');
    for (const path of [...written(first), ...written(second)]) {
      expect(path).toMatch(/\/tl-(seg|fold)-export-[0-9a-f]{8}-/);
    }
    expect(written(first).filter((path) => written(second).includes(path))).toEqual([]);
  });

  it('refuses to export over a source of one of its clips', () => {
    // With loudness the export is written elsewhere first, so FFmpeg's own
    // check that an output isn't its input would never see the clash.
    const M = 'm_aaaaaaaaaaaa' as MediaId;
    const comp = applyOps(emptyComposition(), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M, sourceOutSec: 2, startSec: 0 }),
      },
      { op: 'setLoudness', targetLufs: -14 },
    ]);
    // A registered file no clip reads, like an earlier export ingested, may be replaced.
    const unused = 'm_bbbbbbbbbbbb' as MediaId;
    const media = new Map([
      [M, { path: '/media/a.mp4', hasAudio: true }],
      [unused, { path: '/media/b.mp4', hasAudio: true }],
    ]);
    expect(() => compileExport(comp, media, '/media/../media/a.mp4')).toThrow(
      /is a source of clip a/,
    );
    expect(compileExport(comp, media, '/media/b.mp4').output).toBe('/media/b.mp4');
    const stacked = applyOps(emptyComposition(), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({
          id: 'a',
          mediaId: M,
          startSec: 0,
          sourceOutSec: 2,
          bottom: { mediaId: unused, offsetSec: 0 },
        }),
      },
    ]);
    expect(() => compileExport(stacked, media, '/media/b.mp4')).toThrow(/is a source of clip a/);
  });

  it.skipIf(process.platform === 'win32')(
    'refuses aliases of a source an export reads',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'mmc-export-source-'));
      try {
        const source = join(dir, 'source.mp4');
        const alias = join(dir, 'source-link.mp4');
        const output = join(dir, 'output.mp4');
        await writeFile(source, 'source');
        await symlink(source, alias);
        await link(source, output);
        const M = 'm_aaaaaaaaaaaa' as MediaId;
        const comp = applyOps(emptyComposition(), [
          { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
          {
            op: 'addClip',
            trackId: 'v0',
            clip: mediaClip({ id: 'a', mediaId: M, sourceOutSec: 2, startSec: 0 }),
          },
          { op: 'setLoudness', targetLufs: -14 },
        ]);
        const media = new Map([[M, { path: alias, hasAudio: true }]]);
        expect(() => compileExport(comp, media, source)).toThrow(/is a source of clip a/);
        expect(() => compileExport(comp, media, output)).toThrow(/is a source of clip a/);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});
