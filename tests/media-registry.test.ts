import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendOp } from '../src/session/store.js';
import { buildMediaMap } from '../src/timeline/media-registry.js';
import type { MediaId } from '../src/timeline/schema.js';

let workspace: string;
let savedWorkspace: string | undefined;

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'mmc-media-registry-test-'));
  savedWorkspace = process.env.MAKEMYCLIP_WORKSPACE;
  process.env.MAKEMYCLIP_WORKSPACE = workspace;
});

afterEach(async () => {
  if (savedWorkspace === undefined) delete process.env.MAKEMYCLIP_WORKSPACE;
  else process.env.MAKEMYCLIP_WORKSPACE = savedWorkspace;
  await rm(workspace, { recursive: true, force: true });
});

const video = (codec: string) => ({ codec, width: 320, height: 240, fps: 25 });
const audio = { codec: 'aac', sampleRate: 48000, channels: 'stereo' };

async function ingested(id: string, path: string, ref: object): Promise<void> {
  await appendOp({
    tool: 'ingest',
    args: { path },
    result: { mediaId: id, ref: { path, ...ref } },
  });
}

describe('buildMediaMap — still images', () => {
  it('marks a source an image demuxer read as a still, whatever its length', async () => {
    await ingested('m_aaaaaaaaaaaa', '/ws/photo.png', {
      durationSec: 0,
      video: video('png'),
      audio: null,
      isImage: true,
    });
    await ingested('m_bbbbbbbbbbbb', '/ws/photo.jpg', {
      durationSec: 0.04,
      video: video('mjpeg'),
      audio: null,
      isImage: true,
    });
    const map = await buildMediaMap();
    expect(map.get('m_aaaaaaaaaaaa' as MediaId)?.isStill).toBe(true);
    expect(map.get('m_bbbbbbbbbbbb' as MediaId)?.isStill).toBe(true);
  });

  it('does not mark a video, even a one-frame or unmeasured one', async () => {
    await ingested('m_cccccccccccc', '/ws/a.mp4', { durationSec: 3, video: video('h264'), audio });
    await ingested('m_dddddddddddd', '/ws/one-frame.mp4', {
      durationSec: 0.04,
      video: video('h264'),
      audio: null,
    });
    await ingested('m_eeeeeeeeeeee', '/ws/raw.h264', {
      durationSec: 0,
      video: video('h264'),
      audio: null,
    });
    const map = await buildMediaMap();
    for (const id of ['m_cccccccccccc', 'm_dddddddddddd', 'm_eeeeeeeeeeee']) {
      expect(map.get(id as MediaId)?.isStill).toBeUndefined();
    }
  });
});
