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
