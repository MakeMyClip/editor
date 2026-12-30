import { mkdtemp, readdir, rm } from 'node:fs/promises';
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
});
