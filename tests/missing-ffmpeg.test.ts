import { afterEach, describe, expect, it, vi } from 'vitest';
import { probe, probeTimecode } from '../src/ffmpeg/probe.js';
import {
  listFilters,
  MissingFfmpegError,
  missingFfmpegMessage,
  runFfmpeg,
} from '../src/ffmpeg/run.js';

describe('missingFfmpegMessage', () => {
  it('names the npm 12 recovery routes when no FFmpeg is found', () => {
    const message = missingFfmpegMessage({ path: 'ffmpeg', source: 'system' });

    expect(message).toContain('FFmpeg could not be found');
    expect(message).toContain('npm 12');
    // npx reuses the install that has no FFmpeg, so the cache goes first.
    expect(message).toMatch(
      /npm cache npx rm --force.*npx -y --allow-scripts=ffmpeg-static @makemyclip\/editor doctor/,
    );
    expect(message).toContain('npm install -g --allow-scripts=ffmpeg-static @makemyclip/editor');
    expect(message).toContain('install FFmpeg yourself');
    expect(message).toContain('MAKEMYCLIP_FFMPEG_PATH');
    expect(message).toContain('clip doctor');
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

    await expect(runFfmpeg(['-version'], '/nope/text-ffmpeg')).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});
