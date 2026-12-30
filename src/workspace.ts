import { randomBytes } from 'node:crypto';
import { accessSync, constants, lstatSync, readlinkSync, statSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { envSetting } from './system-binary.js';

export const WORKSPACE_ENV = 'MAKEMYCLIP_WORKSPACE';

export function getWorkspace(): string {
  const explicit = envSetting(WORKSPACE_ENV);
  if (explicit !== undefined) return explicit;
  // Claude Desktop extension users drop their videos into this folder
  // themselves, so it goes where they can find it rather than the temp dir.
  if (process.env.MAKEMYCLIP_BUNDLE === 'mcpb')
    return resolve(homedir(), 'Documents', 'MakeMyClip');
  return resolve(tmpdir(), 'makemyclip-editor');
}

export async function ensureWorkspace(): Promise<string> {
  const dir = getWorkspace();
  await mkdir(dir, { recursive: true });
  return dir;
}

export function resolveInput(path: string): string {
  return isAbsolute(path) ? path : resolve(process.cwd(), path);
}

/** Thrown when an untrusted surface (agent verb/tool, `clip ui` route) asks to
 *  read a path outside the workspace — the AGENTS.md non-negotiable #3 boundary —
 *  or one it couldn't check is inside it (`reason: 'unchecked'`). Both are refused. */
export class WorkspaceBoundaryError extends Error {
  readonly path: string;
  readonly workspace: string;
  readonly reason: 'outside' | 'unchecked';
  /** Why the path couldn't be checked, naming no path; only for `'unchecked'`. */
  readonly detail: string | undefined;
  constructor(path: string, workspace: string, detail?: string) {
    // Audience-neutral: served both to the agent (as tool-result data) and to a
    // person via the 403 body, so it states the constraint without advising a
    // surface only one of them has (no "use the CLI" — the agent cannot).
    super(
      detail === undefined
        ? `Refusing to read "${path}": it is outside the workspace (${workspace}). ` +
            `Only files inside the workspace can be read here — move the file into the ` +
            `workspace (its imports/ folder) and reference it from there.`
        : `Refusing to read "${path}": it couldn't be checked against the workspace ` +
            `(${workspace}): ${detail}. A path that can't be checked is refused all the same.`,
    );
    this.name = 'WorkspaceBoundaryError';
    this.path = path;
    this.workspace = workspace;
    this.reason = detail === undefined ? 'outside' : 'unchecked';
    this.detail = detail;
  }
}

/** A path the check couldn't follow to its end. `at` is the real path the walk
 *  had reached (null when that isn't known), so the caller can tell a failure
 *  inside the workspace from one outside it; the message is the cause and names
 *  no path. */
class UncheckedPathError extends Error {
  readonly at: string | null;
  constructor(at: string | null, cause: string) {
    super(cause);
    this.name = 'UncheckedPathError';
    this.at = at;
  }
}

const TOO_MANY_LINKS = 'there are too many links on the way, or they loop';
const PAST_A_FILE = 'the path goes on past a file';

/** A filesystem error as a cause that names no path, as Node's messages do. */
function causeOf(err: unknown): string {
  const code = (err as NodeJS.ErrnoException).code;
  switch (code) {
    case 'EACCES':
    case 'EPERM':
      return "a folder on the way can't be opened (permission denied)";
    case 'ELOOP':
      return TOO_MANY_LINKS;
    case 'ENOTDIR':
      return PAST_A_FILE;
    case 'ENAMETOOLONG':
      return 'the path is too long';
    case undefined:
      return 'an unexpected error';
    default:
      return `the filesystem refused it (${code})`;
  }
}

const MAX_SYMLINK_HOPS = 40;
const SEPARATORS = sep === '\\' ? /[\\/]/ : /\//;
// `\\?\UNC\server\share\` is one root, as `\\server\share\` is, but `parse` stops at
// `\\?\UNC\`, which the filesystem can't look into.
const EXTENDED_UNC_ROOT = /^[\\/]{2}[?.][\\/]UNC[\\/][^\\/]+[\\/][^\\/]+(?:[\\/]|$)/i;

function rootOf(path: string): string {
  return (sep === '\\' && EXTENDED_UNC_ROOT.exec(path)?.[0]) || parse(path).root;
}

/** `path`'s components after its root, without empty or `.` ones; `..` is kept. */
function componentsOf(path: string): string[] {
  return path
    .slice(rootOf(path).length)
    .split(SEPARATORS)
    .filter((part) => part !== '' && part !== '.');
}

/**
 * Canonicalize `p` for the workspace containment check the way the filesystem
 * resolves it: one component at a time from the root, following every symlink
 * and taking a `..` from the real folder reached so far. (`path.resolve` on a
 * link target would collapse `sub/..` before `sub` is followed, and so check a
 * different path from the one that opens.) A DANGLING symlink is followed too,
 * so an out-of-tree target can't pass as an in-workspace leaf, and a
 * not-yet-created tail is kept as given (a tool may be about to create it).
 * Only a genuine `ENOENT` counts as a missing tail; any other error (`EACCES`,
 * `ELOOP`, too many hops) throws `UncheckedPathError` so the caller can fail
 * closed rather than decide containment on a path it could not fully resolve.
 * So does a path the filesystem can't open either: one that goes on past a
 * file, or a `..` after a missing folder. `trail`, when given, collects the
 * folders the walk stands in and the links it follows.
 */
function canonicalizeForCheck(p: string, workspace?: WalkedWorkspace, trail?: Set<string>): string {
  const absolute = resolve(p);
  const real = walkReal(absolute, workspace, trail);
  // The walk reads each link itself, so let the filesystem traverse (and
  // follow) the whole path too: an error only that raises (`ELOOP` on a
  // `nosymfollow` mount, say) still fails closed.
  try {
    statSync(absolute);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      // The filesystem doesn't say where on the path it stopped, so it can't be
      // placed inside the workspace.
      throw new UncheckedPathError(null, causeOf(err));
    }
  }
  return real;
}

/** The workspace for the walk: its real folder, and the trail of folders and
 *  links its configured path goes through to get there. */
interface WalkedWorkspace {
  real: string;
  trail: ReadonlySet<string>;
}

/**
 * The walk itself. Given the `workspace`, a failure keeps its position only while
 * the walk has stood nowhere but the workspace, the folders above it and its
 * trail, and has followed no link but those in the workspace or on its trail: a
 * path that passed through anywhere else can't tell which way it failed without
 * saying something about the outside.
 */
function walkReal(absolute: string, workspace?: WalkedWorkspace, trail?: Set<string>): string {
  let root = rootOf(absolute);
  // The real folders walked so far below `root`; a `..` at the root stays there.
  let walked: string[] = [];
  // The components still to walk, the next one last.
  const pending = componentsOf(absolute).reverse();
  let hops = 0;
  let hasStrayed = false;
  for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
    const real = join(root, ...walked);
    trail?.add(real);
    if (
      workspace !== undefined &&
      !isAtOrBelow(real, workspace.real) &&
      !isAtOrBelow(workspace.real, real) &&
      !workspace.trail.has(real)
    ) {
      hasStrayed = true;
    }
    let at = hasStrayed ? null : real;
    try {
      if (name === '..') {
        // Stepping back out of a folder still needs search permission on it.
        accessSync(real, constants.X_OK);
        walked.pop();
        continue;
      }
      const next = join(real, name);
      let stats: ReturnType<typeof lstatSync>;
      try {
        stats = lstatSync(next);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        if (pending.includes('..')) {
          throw new UncheckedPathError(
            at,
            "a link on the way steps back out of a folder that doesn't exist",
          );
        }
        return join(next, ...pending.reverse());
      }
      if (stats.isSymbolicLink()) {
        trail?.add(next);
        // Reading a link outside the workspace reads the outside, as standing there
        // does. The links on the workspace's own trail, `/var` on macOS say, lead to it.
        if (
          workspace !== undefined &&
          !isAtOrBelow(workspace.real, next) &&
          !workspace.trail.has(next)
        ) {
          hasStrayed = true;
          at = null;
        }
        if (++hops > MAX_SYMLINK_HOPS) {
          throw new UncheckedPathError(at, TOO_MANY_LINKS);
        }
        const bytes = readlinkSync(next, { encoding: 'buffer' });
        const target = bytes.toString('utf8');
        // A target that isn't UTF-8 would be checked under a lossy name, not the
        // one the filesystem follows.
        if (!Buffer.from(target, 'utf8').equals(bytes)) {
          throw new UncheckedPathError(at, "a link on the way has a target that isn't valid UTF-8");
        }
        const parts = componentsOf(target);
        // Windows may collapse `sub\..` in a link target before it follows `sub`,
        // where POSIX follows `sub` first. Either way a leading `..` steps out of
        // the link's own folder, so only a `..` after a name is refused there.
        if (
          sep === '\\' &&
          parts.some((part, i) => part === '..' && i > 0 && parts[i - 1] !== '..')
        ) {
          throw new UncheckedPathError(
            at,
            'a link on the way has a `..` that Windows may resolve differently',
          );
        }
        if (isAbsolute(target)) {
          const targetRoot = rootOf(target);
          // A lone separator: on Windows a `\folder` target stays on the volume the
          // link is on, the one being walked.
          if (targetRoot.length > 1) root = targetRoot;
          walked = [];
        }
        pending.push(...parts.reverse());
        continue;
      }
      if (!stats.isDirectory() && pending.length > 0) {
        // The filesystem can't go on past a file, `..` included (ENOTDIR).
        throw new UncheckedPathError(at, PAST_A_FILE);
      }
      walked.push(name);
    } catch (err) {
      throw err instanceof UncheckedPathError ? err : new UncheckedPathError(at, causeOf(err));
    }
  }
  return join(root, ...walked);
}

/**
 * Resolve `path` and CONFINE it to the workspace — the trust boundary for
 * untrusted input (the agent's verbs/tools and the localhost `clip ui` routes).
 * Relative paths resolve against the workspace; absolute paths must already sit
 * inside it. Throws `WorkspaceBoundaryError` on traversal or any path outside the
 * tree. The trusted CLI keeps `resolveInput`, where a user-typed path is consent.
 *
 * Containment is checked on the REAL (symlink-collapsed) paths, so an in-workspace
 * symlink — existing-target OR dangling — cannot smuggle a read outside the tree:
 * each side is canonicalized via `canonicalizeForCheck` before comparing, which
 * takes a `..` in a link target only after following the folders before it, as
 * the filesystem does (a symlinked workspace root, e.g. macOS `/var` ->
 * `/private/var`, is collapsed too so legit paths aren't falsely rejected). If a path can't be fully canonicalized
 * (permission error, symlink loop) it fails closed, with `reason: 'unchecked'`
 * and the cause when the walk stood in the workspace, and as `'outside'` (saying
 * nothing more) when it didn't. The lexical resolved path is
 * returned, so an in-workspace symlink to an in-workspace target still works.
 *
 * Residual: an open-time TOCTOU race (the path is re-followed when FFmpeg opens
 * it) is not closed here — that needs `O_NOFOLLOW` at the open site.
 */
export function resolveInWorkspace(path: string): string {
  const workspace = getWorkspace();
  const resolved = isAbsolute(path) ? resolve(path) : resolve(workspace, path);
  let realWorkspace: string;
  // Where the workspace's own path goes, through any links on it. A failure past
  // those is still on the way to the workspace, not outside it.
  const trail = new Set<string>();
  try {
    realWorkspace = canonicalizeForCheck(workspace, undefined, trail);
  } catch (err) {
    // The workspace itself can't be checked, so nothing in it can be.
    throw new WorkspaceBoundaryError(path, workspace, causeOfUnchecked(err));
  }
  let realResolved: string;
  try {
    realResolved = canonicalizeForCheck(resolved, { real: realWorkspace, trail });
  } catch (err) {
    // Couldn't canonicalize (EACCES / symlink loop / …) — don't decide on a
    // partially-resolved path; refuse. Say why only when the walk stood in the
    // workspace, so a refusal reveals nothing about a path outside it.
    const isInside =
      err instanceof UncheckedPathError && err.at !== null && isAtOrBelow(realWorkspace, err.at);
    throw new WorkspaceBoundaryError(path, workspace, isInside ? causeOfUnchecked(err) : undefined);
  }
  const rel = relative(realWorkspace, realResolved);
  // Outside the tree if the relative path is empty (the workspace dir itself),
  // escapes via '..', or is absolute (e.g. a different Windows drive).
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new WorkspaceBoundaryError(path, workspace);
  }
  return resolved;
}

function causeOfUnchecked(err: unknown): string {
  return err instanceof UncheckedPathError ? err.message : 'an unexpected error';
}

/** Whether `p` is `dir` itself or inside it. */
function isAtOrBelow(dir: string, p: string): boolean {
  const rel = relative(dir, p);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function newOutputPath(prefix: string, ext: string): string {
  const id = randomBytes(4).toString('hex');
  return resolve(getWorkspace(), `${prefix}-${id}.${ext}`);
}
