import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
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
const has = (a) => args.includes(a);
const json = (v) => console.log(JSON.stringify(v));
if (has('export')) json({ path: args[args.length - 1] });
else if (has('add-media')) json({ added: 'media', clipId: 'clip_a', mediaId: 'm_a' });
else if (has('silence')) json({ removedSec: 1.5 });
else if (has('target')) json({ warnings: ['target warning'] });
else if (has('show'))
  json({ tracks: [{ id: 'v0', clips: [
    { id: 'clip_a', kind: 'media', startSec: 0, endSec: 2 },
    { id: 'clip_b', kind: 'media', startSec: 2, endSec: 4.25 },
  ] }] });
else if (has('--sentences')) console.log('0:00  #0–5  clip_a  Hello there.');
else if (has('transcribe') && args.length > 2) json({ text: args[2] === 'clip_a' ? 'Hello there.' : 'Second line' });
else if (has('transcribe')) console.log('0:00  #0–5  clip_a  Hello there.');
else if (has('recipe')) json({ warnings: ['recipe warning'] });
else if (has('short')) json({ warnings: ['short warning'] });
else json({});
`;

interface Run {
  calls: string[][];
  stdout: string;
  stderr: string;
}

async function runExample(
  script: string,
  args: string[],
  env: Record<string, string> = {},
): Promise<Run> {
  const dir = mkdtempSync(join(tmpdir(), 'examples-'));
  const stub = join(dir, 'stub.cjs');
  const log = join(dir, 'calls.jsonl');
  writeFileSync(stub, STUB);
  writeFileSync(log, '');
  const { stdout, stderr } = await execa('bash', [join(EXAMPLES, `${script}.sh`), ...args], {
    cwd: dir,
    env: { CLIP: `node ${stub}`, STUB_LOG: log, TARGET: '', ...env },
  });
  const calls = readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as string[]);
  return { calls, stdout, stderr };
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

describe('docs/examples', () => {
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
      expect(run.stdout).toBe('0.0-2.0  Hello there.\n2.0-4.3  Second line');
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
    const run = await runExample('word-pop', ['talk.mp4'], { TARGET: 'youtube' });
    expect(run.calls).toContainEqual(['timeline', 'target', 'youtube']);
  });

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
      [
        'timeline',
        'short',
        'short',
        'clip_a',
        '0',
        '5',
        'clip_b',
        '9',
        '14',
        '--x',
        '0.4',
        '--replace',
      ],
      ['timeline', '--timeline', 'short', 'export', 'podcast-short.mp4'],
    ]);
    expect(run.stdout).toBe('podcast-short.mp4');
    expect(run.stderr).toContain('short warning');
  });

  it('stops with the usage when no video is given', async () => {
    for (const script of SCRIPTS) {
      const { exitCode, stderr } = await execa('bash', [join(EXAMPLES, `${script}.sh`)], {
        reject: false,
      });
      expect(exitCode, script).not.toBe(0);
      expect(stderr, script).toContain(`usage: ${script}.sh <video>`);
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
