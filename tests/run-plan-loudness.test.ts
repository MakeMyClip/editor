import { existsSync } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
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
import type { FfmpegPlan, FfmpegStep } from '../src/timeline/compile.js';

// A stand-in FFmpeg: records each argv, writes "rendered" to a step's output,
// answers a loudnorm measure with `measure.json` on stderr, and writes
// "normalized" to an apply pass's output (or fails if `fail-apply` exists).
const FAKE = `#!/usr/bin/env node
const { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const dir = __dirname;
const args = process.argv.slice(2);
appendFileSync(join(dir, 'calls.jsonl'), JSON.stringify(args) + '\\n');
appendFileSync(join(dir, 'files.jsonl'), JSON.stringify(readdirSync(dir).filter((f) => f.endsWith('.mov')).sort()) + '\\n');
const af = args[args.indexOf('-af') + 1] || '';
const out = args[args.length - 1];
if (af.startsWith('loudnorm=') && !af.includes('measured_I')) {
  process.stderr.write('[Parsed_loudnorm_0 @ 0x1] \\n' + readFileSync(join(dir, 'measure.json'), 'utf8'));
} else if (af.startsWith('loudnorm=')) {
  if (existsSync(join(dir, 'fail-apply'))) process.exit(1);
  writeFileSync(out, 'normalized');
  process.stderr.write('[Parsed_loudnorm_0 @ 0x1] \\n' + readFileSync(join(dir, 'measure.json'), 'utf8').replace('"dynamic"', '"linear"').replace('"-14.79"', '"-14.02"'));
} else {
  writeFileSync(out, 'rendered');
}
`;

const block = (inputI: string): string =>
  JSON.stringify(
    {
      input_i: inputI,
      input_tp: '-23.01',
      input_lra: '2.00',
      input_thresh: '-36.44',
      output_i: '-14.79',
      output_tp: '-11.82',
      output_lra: '1.80',
      output_thresh: '-24.79',
      normalization_type: 'dynamic',
      target_offset: '0.79',
    },
    null,
    '\t',
  );

describe.skipIf(process.platform === 'win32')('runPlan loudness pass', () => {
  let dir: string;
  const saved = process.env.MAKEMYCLIP_FFMPEG_PATH;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mmc-loudness-'));
    const bin = join(dir, 'ffmpeg');
    await writeFile(bin, FAKE);
    await chmod(bin, 0o755);
    process.env.MAKEMYCLIP_FFMPEG_PATH = bin;
    vi.resetModules();
  });

  afterEach(async () => {
    if (saved === undefined) delete process.env.MAKEMYCLIP_FFMPEG_PATH;
    else process.env.MAKEMYCLIP_FFMPEG_PATH = saved;
    await rm(dir, { recursive: true, force: true });
  });

  function plan(): FfmpegPlan {
    const output = join(dir, 'out.mp4');
    return {
      steps: [{ label: 'segment:a', args: ['-y', '-i', 'in.mp4', output], output, textFiles: [] }],
      output,
      durationSec: 1,
      loudness: { targetLufs: -14 },
    };
  }

  /** An export whose last step writes the mix the loudness pass reads. */
  function mixPlan(name = 'out.mp4'): FfmpegPlan {
    const output = join(dir, name);
    const mix = join(dir, 'mix.mov');
    return {
      steps: [
        { label: 'segment:a', args: ['-y', '-i', 'in.mp4', mix], output: mix, textFiles: [] },
      ],
      output,
      durationSec: 1,
      loudness: { targetLufs: -14, input: mix },
    };
  }

  async function run(inputI: string, build: () => FfmpegPlan = plan) {
    await writeFile(join(dir, 'measure.json'), block(inputI));
    const { runPlan } = await import('../src/timeline/run-plan.js');
    return runPlan(build());
  }

  const calls = async (): Promise<string[][]> =>
    (await readFile(join(dir, 'calls.jsonl'), 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string[]);

  it('measures the export, then rewrites it at the target', async () => {
    const result = await run('-26.44');
    expect(result.loudness).toEqual({
      targetLufs: -14,
      inputLufs: -26.44,
      outputLufs: -14.02,
      truePeakDb: -11.82,
      mode: 'linear',
    });
    expect(await readFile(join(dir, 'out.mp4'), 'utf8')).toBe('normalized');
    const [, measure, apply] = await calls();
    expect(measure?.slice(2, 4)).toEqual(['-i', join(dir, 'out.mp4')]);
    expect(apply?.at(-1)).toMatch(/\/\.loudnorm-[0-9a-f]{8}\.mp4$/);
    expect(apply).not.toContain('-b:a');
    // The temp file was renamed over the export, nothing else left behind.
    expect((await readdir(dir)).filter((f) => f.startsWith('.loudnorm-'))).toEqual([]);
  });

  it('leaves silent and near-silent exports as they are', async () => {
    const silent = await run('-inf');
    expect(silent.loudness).toMatchObject({ mode: 'skipped', inputLufs: null, outputLufs: null });
    expect(await readFile(join(dir, 'out.mp4'), 'utf8')).toBe('rendered');
    expect(await calls()).toHaveLength(2);

    const quiet = await run('-61.5');
    expect(quiet.loudness).toMatchObject({ mode: 'skipped', inputLufs: -61.5 });
  });

  it('removes the export when normalizing fails, so it is never left looking done', async () => {
    await writeFile(join(dir, 'fail-apply'), '');
    await expect(run('-26.44')).rejects.toThrow();
    expect(existsSync(join(dir, 'out.mp4'))).toBe(false);
    expect((await readdir(dir)).filter((f) => f.startsWith('.loudnorm-'))).toEqual([]);
  });

  it('reads a mix and writes the export from it, encoding the sound once', async () => {
    const result = await run('-26.44', mixPlan);
    expect(result.loudness).toMatchObject({ mode: 'linear', inputLufs: -26.44 });
    expect(await readFile(join(dir, 'out.mp4'), 'utf8')).toBe('normalized');
    const [, measure, apply] = await calls();
    expect(measure?.slice(2, 4)).toEqual(['-i', join(dir, 'mix.mov')]);
    expect(apply?.slice(3, 5)).toEqual(['-i', join(dir, 'mix.mov')]);
    expect(apply?.slice(-7, -1)).toEqual(['-c:a', 'aac', '-b:a', '192k', '-ar', '48000']);
    // Written beside the export, then moved over it.
    expect(apply?.at(-1)).toMatch(/\/\.loudnorm-[0-9a-f]{8}\.mp4$/);
    expect(existsSync(join(dir, 'mix.mov'))).toBe(false);
    expect((await readdir(dir)).filter((f) => f.startsWith('.loudnorm-'))).toEqual([]);
  });

  it('still encodes a silent mix into the export, unchanged', async () => {
    const result = await run('-inf', mixPlan);
    expect(result.loudness).toMatchObject({ mode: 'skipped' });
    const [, , sound] = await calls();
    expect(sound?.some((a) => a.startsWith('loudnorm='))).toBe(false);
    expect(sound?.slice(-9, -1)).toEqual([
      ...['-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000'],
    ]);
    expect(await readFile(join(dir, 'out.mp4'), 'utf8')).toBe('rendered');
    expect(existsSync(join(dir, 'mix.mov'))).toBe(false);
    expect((await readdir(dir)).filter((f) => f.startsWith('.loudnorm-'))).toEqual([]);
  });

  it('keeps the container suffix for a mix exported to .mp4', async () => {
    const result = await run('-26.44', () => mixPlan('.mp4'));
    const [, , apply] = await calls();
    expect(apply?.at(-1)).toMatch(/\/\.loudnorm-[0-9a-f]{8}\.mp4$/);
    expect(await readFile(result.output, 'utf8')).toBe('normalized');
  });

  it('writes a silent mix through a link at the export path, as an export without loudness', async () => {
    // One link to an earlier export, one to a file not written yet.
    for (const [name, earlier] of [
      ['earlier.mp4', 'an earlier export'],
      ['new.mp4', null],
    ] as const) {
      const target = join(dir, name);
      if (earlier) await writeFile(target, earlier);
      await rm(join(dir, 'out.mp4'), { force: true });
      await symlink(target, join(dir, 'out.mp4'));
      await run('-inf', mixPlan);
      expect((await lstat(join(dir, 'out.mp4'))).isSymbolicLink(), name).toBe(true);
      expect(await readFile(target, 'utf8'), name).toBe('rendered');
    }
  });

  it('refuses a mix plan that would write its export over one of its inputs', async () => {
    const plan = mixPlan();
    const source = join(dir, 'out.mp4');
    await writeFile(source, 'the source');
    plan.steps[0] = {
      ...(plan.steps[0] as FfmpegStep),
      args: ['-y', '-i', source, join(dir, 'mix.mov')],
    };
    await expect(run('-26.44', () => plan)).rejects.toThrow(/is an input of step segment:a/);
    expect(await readFile(source, 'utf8')).toBe('the source');
    expect(existsSync(join(dir, 'calls.jsonl'))).toBe(false);
  });

  it('leaves the export path as it was when normalizing a mix fails', async () => {
    await writeFile(join(dir, 'fail-apply'), '');
    await expect(run('-26.44', mixPlan)).rejects.toThrow();
    expect(existsSync(join(dir, 'out.mp4'))).toBe(false);
    // A file already there, which the failed pass never wrote, stays.
    await writeFile(join(dir, 'out.mp4'), 'an earlier export');
    await expect(run('-26.44', mixPlan)).rejects.toThrow();
    expect(await readFile(join(dir, 'out.mp4'), 'utf8')).toBe('an earlier export');
    expect(existsSync(join(dir, 'mix.mov'))).toBe(false);
    expect((await readdir(dir)).filter((f) => f.startsWith('.loudnorm-'))).toEqual([]);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'leaves a read-only file at the export path alone, as FFmpeg writing it would',
    async () => {
      const output = join(dir, 'out.mp4');
      await writeFile(output, 'a protected file');
      await chmod(output, 0o444);
      await expect(run('-26.44', mixPlan)).rejects.toThrow(/EACCES/);
      expect(await readFile(output, 'utf8')).toBe('a protected file');
      expect(existsSync(join(dir, 'calls.jsonl'))).toBe(false);
    },
  );

  it('rejects a directory at the export path before rendering a mix', async () => {
    const output = join(dir, 'out.mp4');
    await mkdir(output);
    await expect(run('-26.44', mixPlan)).rejects.toThrow(/not a regular file/);
    expect(existsSync(join(dir, 'calls.jsonl'))).toBe(false);
  });

  it('releases only tracked intermediates and keeps the mix for loudness', async () => {
    const compiled = mixPlan();
    const source = join(dir, 'source.mp4');
    await writeFile(source, 'source');
    await writeFile(compiled.output, 'earlier export');
    await run('-26.44', () => ({
      ...compiled,
      steps: compiled.steps.map((step) => ({
        ...step,
        args: ['-y', '-i', source, step.output],
        releases: [source, compiled.output, step.output],
      })),
    }));
    expect(await readFile(source, 'utf8')).toBe('source');
    const files = (await readFile(join(dir, 'files.jsonl'), 'utf8')).trim().split('\n');
    expect(files.map((line) => JSON.parse(line))).toEqual([[], ['mix.mov'], ['mix.mov']]);
    expect(existsSync(join(dir, 'mix.mov'))).toBe(false);
  });

  // A fold's plan: three segments, a join of the first two, then the export.
  async function runFolds(releases: boolean): Promise<string[][]> {
    const path = (name: string) => join(dir, name);
    const step = (output: string, inputs: string[], released: string[] = []) => ({
      label: output,
      args: ['-y', ...inputs.flatMap((i) => ['-i', path(i)]), path(output)],
      output: path(output),
      textFiles: [],
      ...(releases && released.length > 0 ? { releases: released.map(path) } : {}),
    });
    const { runPlan } = await import('../src/timeline/run-plan.js');
    await runPlan({
      steps: [
        step('s0.mov', ['in.mp4']),
        step('s1.mov', ['in.mp4']),
        step('s2.mov', ['in.mp4']),
        step('f1.mov', ['s0.mov', 's1.mov'], ['s0.mov', 's1.mov']),
        step('out.mp4', ['f1.mov', 's2.mov'], ['f1.mov', 's2.mov']),
      ],
      output: path('out.mp4'),
      durationSec: 1,
    });
    expect((await readdir(dir)).filter((f) => f.endsWith('.mov'))).toEqual([]);
    // The intermediates on disk as each step starts.
    return (await readFile(path('files.jsonl'), 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string[]);
  }

  it('deletes each intermediate once the step that releases it has run', async () => {
    // A fold's inputs are gone by the next step, so the folds never pile up.
    expect(await runFolds(true)).toEqual([
      [],
      ['s0.mov'],
      ['s0.mov', 's1.mov'],
      ['s0.mov', 's1.mov', 's2.mov'],
      ['f1.mov', 's2.mov'],
    ]);
  });

  it('keeps every intermediate to the end of a plan whose steps release none', async () => {
    // Such a plan may read one in a way its arguments don't show, like a list file.
    expect(await runFolds(false)).toEqual([
      [],
      ['s0.mov'],
      ['s0.mov', 's1.mov'],
      ['s0.mov', 's1.mov', 's2.mov'],
      ['f1.mov', 's0.mov', 's1.mov', 's2.mov'],
    ]);
  });
});
