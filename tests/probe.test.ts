import { execa } from 'execa';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { probe } from '../src/ffmpeg/probe.js';

vi.mock('execa', () => ({ execa: vi.fn() }));

const mockExeca = vi.mocked(execa);

function ffmpegReturns(stderr: string, exitCode: number): void {
  mockExeca.mockResolvedValueOnce({ stderr, exitCode } as never);
}

const HEADER = `Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'talk.mp4':
  Duration: 01:02:03.50, start: 0.000000, bitrate: 1234 kb/s
  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(progressive), 1920x1080 [SAR 1:1 DAR 16:9], 1200 kb/s, 30 fps, 30 tbr, 15360 tbn (default)
  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 48000 Hz, stereo, fltp, 192 kb/s (default)
`;

const QUICK = ['-hide_banner', '-i', 'talk.mp4', '-frames:v', '1', '-t', '0.5'];
const FULL = ['-hide_banner', '-i', 'talk.mp4', '-f', 'null', '-'];

beforeEach(() => {
  mockExeca.mockReset();
});

describe('probe', () => {
  it('decodes one frame and half a second of audio, however long the file is', async () => {
    ffmpegReturns(HEADER, 0);

    const probed = await probe('talk.mp4');

    expect(mockExeca).toHaveBeenCalledTimes(1);
    expect(mockExeca.mock.calls[0]?.[1]).toEqual([...QUICK, '-f', 'null', '-']);
    expect(probed.durationSec).toBe(3723.5);
    expect(probed.video).toEqual({ codec: 'h264', width: 1920, height: 1080, fps: 30 });
    expect(probed.audio).toEqual({ codec: 'aac', sampleRate: 48000, channels: 'stereo' });
  });

  it('decodes the whole file before rejecting one whose opening frames failed', async () => {
    ffmpegReturns(`${HEADER}Error while decoding stream #0:0: Invalid data found\n`, 1);
    ffmpegReturns(`${HEADER}Error while decoding stream #0:0: Invalid data found\n`, 0);

    const probed = await probe('talk.mp4');

    expect(mockExeca.mock.calls[1]?.[1]).toEqual(FULL);
    expect(probed.durationSec).toBe(3723.5);
  });

  it('throws with the ffmpeg diagnostic when the full decode fails too', async () => {
    ffmpegReturns(`${HEADER}Error while decoding stream #0:0\n`, 1);
    ffmpegReturns(`${HEADER}Error while decoding stream #0:0: Invalid data found\n`, 1);
    await expect(probe('talk.mp4')).rejects.toThrow(
      /ffmpeg probe failed for talk\.mp4 \(exit 1\):[\s\S]*Invalid data found/,
    );
  });

  it('throws at once when ffmpeg cannot open the input', async () => {
    ffmpegReturns('missing.mp4: No such file or directory\n', 1);
    await expect(probe('missing.mp4')).rejects.toThrow(/No such file or directory/);
    expect(mockExeca).toHaveBeenCalledTimes(1);
  });
});
