import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { execa } from 'execa';
import ffmpegStatic from 'ffmpeg-static';
import {
  envSetting,
  findSystemBinaries,
  findSystemBinary,
  isExecutable,
  isFile,
  type SystemLookup,
} from '../system-binary.js';

export const FFMPEG_PATH_ENV = 'MAKEMYCLIP_FFMPEG_PATH';

export interface FfmpegResolution {
  path: string;
  /** `env`: MAKEMYCLIP_FFMPEG_PATH; `bundled`: ffmpeg-static; `system`: an installed `ffmpeg`. */
  source: 'env' | 'bundled' | 'system';
}

export interface FfmpegLookup extends SystemLookup {
  /** ffmpeg-static's binary path; null on a platform it has no build for. */
  bundled?: string | null;
}

/**
 * Resolution order: explicit override → bundled binary → an installed FFmpeg.
 * The override exists so legally-cautious users can point at an LGPL-only or
 * system-managed FFmpeg; see the License section in the README. The bundled
 * binary is skipped when it isn't on disk: ffmpeg-static downloads it in an
 * install script, which `--ignore-scripts` skips and the Claude Desktop
 * extension leaves out on purpose.
 */
export function resolveFfmpeg(lookup: FfmpegLookup = {}): FfmpegResolution {
  const override = envSetting(FFMPEG_PATH_ENV, lookup.env);
  if (override !== undefined) return { path: override, source: 'env' };
  const bundled = lookup.bundled !== undefined ? lookup.bundled : ffmpegStatic;
  if (bundled !== null && (lookup.isExecutable ?? isExecutable)(bundled)) {
    return { path: bundled, source: 'bundled' };
  }
  return { path: findSystemBinary('ffmpeg', lookup), source: 'system' };
}

export interface FfmpegResult {
  stdout: string;
  stderr: string;
  durationMs: number;
}

export async function runFfmpeg(
  args: string[],
  // Resolved per run, so an FFmpeg installed while `clip mcp` or `clip ui`
  // runs is picked up without a restart.
  path: string = resolveFfmpeg().path,
): Promise<FfmpegResult> {
  const start = Date.now();
  try {
    const { stdout, stderr } = await execa(path, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    return { stdout, stderr, durationMs: Date.now() - start };
  } catch (err) {
    const resolution = resolveFfmpeg();
    if (path === resolution.path && isFfmpegMissing(resolution, err))
      throw new MissingFfmpegError(resolution);
    throw err;
  }
}

/** The package's `runFfmpeg`: only the arguments, so `commands.map(runFfmpeg)`
 *  doesn't pass the index as the binary. */
export const runResolvedFfmpeg = (args: string[]): Promise<FfmpegResult> => runFfmpeg(args);

/** What Windows adds to a program's name when the file itself isn't there. */
const PROGRAM_SUFFIXES = ['', '.exe', '.cmd', '.bat', '.com'];

/**
 * Whether a run failed because there is no FFmpeg at `resolution.path`. On
 * Windows a missing program is exit code 1 from cmd.exe, not ENOENT, so the
 * file is checked as well. A bare name in the override is left to the OS, which
 * looks it up on PATH.
 */
export function isFfmpegMissing(
  resolution: FfmpegResolution,
  failure: unknown,
  fileExists: (path: string) => boolean = isFile,
): boolean {
  if ((failure as { code?: unknown } | null)?.code === 'ENOENT') return true;
  const { path, source } = resolution;
  if (source === 'system') return path === 'ffmpeg';
  if (source !== 'env' || !/[\\/]/.test(path)) return false;
  return !PROGRAM_SUFFIXES.some((suffix) => fileExists(path + suffix));
}

/** Whether this runs as the Claude Desktop extension, whose manifest sets the variable. */
export function isExtension(env: Record<string, string | undefined> = process.env): boolean {
  return env.MAKEMYCLIP_BUNDLE === 'mcpb';
}

export function installFfmpegHint(platform: NodeJS.Platform): string {
  if (platform === 'darwin') return '`brew install ffmpeg`';
  if (platform === 'win32') return '`winget install Gyan.FFmpeg`';
  return 'on Debian or Ubuntu, `sudo apt install ffmpeg`';
}

export interface FfmpegSetup {
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  /** ffmpeg-static's binary path; null on a platform it has no build for. */
  bundled: string | null;
}

/** The folder npx names for `spec`: a hash of the package as it was typed. */
const npxInstallKey = (spec: string): string =>
  createHash('sha512').update(spec).digest('hex').slice(0, 16);

/**
 * How to get an FFmpeg when none was found. npm 12 blocks the `ffmpeg-static`
 * install script unless it is allowed, and `npx` reuses the install that lacks
 * the binary, so allowing the script does nothing until that install is gone.
 */
export function missingFfmpegFix(
  { env, platform, bundled }: FfmpegSetup = {
    env: process.env,
    platform: process.platform,
    bundled: ffmpegStatic,
  },
): string {
  const install = installFfmpegHint(platform);
  const found = `It is found on PATH and in Homebrew's, MacPorts' and winget's folders; or set ${FFMPEG_PATH_ENV} to its path.`;
  if (isExtension(env)) {
    return `The Claude Desktop extension doesn't include FFmpeg: install it (${install}). ${found}`;
  }
  if (bundled === null) {
    return `ffmpeg-static has no build for this platform. Install FFmpeg (${install}). ${found}`;
  }
  // npx installs each spelling of a package in a folder of its own, `_npx/<key>`,
  // so the reinstall has to spell it as the run that lacks FFmpeg did.
  const npxKey = /[\\/]_npx[\\/]([0-9a-f]+)[\\/]/.exec(bundled)?.[1];
  const spec = npxKey === npxInstallKey('@makemyclip/editor') ? '' : '@latest';
  const reinstall = npxKey
    ? `Run \`npm cache npx rm ${npxKey}\` to remove this install, which npx would reuse, then ` +
      `\`npx -y --allow-scripts=ffmpeg-static @makemyclip/editor${spec} doctor\`; if an MCP client starts ` +
      'the editor with npx, add that flag to its args too. '
    : 'For a global install, run `npm install -g --allow-scripts=ffmpeg-static @makemyclip/editor`. ' +
      'In a project, run `npm install-scripts approve ffmpeg-static` (npm 12), then `npm rebuild ffmpeg-static`. ';
  return (
    "ffmpeg-static's FFmpeg isn't installed: it downloads in an install script, which was skipped " +
    '(npm 12 blocks it unless allowed, as does --ignore-scripts). ' +
    `${reinstall}If npm is set to ignore scripts, also pass \`--ignore-scripts=false\`. ` +
    `Or install FFmpeg yourself (${install}). ${found}`
  );
}

/** What to tell a caller whose edit needs an FFmpeg that isn't there. */
export function missingFfmpegMessage(resolution: FfmpegResolution, setup?: FfmpegSetup): string {
  const check = 'Run `clip doctor` (or the `doctor` MCP tool) to check the setup.';
  if (resolution.source === 'env') {
    return (
      `FFmpeg could not be started: ${FFMPEG_PATH_ENV} points at ${resolution.path}, ` +
      'which was not found. Point it at a working ffmpeg binary, or unset it to use ' +
      `the bundled or installed FFmpeg. ${check}`
    );
  }
  return `FFmpeg could not be found. ${missingFfmpegFix(setup)} ${check}`;
}

/** Thrown when the resolved FFmpeg binary cannot be started because it is missing. */
export class MissingFfmpegError extends Error {
  readonly ffmpegPath: string;
  readonly source: FfmpegResolution['source'];

  constructor(resolution: FfmpegResolution) {
    super(missingFfmpegMessage(resolution));
    this.name = 'MissingFfmpegError';
    this.ffmpegPath = resolution.path;
    this.source = resolution.source;
  }
}

/**
 * Memoize a per-binary answer, keyed by the file it came from, so an FFmpeg
 * newly resolved, or upgraded in place, is asked again. A failure is retried on
 * the next call, not cached for the life of a long-running `clip ui` or
 * `clip mcp` process.
 */
function perBinary<T>(ask: (path: string) => Promise<T>): (path?: string) => Promise<T> {
  const answers = new Map<string, Promise<T>>();
  return (path = resolveFfmpeg().path) => {
    const key = binaryKey(path);
    let answer = answers.get(key);
    if (!answer) {
      answer = ask(path).catch((err: unknown) => {
        answers.delete(key);
        throw err;
      });
      answers.set(key, answer);
    }
    return answer;
  };
}

/** `path` and which file is there now. A bare name, which the OS looks up, stays as it is. */
function binaryKey(path: string): string {
  try {
    const { ino, size, mtimeMs } = statSync(path);
    return `${path}\n${ino}:${size}:${mtimeMs}`;
  } catch {
    return path;
  }
}

/** Thrown before a run when the resolved FFmpeg lacks a filter the edit needs. */
export class MissingFilterError extends Error {
  readonly filter: string;
  readonly ffmpegPath: string;

  constructor(filter: string, ffmpegPath: string, message: string) {
    super(message);
    this.name = 'MissingFilterError';
    this.filter = filter;
    this.ffmpegPath = ffmpegPath;
  }
}

/** Filter names from `ffmpeg -filters`; rows look like ` T.C drawtext  V->V  Draw text…`. */
export function parseFilterList(stdout: string): Set<string> {
  return new Set([...stdout.matchAll(/^ \S+ (\S+)\s+\S*->\S*\s/gm)].map((m) => m[1] as string));
}

/** The resolved FFmpeg's filters, listed once per binary. */
export const listFilters: () => Promise<Set<string>> = perBinary(async (path) =>
  parseFilterList((await runFfmpeg(['-hide_banner', '-filters'], path)).stdout),
);

/** The major version from `ffmpeg -version` ("ffmpeg version 6.0", "n7.0.2"),
 *  or null for a build that doesn't say (a git snapshot). */
export function parseFfmpegMajor(stdout: string): number | null {
  const match = /^ffmpeg version n?(\d+)\./m.exec(stdout);
  return match ? Number(match[1]) : null;
}

/**
 * The option that reads a filtergraph from a file: `-/filter_complex` since
 * FFmpeg 7 (which deprecates the old one), `-filter_complex_script` before. A
 * build that doesn't name its version (a git snapshot) gets the old option
 * while its help still lists it.
 */
export const filterGraphFileOption: (path?: string) => Promise<string> = perBinary(async (path) => {
  const major = parseFfmpegMajor((await runFfmpeg(['-hide_banner', '-version'], path)).stdout);
  if (major !== null) return major < 7 ? '-filter_complex_script' : '-/filter_complex';
  const help = (await runFfmpeg(['-hide_banner', '-h', 'full'], path)).stdout;
  return help.includes('-filter_complex_script') ? '-filter_complex_script' : '-/filter_complex';
});

/**
 * Whether the FFmpeg at `path` can render text: drawtext draws it and libx264
 * encodes the picture. Some distributions ship an FFmpeg without libx264.
 */
export async function canRenderText(
  path: string,
  run: (path: string, args: string[]) => Promise<{ stdout: string }>,
): Promise<boolean> {
  const filters = parseFilterList((await run(path, ['-hide_banner', '-filters'])).stdout);
  if (!filters.has('drawtext')) return false;
  return hasX264((await run(path, ['-hide_banner', '-encoders'])).stdout);
}

/** Whether `ffmpeg -encoders` lists libx264, which every rendered picture is encoded with. */
export function hasX264(stdout: string): boolean {
  return /^ V\S* libx264\s/m.test(stdout);
}

/** The first installed FFmpeg that can render text, or null. */
export async function findInstalledTextFfmpeg(
  canRender: (path: string) => Promise<boolean>,
  lookup: SystemLookup = {},
): Promise<string | null> {
  for (const path of findSystemBinaries('ffmpeg', lookup)) {
    // One that doesn't run is passed over: the next may.
    if (await canRender(path).catch(() => false)) return path;
  }
  return null;
}

const canRenderTextOnce = perBinary((path) =>
  canRenderText(path, (file, args) => runFfmpeg(args, file)),
);

/**
 * The FFmpeg that draws text: the resolved one, or an installed one when the
 * bundled build can't. Since FFmpeg 6.1 drawtext needs libharfbuzz as well as
 * libfreetype; the Linux binary `ffmpeg-static` installs has no harfbuzz, so it
 * has no drawtext. An FFmpeg the user chose is never swapped for another. Null
 * when none can draw text.
 */
export async function findTextFfmpeg(): Promise<string | null> {
  const { path, source } = resolveFfmpeg();
  if ((await listFilters()).has('drawtext')) return path;
  return source === 'bundled' ? findInstalledTextFfmpeg(canRenderTextOnce) : null;
}

/** What to do when the FFmpeg from `source` can't draw text. */
export function drawtextFix(source: FfmpegResolution['source']): string {
  return source === 'bundled'
    ? 'Install an FFmpeg that has drawtext and libx264 (on Debian or Ubuntu: `sudo apt install ffmpeg`) ' +
        `and the editor draws text with that one, or set ${FFMPEG_PATH_ENV} to its path.`
    : `Set ${FFMPEG_PATH_ENV} to an FFmpeg that lists drawtext in \`ffmpeg -hide_banner -filters\`. ` +
        `On Debian or Ubuntu: \`sudo apt install ffmpeg\`, then \`export ${FFMPEG_PATH_ENV}=/usr/bin/ffmpeg\`.`;
}

/**
 * The FFmpeg to render text with. Throws before anything renders when there is
 * none, since FFmpeg itself would only say "No such filter".
 */
export async function requireDrawtext(): Promise<string> {
  const textFfmpeg = await findTextFfmpeg();
  if (textFfmpeg !== null) return textFfmpeg;
  const { path, source } = resolveFfmpeg();
  throw new MissingFilterError(
    'drawtext',
    path,
    `The FFmpeg at ${path} has no drawtext filter (it needs libfreetype and libharfbuzz), ` +
      'so it cannot render text for add_text, add_captions, add_title_card or timeline text clips. ' +
      `${drawtextFix(source)} (For \`clip mcp\`, set it in the env of the MCP client config.)`,
  );
}
