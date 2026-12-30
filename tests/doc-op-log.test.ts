import { describe, expect, it } from 'vitest';
import { emptyComposition } from '../src/timeline/composition.js';
import {
  canRedo,
  canUndo,
  type DocOpLogEntry,
  emptyDocOpLog,
  historyBlockedMessage,
  isReadableEntry,
  isRedoBlocked,
  isUndoBlocked,
  parseDocOpLog,
  reconcile,
  recordOps,
  redo,
  serializeDocOpLog,
  UNREADABLE_ENTRY,
  undo,
} from '../src/timeline/doc-op-log.js';
import {
  applyOps,
  applyOpsTracked,
  type CompositionOp,
  mediaClip,
  textClip,
  videoTrack,
} from '../src/timeline/ops.js';
import type { MediaId } from '../src/timeline/schema.js';

const M = 'm_aaaaaaaaaaaa' as MediaId;

function entry(id: string, forward: CompositionOp[], inverse: CompositionOp[]): DocOpLogEntry {
  return { id, label: forward.map((o) => o.op).join('+'), forward, inverse };
}

const KNOWN = entry(
  'dop_1',
  [{ op: 'setCanvas', width: 1280 }],
  [{ op: 'setCanvas', width: 1920 }],
);

/** An entry as a newer clip writes it: an op kind this version doesn't know. */
const FUTURE = {
  id: 'dop_2',
  label: 'futureOp',
  forward: [{ op: 'futureOp', clipId: 'c1', value: 2 }],
  inverse: [{ op: 'futureOp', clipId: 'c1', value: 1 }],
};

describe('applyOpsTracked', () => {
  it('matches applyOps forward and returns an inverse that undoes the whole batch', () => {
    const start = applyOps(emptyComposition(), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
    ]);
    const ops: CompositionOp[] = [
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'c1', mediaId: M, sourceOutSec: 4, startSec: 0 }),
      },
      { op: 'splitClip', clipId: 'c1', atSec: 2, newClipId: 'c1b' },
      { op: 'setTransform', clipId: 'c1', transform: { scale: 2 } },
    ];
    const { doc, inverse } = applyOpsTracked(start, ops);
    expect(doc).toEqual(applyOps(start, ops)); // same forward result
    expect(applyOps(doc, inverse)).toEqual(start); // inverse undoes the batch
  });

  it('an empty batch is a no-op with an empty inverse', () => {
    const start = emptyComposition();
    const { doc, inverse } = applyOpsTracked(start, []);
    expect(doc).toEqual(start);
    expect(inverse).toEqual([]);
  });
});

describe('doc-op-log algebra', () => {
  it('recordOps appends entries and advances the cursor', () => {
    let log = emptyDocOpLog(0);
    log = recordOps(
      log,
      entry('dop_1', [{ op: 'setCanvas', width: 1 }], [{ op: 'setCanvas', width: 2 }]),
    );
    log = recordOps(
      log,
      entry('dop_2', [{ op: 'setCanvas', width: 3 }], [{ op: 'setCanvas', width: 1 }]),
    );
    expect(log.entries.map((e) => e.id)).toEqual(['dop_1', 'dop_2']);
    expect(log.cursor).toBe(2);
    expect(canUndo(log)).toBe(true);
    expect(canRedo(log)).toBe(false);
  });

  it('undo moves the cursor back and returns the entry to reverse', () => {
    let log = emptyDocOpLog();
    log = recordOps(
      log,
      entry('dop_1', [{ op: 'setCanvas', width: 1 }], [{ op: 'setCanvas', width: 9 }]),
    );
    const u = undo(log);
    expect(u?.entry.id).toBe('dop_1');
    expect(u?.log.cursor).toBe(0);
    expect(canRedo(u?.log ?? log)).toBe(true);
  });

  it('redo returns the forward entry and restores the cursor', () => {
    let log = emptyDocOpLog();
    log = recordOps(
      log,
      entry('dop_1', [{ op: 'setCanvas', width: 1 }], [{ op: 'setCanvas', width: 9 }]),
    );
    const afterUndo = undo(log)?.log ?? log;
    const r = redo(afterUndo);
    expect(r?.entry.id).toBe('dop_1');
    expect(r?.log.cursor).toBe(1);
  });

  it('undo at the bottom and redo at the top return null', () => {
    expect(undo(emptyDocOpLog())).toBeNull();
    const log = recordOps(emptyDocOpLog(), entry('dop_1', [], []));
    expect(redo(log)).toBeNull(); // cursor already at the end
  });

  it('a fresh edit after undo truncates the redo tail', () => {
    let log = emptyDocOpLog();
    log = recordOps(log, entry('a', [{ op: 'setCanvas', width: 1 }], []));
    log = recordOps(log, entry('b', [{ op: 'setCanvas', width: 2 }], []));
    log = undo(log)?.log ?? log; // cursor 1; 'b' is now redoable
    log = recordOps(log, entry('c', [{ op: 'setCanvas', width: 3 }], [])); // truncates 'b'
    expect(log.entries.map((e) => e.id)).toEqual(['a', 'c']);
    expect(log.cursor).toBe(2);
    expect(canRedo(log)).toBe(false);
  });
});

describe('reconcile (crash-desync safety)', () => {
  it('trusts the log when the revs match', () => {
    const log = recordOps(emptyDocOpLog(5), entry('dop_1', [], []));
    expect(reconcile(log, 5)).toBe(log);
  });

  it('drops history (keeps an empty log at the doc rev) when revs disagree', () => {
    const log = recordOps(emptyDocOpLog(5), entry('dop_1', [], []));
    const r = reconcile(log, 6);
    expect(r.entries).toEqual([]);
    expect(r.cursor).toBe(0);
    expect(r.rev).toBe(6);
  });

  it('steps back a log that is one write ahead', () => {
    const log = {
      ...recordOps(emptyDocOpLog(6), entry('dop_1', [], [])),
      before: { rev: 5, cursor: 0 },
    };
    expect(reconcile(log, 5)).toMatchObject({ rev: 5, cursor: 0, entries: log.entries });
  });

  it.each([
    // An older clip carries `before` along without updating it.
    ['`before` is from an earlier write', { rev: 6, before: { rev: 4, cursor: 0 } }, 5],
    ['the log is further ahead', { rev: 7, before: { rev: 5, cursor: 0 } }, 5],
    ['the document has no rev', { rev: 1, before: { rev: 0, cursor: 0 } }, 0],
  ])('drops history when %s', (_case, fields, docRev) => {
    const log = { ...recordOps(emptyDocOpLog(), entry('dop_1', [], [])), ...fields };
    expect(reconcile(log, docRev)).toEqual(emptyDocOpLog(docRev));
  });
});

describe('persistence (parse / serialize)', () => {
  it('round-trips through serialize + parse', () => {
    const log = recordOps(
      emptyDocOpLog(3),
      entry(
        'dop_1',
        [
          {
            op: 'addClip',
            trackId: 'v0',
            clip: mediaClip({ id: 'c1', mediaId: M, sourceOutSec: 4, startSec: 0 }),
          },
        ],
        [{ op: 'removeClip', clipId: 'c1' }],
      ),
    );
    expect(parseDocOpLog(JSON.parse(serializeDocOpLog(log)))).toEqual(log);
  });

  it('keeps a partial text-style edit partial, so redo after a reload changes only what it named', () => {
    const forward: CompositionOp[] = [{ op: 'setText', clipId: 't1', style: { fontSize: 96 } }];
    const log = recordOps(emptyDocOpLog(0), entry('dop_1', forward, []));
    const reloaded = parseDocOpLog(JSON.parse(serializeDocOpLog(log)));
    expect(reloaded.entries[0]?.forward).toEqual(forward);

    const doc = applyOps(emptyComposition(), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: textClip({
          id: 't1',
          text: 'Title',
          durationSec: 3,
          startSec: 0,
          style: { color: 'yellow', anchor: 'top-center' },
        }),
      },
    ]);
    const redone = applyOps(doc, reloaded.entries[0]?.forward ?? []);
    const clip = redone.tracks[0]?.clips[0];
    expect(clip?.kind === 'text' && clip.style).toMatchObject({
      fontSize: 96,
      color: 'yellow',
      anchor: 'top-center',
    });
  });

  it('loads a rev-less / cursor-less legacy log with defaults', () => {
    expect(parseDocOpLog({ version: 1, entries: [] })).toEqual({
      version: 1,
      rev: 0,
      cursor: 0,
      entries: [],
    });
  });

  it('keeps an entry it cannot parse, such as an op kind from a newer clip, as unreadable', () => {
    const log = parseDocOpLog({ version: 1, rev: 2, cursor: 2, entries: [KNOWN, FUTURE] });
    expect(log.entries[0]).toEqual(KNOWN);
    expect(log.entries[1]).toEqual({
      unreadable: UNREADABLE_ENTRY,
      id: 'dop_2',
      label: 'futureOp',
      raw: FUTURE,
    });
    expect(isReadableEntry(KNOWN)).toBe(true);
    expect(log.entries.map((e) => isReadableEntry(e))).toEqual([true, false]);
  });

  it('treats a known op carrying a field this version would drop as unreadable', () => {
    const extended = [
      { ...KNOWN, forward: [{ op: 'setCanvas', width: 1280, curve: 'ease' }] },
      {
        ...KNOWN,
        forward: [
          {
            op: 'setTransform',
            clipId: 'c1',
            transform: { scale: 2, skewDeg: 5 },
          },
        ],
      },
    ];
    const log = parseDocOpLog({ version: 1, rev: 2, cursor: 2, entries: extended });
    expect(log.entries.map((e) => isReadableEntry(e))).toEqual([false, false]);
    expect(JSON.parse(serializeDocOpLog(log)).entries).toEqual(extended);
  });

  it('an entry whose ops only leave out defaulted fields stays readable', () => {
    // A text clip without `effects` or `style`: parsing fills both in.
    const raw = {
      id: 'dop_1',
      label: 'addClip',
      forward: [
        {
          op: 'addClip',
          trackId: 'v0',
          clip: { kind: 'text', id: 't1', text: 'hi', startSec: 0, durationSec: 2 },
        },
      ],
      inverse: [{ op: 'removeClip', clipId: 't1' }],
    };
    const log = parseDocOpLog({ version: 1, rev: 1, cursor: 1, entries: [raw] });
    expect(log.entries.map((e) => isReadableEntry(e))).toEqual([true]);
    expect(log.entries[0]).toMatchObject({ forward: [{ clip: { effects: [] } }] });
  });

  it('an unreadable entry without an id or label lists with empty ones', () => {
    const log = parseDocOpLog({ version: 1, rev: 1, cursor: 1, entries: [42] });
    expect(log.entries).toEqual([{ unreadable: UNREADABLE_ENTRY, id: '', label: '', raw: 42 }]);
    expect(JSON.parse(serializeDocOpLog(log)).entries).toEqual([42]);
  });

  it('writes an unreadable entry back verbatim', () => {
    const file = { version: 1, rev: 2, cursor: 2, entries: [KNOWN, FUTURE] };
    expect(JSON.parse(serializeDocOpLog(parseDocOpLog(file)))).toEqual(file);
  });

  it('an entry with its own `unreadable` key is still read and written as itself', () => {
    const file = { version: 1, rev: 1, cursor: 1, entries: [{ ...KNOWN, unreadable: true }] };
    const log = parseDocOpLog(file);
    expect(canUndo(log)).toBe(true);
    expect(JSON.parse(serializeDocOpLog(log))).toEqual(file);
  });

  it('keeps keys a newer version added to the file or to a readable entry', () => {
    const file = {
      version: 1,
      rev: 2,
      cursor: 1,
      writtenBy: '9.9.9',
      entries: [{ ...KNOWN, groupId: 'g1' }],
    };
    const log = parseDocOpLog(file);
    expect(log.entries.map((e) => isReadableEntry(e))).toEqual([true]);
    expect(JSON.parse(serializeDocOpLog(log))).toEqual(file);
    expect(JSON.parse(serializeDocOpLog(undo(log)?.log ?? log))).toEqual({ ...file, cursor: 0 });
  });

  it('still rejects a malformed file: wrong version, not an object, entries not a list', () => {
    expect(() => parseDocOpLog({ version: 2, rev: 0, cursor: 0, entries: [] })).toThrow();
    expect(() => parseDocOpLog('not a log')).toThrow();
    expect(() => parseDocOpLog({ version: 1, entries: { 0: KNOWN } })).toThrow();
  });
});

describe('unreadable entries (written by a newer clip)', () => {
  const unreadable = {
    unreadable: UNREADABLE_ENTRY,
    id: 'dop_2',
    label: 'futureOp',
    raw: FUTURE,
  };
  const a = entry('a', [{ op: 'setCanvas', width: 1 }], [{ op: 'setCanvas', width: 9 }]);
  const b = entry('b', [{ op: 'setCanvas', width: 2 }], [{ op: 'setCanvas', width: 1 }]);

  it('undo reverses the entries above one it cannot read, then stops there', () => {
    const log = { ...emptyDocOpLog(3), entries: [a, unreadable, b], cursor: 3 };
    const step = undo(log);
    expect(step?.entry.id).toBe('b');
    expect(step?.log.cursor).toBe(2);
    const blocked = step?.log ?? log;
    expect(canUndo(blocked)).toBe(false);
    expect(undo(blocked)).toBeNull();
    expect(isUndoBlocked(blocked)).toBe(true);
    expect(isUndoBlocked(log)).toBe(false);
  });

  it('redo stops at an entry it cannot read; undo below it still works', () => {
    const log = { ...emptyDocOpLog(2), entries: [a, unreadable], cursor: 1 };
    expect(canRedo(log)).toBe(false);
    expect(redo(log)).toBeNull();
    expect(isRedoBlocked(log)).toBe(true);
    expect(undo(log)?.entry.id).toBe('a');
  });

  it('an empty history or redo tail is not blocked', () => {
    expect(isUndoBlocked(emptyDocOpLog())).toBe(false);
    expect(isRedoBlocked(recordOps(emptyDocOpLog(), a))).toBe(false);
    expect(historyBlockedMessage('undo')).toMatch(/can't read the next edit to undo/);
  });

  it('a fresh edit keeps the unreadable entries below the cursor, verbatim on disk', () => {
    const log = recordOps({ ...emptyDocOpLog(2), entries: [a, unreadable], cursor: 2 }, b);
    expect(log.entries).toEqual([a, unreadable, b]);
    expect(log.cursor).toBe(3);
    expect(JSON.parse(serializeDocOpLog(log)).entries).toEqual([a, FUTURE, b]);
  });
});
