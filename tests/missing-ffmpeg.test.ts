import { afterEach, describe, expect, it, vi } from 'vitest';
import { probe, probeTimecode } from '../src/ffmpeg/probe.js';
import {
  isFfmpegMissing,
  listFilters,
  MissingFfmpegError,
  missingFfmpegMessage,
  runFfmpeg,
} from '../src/ffmpeg/run.js';
import * as editor from '../src/index.js';

describe('missingFfmpegMessage', () => {
  it('names the npm 12 recovery routes when no FFmpeg is found', () => {
    const message = missingFfmpegMessage({ path: 'ffmpeg', source: 'system' });

    expect(message).toContain('FFmpeg could not be found');
    expect(message).toContain('npm 12');
    expect(message).toContain('npm install -g --allow-scripts=ffmpeg-static @makemyclip/editor');
    expect(message).toMatch(
      /npm install-scripts approve ffmpeg-static` \(npm 12\), then `npm rebuild ffmpeg-static/,
    );
    expect(message).not.toContain('npx');
    expect(message).toContain('install FFmpeg yourself');
    expect(message).toContain('MAKEMYCLIP_FFMPEG_PATH');
    expect(message).toContain('clip doctor');
  });

  // npx names an install by the package as it was typed: here without a tag, then `@latest`.
  it.each([
    ['', '/home/me/.npm/_npx/0fb7decc1b13ee81/node_modules/ffmpeg-static/ffmpeg'],
    ['@latest', '/home/me/.npm/_npx/6b48e67907496883/node_modules/ffmpeg-static/ffmpeg'],
    ['', 'C:\\npm-cache\\_npx\\0fb7decc1b13ee81\\node_modules\\ffmpeg-static\\ffmpeg.exe'],
  ])('removes only the install npx would reuse and repeats its "%s", in %s', (tag, bundled) => {
    const key = /_npx.([0-9a-f]+)/.exec(bundled)?.[1];
    const message = missingFfmpegMessage(
      { path: 'ffmpeg', source: 'system' },
      { env: {}, platform: 'linux', bundled },
    );

    expect(message).toContain(`\`npm cache npx rm ${key}\``);
    expect(message).toContain(
      `\`npx -y --allow-scripts=ffmpeg-static @makemyclip/editor${tag} doctor\``,
    );
    expect(message).not.toMatch(/--force|install -g|npm rebuild/);
  });

  it('leaves npm out of it where npm is not the cause', () => {
    const missing = { path: 'ffmpeg', source: 'system' } as const;
    const extension = missingFfmpegMessage(missing, {
      env: { MAKEMYCLIP_BUNDLE: 'mcpb' },
      platform: 'darwin',
      bundled: '/ext/ffmpeg',
    });
    const noBuild = missingFfmpegMessage(missing, { env: {}, platform: 'freebsd', bundled: null });

    expect(extension).toMatch(/extension doesn't include FFmpeg.*`brew install ffmpeg`/);
    expect(noBuild).toContain('no build for this platform');
    for (const message of [extension, noBuild]) expect(message).not.toMatch(/npm|npx/);
  });

  it('points a broken override at a working binary or unsetting it', () => {
    const message = missingFfmpegMessage({ path: '/nope/ffmpeg', source: 'env' });

    expect(message).toContain('MAKEMYCLIP_FFMPEG_PATH points at /nope/ffmpeg');
    expect(message).toContain('Point it at a working ffmpeg binary, or unset it');
    expect(message).not.toContain('--allow-scripts=ffmpeg-static');
  });

  it('carries the resolved path and source on the error', () => {
    const error = new MissingFfmpegError({ path: 'ffmpeg', source: 'system' });

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('MissingFfmpegError');
    expect(error.ffmpegPath).toBe('ffmpeg');
    expect(error.source).toBe('system');
    expect(error.message).toContain('--allow-scripts=ffmpeg-static');
  });
});

describe('a missing FFmpeg', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ['runFfmpeg', () => runFfmpeg(['-version'])],
    ['listFilters', () => listFilters()],
    ['probe', () => probe('talk.mp4')],
    ['probeTimecode', () => probeTimecode('talk.mp4')],
  ])('%s says how to recover instead of failing to spawn', async (_name, run) => {
    vi.stubEnv('MAKEMYCLIP_FFMPEG_PATH', '/nope/ffmpeg');

    await expect(run()).rejects.toMatchObject({
      name: 'MissingFfmpegError',
      ffmpegPath: '/nope/ffmpeg',
      source: 'env',
    });
  });

  it('keeps the spawn error for an FFmpeg other than the resolved one', async () => {
    vi.stubEnv('MAKEMYCLIP_FFMPEG_PATH', '/nope/ffmpeg');

    await expect(runFfmpeg(['-version'], '/nope/text-ffmpeg')).rejects.not.toBeInstanceOf(
      MissingFfmpegError,
    );
  });
});

describe('isFfmpegMissing', () => {
  // cmd.exe's answer on Windows, which is also how an ordinary FFmpeg error exits.
  const exit1 = { exitCode: 1 };
  const nothingThere = (): boolean => false;

  it.each([
    ['nothing installed', { path: 'ffmpeg', source: 'system' }, true],
    ['an override with no file', { path: 'C:\\nope\\ffmpeg.exe', source: 'env' }, true],
    ['an override looked up on PATH', { path: 'ffmpeg', source: 'env' }, false],
    ['an installed FFmpeg', { path: 'C:\\ffmpeg\\ffmpeg.exe', source: 'system' }, false],
  ] as const)('reads exit code 1 with %s', (_name, resolution, expected) => {
    expect(isFfmpegMissing(resolution, exit1, nothingThere)).toBe(expected);
  });

  it('leaves the error of an override that exists alone', () => {
    const resolution = { path: '/opt/ffmpeg', source: 'env' } as const;

    expect(isFfmpegMissing(resolution, exit1, () => true)).toBe(false);
  });

  it('finds an override written without its .exe, which Windows adds', () => {
    const resolution = { path: 'C:\\ffmpeg\\bin\\ffmpeg', source: 'env' } as const;
    const isThere = (path: string): boolean => path === 'C:\\ffmpeg\\bin\\ffmpeg.exe';

    expect(isFfmpegMissing(resolution, exit1, isThere)).toBe(false);
  });
});

it("passes only the arguments from the package's runFfmpeg, as in a map", async () => {
  vi.stubEnv('MAKEMYCLIP_FFMPEG_PATH', process.execPath);
  try {
    const [version] = await Promise.all([['--version']].map(editor.runFfmpeg));
    expect(version?.stdout).toBe(process.version);
  } finally {
    vi.unstubAllEnvs();
  }
});
