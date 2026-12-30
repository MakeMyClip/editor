import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseFilterList } from '../src/ffmpeg/run.js';
import type { FfmpegPlan } from '../src/timeline/compile.js';

const LIST_ARGS = ['-hide_banner', '-filters'];
const ENCODERS_ARGS = ['-hide_banner', '-encoders'];
const X264_ROW = ' V....D libx264              libx264 H.264 / AVC (codec h264)\n';

// Rows as FFmpeg 6/7 print them, legend included.
const LIST_WITHOUT_DRAWTEXT = [
  'Filters:',
  '  T.. = Timeline support',
  '  A = Audio input/output',
  '  | = Source or sink filter',
  ' ..C color             |->V       Provide an uniformly colored input.',
  ' TSC scale             V->V       Scale the input video size and/or convert the image format.',
  ' ... nullsink          V->|       Do absolutely nothing with the input video.',
  ' ..C movie             |->N       Read from a movie source.',
  '',
].join('\n');
const LIST_WITH_DRAWTEXT = `${LIST_WITHOUT_DRAWTEXT} T.C drawtext          V->V       Draw text on top of video frames using libfreetype library.\n`;

describe('parseFilterList', () => {
  it('reads filter names and skips the legend', () => {
    expect(parseFilterList(LIST_WITH_DRAWTEXT)).toEqual(
      new Set(['color', 'scale', 'nullsink', 'movie', 'drawtext']),
    );
  });
});

// A stand-in FFmpeg that records each argv as a JSON line, prints `filterList`
// or `encoderList` when asked for them, and otherwise succeeds, writing only the
// `out.mp4` of a plan.
async function installFakeFfmpeg(
  dir: string,
  filterList: string,
  encoderList = X264_ROW,
): Promise<string> {
  const bin = join(dir, 'ffmpeg');
  await writeFile(
    bin,
    [
      '#!/usr/bin/env node',
      "const { appendFileSync, writeFileSync } = require('node:fs');",
      `appendFileSync(${JSON.stringify(join(dir, 'calls.jsonl'))}, JSON.stringify(process.argv.slice(2)) + '\\n');`,
      `if (process.argv.includes('-filters')) process.stdout.write(${JSON.stringify(filterList)});`,
      `if (process.argv.includes('-encoders')) process.stdout.write(${JSON.stringify(encoderList)});`,
      "if (process.argv.at(-1).endsWith('/out.mp4')) writeFileSync(process.argv.at(-1), 'video');",
      '',
    ].join('\n'),
  );
  await chmod(bin, 0o755);
  return bin;
}

describe.skipIf(process.platform === 'win32')('requireDrawtext', () => {
  let dir: string;
  const saved = {
    ffmpeg: process.env.MAKEMYCLIP_FFMPEG_PATH,
    workspace: process.env.MAKEMYCLIP_WORKSPACE,
    path: process.env.PATH,
  };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mmc-drawtext-'));
    process.env.MAKEMYCLIP_WORKSPACE = join(dir, 'workspace');
    // run.ts resolves the binary and caches the filter list at module scope.
    vi.resetModules();
  });

  afterEach(async () => {
    vi.doUnmock('ffmpeg-static');
    vi.doUnmock('../src/system-binary.js');
    for (const [key, value] of [
      ['MAKEMYCLIP_FFMPEG_PATH', saved.ffmpeg],
      ['MAKEMYCLIP_WORKSPACE', saved.workspace],
      ['PATH', saved.path],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });

  async function load(filterList: string) {
    const bin = await installFakeFfmpeg(dir, filterList);
    process.env.MAKEMYCLIP_FFMPEG_PATH = bin;
    return { bin, ...(await loadTools()), calls: () => callsIn(dir) };
  }

  // A bundled binary without drawtext, and `installed` ones on PATH in order.
  // The machine's own FFmpeg stays out of reach.
  async function loadBundled(installed: [filterList: string, encoderList?: string][]) {
    const bundledDir = join(dir, 'bundled');
    await mkdir(bundledDir);
    const bundled = await installFakeFfmpeg(bundledDir, LIST_WITHOUT_DRAWTEXT);
    const installedDirs: string[] = [];
    for (const [i, lists] of installed.entries()) {
      const installedDir = join(dir, `installed-${i}`);
      await mkdir(installedDir);
      await installFakeFfmpeg(installedDir, ...lists);
      installedDirs.push(installedDir);
    }
    delete process.env.MAKEMYCLIP_FFMPEG_PATH;
    process.env.PATH = [...installedDirs, dirname(process.execPath)].join(':');
    vi.doMock('ffmpeg-static', () => ({ default: bundled }));
    vi.doMock('../src/system-binary.js', async (importOriginal) => {
      const original = await importOriginal<typeof import('../src/system-binary.js')>();
      return {
        ...original,
        findSystemBinaries: (name: string) =>
          original.findSystemBinaries(name).filter((path) => path.startsWith(dir)),
      };
    });
    return {
      bundled,
      ...(await loadTools()),
      bundledCalls: () => callsIn(bundledDir),
      installedCalls: () => Promise.all(installedDirs.map(callsIn)),
    };
  }

  async function callsIn(folder: string): Promise<string[][]> {
    const log = await readFile(join(folder, 'calls.jsonl'), 'utf8').catch(() => '');
    return log
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string[]);
  }

  async function loadTools() {
    const { MissingFilterError } = await import('../src/ffmpeg/run.js');
    const { addText } = await import('../src/tools/add-text.js');
    const { addCaptions } = await import('../src/tools/add-captions.js');
    const { addTitleCard } = await import('../src/tools/add-title-card.js');
    const { runPlan } = await import('../src/timeline/run-plan.js');
    return { MissingFilterError, addText, addCaptions, addTitleCard, runPlan };
  }

  function plan(textFiles: FfmpegPlan['steps'][number]['textFiles']): FfmpegPlan {
    const output = join(dir, 'out.mp4');
    const args = ['-y', '-f', 'lavfi', '-i', 'color=c=black', output];
    return { steps: [{ label: 'segment:a', args, output, textFiles }], output, durationSec: 1 };
  }

  /** The step's args as FFmpeg gets them: it writes in a folder of the run's own. */
  const runArgs = (step: FfmpegPlan['steps'][number] | undefined) => [
    ...(step?.args.slice(0, -1) ?? []),
    expect.stringMatching(/\/\.export-\w{6}\/out\.mp4$/),
  ];

  it('stops every text path before it renders, listing filters once', async () => {
    const { bin, MissingFilterError, addText, addCaptions, addTitleCard, runPlan, calls } =
      await load(LIST_WITHOUT_DRAWTEXT);
    const missing = {
      name: 'MissingFilterError',
      filter: 'drawtext',
      ffmpegPath: bin,
      message: expect.stringContaining('MAKEMYCLIP_FFMPEG_PATH'),
    };
    const textfile = join(dir, 'title.txt');

    await expect(addText({ input: 'in.mp4', text: 'Hi', startSec: 0, endSec: 1 })).rejects.toThrow(
      MissingFilterError,
    );
    await expect(
      addCaptions({ input: 'in.mp4', cues: [{ text: 'Hi', startSec: 0, endSec: 1 }] }),
    ).rejects.toMatchObject(missing);
    await expect(addTitleCard({ input: 'in.mp4', text: 'Title' })).rejects.toMatchObject(missing);
    await expect(runPlan(plan([{ path: textfile, content: 'Hi' }]))).rejects.toMatchObject(missing);

    expect(await calls()).toEqual([LIST_ARGS]);
    expect(existsSync(textfile)).toBe(false);
  });

  it('leaves plans without text alone', async () => {
    const { runPlan, calls } = await load(LIST_WITHOUT_DRAWTEXT);
    const noText = plan([]);

    await runPlan(noText);

    expect(await calls()).toEqual([runArgs(noText.steps[0])]);
  });

  it('lists filters again when a different FFmpeg resolves', async () => {
    const { addText, MissingFilterError } = await load(LIST_WITHOUT_DRAWTEXT);
    const hi = { input: 'in.mp4', text: 'Hi', startSec: 0, endSec: 1 };
    await expect(addText(hi)).rejects.toThrow(MissingFilterError);

    const other = join(dir, 'other');
    await mkdir(other);
    process.env.MAKEMYCLIP_FFMPEG_PATH = await installFakeFfmpeg(other, LIST_WITH_DRAWTEXT);

    await expect(addText(hi)).resolves.toBeDefined();
  });

  it('lists filters again when the FFmpeg at the same path is replaced', async () => {
    const { addText, MissingFilterError } = await load(LIST_WITHOUT_DRAWTEXT);
    const hi = { input: 'in.mp4', text: 'Hi', startSec: 0, endSec: 1 };
    await expect(addText(hi)).rejects.toThrow(MissingFilterError);

    await installFakeFfmpeg(dir, LIST_WITH_DRAWTEXT);

    await expect(addText(hi)).resolves.toBeDefined();
  });

  it('renders text when the filter is there', async () => {
    const { addText, calls } = await load(LIST_WITH_DRAWTEXT);

    await addText({ input: 'in.mp4', text: 'Hi', startSec: 0, endSec: 1 });

    const [listing, render] = await calls();
    expect(listing).toEqual(LIST_ARGS);
    expect(render?.slice(0, 4)).toEqual(['-y', '-i', join(process.cwd(), 'in.mp4'), '-vf']);
  });

  describe('when the bundled FFmpeg has no drawtext', () => {
    const hi = { input: 'in.mp4', text: 'Hi', startSec: 0, endSec: 1 };

    it('draws text with an installed FFmpeg that has it, asking once', async () => {
      const { addText, bundledCalls, installedCalls } = await loadBundled([[LIST_WITH_DRAWTEXT]]);

      await addText(hi);
      await addText(hi);

      expect(await bundledCalls()).toEqual([LIST_ARGS]);
      expect(await installedCalls()).toEqual([
        [
          LIST_ARGS,
          ENCODERS_ARGS,
          expect.arrayContaining(['-vf']),
          expect.arrayContaining(['-vf']),
        ],
      ]);
    });

    it('passes over installed ones without drawtext or libx264', async () => {
      const { addText, installedCalls } = await loadBundled([
        [LIST_WITHOUT_DRAWTEXT],
        [LIST_WITH_DRAWTEXT, ' V..... libopenh264          OpenH264 H.264 (codec h264)\n'],
        [LIST_WITH_DRAWTEXT],
      ]);

      await addText(hi);

      expect(await installedCalls()).toEqual([
        [LIST_ARGS],
        [LIST_ARGS, ENCODERS_ARGS],
        [LIST_ARGS, ENCODERS_ARGS, expect.arrayContaining(['-vf'])],
      ]);
    });

    it('runs all of a plan with text there, and a plan without text on the bundled one', async () => {
      const { runPlan, bundledCalls, installedCalls } = await loadBundled([[LIST_WITH_DRAWTEXT]]);
      const noText = plan([]);
      const [silent] = noText.steps;
      const withText = plan([{ path: join(dir, 'title.txt'), content: 'Hi' }]);
      const [titled] = withText.steps;
      if (!silent || !titled) throw new Error('a plan has one step');

      await runPlan(noText);
      await runPlan({ ...withText, steps: [silent, titled], loudness: { targetLufs: -14 } });

      expect(await bundledCalls()).toEqual([runArgs(silent), LIST_ARGS]);
      expect(await installedCalls()).toEqual([
        [
          LIST_ARGS,
          ENCODERS_ARGS,
          runArgs(silent),
          runArgs(titled),
          expect.arrayContaining([expect.stringContaining('loudnorm')]),
        ],
      ]);
    });

    it.each([
      ['none is installed', []],
      ['the installed one has none either', [LIST_WITHOUT_DRAWTEXT]],
    ])('says to install one when %s', async (_case, lists) => {
      const { bundled, addText } = await loadBundled(lists.map((list) => [list]));

      await expect(addText(hi)).rejects.toMatchObject({
        name: 'MissingFilterError',
        ffmpegPath: bundled,
        message: expect.stringContaining('the editor draws text with that one'),
      });
    });

    it('never swaps an FFmpeg set with MAKEMYCLIP_FFMPEG_PATH for an installed one', async () => {
      const { bundled, addText, MissingFilterError, installedCalls } = await loadBundled([
        [LIST_WITH_DRAWTEXT],
      ]);
      process.env.MAKEMYCLIP_FFMPEG_PATH = bundled;

      await expect(addText(hi)).rejects.toThrow(MissingFilterError);
      expect(await installedCalls()).toEqual([[]]);
    });
  });
});
