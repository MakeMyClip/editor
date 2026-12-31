import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmod,
  lstat,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CompileError, type FfmpegPlan } from '../src/timeline/compile.js';
import { INLINE_COMMAND_MAX, runPlan } from '../src/timeline/run-plan.js';

// A stand-in FFmpeg that writes its arguments to its output, except for one told
// to `refuse` or, like a seek past the picture, to write `nothing` and succeed.
// It writes a second file beside it for `segments`, and only a numbered one for a
// path with `%d`. Then it fails on `fail` and keeps going on `hang`. Measuring loudness, it does
// what `measure.js` says, and writing a silent mix it fails halfway.
const FAKE = `#!/usr/bin/env node
const { writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('-version')) {
  console.log('ffmpeg version 6.1');
  process.exit(0);
}
if (args.some((arg) => arg.startsWith('loudnorm='))) {
  require('./measure.js');
  process.exit(1);
}
if (args.includes('copy')) args.push('fail', args.at(-1));
if (args.includes('refuse')) process.exit(1);
if (args.includes('nothing')) process.exit(0);
writeFileSync(args.at(-1).replace('%d', '1'), args.join(' '));
if (args.includes('segments')) writeFileSync(args.at(-1) + '0.ts', 'segment');
if (args.includes('fail')) process.exit(1);
if (args.includes('hang')) setInterval(() => {}, 1000);
`;

describe.skipIf(process.platform === 'win32')('what an unfinished export leaves', () => {
  let dir: string;
  let bin: string;
  let output: string;
  let children: ChildProcess[];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mmc-leftovers-'));
    bin = await mkdtemp(join(tmpdir(), 'mmc-leftovers-bin-'));
    output = join(dir, 'out.mp4');
    children = [];
    await writeFile(join(bin, 'ffmpeg'), FAKE);
    await chmod(join(bin, 'ffmpeg'), 0o755);
    vi.stubEnv('MAKEMYCLIP_FFMPEG_PATH', join(bin, 'ffmpeg'));
    vi.stubEnv('MAKEMYCLIP_WORKSPACE', join(bin, 'workspace'));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    for (const child of children) child.kill('SIGKILL');
    await chmod(dir, 0o755);
    for (const path of [dir, bin]) await rm(path, { recursive: true, force: true });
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

  const files = () => readdir(dir);

  /** An export in a process of its own, once its FFmpeg is writing. */
  async function startHanging(): Promise<ChildProcess> {
    const runner = `
      import { runPlan } from ${JSON.stringify(resolve('src/timeline/run-plan.ts'))};
      await runPlan(${JSON.stringify(plan('hang'))});
    `;
    const args = ['--import', 'tsx', '--input-type=module', '-e', runner];
    const child = spawn(process.execPath, args, { stdio: 'ignore' });
    children.push(child);
    const isWriting = async () => {
      const [folder = ''] = (await files()).filter((name) => name.startsWith('.export-'));
      expect(await readdir(join(dir, folder))).toEqual(['out.mp4']);
    };
    await vi.waitFor(isWriting, 10_000);
    return child;
  }

  it('leaves nothing where there was nothing', async () => {
    for (const ending of ['fail', 'refuse']) {
      await expect(runPlan(plan(ending))).rejects.toThrow();
      expect(await files(), ending).toEqual([]);
    }
  });

  it('keeps an earlier export', async () => {
    for (const ending of ['fail', 'refuse']) {
      await writeFile(output, 'an earlier export');
      await expect(runPlan(plan(ending))).rejects.toThrow();
      expect(await files(), ending).toEqual(['out.mp4']);
      expect(await readFile(output, 'utf8')).toBe('an earlier export');
    }
  });

  it('fails when FFmpeg writes nothing, as for a frame past the picture', async () => {
    await expect(runPlan(plan('nothing'))).rejects.toThrow(CompileError);
    expect(await files()).toEqual([]);
    await writeFile(output, 'an earlier export');
    await expect(runPlan(plan('nothing'))).rejects.toThrow(/wrote nothing for join/);
    expect(await readFile(output, 'utf8')).toBe('an earlier export');
  });

  it('keeps an export another run finished while this one measured its loudness', async () => {
    const finish = `require('node:fs').writeFileSync(${JSON.stringify(output)}, 'their export');`;
    await writeFile(join(bin, 'measure.js'), finish);
    await expect(runPlan(loudPlan())).rejects.toThrow();
    expect(await files()).toEqual(['out.mp4']);
    expect(await readFile(output, 'utf8')).toBe('their export');
  });

  it('keeps an export another run finished before this one was stopped', async () => {
    const child = await startHanging();
    const exited = once(child, 'exit');
    await runPlan(plan('finish'));
    child.kill('SIGINT');
    await exited;
    expect(await files()).toEqual(['out.mp4']);
    expect(await readFile(output, 'utf8')).toContain('finish');
  }, 15_000);

  it('removes a half-written export of a mix too quiet to normalize', async () => {
    const silent = { input_i: '-inf', input_tp: '-inf', input_lra: '0', input_thresh: '-70' };
    const block = `\n${JSON.stringify({ ...silent, target_offset: 'inf' }, null, 2)}\n`;
    const say = `process.stderr.write(${JSON.stringify(block)}); process.exit(0);`;
    await writeFile(join(bin, 'measure.js'), say);
    await expect(runPlan(loudPlan())).rejects.toThrow(/fail/);
    expect(await files()).toEqual([]);
  });

  it('moves every file FFmpeg writes for one export', async () => {
    await runPlan(plan('segments'));
    expect(await files()).toEqual(['out.mp4', 'out.mp40.ts']);
    for (const name of await files()) await rm(join(dir, name));
    output = join(dir, 'shot%d.jpg');
    await runPlan(plan('finish'));
    expect(await files()).toEqual(['shot1.jpg']);
  });

  it('refuses an .m3u8 whose segments can replace a clip', async () => {
    output = join(dir, 'show.m3u8');
    const reading = (clip: string) => {
      const { steps, ...rest } = plan('finish');
      const [segment, join] = steps;
      return { ...rest, steps: [{ ...segment, args: ['-i', clip, ...segment.args] }, join] };
    };
    const clip = join(dir, 'show12.ts');
    await writeFile(clip, 'footage');
    await expect(runPlan(reading(clip))).rejects.toThrow(/show12\.ts, which a clip/);
    // Nor through a link: the export's own to another folder, or one to the clip.
    const linked = join(bin, 'show.m3u8');
    await writeFile(output, 'an earlier export');
    await symlink(output, linked);
    await expect(runPlan({ ...reading(clip), output: linked })).rejects.toThrow(CompileError);
    await rename(clip, join(dir, 'clip.ts'));
    await symlink(join(dir, 'clip.ts'), clip);
    await expect(runPlan(reading(join(dir, 'clip.ts')))).rejects.toThrow(CompileError);
    expect(await files()).toEqual(['clip.ts', 'show.m3u8', 'show12.ts']);
    expect(await readFile(clip, 'utf8')).toBe('footage');
    expect(await readFile(output, 'utf8')).toBe('an earlier export');
    // Other names beside it are no segments of it.
    await writeFile(join(dir, 'shows1.ts'), 'footage');
    await runPlan(reading(join(dir, 'shows1.ts')));
    expect(await readFile(output, 'utf8')).toContain('finish');
  });

  it("keeps an earlier export's permissions when it replaces it", async () => {
    await writeFile(output, 'an earlier export', { mode: 0o600 });
    await runPlan(plan('finish'));
    expect(await readFile(output, 'utf8')).toContain('finish');
    expect((await lstat(output)).mode & 0o777).toBe(0o600);
  });

  it('keeps a link at the export path and replaces the file it leads to', async () => {
    const target = join(dir, 'elsewhere.mp4');
    await writeFile(target, 'an earlier export');
    await symlink(target, output);
    await expect(runPlan(plan('fail'))).rejects.toThrow();
    expect(await readFile(target, 'utf8')).toBe('an earlier export');
    await runPlan(plan('finish'));
    expect(await readFile(target, 'utf8')).toContain('finish');
    expect((await lstat(output)).isSymbolicLink()).toBe(true);
    expect(await files()).toEqual(['elsewhere.mp4', 'out.mp4']);
  });

  it('never deletes a link to a file that is not there yet', async () => {
    await symlink(join(dir, 'elsewhere.mp4'), output);
    await expect(runPlan(plan('fail'))).rejects.toThrow();
    expect(await files()).toEqual(['elsewhere.mp4', 'out.mp4']);
  });

  it.each(['SIGINT', 'SIGTERM'] as const)(
    'removes both when %s stops it',
    async (signal) => {
      const child = await startHanging();
      const exited = once(child, 'exit');
      child.kill(signal);
      expect(await exited).toEqual([null, signal]);
      expect(await files()).toEqual([]);
    },
    15_000,
  );

  it.each(['mkdtempSync', 'rmdirSync'])(
    'leaves no folder behind when stopped during %s',
    async (call) => {
      const { steps } = plan('finish');
      const runner = `
        import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        import { runPlan } from ${JSON.stringify(resolve('src/timeline/run-plan.ts'))};
        const real = fs.${call};
        fs.${call} = (...args) => {
          if ('${call}' === 'rmdirSync') process.kill(process.pid, 'SIGINT');
          const result = real(...args);
          if ('${call}' === 'mkdtempSync') process.kill(process.pid, 'SIGINT');
          return result;
        };
        syncBuiltinESMExports();
        await runPlan(${JSON.stringify({ ...plan('finish'), steps: steps.slice(1) })});
      `;
      const args = ['--import', 'tsx', '--input-type=module', '-e', runner];
      const child = spawn(process.execPath, args, { stdio: 'ignore' });
      children.push(child);
      await once(child, 'exit');
      expect(await files()).toEqual(call === 'rmdirSync' ? ['out.mp4'] : []);
    },
    15_000,
  );

  it("puts a long command's filter file in the workspace, not beside the export", async () => {
    const long = plan('finish');
    const graph = 'x'.repeat(INLINE_COMMAND_MAX);
    long.steps[1]?.args.splice(2, 0, '-filter_complex', graph);
    await runPlan(long);
    expect(await readFile(output, 'utf8')).toContain(
      `-filter_complex_script ${join(bin, 'workspace', '.graph-')}`,
    );
    expect(await readdir(join(bin, 'workspace'))).toEqual([]);
  });

  describe.skipIf(process.getuid?.() === 0)('in a folder without all permissions', () => {
    it('still exports over a file where no new one can be made', async () => {
      const long = plan('finish');
      long.steps.shift();
      long.steps[0]?.args.splice(2, 0, '-filter_complex', 'x'.repeat(INLINE_COMMAND_MAX));
      await writeFile(output, 'an earlier, longer export'.repeat(100));
      await chmod(dir, 0o555);
      await runPlan(long);
      expect(await readFile(output, 'utf8')).toMatch(/^-y finish .*out\.mp4$/);
      expect(await files()).toEqual(['out.mp4']);
      // Nor is a frame that isn't there taken for the file from before.
      await expect(runPlan({ ...long, steps: plan('nothing').steps.slice(1) })).rejects.toThrow(
        /wrote nothing/,
      );
      expect(await readFile(output, 'utf8')).toContain('finish');
      expect(await readdir(join(bin, 'workspace'))).toEqual([]);
    });

    it('exports over a file it can write but not read', async () => {
      await writeFile(output, 'an earlier export', { mode: 0o200 });
      await chmod(dir, 0o555);
      const { steps } = plan('finish');
      await runPlan({ ...plan('finish'), steps: steps.slice(1) });
      expect((await lstat(output)).mode & 0o777).toBe(0o200);
      await chmod(output, 0o600);
      expect(await readFile(output, 'utf8')).toMatch(/^-y finish/);
    });

    it('ends by the signal that stops it when the folder can no longer be read', async () => {
      const child = await startHanging();
      const exited = once(child, 'exit');
      await chmod(dir, 0o000);
      child.kill('SIGTERM');
      expect(await exited).toEqual([null, 'SIGTERM']);
    }, 15_000);
  });
});
