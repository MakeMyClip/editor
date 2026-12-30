import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { addTitleCard } from '../src/tools/add-title-card.js';

const runFfmpeg = vi.hoisted(() =>
  vi.fn(async (_args: string[], _path?: string) => ({ stdout: '', stderr: '', durationMs: 1 })),
);

vi.mock('../src/ffmpeg/run.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/ffmpeg/run.js')>()),
  requireDrawtext: async () => 'ffmpeg',
  runFfmpeg,
}));
vi.mock('../src/ffmpeg/probe.js', () => ({
  probe: async () => ({ video: { width: 96, height: 64, fps: 10 }, audio: null }),
}));

it('draws percent signs on a title card as typed', async () => {
  await addTitleCard({ input: 'in.mp4', text: '50% off' });

  const cardArgs = runFfmpeg.mock.calls[0]?.[0] ?? [];
  expect(cardArgs[cardArgs.indexOf('-vf') + 1]).toContain(':expansion=none:');
});

it('leaves only the finished video in the workspace', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'mmc-title-card-'));
  vi.stubEnv('MAKEMYCLIP_WORKSPACE', workspace);
  runFfmpeg.mockImplementation(async (args) => {
    await writeFile(args.at(-1) ?? '', 'video');
    return { stdout: '', stderr: '', durationMs: 1 };
  });
  try {
    const { path } = await addTitleCard({ input: 'in.mp4', text: 'Hi' });
    expect(await readdir(workspace)).toEqual([basename(path)]);

    await rm(path);
    runFfmpeg.mockImplementation(async (args) => {
      await writeFile(args.at(-1) ?? '', 'half a video');
      throw new Error('FFmpeg failed');
    });
    await expect(addTitleCard({ input: 'in.mp4', text: 'Hi' })).rejects.toThrow('FFmpeg failed');
    expect(await readdir(workspace)).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
    await rm(workspace, { recursive: true, force: true });
  }
});
