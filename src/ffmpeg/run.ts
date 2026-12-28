import { execa } from 'execa';
import ffmpegStatic from 'ffmpeg-static';
import { envSetting, findSystemBinary, isExecutable, type SystemLookup } from '../system-binary.js';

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

export async function runFfmpeg(args: string[]): Promise<FfmpegResult> {
  // Resolved per run, so an FFmpeg installed while `clip mcp` or `clip ui`
  // runs is picked up without a restart.
  return runFfmpegAt(resolveFfmpeg(), args);
}

async function runFfmpegAt(resolution: FfmpegResolution, args: string[]): Promise<FfmpegResult> {
  const start = Date.now();
  try {
    const { stdout, stderr } = await execa(resolution.path, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { stdout, stderr, durationMs: Date.now() - start };
  } catch (err) {
    if (isNotFound(err)) throw new MissingFfmpegError(resolution);
    throw err;
  }
}

function isNotFound(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'ENOENT';
}

/**
 * The recovery routes when no FFmpeg can be started. npm 12 blocks the
 * `ffmpeg-static` install script unless it is allowed, so the bundled binary
 * can be missing even though the package installed successfully.
 */
export function missingFfmpegMessage(resolution: FfmpegResolution): string {
  if (resolution.source === 'env') {
    return (
      `FFmpeg could not be started: ${FFMPEG_PATH_ENV} points at ${resolution.path}, ` +
      'which was not found. Point it at a working ffmpeg binary, or unset it to use ' +
      'the bundled or installed FFmpeg. Run `clip doctor` to check the setup.'
    );
  }
  return (
    'FFmpeg could not be found. The bundled ffmpeg-static binary is missing, which ' +
    'happens when its install script was blocked or skipped (for example by npm 12 ' +
    'or --ignore-scripts), and no installed ffmpeg was found. Rerun or reinstall ' +
    'with `--allow-scripts=ffmpeg-static` (for example ' +
    '`npx -y --allow-scripts=ffmpeg-static @makemyclip/editor doctor` or ' +
    '`npm install -g --allow-scripts=ffmpeg-static @makemyclip/editor`), install ' +
    `FFmpeg yourself, or set ${FFMPEG_PATH_ENV} to an FFmpeg binary. ` +
    'Run `clip doctor` to check the setup.'
  );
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
 * Memoize a per-binary answer, keyed by the FFmpeg it came from, so a newly
 * resolved FFmpeg is asked again. A failure is retried on the next call, not
 * cached for the life of a long-running `clip ui` or `clip mcp` process.
 */
function perBinary<T>(ask: (resolution: FfmpegResolution) => Promise<T>): () => Promise<T> {
  const answers = new Map<string, Promise<T>>();
  return () => {
    const resolution = resolveFfmpeg();
    const path = resolution.path;
    let answer = answers.get(path);
    if (!answer) {
      answer = ask(resolution).catch((err: unknown) => {
        answers.delete(path);
        if (isNotFound(err)) throw new MissingFfmpegError(resolution);
        throw err;
      });
      answers.set(path, answer);
    }
    return answer;
  };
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
export const listFilters: () => Promise<Set<string>> = perBinary(async (resolution) =>
  parseFilterList((await runFfmpegAt(resolution, ['-hide_banner', '-filters'])).stdout),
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
export const filterGraphFileOption: () => Promise<string> = perBinary(async (resolution) => {
  const major = parseFfmpegMajor(
    (await runFfmpegAt(resolution, ['-hide_banner', '-version'])).stdout,
  );
  if (major !== null) return major < 7 ? '-filter_complex_script' : '-/filter_complex';
  const help = (await runFfmpegAt(resolution, ['-hide_banner', '-h', 'full'])).stdout;
  return help.includes('-filter_complex_script') ? '-filter_complex_script' : '-/filter_complex';
});

/**
 * Fail before rendering text when FFmpeg can't draw it. Since FFmpeg 6.1
 * drawtext needs libharfbuzz as well as libfreetype; the Linux binary
 * `ffmpeg-static` installs has no harfbuzz, so it has no drawtext and FFmpeg
 * itself would only say "No such filter".
 */
export async function requireDrawtext(): Promise<void> {
  if ((await listFilters()).has('drawtext')) return;
  const ffmpegPath = resolveFfmpeg().path;
  throw new MissingFilterError(
    'drawtext',
    ffmpegPath,
    `The FFmpeg at ${ffmpegPath} has no drawtext filter (it needs libfreetype and libharfbuzz), ` +
      'so it cannot render text for add_text, add_captions, add_title_card or timeline text clips. ' +
      'Set MAKEMYCLIP_FFMPEG_PATH to an FFmpeg that lists drawtext in `ffmpeg -hide_banner -filters`. ' +
      'On Debian or Ubuntu: `sudo apt install ffmpeg`, then `export MAKEMYCLIP_FFMPEG_PATH=/usr/bin/ffmpeg` ' +
      '(for `clip mcp`, set it in the env of the MCP client config).',
  );
}
