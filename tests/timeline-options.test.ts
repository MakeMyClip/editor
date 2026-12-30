import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runTimeline, TIMELINE_COMMANDS } from '../src/cli-timeline.js';
import { emptyComposition } from '../src/timeline/composition.js';
import {
  listTimelines,
  readComposition,
  readDocOpLog,
  resetComposition,
} from '../src/timeline/document-store.js';

const COMMANDS = Object.entries(TIMELINE_COMMANDS).map(([command, takes]) => ({
  command,
  ...takes,
}));

describe('clip timeline options', () => {
  let workspace: string;

  const printed = (): string =>
    vi
      .mocked(process.stdout.write)
      .mock.calls.map(([chunk]) => String(chunk))
      .join('');

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), 'mmc-options-'));
    vi.stubEnv('MAKEMYCLIP_WORKSPACE', workspace);
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    await resetComposition(emptyComposition());
    await runTimeline(['add-text', 'Hello', '2']);
    vi.mocked(process.stdout.write).mockClear();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(workspace, { recursive: true, force: true });
  });

  async function expectRefused(args: string[], error: RegExp): Promise<void> {
    const before = [await readComposition(), await readDocOpLog()];
    await expect(runTimeline(args), args.join(' ')).rejects.toThrow(error);
    expect([await readComposition(), await readDocOpLog()]).toEqual(before);
    expect(process.stdout.write).not.toHaveBeenCalled();
  }

  it.each(['--help', '-h'])('lists each command and its options for %s', async (flag) => {
    await runTimeline([flag]);
    const listed: Record<string, Set<string>> = {};
    for (const line of printed().split('\n')) {
      const [, command = '', rest = ''] = /^ {2}clip timeline ([a-z-]+)(.*)$/.exec(line) ?? [];
      if (!command) continue;
      listed[command] ??= new Set();
      for (const [, option = ''] of rest.matchAll(/--([a-z-]+)/g)) listed[command].add(option);
    }
    expect(listed).toEqual(
      Object.fromEntries(COMMANDS.map(({ command, options }) => [command, new Set(options)])),
    );
  });

  it.each(COMMANDS)('$command refuses a mistyped option', async ({ command }) => {
    const error = new RegExp(
      `^Unknown ${command} option "--dry-rnu"\\. Usage: clip timeline ${command}\\b`,
    );
    await expectRefused([command, '--dry-rnu'], error);
    await expectRefused(['--dry-rnu', 'x', command], error);
    await expectRefused([command, '--dry-rnu=x'], error);
  });

  it.each(COMMANDS.filter(({ maxArgs }) => Number.isFinite(maxArgs)))(
    '$command refuses an extra argument',
    async ({ command, maxArgs }) => {
      const args = Array.from({ length: maxArgs + 1 }, (_, i) => String(i + 1));
      await expectRefused(
        [command, ...args],
        new RegExp(`^Unexpected argument "${maxArgs + 1}"\\. Usage: clip timeline ${command}\\b`),
      );
    },
  );

  it.each(COMMANDS)('$command refuses an option left without its value', async (takes) => {
    const { command, options } = takes;
    const flags = ['all', 'dry-run', 'no-captions', 'replace', 'reset', 'sentences', 'uppercase'];
    for (const option of ['timeline', ...options.filter((name) => !flags.includes(name))]) {
      const error = new RegExp(`^--${option} needs a value\\.`);
      await expectRefused([command, `--${option}`, '--dry-run'], error);
      await expectRefused([command, `--${option}`], error);
      await expectRefused([command, `--${option}=`], error);
    }
  });

  it('points a preset with a command of its own there, whatever its options', async () => {
    await expectRefused(
      ['preset', 'talking-head', '--hook', '0.3-2.9', '--name', 'Alex'],
      /^talking-head is a recipe: run clip timeline recipe talking-head/,
    );
    await expectRefused(
      ['preset', 'bold-yellow', '--words', '3'],
      /^bold-yellow: .*clip timeline captions --style bold-yellow/,
    );
  });

  it('refuses a value for an option that takes none', async () => {
    await expectRefused(['captions', '--dry-run=false'], /^--dry-run takes no value\./);
    await expectRefused(['short', 'a', 'b', '1', '2', '--replace=no'], /^--replace takes no value/);
  });

  it('refuses an option that would do nothing', async () => {
    for (const range of [
      ['--from', '1'],
      ['--to', '2'],
    ]) {
      await expectRefused(['transcribe', 'clip_a', ...range], /^--from and --to pick sentences/);
    }
    await expectRefused(
      ['captions', '--transcript', 'whisper-1'],
      /^A transcript id checks one clip: name the clip/,
    );
  });

  it('deletes the timeline its argument names, and refuses another in --timeline', async () => {
    for (const id of ['short-a', 'short-b']) await resetComposition(emptyComposition(), id);

    await expectRefused(
      ['delete', 'short-a', '--timeline', 'short-b'],
      /^`delete` removes the timeline named by its argument \("short-a"\), not --timeline\.$/,
    );
    expect((await listTimelines()).map((t) => t.id)).toEqual(['main', 'short-a', 'short-b']);

    await runTimeline(['delete', 'short-a', '--timeline', 'short-a']);
    expect((await listTimelines()).map((t) => t.id)).toEqual(['main', 'short-b']);
  });

  it('takes negative values and the equals form', async () => {
    await runTimeline(['add-text', 'Look', '2', '--shadow', '-4,-4', '--track=-titles']);
    await runTimeline(['loudness', '-16']);
    expect(await readComposition()).toMatchObject({
      loudness: { targetLufs: -16 },
      tracks: [
        {},
        { id: '-titles', clips: [{ text: 'Look', style: { shadow: { x: -4, y: -4 } } }] },
      ],
    });
  });

  it('prints the help instead of running a command given --help', async () => {
    const before = await readComposition();
    await runTimeline(['undo', '--help']);
    expect(printed()).toMatch(/^clip timeline — /);
    expect(await readComposition()).toEqual(before);
  });
});
