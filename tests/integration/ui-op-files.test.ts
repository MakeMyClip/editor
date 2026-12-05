import { mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runFfmpeg } from '../../src/ffmpeg/run.js';
import { appendOp } from '../../src/session/store.js';
import { startUiServer, type UiServer } from '../../src/ui/server.js';

// The unit tests refuse before FFmpeg runs; this probes and previews a real
// output, then swaps it for a link out of the workspace.
const IS_CI = process.env.CI === 'true';

describe.skipIf(!IS_CI)('clip ui op files against real FFmpeg', () => {
  let server: UiServer;
  let workspace: string;
  let outside: string;
  let saved: string | undefined;

  beforeAll(async () => {
    saved = process.env.MAKEMYCLIP_WORKSPACE;
    workspace = await mkdtemp(join(tmpdir(), 'mmc-ui-op-files-'));
    outside = await mkdtemp(join(tmpdir(), 'mmc-ui-op-files-outside-'));
    process.env.MAKEMYCLIP_WORKSPACE = workspace;
    // Its own ports, so it can't race the other UI suites for 5573–5575.
    server = await startUiServer({ port: 5696, openBrowser: false });
  });

  afterAll(async () => {
    await server.stop();
    if (saved === undefined) delete process.env.MAKEMYCLIP_WORKSPACE;
    else process.env.MAKEMYCLIP_WORKSPACE = saved;
    await rm(workspace, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  it('serves an in-workspace output, then refuses it once swapped for a link out', async () => {
    const path = join(workspace, 'out.mp4');
    await runFfmpeg([
      ...['-hide_banner', '-loglevel', 'error'],
      ...['-f', 'lavfi', '-i', 'color=c=black:s=96x64:r=10:d=2'],
      ...['-c:v', 'libx264', '-pix_fmt', 'yuv420p', path],
    ]);
    const { id } = await appendOp({ tool: 'trim', args: {}, result: { path } });

    const duration = await fetch(`${server.url}/api/duration/${id}`);
    expect(duration.status).toBe(200);
    expect(((await duration.json()) as { durationSec: number }).durationSec).toBeCloseTo(2, 1);
    const preview = await fetch(`${server.url}/api/preview/${id}?atSec=1`);
    expect(preview.status).toBe(200);
    expect(preview.headers.get('content-type')).toBe('image/jpeg');
    await preview.arrayBuffer();

    await writeFile(join(outside, 'private.mp4'), 'not for clip ui');
    await unlink(path);
    await symlink(join(outside, 'private.mp4'), path);

    // The duration was cached on the first probe; the check still runs first.
    for (const route of ['/api/duration', '/api/output', '/api/preview']) {
      const res = await fetch(`${server.url}${route}/${id}`);
      expect(res.status, route).toBe(403);
      await res.arrayBuffer();
    }
  });
});
