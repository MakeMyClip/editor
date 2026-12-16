import { analyzeCommits } from '@semantic-release/commit-analyzer';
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

it.each([
  { commits: [antigravity], expected: 'patch' },
  { commits: [antigravity, { ...antigravity, hash: 'a'.repeat(40) }], expected: 'minor' },
  {
    commits: [
      antigravity,
      { message: 'feat(skill): Change commands\n\nBREAKING CHANGE: Rename a command' },
    ],
    expected: 'major',
  },
])('selects a $expected release for the skill changes', async ({ commits, expected }) => {
  const type = await analyzeCommits(analyzer[1], {
    cwd: process.cwd(),
    commits,
    logger: { log: vi.fn() },
  });
  expect(type).toBe(expected);
});
