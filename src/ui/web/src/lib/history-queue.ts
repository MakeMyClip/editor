export type HistoryDirection = 'undo' | 'redo';

export interface HistoryPress {
  timeline: string;
  direction: HistoryDirection;
  /** Sent by a key that is held down. */
  isRepeat: boolean;
  /** Sends it, meant for the timeline at `rev` (when known). Resolves to the revision
   *  it left the timeline at, or null when it failed. Never rejects. */
  send: (rev: number | undefined) => Promise<number | null>;
  /** Shows the timeline as it is after that. Never rejects. */
  refresh: () => Promise<unknown>;
}

export interface HistoryQueue {
  /** The page shows `timeline` at `rev`. */
  show: (timeline: string, rev: number) => void;
  /** An edit was sent while `timeline` was open. `landed` resolves to the revision
   *  it left that timeline at, or null when it failed or changed nothing there. */
  addEdit: (timeline: string, landed: Promise<number | null>) => void;
  press: (press: HistoryPress) => Promise<void>;
}

/**
 * Runs a timeline's undos and redos one at a time, each for the edit it was pressed
 * for: the one still running, the one the last press left on top, or the one on
 * screen. When that edit fails or finds nothing, or the press before fails, the
 * press is dropped, because it would reach an older edit instead.
 */
export function createHistoryQueue(): HistoryQueue {
  const known = new Map<string, number>();
  const edits = new Map<string, Set<Promise<number | null>>>();
  const lastPress = new Map<string, Promise<number | null>>();
  let isHoldOver = false;

  function show(timeline: string, rev: number): void {
    known.set(timeline, rev);
  }

  function addEdit(timeline: string, landed: Promise<number | null>): void {
    const running = edits.get(timeline) ?? new Set();
    edits.set(timeline, running.add(landed));
    void landed.then((rev) => {
      running.delete(landed);
      if (rev !== null) show(timeline, rev);
    });
  }

  async function press({
    timeline,
    direction,
    isRepeat,
    send,
    refresh,
  }: HistoryPress): Promise<void> {
    const shown = known.get(timeline);
    const previous = lastPress.get(timeline);
    const running = [...(edits.get(timeline) ?? [])];
    // A held key goes on step by step, as the page shows each one.
    if (isRepeat && (isHoldOver || previous || running.length > 0)) return;
    // An edit leaves nothing to redo, so a redo has no reason to wait for one.
    const awaited = direction === 'undo' ? running : [];
    // Held for the running edit, the key is not meant for the ones before it.
    isHoldOver = awaited.length > 0;

    const run = async (): Promise<number | null> => {
      const landed = await Promise.all(awaited);
      if (awaited.length > 0 && landed.every((rev) => rev === null)) return null;
      const left = await previous;
      if (left === null) return null;
      const revs = [...landed, left].filter((rev) => rev != null);
      const rev = await send(revs.length > 0 ? Math.max(...revs) : shown);
      if (rev === null) isHoldOver = true;
      else show(timeline, rev);
      await refresh();
      return rev;
    };

    const done = run();
    lastPress.set(timeline, done);
    await done;
    if (lastPress.get(timeline) === done) lastPress.delete(timeline);
  }

  return { show, addEdit, press };
}
