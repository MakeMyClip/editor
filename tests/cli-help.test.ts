import { mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

describe('clip <command> --help', () => {
  let workspace: string;

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), 'mmc-help-'));
  });

  afterEach(() => rm(workspace, { recursive: true, force: true }));

  // `ui` and `mcp` would run until stopped, and `snapshot` would save one.
  it.each([
    ['ui', '--help', 'clip ui  '],
    ['mcp', '-h', 'clip mcp  '],
    ['doctor', '--help', 'clip doctor [--json]'],
    ['snapshot', '--help', 'clip snapshot [<label>]'],
    ['trim', '-h', 'clip trim <input> <start> <end>'],
  ])(
    'prints the help of %s for %s and does nothing else',
    async (command, flag, usage) => {
      const { stdout, stderr } = await execa(
        process.execPath,
        ['--import', 'tsx', 'src/cli.ts', command, flag],
        { env: { MAKEMYCLIP_WORKSPACE: workspace }, stdin: 'pipe', timeout: 15_000 },
      );
      expect(stdout.startsWith(`Usage:\n  ${usage}`)).toBe(true);
      // Its own lines only.
      expect(stdout.match(/^ {2}clip /gm)).toHaveLength(1);
      expect(stderr).toBe('');
      expect(await readdir(workspace)).toEqual([]);
    },
    20_000,
  );

  it('restores a snapshot named like the flag when it comes after --', async () => {
    const run = (...args: string[]) =>
      execa(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
        env: { MAKEMYCLIP_WORKSPACE: workspace },
        timeout: 15_000,
      });
    await run('snapshot', 'first');
    await rename(
      join(workspace, 'snapshots', 'first.json'),
      join(workspace, 'snapshots', '-h.json'),
    );
    const { stdout } = await run('undo', '--', '-h');
    expect(JSON.parse(stdout)).toEqual({ restoredFrom: '-h', entryCount: 0 });
  }, 20_000);

  it('refuses a name that only starts like a command', async () => {
    const { stdout, stderr, exitCode } = await execa(
      process.execPath,
      ['--import', 'tsx', 'src/cli.ts', 'ui ', '-h'],
      { env: { MAKEMYCLIP_WORKSPACE: workspace }, reject: false, timeout: 15_000 },
    );
    expect(exitCode).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain('Unknown command');
  }, 20_000);
});
