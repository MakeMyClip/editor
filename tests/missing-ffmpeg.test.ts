import { describe, expect, it } from 'vitest';
import { MissingFfmpegError, missingFfmpegMessage } from '../src/ffmpeg/run.js';

describe('missingFfmpegMessage', () => {
  it('names the npm 12 recovery routes when no FFmpeg is found', () => {
    const message = missingFfmpegMessage({ path: 'ffmpeg', source: 'system' });

    expect(message).toContain('FFmpeg could not be found');
    expect(message).toContain('npm 12');
    expect(message).toContain('--allow-scripts=ffmpeg-static');
    expect(message).toContain('npx -y --allow-scripts=ffmpeg-static @makemyclip/editor doctor');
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
