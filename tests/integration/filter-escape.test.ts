import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildAddTextArgs } from '../../src/ffmpeg/args/add-text.js';
import { buildConcatArgs } from '../../src/ffmpeg/args/concat.js';
import { quoteFilterArg } from '../../src/ffmpeg/escape.js';
import {
  findTextFfmpeg,
  listFilters,
  MissingFilterError,
  runFfmpeg,
} from '../../src/ffmpeg/run.js';
import { addText } from '../../src/tools/add-text.js';
import { addTitleCard } from '../../src/tools/add-title-card.js';
import { buildConcatListContent } from '../../src/tools/concat.js';

// The unit tests read escaped output back through a port of FFmpeg's parser;
// these run the real one. FFmpeg fails with "No such file" if a path comes out
// of either parse step changed.
const IS_CI = process.env.CI === 'true';
const QUIET = ['-hide_banner', '-loglevel', 'error'];
const SOURCE = ['-f', 'lavfi', '-i', 'color=c=black:s=96x64:r=10:d=0.2'];
const NAMES = [
  'plain',
  "O'Brien, [notes]; v1",
  process.platform === 'win32' ? 'no colon on windows' : 'drive:path',
  'trailing space ',
  String.raw`back\slash'quote`,
];

// `movie` ships in every FFmpeg build; drawtext needs libfreetype and
// libharfbuzz, and the Linux ffmpeg-static binary has no harfbuzz, so there it
// only runs beside an installed FFmpeg.
const filters = IS_CI ? await listFilters() : new Set<string>();
const textFfmpeg = IS_CI ? await findTextFfmpeg() : null;

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'makemyclip-escape-'));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function writeClip(path: string): Promise<void> {
  await runFfmpeg([
    ...QUIET,
    ...SOURCE,
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-f',
    'mp4',
    path,
  ]);
}

/** The brightest luma in the first frame: 16 when it is all black. */
async function brightest(path: string): Promise<number> {
  const print = 'signalstats,metadata=print:key=lavfi.signalstats.YMAX:file=-';
  const { stdout } = await runFfmpeg([
    ...QUIET,
    '-i',
    path,
    '-vf',
    print,
    '-frames:v',
    '1',
    '-f',
    'null',
    '-',
  ]);
  return Number(/YMAX=(\d+)/.exec(stdout)?.[1]);
}

describe.skipIf(!IS_CI)('path escaping against real FFmpeg', () => {
  it('lists the filters this FFmpeg was built with', () => {
    expect(filters.has('movie')).toBe(true);
  });

  it.each(NAMES)('the movie filter opens %j', async (name) => {
    await withTempDir(async (dir) => {
      const clip = join(dir, name);
      await writeClip(clip);
      const graph = `movie=filename=${quoteFilterArg(clip)}`;
      await runFfmpeg([...QUIET, '-f', 'lavfi', '-i', graph, '-frames:v', '1', '-f', 'null', '-']);
    });
  });

  describe.skipIf(!textFfmpeg)('drawtext', () => {
    it.each(NAMES)('reads textfile %j', async (name) => {
      await withTempDir(async (dir) => {
        const textfile = join(dir, name);
        await writeFile(textfile, 'Visible text', 'utf8');
        const filter = buildAddTextArgs({
          input: 'unused',
          output: 'unused',
          textfile,
          position: 'center',
          startSec: 0,
          endSec: 1,
          fontSize: 16,
          box: false,
        })[4] as string;
        await runFfmpeg(
          [...QUIET, ...SOURCE, '-vf', filter, '-frames:v', '1', '-f', 'null', '-'],
          textFfmpeg ?? undefined,
        );
      });
    });

    it('add_text renders', async () => {
      await withTempDir(async (dir) => {
        const clip = join(dir, 'clip.mp4');
        await writeClip(clip);
        const { path } = await addText({ input: clip, text: 'Hi', startSec: 0, endSec: 1 });
        await rm(path);
      });
    });

    // White text on a black clip: a frame with nothing drawn stays black.
    it.each(['50% off', '100%'])('draws %j', async (text) => {
      await withTempDir(async (dir) => {
        const clip = join(dir, 'clip.mp4');
        await writeClip(clip);
        const titled = await addText({ input: clip, text, startSec: 0, endSec: 1, fontSize: 16 });
        const card = await addTitleCard({ input: clip, text, durationSec: 0.5, fontSize: 16 });

        expect(await brightest(clip)).toBe(16);
        expect(await brightest(titled.path)).toBeGreaterThan(150);
        expect(await brightest(card.path)).toBeGreaterThan(150);
        await Promise.all([rm(titled.path), rm(card.path)]);
      });
    });
  });

  describe.skipIf(textFfmpeg)('without drawtext', () => {
    it('add_text stops with MissingFilterError', async () => {
      await expect(
        addText({ input: 'unused.mp4', text: 'Hi', startSec: 0, endSec: 1 }),
      ).rejects.toThrow(MissingFilterError);
    });
  });

  it('the concat demuxer reads a list with quotes, commas and brackets in the name', async () => {
    await withTempDir(async (dir) => {
      const clip = join(dir, "O'Brien, [clip]; take 2.mp4");
      const listFile = join(dir, 'list.txt');
      await writeClip(clip);
      await writeFile(listFile, buildConcatListContent([clip, clip]), 'utf8');
      await runFfmpeg(buildConcatArgs({ listFile, output: join(dir, 'joined.mp4') }));
    });
  });
});
