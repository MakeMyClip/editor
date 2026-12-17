/**
 * Label the issues fixed on `next`, so they read as done until a release
 * ships them.
 *
 * GitHub acts on a closing keyword (`Closes #12`) only once it reaches the
 * default branch, main, so a fix merged into next would leave its issue
 * looking untouched until the release.
 *
 *   label <before> <after>
 *            After a push to next: label each open issue `fixed on next` that
 *            the pushed commits' messages close, or the description of a PR
 *            merged by one of those commits.
 *
 * The release PR (next into main) lists `Closes #N` for each labeled issue,
 * so GitHub closes them when it merges (see RELEASING.md).
 *
 * Run from a checkout with the pushed history (`fetch-depth: 0`). Reads
 * GITHUB_TOKEN and GITHUB_REPOSITORY. `--dry-run` prints what it would change
 * and changes nothing.
 */
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

export const LABEL = 'fixed on next';

const API = 'https://api.github.com';

/**
 * The issue numbers `text` closes in `repo` ("owner/name"), the way GitHub
 * reads closing keywords: close, closes, closed, fix, fixes, fixed, resolve,
 * resolves or resolved, then #N, owner/name#N or the issue's URL. HTML
 * comments and code (fenced blocks and inline spans, quoted or not) don't
 * count, since a reader doesn't see them as a declaration.
 */
export function closingRefs(text: string, repo: string): number[] {
  const name = repo.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  const keyword = new RegExp(
    `(?:^|[^\\p{L}\\p{N}_])(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?[ \\t]+` +
      `(?:#|${name}#|https://github\\.com/${name}/issues/)(\\d+)(?![\\p{L}\\p{N}_])`,
    'giu',
  );
  const numbers = new Set<number>();
  for (const match of visibleText(text).matchAll(keyword)) numbers.add(Number(match[1]));
  return [...numbers].sort((a, b) => a - b);
}

/** Markdown without HTML comments, fenced code blocks and inline code spans. */
function visibleText(text: string): string {
  const lines: string[] = [];
  let fence: string | undefined;
  let comment = false;
  for (const raw of text.split('\n')) {
    // A fence inside a blockquote opens after its `>` markers.
    let line = raw.replace(/^(?: {0,3}>[ \t]?)+/, '');
    if (fence) {
      // A closing fence is the fence's characters alone, at least as many.
      // Any indent, since a fence in a list item is indented with it.
      const close = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
      if (close?.[0] === fence[0] && close.length >= fence.length) fence = undefined;
      continue;
    }
    if (comment) {
      const end = line.indexOf('-->');
      if (end === -1) continue;
      comment = false;
      line = line.slice(end + 3);
    } else {
      const open = /^[ \t]*(`{3,}|~{3,})/.exec(line)?.[1];
      if (open) {
        fence = open;
        continue;
      }
    }
    // Code spans first, so a `<!--` inside one doesn't open a comment.
    line = line.replace(/(`+).*?\1/g, ' ').replace(/<!--.*?-->/gs, ' ');
    const start = line.indexOf('<!--');
    if (start !== -1) {
      comment = true;
      line = line.slice(0, start);
    }
    lines.push(line);
  }
  // An inline code span can also run across lines, but not across a blank one.
  return lines
    .join('\n')
    .split(/\n[ \t]*\n/)
    .map((paragraph) => paragraph.replace(/(`+)[\s\S]*?\1/g, ' '))
    .join('\n\n');
}

const PullRequests = z.array(
  z.object({
    number: z.number(),
    body: z.string().nullable(),
    merged_at: z.string().nullable(),
    merge_commit_sha: z.string().nullable(),
  }),
);

const IssueSchema = z.object({
  number: z.number(),
  state: z.enum(['open', 'closed']),
  pull_request: z.unknown().optional(),
  labels: z.array(z.object({ name: z.string() })),
});

type Issue = z.infer<typeof IssueSchema>;

class GitHubError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set.`);
  return value;
}

async function github(method: string, path: string, body?: unknown): Promise<unknown> {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${env('GITHUB_TOKEN')}`,
      'x-github-api-version': '2022-11-28',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    throw new GitHubError(
      response.status,
      `${method} ${path}: ${response.status} ${await response.text()}`,
    );
  }
  return response.status === 204 ? undefined : await response.json();
}

async function read<T>(path: string, schema: z.ZodType<T>): Promise<T> {
  const parsed = schema.safeParse(await github('GET', path));
  if (!parsed.success) throw new Error(`GET ${path}: unexpected response: ${parsed.error.message}`);
  return parsed.data;
}

function git(...args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8' }).trim();
}

interface Commit {
  sha: string;
  message: string;
}

/**
 * The commits a push brought: before..after, or the head alone when there is
 * no usable range (a new branch, or a force-push whose old head is gone).
 */
function pushedCommits(before: string, after: string): Commit[] {
  let range: string[] = ['-1', after];
  if (!/^0+$/.test(before)) {
    try {
      git('cat-file', '-e', `${before}^{commit}`);
      range = [`${before}..${after}`];
    } catch {
      // keep the head alone
    }
  }
  return git('log', '--format=%H%x00%B%x1e', ...range)
    .split('\x1e')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [sha = '', message = ''] = entry.split('\x00');
      return { sha, message };
    });
}

/**
 * The issues `commits` close: through their messages, and through the
 * description of each PR that one of them merged (the merge, squash or rebase
 * commit GitHub records as the PR's merge commit). A PR that only shares a
 * commit with this push, merged somewhere else, doesn't count.
 */
async function issuesClosedBy(repo: string, commits: Commit[]): Promise<number[]> {
  const shas = new Set(commits.map((c) => c.sha));
  const numbers = new Set<number>();
  const seen = new Set<number>();
  for (const commit of commits) {
    for (const n of closingRefs(commit.message, repo)) numbers.add(n);
    const pulls = await read(`/repos/${repo}/commits/${commit.sha}/pulls`, PullRequests);
    for (const pull of pulls) {
      if (seen.has(pull.number) || !pull.merged_at) continue;
      if (!pull.merge_commit_sha || !shas.has(pull.merge_commit_sha)) continue;
      seen.add(pull.number);
      for (const n of closingRefs(pull.body ?? '', repo)) numbers.add(n);
    }
  }
  return [...numbers].sort((a, b) => a - b);
}

/** The issue, or undefined when there is none or it is a PR. Other errors throw. */
async function issue(repo: string, n: number): Promise<Issue | undefined> {
  try {
    const found = await read(`/repos/${repo}/issues/${n}`, IssueSchema);
    return found.pull_request ? undefined : found;
  } catch (err) {
    if (err instanceof GitHubError && (err.status === 404 || err.status === 410)) return undefined;
    throw err;
  }
}

async function label(before: string, after: string, dryRun: boolean): Promise<void> {
  const repo = env('GITHUB_REPOSITORY');
  for (const n of await issuesClosedBy(repo, pushedCommits(before, after))) {
    const found = await issue(repo, n);
    if (found?.state !== 'open') {
      console.log(`#${n}: skipped, ${found ? 'already closed' : 'not an issue here'}`);
    } else if (found.labels.some((l) => l.name === LABEL)) {
      console.log(`#${n}: already labeled`);
    } else {
      if (!dryRun) await github('POST', `/repos/${repo}/issues/${n}/labels`, { labels: [LABEL] });
      console.log(`#${n}: ${dryRun ? 'would label' : 'labeled'}`);
    }
  }
  await sweepClosed(repo, dryRun);
}

/**
 * Drop the label from closed issues. Closing an issue drops it already, but
 * that workflow runs from main only, and an issue can close between the
 * state check above and the label landing.
 */
async function sweepClosed(repo: string, dryRun: boolean): Promise<void> {
  const query = `labels=${encodeURIComponent(LABEL)}&state=closed&per_page=100`;
  // Read every page before changing anything, since unlabeling shifts the pages.
  const closed: number[] = [];
  for (let page = 1; ; page++) {
    const issues = await read(`/repos/${repo}/issues?${query}&page=${page}`, z.array(IssueSchema));
    closed.push(...issues.filter((i) => !i.pull_request).map((i) => i.number));
    if (issues.length < 100) break;
  }
  for (const n of closed) {
    if (!dryRun) {
      try {
        await github('DELETE', `/repos/${repo}/issues/${n}/labels/${encodeURIComponent(LABEL)}`);
      } catch (err) {
        // Already removed since the list was read: the state is as wanted.
        if (!(err instanceof GitHubError && err.status === 404)) throw err;
      }
    }
    console.log(`#${n}: closed, ${dryRun ? 'would unlabel' : 'unlabeled'}`);
  }
}

// Run as a command only, so tests can import closingRefs.
if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const [command, before, after] = args.filter((a) => a !== '--dry-run');
  if (command !== 'label' || !before || !after) {
    process.stderr.write(
      'Usage: tsx scripts/fixed-on-next.ts label <before> <after> [--dry-run]\n',
    );
    process.exit(1);
  }
  label(before, after, dryRun).catch((err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
