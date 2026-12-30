import { z } from 'zod';
import { type CompositionOp, CompositionOpSchema } from './ops.js';

/**
 * The undo/redo history for a CompositionDoc — an append-only list of applied
 * op batches plus a `cursor` that marks how many are currently in effect.
 * Persisted next to the document in `composition-ops.json`, deliberately SEPARATE
 * from `composition.json` so the render input stays a clean document.
 *
 * Model (a standard undo stack):
 *  - `entries[0..cursor-1]` are applied; `entries[cursor..]` are undone and
 *    available to redo.
 *  - undo: apply `entries[cursor-1].inverse`, cursor--.
 *  - redo: apply `entries[cursor].forward`, cursor++.
 *  - a fresh edit truncates the redo tail (`entries[cursor..]`) before appending.
 *
 * `rev` mirrors the document rev the log is consistent with, and `before` says
 * where the log stood one rev earlier — the coupling that lets `reconcile` detect
 * a process stopped between the two files' writes, and step the log back. These functions are PURE: the I/O layer
 * (document-store) reads/writes the file, mints entry ids, and applies the ops.
 *
 * Types are hand-written (`CompositionOp[]`, not the schema's inferred type) so
 * callers apply entries directly; `DocOpLogSchema` validates the persisted form.
 *
 * Several `clip` versions (the CLI, `clip ui`, the MCP server) can share one
 * workspace, so the log may hold entries written by a newer version — an op kind
 * this one doesn't know, or a field it would drop from a known op. Those load as
 * `UnreadableDocOpLogEntry`: written back verbatim, and undo/redo stop at them,
 * because the document can't be stepped past an edit this version can't reverse
 * or replay in full.
 */
export interface DocOpLogEntry {
  id: string;
  /** Human-readable summary of the batch (e.g. "addClip+addTransition"). */
  label: string;
  /** The ops as originally applied — replayed on redo. */
  forward: CompositionOp[];
  /** The ops that undo this batch — replayed on undo. */
  inverse: CompositionOp[];
}

/** Tags an `UnreadableDocOpLogEntry`. A symbol, so no key or value read from
 *  JSON (a readable entry keeps keys it doesn't know) can pass for it. */
export const UNREADABLE_ENTRY: unique symbol = Symbol('unreadable op-log entry');

/** A persisted entry this version can't parse, kept as the raw JSON it was read
 *  from so serializing the log writes it back unchanged. `id` and `label` are
 *  copied from it when present (empty otherwise), for listing the history. */
export interface UnreadableDocOpLogEntry {
  unreadable: typeof UNREADABLE_ENTRY;
  id: string;
  label: string;
  raw: unknown;
}

export type StoredDocOpLogEntry = DocOpLogEntry | UnreadableDocOpLogEntry;

export interface DocOpLog {
  version: 1;
  rev: number;
  cursor: number;
  /** The rev and cursor the last write moved on from. */
  before?: { rev: number; cursor: number };
  entries: StoredDocOpLogEntry[];
}

const DocOpLogEntrySchema = z.object({
  id: z.string().min(1),
  label: z.string(),
  forward: z.array(CompositionOpSchema),
  inverse: z.array(CompositionOpSchema),
});

/** The file envelope. Entries are checked one at a time by `parseDocOpLog`, so
 *  one this version can't read doesn't fail the whole log. */
export const DocOpLogSchema = z.object({
  version: z.literal(1),
  rev: z.number().int().nonnegative().default(0),
  cursor: z.number().int().nonnegative().default(0),
  before: z
    .object({ rev: z.number().int().nonnegative(), cursor: z.number().int().nonnegative() })
    .optional(),
  entries: z.array(z.unknown()).default([]),
});

export function emptyDocOpLog(rev = 0): DocOpLog {
  return { version: 1, rev, cursor: 0, entries: [] };
}

/** Record a freshly-applied batch: drop any redo tail at the cursor, append the
 *  entry, and advance the cursor to the new end. The entry is stored the way it
 *  reads back (keys the schema doesn't know dropped, defaults filled in), so this
 *  version never records an entry it then can't replay. */
export function recordOps(log: DocOpLog, entry: DocOpLogEntry): DocOpLog {
  const entries = log.entries.slice(0, log.cursor);
  const parsed = DocOpLogEntrySchema.safeParse(entry);
  entries.push(parsed.success ? (parsed.data as unknown as DocOpLogEntry) : entry);
  return { ...log, entries, cursor: entries.length };
}

export function isReadableEntry(entry: StoredDocOpLogEntry): entry is DocOpLogEntry {
  return (entry as { unreadable?: unknown }).unreadable !== UNREADABLE_ENTRY;
}

function readableAt(log: DocOpLog, index: number): DocOpLogEntry | null {
  const entry = log.entries[index];
  return entry && isReadableEntry(entry) ? entry : null;
}

export function canUndo(log: DocOpLog): boolean {
  return readableAt(log, log.cursor - 1) !== null;
}

export function canRedo(log: DocOpLog): boolean {
  return readableAt(log, log.cursor) !== null;
}

function unreadableAt(log: DocOpLog, index: number): boolean {
  const entry = log.entries[index];
  return entry !== undefined && !isReadableEntry(entry);
}

/** Undo is stopped by an entry this version can't read, not by an empty history. */
export function isUndoBlocked(log: DocOpLog): boolean {
  return unreadableAt(log, log.cursor - 1);
}

/** Redo is stopped by an entry this version can't read, not by an empty redo tail. */
export function isRedoBlocked(log: DocOpLog): boolean {
  return unreadableAt(log, log.cursor);
}

/** What to tell the user when `isUndoBlocked` / `isRedoBlocked`. */
export function historyBlockedMessage(action: 'undo' | 'redo'): string {
  return (
    `This clip version can't read the next edit to ${action}. A newer clip version most ` +
    `likely recorded it: update clip, or ${action} it with the version that made it.`
  );
}

/** The entry an undo would reverse (apply its `inverse`) plus the log with the
 *  cursor moved back, or null if there is nothing to undo — including when the
 *  entry is one this version can't read. */
export function undo(log: DocOpLog): { entry: DocOpLogEntry; log: DocOpLog } | null {
  const entry = readableAt(log, log.cursor - 1);
  if (!entry) return null;
  return { entry, log: { ...log, cursor: log.cursor - 1 } };
}

/** The entry a redo would re-apply (apply its `forward`) plus the log with the
 *  cursor moved forward, or null if there is nothing to redo — including when the
 *  entry is one this version can't read. */
export function redo(log: DocOpLog): { entry: DocOpLogEntry; log: DocOpLog } | null {
  const entry = readableAt(log, log.cursor);
  if (!entry) return null;
  return { entry, log: { ...log, cursor: log.cursor + 1 } };
}

/**
 * Bring the log into agreement with the authoritative document rev. If they
 * match, the log is trusted as-is. A log exactly one write ahead means the
 * process stopped (Ctrl+C, a crash) after writing the log and before the
 * document: the document is still the one from before that write, so the cursor
 * goes back to where it was then. An edit cut off that way is left to redo.
 * Any other mismatch says nothing about which edits the document holds, so the
 * history is DROPPED: losing it is an acceptable cost; replaying a stale inverse
 * onto the wrong document is not.
 */
export function reconcile(log: DocOpLog, docRev: number): DocOpLog {
  if (log.rev === docRev) return log;
  const { before } = log;
  // Rev 0 is also what a hand-written document without a `rev` reads as.
  if (before && docRev > 0 && before.rev === docRev && log.rev === docRev + 1) {
    return { ...log, rev: docRev, cursor: before.cursor };
  }
  return emptyDocOpLog(docRev);
}

/** Parse + validate a persisted log. Throws on a malformed envelope — not an
 *  object, wrong `version`, bad `rev`/`cursor` (the reader treats that the same
 *  as a desync: drop history, keep the doc). An entry that fails validation, or
 *  whose ops carry fields validation would drop — both what a newer version
 *  writes — becomes an `UnreadableDocOpLogEntry` instead. */
export function parseDocOpLog(raw: unknown): DocOpLog {
  const file = DocOpLogSchema.parse(raw);
  // Keys a newer version added to the file ride along, so a write keeps them.
  return { ...(raw as object), ...file, entries: file.entries.map(parseEntry) };
}

const EntryNameSchema = z.object({ id: z.string().catch(''), label: z.string().catch('') });

function parseEntry(raw: unknown): StoredDocOpLogEntry {
  const parsed = DocOpLogEntrySchema.safeParse(raw);
  if (parsed.success && !dropsFields(raw, parsed.data, ['forward', 'inverse'])) {
    // Entry-level keys this version doesn't know don't affect replay; keep them.
    return { ...(raw as object), ...parsed.data } as unknown as DocOpLogEntry;
  }
  const name = EntryNameSchema.safeParse(raw);
  return {
    unreadable: UNREADABLE_ENTRY,
    id: name.data?.id ?? '',
    label: name.data?.label ?? '',
    raw,
  };
}

/** Whether `parsed` lost a key that `raw` has, under the given top-level keys (or
 *  anywhere, when none are given). Zod drops unknown keys, so a field a newer
 *  version added to a known op would otherwise vanish on replay and on the next
 *  write. Defaults that parsing adds are fine. */
function dropsFields(raw: unknown, parsed: unknown, keys?: string[]): boolean {
  if (Array.isArray(raw)) {
    return !Array.isArray(parsed) || raw.some((item, i) => dropsFields(item, parsed[i]));
  }
  if (raw === null || typeof raw !== 'object') return false;
  if (parsed === null || typeof parsed !== 'object') return true;
  return (keys ?? Object.keys(raw)).some(
    (key) =>
      Object.hasOwn(raw, key) &&
      (!Object.hasOwn(parsed, key) ||
        dropsFields(
          (raw as Record<string, unknown>)[key],
          (parsed as Record<string, unknown>)[key],
        )),
  );
}

export function serializeDocOpLog(log: DocOpLog): string {
  const entries = log.entries.map((e) => (isReadableEntry(e) ? e : e.raw));
  return `${JSON.stringify({ ...log, entries }, null, 2)}\n`;
}
