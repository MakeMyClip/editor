import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FfmpegPlan } from '../src/timeline/compile.js';
import { runPlan } from '../src/timeline/run-plan.js';

// A stand-in FFmpeg that writes to its output, except for one told to `refuse`,
// then fails on `fail` and keeps going on `hang`. Told to `swap`, it fails after
// another run has put its export at the path. Measuring loudness, it does what
// `measure.js` says, and writing a silent mix it fails halfway.
const FAKE = `#!/usr/bin/env node
const { renameSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args.some((arg) => arg.startsWith('loudnorm='))) {
  require('./measure.js');
  process.exit(1);
}
if (args.includes('copy')) args.push('fail', args.at(-1));
if (args.includes('refuse')) process.exit(1);
writeFileSync(args.at(-1), 'frames');
if (args.includes('swap')) {
  writeFileSync(args.at(-1) + '.tmp', 'their export');
  renameSync(args.at(-1) + '.tmp', args.at(-1));
  process.exit(1);
}
if (args.includes('fail')) process.exit(1);
if (args.includes('hang')) setInterval(() => {}, 1000);
`;

describe.skipIf(process.platform === 'win32')('what an unfinished export leaves', () => {
  let dir: string;
  let output: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mmc-leftovers-'));
    output = join(dir, 'out.mp4');
    await writeFile(join(dir, 'ffmpeg'), FAKE);
    await chmod(join(dir, 'ffmpeg'), 0o755);
    vi.stubEnv('MAKEMYCLIP_FFMPEG_PATH', join(dir, 'ffmpeg'));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  /** A segment, then the export, whose FFmpeg does what `ending` says. */
  function plan(ending: string): FfmpegPlan {
    const segment = join(dir, 'segment.mov');
    return {
      steps: [
        { label: 'segment:a', args: ['-y', segment], output: segment, textFiles: [] },
        { label: 'join', args: ['-y', ending, output], output, textFiles: [] },
      ],
      output,
      durationSec: 1,
    };
  }

  /** The same with loudness: the join writes a mix, which the export is made from. */
  function loudPlan(): FfmpegPlan {
    const mix = join(dir, 'mix.mov');
    const steps = [{ label: 'join', args: ['-y', mix], output: mix, textFiles: [] }];
    return { steps, output, durationSec: 1, loudness: { targetLufs: -14, input: mix } };
  }

  const files = async () =>
    (await readdir(dir)).filter((name) => !['ffmpeg', 'measure.js'].includes(name));

  it('removes a half-written export and its working files', async () => {
    await expect(runPlan(plan('fail'))).rejects.toThrow();
    expect(await files()).toEqual([]);

    await writeFile(output, 'an earlier export');
    await expect(runPlan(plan('fail'))).rejects.toThrow();
    expect(await files()).toEqual([]);
  });

  it('keeps an earlier export that the failed step never opened', async () => {
    await writeFile(output, 'an earlier export');
    await expect(runPlan(plan('refuse'))).rejects.toThrow();
    expect(await files()).toEqual(['out.mp4']);
    expect(await readFile(output, 'utf8')).toBe('an earlier export');
  });

  it('keeps an export another run finished while this one measured its loudness', async () => {
    const finish = `require('node:fs').writeFileSync(${JSON.stringify(output)}, 'their export');`;
    await writeFile(join(dir, 'measure.js'), finish);
    await expect(runPlan(loudPlan())).rejects.toThrow();
    expect(await files()).toEqual(['out.mp4']);
    expect(await readFile(output, 'utf8')).toBe('their export');
  });

  it('keeps an export another run put at the path while this one was writing', async () => {
    for (const earlier of [null, 'an earlier export']) {
      await rm(output, { force: true });
      if (earlier) await writeFile(output, earlier);
      await expect(runPlan(plan('swap'))).rejects.toThrow();
      expect(await files()).toEqual(['out.mp4']);
      expect(await readFile(output, 'utf8')).toBe('their export');
    }
  });

  it('leaves nothing when FFmpeg fails before it opens a new path', async () => {
    await expect(runPlan(plan('refuse'))).rejects.toThrow();
    expect(await files()).toEqual([]);
  });

  it('removes a half-written export of a mix too quiet to normalize', async () => {
    const silent = { input_i: '-inf', input_tp: '-inf', input_lra: '0', input_thresh: '-70' };
    const block = `\n${JSON.stringify({ ...silent, target_offset: 'inf' }, null, 2)}\n`;
    const say = `process.stderr.write(${JSON.stringify(block)}); process.exit(0);`;
    await writeFile(join(dir, 'measure.js'), say);
    await expect(runPlan(loudPlan())).rejects.toThrow(/fail/);
    expect(await files()).toEqual([]);
  });

  it('never deletes a link at the export path', async () => {
    await symlink(join(dir, 'elsewhere.mp4'), output);
    await expect(runPlan(plan('fail'))).rejects.toThrow();
    expect(await files()).toEqual(['elsewhere.mp4', 'out.mp4']);
  });

  it.each(['SIGINT', 'SIGTERM'] as const)('removes both when %s stops it', async (signal) => {
    const runner = `
      import { runPlan } from ${JSON.stringify(resolve('src/timeline/run-plan.ts'))};
      await runPlan(${JSON.stringify(plan('hang'))});
    `;
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', runner],
      { stdio: 'ignore' },
    );
    const exited = once(child, 'exit');
    try {
      await vi.waitFor(() => expect(existsSync(output)).toBe(true), 10_000);
      child.kill(signal);
      expect(await exited).toEqual([null, signal]);
      expect(await files()).toEqual([]);
    } finally {
      child.kill('SIGKILL');
    }
  });
});
