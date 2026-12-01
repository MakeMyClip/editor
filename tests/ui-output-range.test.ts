import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { appendOp } from '../src/session/store.js';
import { parseRange, startUiServer, type UiServer } from '../src/ui/server.js';

describe('parseRange', () => {
  it('returns null without a header, so the whole file is sent', () => {
    expect(parseRange(undefined, 100)).toBeNull();
  });
  it('reads a closed range', () => {
    expect(parseRange('bytes=0-9', 100)).toEqual([0, 9]);
  });
  it('reads an open-ended range to the end of the file', () => {
    expect(parseRange('bytes=90-', 100)).toEqual([90, 99]);
  });
  it('reads a suffix range', () => {
    expect(parseRange('bytes=-10', 100)).toEqual([90, 99]);
  });
  it('clamps an end past the file', () => {
    expect(parseRange('bytes=50-500', 100)).toEqual([50, 99]);
  });
  it('rejects a start past the file', () => {
    expect(parseRange('bytes=200-300', 100)).toBe('invalid');
  });
  it('sends an empty file whole, even for a suffix range', () => {
    expect(parseRange('bytes=-10', 0)).toBeNull();
  });
  it('reads the unit case-insensitively', () => {
    expect(parseRange('Bytes=0-1', 100)).toEqual([0, 1]);
  });
  it('answers a multi-range request with the whole file', () => {
    expect(parseRange('bytes=0-1,5-6', 100)).toBeNull();
  });
});

// The op player is a <video> on /api/output/:opId; Safari plays it only when
// the server answers byte ranges with 206.
describe('GET /api/output/:opId', () => {
  let server: UiServer;
  let workspace: string;
  let savedWorkspace: string | undefined;

  beforeAll(async () => {
    savedWorkspace = process.env.MAKEMYCLIP_WORKSPACE;
    // Its own ports, so it can't race the other UI suites for 5573–5575.
    server = await startUiServer({ port: 5690, openBrowser: false });
  });

  afterAll(async () => {
    await server.stop();
    await rm(workspace, { recursive: true, force: true });
    if (savedWorkspace === undefined) delete process.env.MAKEMYCLIP_WORKSPACE;
    else process.env.MAKEMYCLIP_WORKSPACE = savedWorkspace;
  });

  beforeEach(async () => {
    if (workspace) await rm(workspace, { recursive: true, force: true });
    workspace = await mkdtemp(join(tmpdir(), 'mmc-ui-output-range-'));
    process.env.MAKEMYCLIP_WORKSPACE = workspace;
  });

  async function opWithOutput(content: string): Promise<string> {
    const path = join(workspace, 'out.mp4');
    await writeFile(path, content);
    const entry = await appendOp({ tool: 'trim', args: {}, result: { path } });
    return entry.id;
  }

  it('sends the whole file and advertises ranges when none is asked', async () => {
    const opId = await opWithOutput('0123456789');
    const res = await fetch(`${server.url}/api/output/${opId}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('accept-ranges')).toBe('bytes');
    expect(res.headers.get('content-length')).toBe('10');
    expect(res.headers.get('content-type')).toBe('video/mp4');
    expect(await res.text()).toBe('0123456789');
  });

  it('answers a byte range with 206 and just those bytes', async () => {
    const opId = await opWithOutput('0123456789');
    const res = await fetch(`${server.url}/api/output/${opId}`, {
      headers: { Range: 'bytes=2-5' },
    });
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe('bytes 2-5/10');
    expect(res.headers.get('content-length')).toBe('4');
    expect(await res.text()).toBe('2345');
  });

  it('answers a range past the end with 416', async () => {
    const opId = await opWithOutput('0123456789');
    const res = await fetch(`${server.url}/api/output/${opId}`, {
      headers: { Range: 'bytes=20-30' },
    });
    expect(res.status).toBe(416);
    expect(res.headers.get('content-range')).toBe('bytes */10');
  });

  it('sends the whole file when If-Range asks for a check it cannot make', async () => {
    const opId = await opWithOutput('0123456789');
    const res = await fetch(`${server.url}/api/output/${opId}`, {
      headers: { Range: 'bytes=2-5', 'If-Range': '"some-etag"' },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('0123456789');
  });

  it('answers HEAD with the headers and no body', async () => {
    const opId = await opWithOutput('0123456789');
    const res = await fetch(`${server.url}/api/output/${opId}`, {
      method: 'HEAD',
      headers: { Range: 'bytes=2-5' },
    });
    // Ranges apply to GET only, so HEAD reports the whole file.
    expect(res.status).toBe(200);
    expect(res.headers.get('accept-ranges')).toBe('bytes');
    expect(res.headers.get('content-length')).toBe('10');
    expect(await res.text()).toBe('');
  });

  it('still sends an empty output whole', async () => {
    const opId = await opWithOutput('');
    const res = await fetch(`${server.url}/api/output/${opId}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('');
  });
});
