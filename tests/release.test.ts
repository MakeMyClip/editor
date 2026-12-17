import { analyzeCommits } from '@semantic-release/commit-analyzer';
import { generateNotes } from '@semantic-release/release-notes-generator';
import { assert, expect, it, vi } from 'vitest';
import config from '../.releaserc.json';

const analyzer = config.plugins.find(
  (plugin) => Array.isArray(plugin) && plugin[0] === '@semantic-release/commit-analyzer',
);
assert(Array.isArray(analyzer));

const antigravity = {
  hash: '60577561658b7a37109c8c18fee418be314bc528',
  message: 'feat(skill): Add native Antigravity support (#198)',
};

const shortLayouts = {
  hash: 'cca93cf58f296d9191c1f925a46f26ab44f8614d',
  message: 'feat(timeline): Add split screen and blurred fill to shorts (#203)',
};

it.each([
  { commits: [antigravity], expected: 'patch' },
  { commits: [antigravity, shortLayouts], expected: 'patch' },
  { commits: [shortLayouts, { ...shortLayouts, hash: 'b'.repeat(40) }], expected: 'minor' },
  { commits: [antigravity, { ...antigravity, hash: 'a'.repeat(40) }], expected: 'minor' },
  {
    commits: [
      antigravity,
      { message: 'feat(skill): Change commands\n\nBREAKING CHANGE: Rename a command' },
    ],
    expected: 'major',
  },
])('selects a $expected release for commit set %#', async ({ commits, expected }) => {
  const type = await analyzeCommits(analyzer[1], {
    cwd: process.cwd(),
    commits,
    logger: { log: vi.fn() },
  });
  expect(type).toBe(expected);
});

it('links the PR in the subject without claiming a squashed dependency PR was closed', async () => {
  const generator = config.plugins.find(
    (plugin) => Array.isArray(plugin) && plugin[0] === '@semantic-release/release-notes-generator',
  );
  assert(Array.isArray(generator));
  const notes = await generateNotes(generator[1], {
    cwd: process.cwd(),
    logger: { log: vi.fn() },
    options: { repositoryUrl: 'https://github.com/MakeMyClip/editor.git' },
    lastRelease: { version: '0.7.6', gitTag: 'v0.7.6' },
    nextRelease: { version: '0.7.7', gitTag: 'v0.7.7' },
    commits: [
      {
        hash: 'c'.repeat(40),
        message:
          'fix(timeline): Keep words timed into removed pauses (#195)\n\n* chore(deps-dev): Bump semantic-release (#184)',
      },
    ],
  });
  expect(notes).toContain('[#195](');
  expect(notes).not.toContain('#184');
});
