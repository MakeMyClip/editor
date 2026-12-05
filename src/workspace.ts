import { randomBytes } from 'node:crypto';
import { accessSync, constants, lstatSync, readlinkSync, statSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { envSetting } from './system-binary.js';

const WORKSPACE_ENV = 'MAKEMYCLIP_WORKSPACE';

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
 *  read a path outside the workspace — the AGENTS.md non-negotiable #3 boundary. */
export class WorkspaceBoundaryError extends Error {
  readonly path: string;
  readonly workspace: string;
  constructor(path: string, workspace: string) {
    // Audience-neutral: served both to the agent (as tool-result data) and to a
    // person via the 403 body, so it states the constraint without advising a
    // surface only one of them has (no "use the CLI" — the agent cannot).
    super(
      `Refusing to read "${path}": it is outside the workspace (${workspace}). ` +
        `Only files inside the workspace can be read here — move the file into the ` +
        `workspace (its imports/ folder) and reference it from there.`,
    );
    this.name = 'WorkspaceBoundaryError';
    this.path = path;
    this.workspace = workspace;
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
 * `ELOOP`, too many hops) throws so the caller can fail closed rather than
 * decide containment on a path it could not fully resolve. So does a path the
 * filesystem can't open either: one that goes on past a file, or a `..` after a
 * missing folder.
 */
function canonicalizeForCheck(p: string): string {
  const absolute = resolve(p);
  // The walk reads each link itself, so first let the filesystem traverse (and
  // follow) the whole path: an error only that raises (`ELOOP` on a
  // `nosymfollow` mount, say) still fails closed.
  try {
    statSync(absolute);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  let root = rootOf(absolute);
  // The real folders walked so far below `root`; a `..` at the root stays there.
  let walked: string[] = [];
  // The components still to walk, the next one last.
  const pending = componentsOf(absolute).reverse();
  let hops = 0;
  for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
    const real = join(root, ...walked);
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
        throw new Error(`"${p}" steps back out of a folder that does not exist.`);
      }
      return join(next, ...pending.reverse());
    }
    if (stats.isSymbolicLink()) {
      if (++hops > MAX_SYMLINK_HOPS) {
        throw new Error(`Too many symlink hops resolving "${p}".`);
      }
      const bytes = readlinkSync(next, { encoding: 'buffer' });
      const target = bytes.toString('utf8');
      // A target that isn't UTF-8 would be checked under a lossy name, not the
      // one the filesystem follows.
      if (!Buffer.from(target, 'utf8').equals(bytes)) {
        throw new Error(`"${next}" links to a target that isn't valid UTF-8.`);
      }
      const parts = componentsOf(target);
      // Windows may collapse `sub\..` in a link target before it follows `sub`,
      // where POSIX follows `sub` first. Either way a leading `..` steps out of
      // the link's own folder, so only a `..` after a name is refused there.
      if (
        sep === '\\' &&
        parts.some((part, i) => part === '..' && i > 0 && parts[i - 1] !== '..')
      ) {
        throw new Error(
          `"${next}" links to "${target}", whose \`..\` Windows may resolve differently.`,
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
      throw new Error(`"${p}" goes on past "${next}", which isn't a folder.`);
    }
    walked.push(name);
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
 * (permission error, symlink loop) it fails closed. The lexical resolved path is
 * returned, so an in-workspace symlink to an in-workspace target still works.
 *
 * Residual: an open-time TOCTOU race (the path is re-followed when FFmpeg opens
 * it) is not closed here — that needs `O_NOFOLLOW` at the open site.
 */
export function resolveInWorkspace(path: string): string {
  const workspace = getWorkspace();
  const resolved = isAbsolute(path) ? resolve(path) : resolve(workspace, path);
  let realWorkspace: string;
  let realResolved: string;
  try {
    realWorkspace = canonicalizeForCheck(workspace);
    realResolved = canonicalizeForCheck(resolved);
  } catch {
    // Couldn't canonicalize (EACCES / symlink loop / …) — don't decide on a
    // partially-resolved path; refuse.
    throw new WorkspaceBoundaryError(path, workspace);
  }
  const rel = relative(realWorkspace, realResolved);
  // Outside the tree if the relative path is empty (the workspace dir itself),
  // escapes via '..', or is absolute (e.g. a different Windows drive).
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new WorkspaceBoundaryError(path, workspace);
  }
  return resolved;
}

export function newOutputPath(prefix: string, ext: string): string {
  const id = randomBytes(4).toString('hex');
  return resolve(getWorkspace(), `${prefix}-${id}.${ext}`);
}
