import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runTimeline } from '../src/cli-timeline.js';
import { emptyComposition } from '../src/timeline/composition.js';
import {
  canRedo,
  canUndo,
  historyBlockedMessage,
  UNREADABLE_ENTRY,
} from '../src/timeline/doc-op-log.js';
import {
  compositionOpsPath,
  compositionPath,
  mutateComposition,
  overwriteComposition,
  readComposition,
  readDocOpLog,
  redoDocOp,
  resetComposition,
  undoLastDocOp,
  writeCompositionIfUnchanged,
} from '../src/timeline/document-store.js';
import { type CompositionOp, mediaClip, videoTrack } from '../src/timeline/ops.js';
import type { MediaId } from '../src/timeline/schema.js';

const M = 'm_aaaaaaaaaaaa' as MediaId;

let workspace: string;
let saved: string | undefined;

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'mmc-oplog-test-'));
  saved = process.env.MAKEMYCLIP_WORKSPACE;
  process.env.MAKEMYCLIP_WORKSPACE = workspace;
});

afterEach(async () => {
  if (saved === undefined) delete process.env.MAKEMYCLIP_WORKSPACE;
  else process.env.MAKEMYCLIP_WORKSPACE = saved;
  await rm(workspace, { recursive: true, force: true });
});

describe('op-log integration — undo / redo', () => {
  it('records each mutation and exposes undo/redo state', async () => {
    await mutateComposition([{ op: 'addTrack', track: videoTrack({ id: 'v0' }) }]);
    const log = await readDocOpLog();
    expect(log.entries).toHaveLength(1);
    expect(log.cursor).toBe(1);
    expect(log.entries[0]?.label).toBe('addTrack');
  });

  it('undo reverts the document and redo re-applies it', async () => {
    await mutateComposition([{ op: 'addTrack', track: videoTrack({ id: 'v0' }) }]);
    const before = await readComposition();

    expect((await undoLastDocOp()).undone).toBe(true);
    expect((await readComposition()).tracks).toEqual([]);

    expect((await redoDocOp()).redone).toBe(true);
    const after = await readComposition();
    expect(after.tracks.map((t) => t.id)).toEqual(['v0']);
    // Same content as before the undo (rev advances — undo/redo are writes).
    expect({ ...after, rev: 0 }).toEqual({ ...before, rev: 0 });
  });

  it('undo at the bottom and redo at the top are no-ops', async () => {
    expect((await undoLastDocOp()).undone).toBe(false);
    await mutateComposition([{ op: 'setCanvas', width: 1280 }]);
    expect((await redoDocOp()).redone).toBe(false);
  });

  it('a fresh edit after undo truncates the redo tail', async () => {
    await mutateComposition([{ op: 'addTrack', track: videoTrack({ id: 'v0' }) }]);
    await mutateComposition([{ op: 'addTrack', track: videoTrack({ id: 'v1' }) }]);
    await undoLastDocOp(); // undo v1; it is now redoable
    await mutateComposition([{ op: 'addTrack', track: videoTrack({ id: 'v2' }) }]); // truncates v1

    const log = await readDocOpLog();
    expect(log.entries.map((e) => e.label)).toEqual(['addTrack', 'addTrack']);
    expect(log.cursor).toBe(2);
    expect((await redoDocOp()).redone).toBe(false);
    expect((await readComposition()).tracks.map((t) => t.id)).toEqual(['v0', 'v2']);
  });

  it('doc rev and log rev stay in lockstep across mutate / undo / redo', async () => {
    await mutateComposition([{ op: 'setCanvas', width: 1280 }]);
    expect((await readDocOpLog()).rev).toBe((await readComposition()).rev);
    await mutateComposition([{ op: 'setCanvas', height: 720 }]);
    expect((await readDocOpLog()).rev).toBe((await readComposition()).rev);
    await undoLastDocOp();
    expect((await readDocOpLog()).rev).toBe((await readComposition()).rev);
    await redoDocOp();
    expect((await readDocOpLog()).rev).toBe((await readComposition()).rev);
  });

  it('multi-step undo then redo returns to the exact prior state', async () => {
    await mutateComposition([{ op: 'addTrack', track: videoTrack({ id: 'v0' }) }]);
    await mutateComposition([
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'c1', mediaId: M, sourceOutSec: 4, startSec: 0 }),
      },
    ]);
    const final = await readComposition();

    await undoLastDocOp();
    await undoLastDocOp();
    expect((await readComposition()).tracks).toEqual([]);

    await redoDocOp();
    await redoDocOp();
    expect({ ...(await readComposition()), rev: 0 }).toEqual({ ...final, rev: 0 });
  });

  it('drops undo history when the op-log file is corrupt — the document survives', async () => {
    await mutateComposition([{ op: 'addTrack', track: videoTrack({ id: 'v0' }) }]);
    await writeFile(compositionOpsPath(), 'not valid json');

    const log = await readDocOpLog();
    expect(log.entries).toEqual([]); // history dropped, no throw
    expect((await readComposition()).tracks.map((t) => t.id)).toEqual(['v0']); // doc intact
    expect((await undoLastDocOp()).undone).toBe(false);
  });

  it('resetComposition (clip timeline new) clears the op-log', async () => {
    await mutateComposition([{ op: 'addTrack', track: videoTrack({ id: 'v0' }) }]);
    await resetComposition(emptyComposition());
    expect((await readDocOpLog()).entries).toEqual([]);
    expect((await undoLastDocOp()).undone).toBe(false);
  });

  it('an empty op batch is a true no-op (no rev bump, no log entry)', async () => {
    await mutateComposition([{ op: 'setCanvas', width: 1280 }]); // rev 1
    const before = await readComposition();
    await mutateComposition([]);
    expect((await readComposition()).rev).toBe(before.rev);
    expect((await readDocOpLog()).entries).toHaveLength(1);
  });
});

describe('op-log lockstep across non-recording doc writers (regressions)', () => {
  it('overwriteComposition over a corrupt doc resets history — undo does NOT replay a stale inverse', async () => {
    // The colliding-rev case: mutate once (doc rev 1, log rev 1 with an addTrack
    // entry), corrupt the doc, then recover. A naive overwrite resets the doc to
    // rev 1 while leaving the log at rev 1, so reconcile MATCHES the stale log and
    // undo applies removeTrack to a doc with no such track — which throws.
    await mutateComposition([{ op: 'addTrack', track: videoTrack({ id: 'v0' }) }]);
    await writeFile(compositionPath(), 'not valid json');
    await overwriteComposition(emptyComposition());

    const log = await readDocOpLog();
    expect(log.entries).toEqual([]);
    expect(log.rev).toBe((await readComposition()).rev); // lockstep
    expect((await undoLastDocOp()).undone).toBe(false); // a clean no-op, not a throw
  });

  it('writeCompositionIfUnchanged resets undo history and keeps revs in lockstep', async () => {
    await mutateComposition([{ op: 'addTrack', track: videoTrack({ id: 'v0' }) }]);
    await mutateComposition([{ op: 'addTrack', track: videoTrack({ id: 'v1' }) }]);
    const current = await readComposition();

    await writeCompositionIfUnchanged({ ...current, background: '#111' }, current.rev);

    const log = await readDocOpLog();
    expect(log.entries).toEqual([]); // a raw CAS write is not recorded → history reset
    expect(log.rev).toBe((await readComposition()).rev); // lockstep, not a silent desync
    expect((await undoLastDocOp()).undone).toBe(false);
  });

  it('resetComposition advances rev past the previous one (never reuses a rev)', async () => {
    await mutateComposition([{ op: 'setCanvas', width: 1280 }]); // rev 1
    await mutateComposition([{ op: 'setCanvas', height: 720 }]); // rev 2
    const reset = await resetComposition(emptyComposition());
    expect(reset.rev).toBeGreaterThan(2);
    expect((await readComposition()).rev).toBe(reset.rev);
    expect((await readDocOpLog()).rev).toBe(reset.rev);
  });
});

describe('a process stopped between saving the history and the document', () => {
  const addTrack = (id: string) => [{ op: 'addTrack' as const, track: videoTrack({ id }) }];
  const trackIds = async () => (await readComposition()).tracks.map((t) => t.id);

  /** Run `write`, then put back the document from before it: the log is saved
   *  first, so this is what a stop between the two files leaves on disk. */
  async function stoppedMidway(write: () => Promise<unknown>): Promise<void> {
    const document = await readFile(compositionPath(), 'utf-8');
    await write();
    await writeFile(compositionPath(), document);
  }

  it('keeps the history of a cut-off edit, which can then be redone', async () => {
    await mutateComposition(addTrack('v0'));
    await mutateComposition(addTrack('v1'));
    await stoppedMidway(() => mutateComposition(addTrack('v2')));

    expect(await readDocOpLog()).toMatchObject({ cursor: 2, rev: (await readComposition()).rev });
    expect((await redoDocOp()).redone).toBe(true);
    expect(await trackIds()).toEqual(['v0', 'v1', 'v2']);
    for (let i = 0; i < 3; i++) expect((await undoLastDocOp()).undone).toBe(true);
    expect(await trackIds()).toEqual([]);
  });

  it('keeps the history of a cut-off undo and a cut-off redo', async () => {
    await mutateComposition(addTrack('v0'));
    await mutateComposition(addTrack('v1'));

    await stoppedMidway(undoLastDocOp);
    expect((await readDocOpLog()).cursor).toBe(2);
    expect((await undoLastDocOp()).undone).toBe(true);
    expect(await trackIds()).toEqual(['v0']);

    await stoppedMidway(redoDocOp);
    expect((await readDocOpLog()).cursor).toBe(1);
    expect((await redoDocOp()).redone).toBe(true);
    expect(await trackIds()).toEqual(['v0', 'v1']);
  });

  it('records the next edit over the cut-off one', async () => {
    await mutateComposition(addTrack('v0'));
    await stoppedMidway(() => mutateComposition(addTrack('v1')));
    await mutateComposition(addTrack('v2'));

    expect((await readDocOpLog()).entries).toHaveLength(2);
    expect((await redoDocOp()).redone).toBe(false);
    expect((await undoLastDocOp()).undone).toBe(true);
    expect(await trackIds()).toEqual(['v0']);
  });
});

describe('op-log entries written by a newer clip', () => {
  async function storedLog(): Promise<{ version: number; cursor: number; entries: unknown[] }> {
    return JSON.parse(await readFile(compositionOpsPath(), 'utf-8'));
  }

  /** Rewrite entry `index` of the stored log the way a newer clip would have
   *  recorded it: an op kind this version doesn't know. The rev stays, so the log
   *  still matches the document. */
  async function recordedByNewerClip(index: number): Promise<unknown> {
    const file = await storedLog();
    const future = {
      ...(file.entries[index] as object),
      label: 'futureOp',
      forward: [{ op: 'futureOp', clipId: 'c1', value: 2 }],
      inverse: [{ op: 'futureOp', clipId: 'c1', value: 1 }],
    };
    file.entries[index] = future;
    await writeFile(compositionOpsPath(), JSON.stringify(file));
    return future;
  }

  const addTrack = (id: string) => [{ op: 'addTrack' as const, track: videoTrack({ id }) }];

  it('keeps the entry through a read and a later write; undo stops at it', async () => {
    await mutateComposition(addTrack('v0'));
    await mutateComposition([{ op: 'setCanvas', width: 1280 }]); // the newer clip's edit
    await mutateComposition(addTrack('v1'));
    const future = await recordedByNewerClip(1);

    const log = await readDocOpLog();
    expect(log.entries).toHaveLength(3);
    expect(log.entries[1]).toEqual({
      unreadable: UNREADABLE_ENTRY,
      id: expect.any(String),
      label: 'futureOp',
      raw: future,
    });

    // Undo works down to the entry it can't read...
    expect((await undoLastDocOp()).undone).toBe(true);
    expect((await readComposition()).tracks.map((t) => t.id)).toEqual(['v0']);
    // ...and stops there, leaving the document and the cursor as they are.
    const blocked = await readComposition();
    expect(await undoLastDocOp()).toMatchObject({ undone: false, blocked: true });
    expect(await readComposition()).toEqual(blocked);
    expect((await readDocOpLog()).cursor).toBe(2);
    expect(canUndo(await readDocOpLog())).toBe(false);

    // This version's next edit writes the log again and keeps the entry as it was.
    await mutateComposition(addTrack('v2'));
    const stored = await storedLog();
    expect(stored.entries).toHaveLength(3);
    expect(stored.entries[1]).toEqual(future);
    expect((await undoLastDocOp()).undone).toBe(true);
    expect((await undoLastDocOp()).undone).toBe(false);
    expect((await storedLog()).entries[1]).toEqual(future);
  });

  it('redo stops at the entry; undo and redo below it still work', async () => {
    await mutateComposition(addTrack('v0'));
    await mutateComposition([{ op: 'setCanvas', width: 1280 }]);
    await undoLastDocOp(); // the newer clip's edit is now in the redo tail
    const future = await recordedByNewerClip(1);

    expect(canRedo(await readDocOpLog())).toBe(false);
    expect(await redoDocOp()).toMatchObject({ redone: false, blocked: true });
    expect((await undoLastDocOp()).undone).toBe(true);
    expect((await readComposition()).tracks).toEqual([]);
    expect((await redoDocOp()).redone).toBe(true);
    expect((await redoDocOp()).redone).toBe(false);
    expect((await storedLog()).entries[1]).toEqual(future);
  });

  it('clip timeline log lists the entry as unreadable; undo says why it stopped', async () => {
    await mutateComposition(addTrack('v0'));
    await mutateComposition([{ op: 'setCanvas', width: 1280 }]);
    await recordedByNewerClip(1);

    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      await runTimeline(['log']);
      const printed = JSON.parse(String(write.mock.calls[0]?.[0]));
      expect(printed.canUndo).toBe(false);
      expect(printed.canRedo).toBe(false);
      expect(printed.entries).toEqual([
        { id: expect.any(String), label: 'addTrack', state: 'applied' },
        { id: expect.any(String), label: 'futureOp', unreadable: true, state: 'applied' },
      ]);

      await runTimeline(['undo']);
      expect(JSON.parse(String(write.mock.calls[1]?.[0]))).toEqual({
        undone: false,
        message: historyBlockedMessage('undo'),
      });
    } finally {
      write.mockRestore();
    }
  });

  it('an edit whose ops carry an extra key is recorded without it, so it stays undoable', async () => {
    const op = { op: 'setCanvas', width: 1280, note: 'from a script' } as CompositionOp;
    await mutateComposition([op]);

    const log = await readDocOpLog();
    expect(canUndo(log)).toBe(true);
    expect(log.entries[0]).toMatchObject({ forward: [{ op: 'setCanvas', width: 1280 }] });
    expect((await storedLog()).entries[0]).not.toHaveProperty('forward.0.note');
    expect((await undoLastDocOp()).undone).toBe(true);
  });

  it('a file with the wrong version still resets the history', async () => {
    await mutateComposition(addTrack('v0'));
    await writeFile(compositionOpsPath(), JSON.stringify({ ...(await storedLog()), version: 2 }));

    expect((await readDocOpLog()).entries).toEqual([]);
    expect(await undoLastDocOp()).toMatchObject({ undone: false, blocked: false });
    expect((await readComposition()).tracks.map((t) => t.id)).toEqual(['v0']);
  });
});
