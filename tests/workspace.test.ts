import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendOp } from '../src/session/store.js';
import { emptyComposition } from '../src/timeline/composition.js';
import { applyOps, mediaClip, videoTrack } from '../src/timeline/ops.js';
import type { MediaId } from '../src/timeline/schema.js';
import { confinedMediaMap, makeVerbContext } from '../src/ui/timeline-tools.js';
import { TOOL_REGISTRY } from '../src/ui/tool-registry.js';
import {
  getWorkspace,
  resolveInput,
  resolveInWorkspace,
  WorkspaceBoundaryError,
} from '../src/workspace.js';

const M = 'm_aaaaaaaaaaaa' as MediaId;
let workspace: string;
let saved: string | undefined;

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'mmc-ws-test-'));
  saved = process.env.MAKEMYCLIP_WORKSPACE;
  process.env.MAKEMYCLIP_WORKSPACE = workspace;
});

afterEach(async () => {
  if (saved === undefined) delete process.env.MAKEMYCLIP_WORKSPACE;
  else process.env.MAKEMYCLIP_WORKSPACE = saved;
  await rm(workspace, { recursive: true, force: true });
});

describe('getWorkspace', () => {
  it('falls back to the default for an empty MAKEMYCLIP_WORKSPACE', () => {
    process.env.MAKEMYCLIP_WORKSPACE = '';
    expect(getWorkspace()).toBe(resolve(tmpdir(), 'makemyclip-editor'));
  });

  it('defaults to Documents/MakeMyClip in the Claude Desktop extension', () => {
    process.env.MAKEMYCLIP_WORKSPACE = '';
    process.env.MAKEMYCLIP_BUNDLE = 'mcpb';
    try {
      expect(getWorkspace()).toBe(resolve(homedir(), 'Documents', 'MakeMyClip'));
    } finally {
      delete process.env.MAKEMYCLIP_BUNDLE;
    }
  });
});

describe('resolveInWorkspace (untrusted-input confinement)', () => {
  it('accepts an absolute path inside the workspace', () => {
    const p = resolve(workspace, 'imports/clip.mp4');
    expect(resolveInWorkspace(p)).toBe(p);
  });

  it('resolves a relative path against the workspace', () => {
    expect(resolveInWorkspace('imports/clip.mp4')).toBe(resolve(workspace, 'imports/clip.mp4'));
  });

  it('rejects parent-traversal paths', () => {
    expect(() => resolveInWorkspace('../escape.mp4')).toThrow(WorkspaceBoundaryError);
    expect(() => resolveInWorkspace(resolve(workspace, '../sibling/secret.mov'))).toThrow(
      WorkspaceBoundaryError,
    );
  });

  it('rejects an absolute path outside the workspace', () => {
    expect(() => resolveInWorkspace('/etc/passwd')).toThrow(WorkspaceBoundaryError);
  });

  it('rejects the workspace directory itself (not a file)', () => {
    expect(() => resolveInWorkspace(workspace)).toThrow(WorkspaceBoundaryError);
  });

  it('does not confuse a file named "..foo" with traversal', () => {
    const p = resolve(workspace, '..foo.mp4');
    expect(resolveInWorkspace(p)).toBe(p);
  });

  it('the CLI resolver stays UNCONFINED (a user-typed path is consent)', () => {
    expect(resolveInput('/etc/passwd')).toBe('/etc/passwd');
  });
});

describe('the agent/UI ingest surfaces are gated', () => {
  it('the registry-dispatched ingest tool rejects out-of-workspace paths before probing', async () => {
    await expect(TOOL_REGISTRY.ingest.fn({ path: '/etc/passwd' })).rejects.toBeInstanceOf(
      WorkspaceBoundaryError,
    );
  });

  it("makeVerbContext().ingest (the add_media verb's path) rejects out-of-workspace paths", async () => {
    await expect(makeVerbContext().ingest('/etc/passwd')).rejects.toBeInstanceOf(
      WorkspaceBoundaryError,
    );
  });

  it('makeVerbContext().analyzeSilence (remove_silence) refuses a registered file since swapped for an outward symlink', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'mmc-outside-'));
    try {
      const clipPath = join(workspace, 'clip.mp4');
      await writeFile(join(outside, 'secret.mp4'), 'x');
      await symlink(join(outside, 'secret.mp4'), clipPath);
      await appendOp({
        tool: 'ingest',
        args: { path: clipPath },
        result: { mediaId: M, ref: { path: clipPath, audio: {} } },
      });
      const comp = applyOps(emptyComposition(), [
        { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
        {
          op: 'addClip',
          trackId: 'v0',
          clip: mediaClip({ id: 'c1', mediaId: M, sourceOutSec: 4, startSec: 0 }),
        },
      ]);
      await expect(makeVerbContext().analyzeSilence(comp, 'c1')).rejects.toBeInstanceOf(
        WorkspaceBoundaryError,
      );
      const stacked = applyOps(emptyComposition(), [
        { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
        {
          op: 'addClip',
          trackId: 'v0',
          clip: mediaClip({
            mediaId: 'm_bbbbbbbbbbbb' as MediaId,
            startSec: 0,
            sourceOutSec: 2,
            bottom: { mediaId: M, offsetSec: 0 },
          }),
        },
      ]);
      await expect(confinedMediaMap(stacked)).rejects.toBeInstanceOf(WorkspaceBoundaryError);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});

describe('every path-bearing registry tool is confined, not just ingest', () => {
  // The other registry tools (render/trim/overlay/…) are reachable from the same
  // untrusted surfaces (POST /api/tools/:name, the agent's tool calls). Each reads
  // its source path(s) with FFmpeg, so each must reject out-of-workspace input —
  // otherwise it's an arbitrary-file read (the rendered output is served back).

  it('a single-input tool (render) rejects an out-of-workspace input before probing', async () => {
    await expect(TOOL_REGISTRY.render.fn({ input: '/etc/passwd' })).rejects.toBeInstanceOf(
      WorkspaceBoundaryError,
    );
  });

  it('trim rejects an out-of-workspace input', async () => {
    await expect(
      TOOL_REGISTRY.trim.fn({ input: '/etc/passwd', startSec: 0, endSec: 1 }),
    ).rejects.toBeInstanceOf(WorkspaceBoundaryError);
  });

  it('confines EVERY path field — a valid input with an escaping second path is rejected', async () => {
    const inside = resolve(workspace, 'imports/clip.mp4');
    // add_audio confines both `input` and `audio`; the escape is in the 2nd field.
    await expect(
      TOOL_REGISTRY.add_audio.fn({ input: inside, audio: '/etc/passwd' }),
    ).rejects.toBeInstanceOf(WorkspaceBoundaryError);
  });

  it('confines array-of-path inputs (concat) element-wise', async () => {
    const inside = resolve(workspace, 'imports/a.mp4');
    await expect(
      TOOL_REGISTRY.concat.fn({ inputs: [inside, '/etc/passwd'] }),
    ).rejects.toBeInstanceOf(WorkspaceBoundaryError);
  });
});

describe('resolveInWorkspace follows symlinks (no in-workspace symlink escape)', () => {
  it('rejects a path through an in-workspace symlink that points OUT of the tree', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'mmc-outside-'));
    try {
      await writeFile(join(outside, 'secret.txt'), 'secret');
      await mkdir(join(workspace, 'imports'));
      // imports/escape -> <outside>, so imports/escape/secret.txt is really outside.
      await symlink(outside, join(workspace, 'imports', 'escape'));
      expect(() => resolveInWorkspace('imports/escape/secret.txt')).toThrow(WorkspaceBoundaryError);
      // the symlinked directory itself resolves outside too
      expect(() => resolveInWorkspace('imports/escape')).toThrow(WorkspaceBoundaryError);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('allows a path through an in-workspace symlink that stays inside the tree', async () => {
    await mkdir(join(workspace, 'real'));
    await symlink(join(workspace, 'real'), join(workspace, 'inside-link'));
    // inside-link -> real (both in-workspace), so the read stays contained.
    expect(resolveInWorkspace('inside-link/clip.mp4')).toBe(
      resolve(workspace, 'inside-link/clip.mp4'),
    );
  });

  it('rejects a DANGLING in-workspace symlink whose target is outside (created later)', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'mmc-outside-'));
    try {
      await mkdir(join(workspace, 'imports'));
      // The symlink exists but its target does not yet — the link must still be
      // followed to its out-of-tree destination, not treated as an in-ws leaf.
      await symlink(join(outside, 'not-there-yet.txt'), join(workspace, 'imports', 'dangling'));
      expect(() => resolveInWorkspace('imports/dangling')).toThrow(WorkspaceBoundaryError);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});

describe('resolveInWorkspace resolves `..` in a link target the way the filesystem does', () => {
  let outside: string;

  beforeEach(async () => {
    outside = await mkdtemp(join(tmpdir(), 'mmc-outside-'));
  });

  afterEach(async () => {
    await rm(outside, { recursive: true, force: true });
  });

  // Targets are raw strings: `join` would collapse the `..` these tests are about.
  // What the filesystem opens is checked on POSIX only: Windows may collapse an
  // inner `..` first, and the check refuses those targets there.
  const IS_POSIX = process.platform !== 'win32';

  it('rejects a link whose target climbs out through a linked folder', async () => {
    await mkdir(join(outside, 'a', 'b'), { recursive: true });
    await writeFile(join(outside, 'a', 'x'), 'secret');
    await symlink(join(outside, 'a', 'b'), join(workspace, 'sub'));
    await symlink('sub/../x', join(workspace, 'out.mp4'));
    if (IS_POSIX) expect(await readFile(join(workspace, 'out.mp4'), 'utf8')).toBe('secret');
    expect(() => resolveInWorkspace('out.mp4')).toThrow(WorkspaceBoundaryError);
  });

  it('rejects a link in a linked-out folder whose `..` target looks in-workspace', async () => {
    await mkdir(join(outside, 'd'));
    await writeFile(join(outside, 'x'), 'secret');
    await symlink(join(outside, 'd'), join(workspace, 'd'));
    await symlink('../x', join(outside, 'd', 'l'));
    expect(await readFile(join(workspace, 'd', 'l'), 'utf8')).toBe('secret');
    expect(() => resolveInWorkspace('d/l')).toThrow(WorkspaceBoundaryError);
  });

  it('rejects a write target that would be created outside through a linked folder', async () => {
    await mkdir(join(outside, 'a', 'b'), { recursive: true });
    await symlink(join(outside, 'a', 'b'), join(workspace, 'sub'));
    await symlink('sub/../new.mp4', join(workspace, 'out.mp4'));
    expect(() => resolveInWorkspace('out.mp4')).toThrow(WorkspaceBoundaryError);
    if (IS_POSIX) {
      await writeFile(join(workspace, 'out.mp4'), 'written');
      expect(await readFile(join(outside, 'a', 'new.mp4'), 'utf8')).toBe('written');
    }
  });

  it('rejects a write target in a linked-out folder whose `..` target looks in-workspace', async () => {
    await mkdir(join(outside, 'd'));
    await symlink(join(outside, 'd'), join(workspace, 'd'));
    await symlink('../new.mp4', join(outside, 'd', 'l'));
    expect(() => resolveInWorkspace('d/l')).toThrow(WorkspaceBoundaryError);
    await writeFile(join(workspace, 'd', 'l'), 'written');
    expect(await readFile(join(outside, 'new.mp4'), 'utf8')).toBe('written');
  });

  it('rejects a link target that steps back out of a folder that does not exist', async () => {
    // The filesystem can't open it (the folder is missing), so it is refused.
    await symlink('missing/../clip.mp4', join(workspace, 'l'));
    expect(() => resolveInWorkspace('l')).toThrow(WorkspaceBoundaryError);
  });

  it('rejects a link target that goes on past a file, as the filesystem does', async () => {
    await writeFile(join(workspace, 'f'), 'a file');
    await mkdir(join(workspace, 'dir'));
    await writeFile(join(workspace, 'dir', 'clip.mp4'), 'inside');
    await symlink('f/../dir', join(workspace, 'l'));
    if (IS_POSIX) {
      await expect(readFile(join(workspace, 'l', 'clip.mp4'))).rejects.toMatchObject({
        code: 'ENOTDIR',
      });
    }
    expect(() => resolveInWorkspace('l/clip.mp4')).toThrow(WorkspaceBoundaryError);
  });

  // Windows' symlink() turns the bytes into a string before it makes the link.
  it.skipIf(process.platform === 'win32')(
    'rejects a link target that is not valid UTF-8, which would be checked under another name',
    async () => {
      await symlink(Buffer.from([0x61, 0xff]), join(workspace, 'l'));
      expect(() => resolveInWorkspace('l')).toThrow(WorkspaceBoundaryError);
    },
  );

  // Root can search any folder, and Windows has no search bit.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'rejects a `..` out of a folder it may not search, as the filesystem does',
    async () => {
      await mkdir(join(workspace, 'locked'));
      await writeFile(join(workspace, 'clip.mp4'), 'inside');
      await symlink('locked/../clip.mp4', join(workspace, 'l'));
      await chmod(join(workspace, 'locked'), 0o600);
      try {
        await expect(readFile(join(workspace, 'l'))).rejects.toMatchObject({ code: 'EACCES' });
        expect(() => resolveInWorkspace('l')).toThrow(WorkspaceBoundaryError);
      } finally {
        await chmod(join(workspace, 'locked'), 0o700);
      }
    },
  );

  // Windows refuses a `..` after a name in a link target (see the next test).
  it.skipIf(process.platform === 'win32')(
    'allows a link whose `..` target stays inside the workspace',
    async () => {
      await mkdir(join(workspace, 'a', 'b'), { recursive: true });
      await symlink('a/b/../clip.mp4', join(workspace, 'l'));
      expect(resolveInWorkspace('l')).toBe(resolve(workspace, 'l'));
    },
  );

  it.skipIf(process.platform === 'win32')(
    'allows a `..` target that climbs out of an in-workspace linked folder into the workspace',
    async () => {
      await mkdir(join(workspace, 'real', 'sub'), { recursive: true });
      await symlink(join(workspace, 'real', 'sub'), join(workspace, 'rl'));
      await writeFile(join(workspace, 'real', 'clip.mp4'), 'inside');
      await symlink('rl/../clip.mp4', join(workspace, 'l'));
      expect(await readFile(join(workspace, 'l'), 'utf8')).toBe('inside');
      expect(resolveInWorkspace('l')).toBe(resolve(workspace, 'l'));
    },
  );

  // Windows may collapse `sub\..` before following `sub`, so the check can't
  // know which file opens; a leading `..` means the same on every platform.
  it.runIf(process.platform === 'win32')(
    'refuses a `..` after a name in a link target on Windows',
    async () => {
      await mkdir(join(workspace, 'a'));
      await symlink('a\\..\\clip.mp4', join(workspace, 'l'));
      expect(() => resolveInWorkspace('l')).toThrow(WorkspaceBoundaryError);
      await mkdir(join(workspace, 'd'));
      await symlink('..\\clip.mp4', join(workspace, 'd', 'up'));
      expect(resolveInWorkspace('d/up')).toBe(resolve(workspace, 'd/up'));
    },
  );

  it('rejects a link loop', async () => {
    await symlink('b', join(workspace, 'a'));
    await symlink('a', join(workspace, 'b'));
    expect(() => resolveInWorkspace('a')).toThrow(WorkspaceBoundaryError);
  });

  it('accepts a path when the workspace root itself is a link', async () => {
    const linkedRoot = `${workspace}-link`;
    await symlink(workspace, linkedRoot);
    try {
      process.env.MAKEMYCLIP_WORKSPACE = linkedRoot;
      expect(resolveInWorkspace('clip.mp4')).toBe(resolve(linkedRoot, 'clip.mp4'));
    } finally {
      await rm(linkedRoot, { force: true });
    }
  });
});

describe('resolveInWorkspace says why a path inside it could not be checked', () => {
  // Root can search any folder, and Windows has no search bit.
  const canLock = process.platform !== 'win32' && process.getuid?.() !== 0;
  let outside: string;

  beforeEach(async () => {
    outside = await mkdtemp(join(tmpdir(), 'mmc-outside-'));
  });

  afterEach(async () => {
    await chmod(join(workspace, 'locked'), 0o700).catch(() => {});
    await chmod(join(outside, 'locked'), 0o700).catch(() => {});
    await rm(outside, { recursive: true, force: true });
  });

  function refusalOf(path: string): WorkspaceBoundaryError {
    try {
      resolveInWorkspace(path);
    } catch (err) {
      if (err instanceof WorkspaceBoundaryError) return err;
      throw err;
    }
    throw new Error(`"${path}" was not refused.`);
  }

  function expectUnchecked(path: string, cause: string): void {
    const err = refusalOf(path);
    expect(err.reason).toBe('unchecked');
    expect(err.detail).toContain(cause);
    expect(err.message).toContain("couldn't be checked");
    expect(err.message).toContain(cause);
    expect(err.message).not.toContain('outside the workspace');
  }

  function expectOutside(path: string): void {
    const err = refusalOf(path);
    expect(err.reason).toBe('outside');
    expect(err.detail).toBeUndefined();
    expect(err.message).toContain('it is outside the workspace');
  }

  it.runIf(canLock)('a file under a folder it may not search', async () => {
    await mkdir(join(workspace, 'locked'));
    await writeFile(join(workspace, 'locked', 'clip.mp4'), 'inside');
    await chmod(join(workspace, 'locked'), 0o600);
    expectUnchecked('locked/clip.mp4', 'permission denied');
  });

  it.runIf(canLock)('a link whose `..` steps out of a folder it may not search', async () => {
    await mkdir(join(workspace, 'locked'));
    await symlink('locked/../clip.mp4', join(workspace, 'l'));
    await chmod(join(workspace, 'locked'), 0o600);
    expectUnchecked('l', 'permission denied');
  });

  it.runIf(canLock)(
    'a link to a folder it may not search, through the workspace as configured',
    async () => {
      // On macOS the workspace is under `/var`, a link the target goes through again.
      await mkdir(join(workspace, 'locked'));
      await symlink(join(workspace, 'locked', 'clip.mp4'), join(workspace, 'l'));
      await chmod(join(workspace, 'locked'), 0o600);
      expectUnchecked('l', 'permission denied');
    },
  );

  it('a link loop', async () => {
    await symlink('b', join(workspace, 'a'));
    await symlink('a', join(workspace, 'b'));
    expectUnchecked('a', 'too many links');
  });

  it('a chain of more links than the filesystem follows', async () => {
    await writeFile(join(workspace, 'clip.mp4'), 'inside');
    await symlink('clip.mp4', join(workspace, 'l0'));
    for (let i = 1; i <= 41; i++) await symlink(`l${i - 1}`, join(workspace, `l${i}`));
    expectUnchecked('l41', 'too many links');
  });

  it('a path that goes on past a file', async () => {
    await writeFile(join(workspace, 'f'), 'a file');
    expectUnchecked('f/clip.mp4', 'past a file');
  });

  it('a link whose `..` steps out of a folder that does not exist', async () => {
    await symlink('missing/../clip.mp4', join(workspace, 'l'));
    // Windows refuses a `..` after a name in a link target before looking it up.
    expectUnchecked('l', process.platform === 'win32' ? 'Windows' : "doesn't exist");
  });

  it.skipIf(process.platform === 'win32')('a link target that is not valid UTF-8', async () => {
    await symlink(Buffer.from([0x61, 0xff]), join(workspace, 'l'));
    expectUnchecked('l', 'UTF-8');
  });

  it('still says "outside" for both escapes through a linked-out folder', async () => {
    await mkdir(join(outside, 'a', 'b'), { recursive: true });
    await symlink(join(outside, 'a', 'b'), join(workspace, 'sub'));
    await symlink('sub/../x', join(workspace, 'out.mp4'));
    // Windows refuses this `..` after a name in the workspace, before following it.
    if (process.platform === 'win32') expectUnchecked('out.mp4', 'Windows');
    else expectOutside('out.mp4');
    await mkdir(join(outside, 'd'));
    await symlink(join(outside, 'd'), join(workspace, 'd'));
    await symlink('../x', join(outside, 'd', 'l'));
    expectOutside('d/l');
  });

  it('says only "outside" for an outside path that could not be checked, so it reveals nothing', async () => {
    await writeFile(join(outside, 'f'), 'a file');
    expectOutside(join(outside, 'f', 'clip.mp4'));
    await symlink('loop', join(outside, 'loop'));
    expectOutside(join(outside, 'loop'));
    expectOutside(join(outside, 'missing', 'clip.mp4'));
  });

  it('says only "outside" for a link chain that leaves the workspace and comes back', async () => {
    // A loop through an outside link: whether it fails here or there would say
    // something about the outside link.
    await symlink(join(workspace, 'l'), join(outside, 'back'));
    await symlink(join(outside, 'back'), join(workspace, 'l'));
    expectOutside('l');
  });

  it.runIf(canLock)(
    'says only "outside" for a locked workspace folder reached through an outside link',
    async () => {
      await mkdir(join(workspace, 'locked'));
      await symlink(join(workspace, 'locked'), join(outside, 'back'));
      await symlink(join(outside, 'back', 'clip.mp4'), join(workspace, 'l'));
      await chmod(join(workspace, 'locked'), 0o600);
      expectOutside('l');
    },
  );

  it('says why for a path in a workspace that is a link into another folder', async () => {
    const base = await realpath(outside);
    await mkdir(join(base, 'real', 'ws'), { recursive: true });
    await mkdir(join(base, 'other'));
    await symlink(join(base, 'real', 'ws'), join(base, 'other', 'ws'));
    process.env.MAKEMYCLIP_WORKSPACE = join(base, 'other', 'ws');
    await symlink('b', join(base, 'real', 'ws', 'a'));
    await symlink('a', join(base, 'real', 'ws', 'b'));
    expectUnchecked('a', 'too many links');
  });

  it.skipIf(process.platform === 'win32')(
    'counts the workspace links too, toward the most links the filesystem follows',
    async () => {
      const base = await realpath(outside);
      await mkdir(join(base, 'real', 'ws'), { recursive: true });
      await mkdir(join(base, 'other'));
      await symlink(join(base, 'real', 'ws'), join(base, 'other', 'w0'));
      for (let i = 1; i < 20; i++) await symlink(`w${i - 1}`, join(base, 'other', `w${i}`));
      process.env.MAKEMYCLIP_WORKSPACE = join(base, 'other', 'w19');
      await writeFile(join(base, 'real', 'ws', 'clip.mp4'), 'inside');
      await symlink('clip.mp4', join(base, 'real', 'ws', 'l0'));
      for (let i = 1; i < 25; i++) await symlink(`l${i - 1}`, join(base, 'real', 'ws', `l${i}`));
      // Each part is within the limit; together they aren't.
      await expect(stat(join(base, 'real', 'ws', 'l24'))).resolves.toBeDefined();
      await expect(stat(join(base, 'other', 'w19', 'l24'))).rejects.toThrow(/ELOOP/);
      expectUnchecked('l24', 'too many links');
    },
  );

  it('says why in a workspace reached through two links', async () => {
    // As `/tmp/current` on macOS, where `/tmp` is a link to `/private/tmp`.
    const base = await realpath(outside);
    await mkdir(join(base, 'private', 'tmp', 'actual'), { recursive: true });
    await symlink(join(base, 'private', 'tmp'), join(base, 'tmp'));
    await symlink('actual', join(base, 'private', 'tmp', 'current'));
    process.env.MAKEMYCLIP_WORKSPACE = join(base, 'tmp', 'current');
    await symlink('b', join(base, 'private', 'tmp', 'actual', 'a'));
    await symlink('a', join(base, 'private', 'tmp', 'actual', 'b'));
    expectUnchecked('a', 'too many links');
  });

  it('says only "outside" for a link beside the workspace that leads back into it', async () => {
    // Real folders all the way, so the walk follows no link but the one beside it.
    const base = await realpath(outside);
    await mkdir(join(base, 'ws'));
    process.env.MAKEMYCLIP_WORKSPACE = join(base, 'ws');
    await symlink('b', join(base, 'ws', 'a'));
    await symlink('a', join(base, 'ws', 'b'));
    await symlink('ws', join(base, 'beside'));
    expectUnchecked(join(base, 'ws', 'a'), 'too many links');
    expectOutside(join(base, 'beside', 'a'));
  });

  it('says only "outside" when a workspace link fails outside it', async () => {
    await writeFile(join(outside, 'f'), 'a file');
    await symlink(join(outside, 'f', 'clip.mp4'), join(workspace, 'l'));
    expectOutside('l');
  });

  it.runIf(canLock)(
    'says only "outside" for a path under an outside folder it may not search',
    async () => {
      await mkdir(join(outside, 'locked'));
      await chmod(join(outside, 'locked'), 0o600);
      expectOutside(join(outside, 'locked', 'clip.mp4'));
      await symlink(join(outside, 'locked', 'clip.mp4'), join(workspace, 'l'));
      expectOutside('l');
    },
  );
});
