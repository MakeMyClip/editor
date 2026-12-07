import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execa } from 'execa';
import { describe, expect, it, vi } from 'vitest';
import { runTimeline } from '../src/cli-timeline.js';

const EXAMPLES = resolve('docs/examples');
const SCRIPTS = ['talking-head', 'explainer', 'word-pop', 'short'];

// Stands in for `clip`: logs each call and answers with the fields the scripts read.
const STUB = `
const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(process.env.STUB_LOG, JSON.stringify(args) + '\\n');
const command = args[1] === '--timeline' ? args[3] : args[1];
const has = (a) => args.includes(a);
const json = (v) => console.log(JSON.stringify(v));
if (process.env.STUB_FAILURE === args.slice(1).join(' ')) {
  console.error(command + ' failed');
  process.exit(7);
}
if (command === 'short' && process.env.STUB_SHORT_EXISTS && !has('--replace')) {
  console.error('That timeline already holds a short. Pass --replace to rebuild it.');
  process.exit(1);
}
if (command === 'export') json({ path: args[args.length - 1] });
else if (command === 'add-media') json({ added: 'media', clipId: 'clip_a', mediaId: 'm_a' });
else if (command === 'silence') json({ removedSec: 1.5 });
else if (command === 'target' && process.env.STUB_SPLIT_UTF8) {
  const reply = Buffer.from(JSON.stringify({ warnings: ['Café is ready'] }));
  const split = reply.indexOf(0xc3) + 1;
  process.stdout.write(reply.subarray(0, split));
  setTimeout(() => process.stdout.write(reply.subarray(split)), 250);
}
else if (command === 'target') json({ warnings: ['target warning'] });
else if (command === 'show')
  json({ tracks: [{ id: 'v0', clips: [
    { id: 'clip_a', kind: 'media', startSec: 0, endSec: 1.945678 },
    { id: 'clip_b', kind: 'media', startSec: 1.945678, endSec: 3.168 },
  ] }] });
else if (has('--sentences')) console.log('0:00  #0–5  clip_a  Hello there.');
else if (command === 'transcribe' && args.length > 2) json({ text: args[2] === 'clip_a' ? 'Hello there.' : 'Second line' });
else if (command === 'transcribe') console.log('0:00  #0–5  clip_a  Hello there.');
else if (command === 'recipe' || command === 'short') {
  if (has('--dry-run')) json({ applied: false, dryRun: true, preview: command });
  else json({ warnings: [command + ' warning'] });
}
else json({});
`;

interface Run {
  calls: string[][];
  exitCode: number | undefined;
  stdout: string;
  stderr: string;
}

async function runExample(
  script: string,
  args: string[],
  { env, reject = true }: { env?: Record<string, string>; reject?: boolean } = {},
): Promise<Run> {
  const dir = mkdtempSync(join(tmpdir(), 'examples-'));
  try {
    const log = join(dir, 'calls.jsonl');
    writeFileSync(join(dir, 'stub.cjs'), STUB);
    writeFileSync(log, '');
    mkdirSync(join(dir, 'clips'));
    for (const file of ['talk.mp4', 'podcast.mov', 'clips/talk.mp4', 'my talk.mp4', '--talk.mp4']) {
      writeFileSync(join(dir, file), '');
    }
    writeFileSync(join(dir, 'unreadable.mp4'), '', { mode: 0 });
    const { exitCode, stdout, stderr } = await execa(
      'bash',
      [join(EXAMPLES, `${script}.sh`), ...args],
      { cwd: dir, env: { CLIP: 'node stub.cjs', STUB_LOG: log, TARGET: '', ...env }, reject },
    );
    const calls = readFileSync(log, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string[]);
    return { calls, exitCode, stdout, stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const PREPARE = [
  ['timeline', 'new'],
  ['timeline', 'add-media', 'talk.mp4'],
  ['timeline', 'silence', 'clip_a'],
  ['timeline', 'target', 'tiktok'],
  ['timeline', 'transcribe'],
];

const RECIPE_ARGS: Record<string, string[]> = {
  'talking-head': [
    '--hook',
    '0-2',
    '--key',
    '2-4',
    '--tag',
    '0-2',
    '--end-card',
    '3',
    '--name',
    'Alex Rivera',
  ],
  explainer: ['--reveal', '2-4', '--tag', '0-2', '--end-card', '3', '--name', 'Alex Rivera'],
  'word-pop': ['--hook', '0-2', '--key', '2-4', '--end-card', '3', '--name', 'Alex Rivera'],
};

describe.skipIf(process.platform === 'win32')('docs/examples', () => {
  it('can be run straight from the folder', () => {
    for (const script of SCRIPTS) {
      expect(statSync(join(EXAMPLES, `${script}.sh`)).mode & 0o111, script).not.toBe(0);
    }
  });

  it.each(Object.keys(RECIPE_ARGS))(
    '%s lists each phrase the cuts left, with its times',
    async (recipe) => {
      const run = await runExample(recipe, ['talk.mp4']);
      expect(run.calls).toEqual([
        ...PREPARE,
        ['timeline', 'show'],
        ['timeline', 'transcribe', 'clip_a'],
        ['timeline', 'transcribe', 'clip_b'],
      ]);
      expect(run.stdout).toBe('0-1.946  Hello there.\n1.946-3.168  Second line');
      expect(run.stderr).toContain('removed 1.5 s');
      expect(run.stderr).toContain('target warning');
    },
  );

  it.each(Object.keys(RECIPE_ARGS))(
    '%s cuts again, lays the recipe and exports it',
    async (recipe) => {
      const args = RECIPE_ARGS[recipe] ?? [];
      const run = await runExample(recipe, ['clips/talk.mp4', ...args]);
      expect(run.calls).toEqual([
        ['timeline', 'new'],
        ['timeline', 'add-media', 'clips/talk.mp4'],
        ...PREPARE.slice(2),
        ['timeline', 'recipe', recipe, ...args],
        ['timeline', 'export', `talk-${recipe}.mp4`],
      ]);
      expect(run.stdout).toBe(`talk-${recipe}.mp4`);
      expect(run.stderr).toContain('recipe warning');
    },
  );

  it('sets the timeline up for the platform TARGET names', async () => {
    const run = await runExample('word-pop', ['talk.mp4'], { env: { TARGET: 'youtube' } });
    expect(run.calls).toContainEqual(['timeline', 'target', 'youtube']);
  });

  it('preserves UTF-8 in CLI JSON across writes', async () => {
    const run = await runExample('word-pop', ['talk.mp4'], { env: { STUB_SPLIT_UTF8: '1' } });
    expect(run.stderr).toContain('Café is ready');
  });

  it.each(SCRIPTS)('%s shows help without calling clip', async (script) => {
    for (const args of [['-h'], ['--help'], ['talk.mp4', '--dry-run', '--help']]) {
      const run = await runExample(script, args, { reject: false });
      expect(run.calls).toEqual([]);
      expect(run.exitCode).toBe(0);
      expect(run.stdout).toContain(`Usage: ${script}.sh <video>`);
    }
  });

  it.each(SCRIPTS)('%s stops before resetting the timeline for an invalid path', async (script) => {
    for (const path of ['missing.mp4', 'clips']) {
      const run = await runExample(script, [path], { reject: false });
      expect(run.calls).toEqual([]);
      expect(run.exitCode).not.toBe(0);
      expect(run.stderr).toContain(path);
    }
  });

  it.skipIf(process.getuid?.() === 0)(
    'checks readability before resetting the timeline',
    async () => {
      const run = await runExample('talking-head', ['unreadable.mp4'], { reject: false });
      expect(run.calls).toEqual([]);
      expect(run.exitCode).not.toBe(0);
      expect(run.stderr).toContain('unreadable.mp4');
    },
  );

  it('passes file names that look like options as paths', async () => {
    const run = await runExample('explainer', ['--talk.mp4', ...(RECIPE_ARGS.explainer ?? [])]);
    expect(run.calls).toContainEqual(['timeline', 'add-media', './--talk.mp4']);
    expect(run.calls).toContainEqual(['timeline', 'export', './--talk-explainer.mp4']);
    expect(run.stdout).toBe('./--talk-explainer.mp4');
  });

  it.each(SCRIPTS)('%s quotes the recording path in the follow-up command', async (script) => {
    const run = await runExample(script, ['my talk.mp4']);
    expect(run.calls).toContainEqual(['timeline', 'add-media', 'my talk.mp4']);
    expect(run.stderr).toContain('my\\ talk.mp4');
  });

  it('stops when silence removal fails', async () => {
    const run = await runExample('talking-head', ['talk.mp4'], {
      env: { STUB_FAILURE: 'silence clip_a' },
      reject: false,
    });
    expect(run.calls).toEqual(PREPARE.slice(0, 3));
    expect(run.exitCode).toBe(7);
    expect(run.stderr).toContain('silence failed');
  });

  it('stops when a phrase transcription fails', async () => {
    const run = await runExample('explainer', ['talk.mp4'], {
      env: { STUB_FAILURE: 'transcribe clip_a' },
      reject: false,
    });
    expect(run.calls).toEqual([
      ...PREPARE,
      ['timeline', 'show'],
      ['timeline', 'transcribe', 'clip_a'],
    ]);
    expect(run.exitCode).toBe(7);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('transcribe failed');
  });

  it.each(Object.entries(RECIPE_ARGS))(
    '%s prints its dry-run plan without exporting',
    async (recipe, args) => {
      const run = await runExample(recipe, ['talk.mp4', ...args, '--dry-run']);
      expect(run.calls).toEqual([...PREPARE, ['timeline', 'recipe', recipe, ...args, '--dry-run']]);
      expect(JSON.parse(run.stdout)).toEqual({ applied: false, dryRun: true, preview: 'recipe' });
    },
  );

  it.each(Object.entries(RECIPE_ARGS))(
    '%s rejects a timeline override before resetting main',
    async (recipe, args) => {
      const run = await runExample(recipe, ['talk.mp4', ...args, '--timeline', 'other'], {
        reject: false,
      });
      expect(run.calls).toEqual([]);
      expect(run.exitCode).not.toBe(0);
      expect(run.stderr).toContain('Remove --timeline');
    },
  );

  it('short lists the sentences, without a platform target', async () => {
    const run = await runExample('short', ['podcast.mov']);
    expect(run.calls).toEqual([
      ['timeline', 'new'],
      ['timeline', 'add-media', 'podcast.mov'],
      ['timeline', 'silence', 'clip_a'],
      ['timeline', 'transcribe'],
      ['timeline', 'transcribe', '--sentences'],
    ]);
    expect(run.stdout).toBe('0:00  #0–5  clip_a  Hello there.');
  });

  it('short makes the short from the timeline the first run left, and exports it', async () => {
    const run = await runExample('short', [
      'podcast.mov',
      'clip_a',
      '0',
      '5',
      'clip_b',
      '9',
      '14',
      '--x',
      '0.4',
    ]);
    expect(run.calls).toEqual([
      ['timeline', 'short', 'short', 'clip_a', '0', '5', 'clip_b', '9', '14', '--x', '0.4'],
      ['timeline', '--timeline', 'short', 'export', 'podcast-short.mp4'],
    ]);
    expect(run.stdout).toBe('podcast-short.mp4');
    expect(run.stderr).toContain('short warning');
  });

  it('short needs an explicit --replace to rebuild an existing short', async () => {
    const args = ['podcast.mov', 'clip_a', '0', '5'];
    const env = { STUB_SHORT_EXISTS: '1' };
    const refused = await runExample('short', args, { env, reject: false });
    expect(refused.calls).toEqual([['timeline', 'short', 'short', ...args.slice(1)]]);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr).toContain('--replace');
    expect(refused.stderr).not.toContain('SyntaxError');

    const rebuilt = await runExample('short', [...args, '--replace'], { env });
    expect(rebuilt.calls).toEqual([
      ['timeline', 'short', 'short', ...args.slice(1), '--replace'],
      ['timeline', '--timeline', 'short', 'export', 'podcast-short.mp4'],
    ]);
  });

  it('short checks the recording path on the second run too', async () => {
    const run = await runExample('short', ['missing.mp4', 'clip_a', '0', '5'], {
      reject: false,
    });
    expect(run.calls).toEqual([]);
    expect(run.exitCode).not.toBe(0);
    expect(run.stderr).toContain('missing.mp4');
  });

  it('short prints its dry-run plan without exporting', async () => {
    const args = ['clip_a', '0', '5', '--dry-run'];
    const run = await runExample('short', ['podcast.mov', ...args]);
    expect(run.calls).toEqual([['timeline', 'short', 'short', ...args]]);
    expect(JSON.parse(run.stdout)).toEqual({ applied: false, dryRun: true, preview: 'short' });
  });

  it('stops with the usage when no video is given', async () => {
    for (const script of SCRIPTS) {
      const { exitCode, stderr } = await execa('bash', [join(EXAMPLES, `${script}.sh`)], {
        reject: false,
      });
      expect(exitCode, script).not.toBe(0);
      expect(stderr, script).toContain(`Usage: ${script}.sh <video>`);
    }
  });

  it('uses only commands and options that `clip timeline --help` lists', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await runTimeline(['--help']);
    const help = write.mock.calls.map(([chunk]) => String(chunk)).join('');
    write.mockRestore();

    const runs = [
      ...Object.entries(RECIPE_ARGS).map(([recipe, args]) =>
        runExample(recipe, ['talk.mp4', ...args]),
      ),
      ...Object.keys(RECIPE_ARGS).map((recipe) => runExample(recipe, ['talk.mp4'])),
      runExample('short', ['talk.mp4']),
      runExample('short', ['talk.mp4', 'clip_a', '0', '5', '--x', '0.4']),
      runExample('short', ['talk.mp4', 'clip_a', '0', '5', '--replace', '--dry-run']),
      runExample('explainer', ['talk.mp4', ...(RECIPE_ARGS.explainer ?? []), '--dry-run']),
    ];
    const calls = (await Promise.all(runs)).flatMap((run) => run.calls);
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call[0], call.join(' ')).toBe('timeline');
      const rest = call.slice(1);
      const at = rest[0] === '--timeline' ? 2 : 0;
      const sub = rest[at] ?? '';
      const lines = help
        .split('\n')
        .filter(
          (line) => line.startsWith(`  clip timeline ${sub} `) || line === `  clip timeline ${sub}`,
        );
      expect(lines, `clip timeline ${sub}`).not.toEqual([]);
      for (const flag of rest.slice(at + 1).filter((arg) => arg.startsWith('--'))) {
        expect(
          lines.some((line) => line.includes(`${flag} `) || line.includes(`${flag}]`)),
          `${sub} ${flag}`,
        ).toBe(true);
      }
    }
  });
});
