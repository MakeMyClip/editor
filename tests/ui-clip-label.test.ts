import { describe, expect, it } from 'vitest';
import { bottomVideos, clipLabel, mediaNames } from '../src/ui/web/src/lib/composition.js';
import type { Clip, SessionEntry } from '../src/ui/web/src/types.js';

function ingest(mediaId: string, path: string): SessionEntry {
  return {
    id: `op_${mediaId}`,
    tool: 'ingest',
    args: { path },
    result: { mediaId, ref: { path, audio: null, video: null } },
    timestamp: '2026-05-28T16:30:00.000Z',
  };
}

function mediaClip(mediaId: string): Clip {
  return {
    kind: 'media',
    id: 'clip_1',
    mediaId,
    startSec: 0,
    sourceInSec: 0,
    sourceOutSec: 5,
  };
}

describe('mediaNames', () => {
  it("maps each ingested media id to its file's base name", () => {
    const names = mediaNames([
      ingest('m_aaa', '/work/media/talking.mp4'),
      ingest('m_bbb', '/work/imports/2e0d99ef-broll.mov'),
    ]);
    expect(names.get('m_aaa')).toBe('talking.mp4');
    expect(names.get('m_bbb')).toBe('broll.mov'); // strips the import prefix
  });

  it('skips non-ingest entries and ingest results without a media id or path', () => {
    const names = mediaNames([
      {
        id: 'op_trim',
        tool: 'trim',
        args: {},
        result: { mediaId: 'm_x', path: '/work/out.mp4' },
        timestamp: '2026-05-28T16:30:00.000Z',
      },
      {
        id: 'op_bad',
        tool: 'ingest',
        args: {},
        result: { ref: { path: '/work/no-id.mp4' } },
        timestamp: '2026-05-28T16:30:00.000Z',
      },
    ]);
    expect(names.size).toBe(0);
  });
});

describe('bottomVideos', () => {
  it('removes a camera when the same path is re-ingested as audio only', () => {
    const path = '/work/camera.mp4';
    const original = ingest('cam', path);
    original.result.ref = { path, video: { width: 640, height: 360 } };
    const replacement = ingest('cam', path);
    replacement.result.ref = { path, video: null, audio: { channels: 2 } };
    expect(bottomVideos([original, replacement], 'speaker')).toEqual([]);
  });

  it('offers each imported second camera once and keeps the original path', () => {
    function video(id: string, path: string, isImage = false): SessionEntry {
      const entry = ingest(id, path);
      entry.result.ref = { path, video: { width: 640, height: 360 }, isImage };
      return entry;
    }
    const camera = video('cam', '/work/imports/2e0d99ef-camera.mov');
    const entries = [
      video('speaker', '/work/main.mp4'),
      camera,
      ingest('music', '/work/music.mp3'),
      video('still', '/work/photo.jpg', true),
      { ...video('output', '/work/out.mp4'), tool: 'trim' },
      camera,
    ];
    expect(bottomVideos(entries, 'speaker')).toEqual([
      { path: '/work/imports/2e0d99ef-camera.mov', label: 'camera.mov' },
    ]);
    expect(bottomVideos([camera], 'cam')).toEqual([]);
  });
});

describe('clipLabel', () => {
  it('labels a media clip with its file name', () => {
    const names = mediaNames([ingest('m_aaa', '/work/media/talking.mp4')]);
    expect(clipLabel(mediaClip('m_aaa'), names)).toBe('talking.mp4');
  });

  it('falls back to the media id when the name is unknown', () => {
    expect(clipLabel(mediaClip('m_821d98105d7c'), new Map())).toBe('m_821d98105d7c');
  });

  it('labels text and color clips by their content', () => {
    const names = new Map<string, string>();
    expect(
      clipLabel({ kind: 'text', id: 'c_t', startSec: 0, text: 'Hello', durationSec: 2 }, names),
    ).toBe('“Hello”');
    expect(
      clipLabel({ kind: 'color', id: 'c_c', startSec: 0, color: 'black', durationSec: 2 }, names),
    ).toBe('color · black');
  });

  it('does not truncate long text clip labels', () => {
    const names = new Map<string, string>();
    const text = 'Working from home, week 3';
    expect(
      clipLabel({ kind: 'text', id: 'c_t', startSec: 0, text, durationSec: 2 }, names),
    ).toBe(`“${text}”`);
  });
});
