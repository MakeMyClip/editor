export type HistoryDirection = 'undo' | 'redo';

export interface HistoryPress {
  timeline: string;
  direction: HistoryDirection;
  /** Sent by a key that is held down. */
  isRepeat: boolean;
  /** Sends it, meant for the timeline at `rev` (when known). Resolves to the revision
   *  it left the timeline at, once the page shows it, or null when it failed. Never
   *  rejects. */
  send: (rev: number | undefined) => Promise<number | null>;
}

export interface HistoryQueue {
  /** The page shows `timeline` at `rev`. */
  show: (timeline: string, rev: number) => void;
  /** An edit was sent while `timeline` was open. `landed` resolves to the revision
   *  it left that timeline at, or null when it failed or changed nothing there. */
  addEdit: (timeline: string, landed: Promise<number | null>) => void;
  /** `timeline` is gone. What waits for it is dropped, so that it can't reach a new
   *  timeline of the same name. */
  forget: (timeline: string) => void;
  press: (press: HistoryPress) => Promise<void>;
}

interface TimelineState {
  /** The newest revision the page shows or was answered with. */
  rev: number | undefined;
  edits: Set<Promise<number | null>>;
  lastPress: Promise<number | null> | null;
}

/**
 * Runs a timeline's undos and redos one at a time, each for the edit it was pressed
 * for: the one still running, or the newest of the one on screen and the one the
 * last press left on top. When that edit fails or finds nothing, or the press before
 * fails, the press is dropped, because it would reach an older edit instead.
 */
export function createHistoryQueue(): HistoryQueue {
  const timelines = new Map<string, TimelineState>();
  let isHoldOver = false;

  function stateOf(timeline: string): TimelineState {
    const state = timelines.get(timeline) ?? { rev: undefined, edits: new Set(), lastPress: null };
    timelines.set(timeline, state);
    return state;
  }

  function addEdit(timeline: string, landed: Promise<number | null>): void {
    const state = stateOf(timeline);
    state.edits.add(landed);
    void landed.then((rev) => {
      state.edits.delete(landed);
      if (rev !== null) state.rev = newest(state.rev, rev);
    });
  }

  async function press({ timeline, direction, isRepeat, send }: HistoryPress): Promise<void> {
    const state = stateOf(timeline);
    const shown = state.rev;
    const previous = state.lastPress;
    // A held key goes on step by step, as the page shows each one.
    if (isRepeat && (isHoldOver || previous || state.edits.size > 0)) return;
    // An edit leaves nothing to redo, so a redo has no reason to wait for one.
    const awaited = direction === 'undo' ? [...state.edits] : [];
    // Held for the running edit, the key is not meant for the ones before it.
    isHoldOver = awaited.length > 0;

    const run = async (): Promise<number | null> => {
      const landed = (await Promise.all(awaited)).filter((rev) => rev !== null);
      if (awaited.length > 0 && landed.length === 0) return null;
      const left = previous ? await previous : undefined;
      if (left === null || timelines.get(timeline) !== state) return null;
      const rev = await send(newest(left, ...(awaited.length > 0 ? landed : [shown])));
      if (rev === null) isHoldOver = true;
      else state.rev = newest(state.rev, rev);
      return rev;
    };

    const done = run();
    state.lastPress = done;
    await done;
    if (state.lastPress === done) state.lastPress = null;
  }

  return {
    show: (timeline, rev) => {
      stateOf(timeline).rev = rev;
    },
    addEdit,
    forget: (timeline) => {
      timelines.delete(timeline);
    },
    press,
  };
}

function newest(...revs: (number | undefined)[]): number | undefined {
  const known = revs.filter((rev) => rev !== undefined);
  return known.length > 0 ? Math.max(...known) : undefined;
}
