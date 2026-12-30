import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { appendOp } from '../src/session/store.js';
import { startUiServer, type UiServer } from '../src/ui/server.js';

// Three `clip ui` routes read the file a session entry records for an op. A CLI
// run can record a path outside the workspace, and a recorded file can later be
// swapped for a link out of it, so each route re-checks the path. Every case is
// refused before FFmpeg runs, so the files hold plain text.

const SECRET = 'not for clip ui';

let server: UiServer;
let workspace: string;
let outside: string;
let savedWorkspace: string | undefined;

beforeAll(async () => {
  savedWorkspace = process.env.MAKEMYCLIP_WORKSPACE;
  // Its own ports, so it can't race the other UI suites for 5573–5575.
  server = await startUiServer({ port: 5693, openBrowser: false });
});

afterAll(async () => {
  await server.stop();
  await rm(workspace, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
  if (savedWorkspace === undefined) delete process.env.MAKEMYCLIP_WORKSPACE;
  else process.env.MAKEMYCLIP_WORKSPACE = savedWorkspace;
});

beforeEach(async () => {
  if (workspace) await rm(workspace, { recursive: true, force: true });
  if (outside) await rm(outside, { recursive: true, force: true });
  workspace = await mkdtemp(join(tmpdir(), 'mmc-ui-op-files-'));
  outside = await mkdtemp(join(tmpdir(), 'mmc-ui-op-files-outside-'));
  process.env.MAKEMYCLIP_WORKSPACE = workspace;
  await writeFile(join(outside, 'private.mp4'), SECRET);
});

/** An in-workspace file that is a link to the outside one. */
async function linkOut(name: string): Promise<string> {
  const linked = join(workspace, name);
  await symlink(join(outside, 'private.mp4'), linked);
  return linked;
}

async function errorText(res: Response): Promise<string> {
  const body = await res.text();
  return res.headers.get('content-type')?.includes('json')
    ? (JSON.parse(body) as { error: string }).error
    : body;
}

describe.each(['/api/output', '/api/duration', '/api/preview'])('GET %s/:opId', (route) => {
  it('refuses a recorded output swapped for a link out of the workspace', async () => {
    const path = await linkOut('out.mp4');
    const { id } = await appendOp({ tool: 'trim', args: {}, result: { path } });
    const res = await fetch(`${server.url}${route}/${id}`);
    expect(res.status).toBe(403);
    const error = await errorText(res);
    expect(error).toContain('outside the workspace');
    expect(error).not.toContain(SECRET);
  });

  it('refuses an ingest whose file links out of the workspace', async () => {
    const path = await linkOut('talk.mp4');
    const { id } = await appendOp({
      tool: 'ingest',
      args: { path },
      result: { mediaId: 'm_0123456789ab', ref: { path, audio: null, video: null } },
    });
    const res = await fetch(`${server.url}${route}/${id}`);
    expect(res.status).toBe(403);
    expect(await errorText(res)).toContain('outside the workspace');
  });

  it("refuses a split's second half outside the workspace", async () => {
    const before = join(workspace, 'before.mp4');
    await writeFile(before, 'in the workspace');
    const after = join(outside, 'private.mp4');
    const { id } = await appendOp({ tool: 'split', args: {}, result: { before, after } });
    const res = await fetch(`${server.url}${route}/${id}?part=after`);
    expect(res.status).toBe(403);
    expect(await errorText(res)).toContain('outside the workspace');
  });

  it('refuses an output the CLI wrote outside the workspace', async () => {
    const path = join(outside, 'private.mp4');
    const { id } = await appendOp({ tool: 'trim', args: {}, result: { path } });
    const res = await fetch(`${server.url}${route}/${id}`);
    expect(res.status).toBe(403);
    expect(await errorText(res)).toContain('outside the workspace');
  });

  it('refuses a recorded output whose link target climbs out through a linked folder', async () => {
    await mkdir(join(outside, 'nest'));
    await symlink(join(outside, 'nest'), join(workspace, 'sub'));
    // A raw target: the filesystem takes `..` after following `sub`, out to private.mp4.
    await symlink('sub/../private.mp4', join(workspace, 'out.mp4'));
    const path = join(workspace, 'out.mp4');
    const { id } = await appendOp({ tool: 'trim', args: {}, result: { path } });
    const res = await fetch(`${server.url}${route}/${id}`);
    expect(res.status).toBe(403);
    expect(await errorText(res)).not.toContain(SECRET);
  });

  it('refuses a missing outside file the same way, so it reveals nothing', async () => {
    const path = join(outside, 'gone.mp4');
    const { id } = await appendOp({ tool: 'trim', args: {}, result: { path } });
    const res = await fetch(`${server.url}${route}/${id}`);
    expect(res.status).toBe(403);
    expect(await errorText(res)).toContain('it is outside the workspace');
  });

  it("says a recorded output it couldn't check couldn't be checked, and why", async () => {
    // A link to itself: the check can't follow it to a file.
    const path = join(workspace, 'out.mp4');
    await symlink('out.mp4', path);
    const { id } = await appendOp({ tool: 'trim', args: {}, result: { path } });
    const res = await fetch(`${server.url}${route}/${id}`);
    expect(res.status).toBe(403);
    const error = await errorText(res);
    expect(error).toContain("couldn't be checked");
    expect(error).toContain('too many links');
    expect(error).not.toContain('outside the workspace');
  });
});

describe('GET /api/output/:opId refusals for the op player', () => {
  it('says which reason as data', async () => {
    const outsidePath = join(outside, 'private.mp4');
    const outsideOp = await appendOp({ tool: 'trim', args: {}, result: { path: outsidePath } });
    const outsideRes = await fetch(`${server.url}/api/output/${outsideOp.id}`);
    expect(outsideRes.status).toBe(403);
    expect(await outsideRes.json()).toMatchObject({ reason: 'outside' });

    const loopPath = join(workspace, 'loop.mp4');
    await symlink('loop.mp4', loopPath);
    const loopOp = await appendOp({ tool: 'trim', args: {}, result: { path: loopPath } });
    // The op player asks with a one-byte range.
    const loopRes = await fetch(`${server.url}/api/output/${loopOp.id}`, {
      headers: { Range: 'bytes=0-0' },
    });
    expect(loopRes.status).toBe(403);
    expect(await loopRes.json()).toMatchObject({
      reason: 'unchecked',
      detail: expect.stringContaining('too many links'),
    });
  });
});

describe('HEAD /api/output/:opId', () => {
  it('refuses a link out of the workspace before reporting its size', async () => {
    const path = await linkOut('out.mp4');
    const { id } = await appendOp({ tool: 'trim', args: {}, result: { path } });
    const res = await fetch(`${server.url}/api/output/${id}`, { method: 'HEAD' });
    expect(res.status).toBe(403);
    expect(res.headers.get('content-length')).not.toBe(String(SECRET.length));
  });
});
