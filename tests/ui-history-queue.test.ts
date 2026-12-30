import { describe, expect, it } from 'vitest';
import { createHistoryQueue } from '../src/ui/web/src/lib/history-queue.js';

/** A promise to settle by hand, as a slow answer from the server. */
function slow<T>(): { answer: Promise<T>; settle: (value: T) => void } {
  let settle: (value: T) => void = () => {};
  const answer = new Promise<T>((resolve) => {
    settle = resolve;
  });
  return { answer, settle };
}

type Direction = 'undo' | 'redo';

/** Presses undo or redo and records the revision each request was sent for. */
function setup() {
  const queue = createHistoryQueue();
  const sent: string[] = [];
  const press = (
    direction: Direction,
    {
      timeline = 'main',
      isRepeat = false,
      answer = async (rev: number | undefined): Promise<number | null> => (rev ?? 0) + 1,
      refresh = async (): Promise<unknown> => undefined,
    } = {},
  ) =>
    queue.press({
      timeline,
      direction,
      isRepeat,
      send: (rev) => {
        sent.push(`${direction} ${timeline}@${rev}`);
        return answer(rev);
      },
      refresh,
    });
  return { queue, sent, press };
}

describe('the browser editor’s undo queue', () => {
  it('sends each press for the revision the one before it left', async () => {
    const { queue, sent, press } = setup();
    queue.show('main', 5);
    await Promise.all([press('undo'), press('undo'), press('redo')]);
    await press('undo');
    expect(sent).toEqual(['undo main@5', 'undo main@6', 'redo main@7', 'undo main@8']);
  });

  it('undoes the running edit, not one made elsewhere after it', async () => {
    const { queue, sent, press } = setup();
    const edit = slow<number | null>();
    queue.show('main', 5);
    queue.addEdit('main', edit.answer);
    const undo = press('undo');
    expect(sent).toEqual([]);
    // The page polls the other edit, on top of its own, before its own answers.
    queue.show('main', 7);
    edit.settle(6);
    await undo;
    expect(sent).toEqual(['undo main@6']);
  });

  it('drops an undo when the edit it was pressed for changed nothing', async () => {
    const { queue, sent, press } = setup();
    const edit = slow<number | null>();
    queue.show('main', 5);
    queue.addEdit('main', edit.answer);
    const presses = [press('undo'), press('undo'), press('redo')];
    edit.settle(null);
    await Promise.all(presses);
    expect(sent).toEqual([]);
    await press('undo');
    expect(sent).toEqual(['undo main@5']);
  });

  it('holds up neither a redo nor another timeline while an edit runs', async () => {
    const { queue, sent, press } = setup();
    queue.show('main', 5);
    queue.show('short-1', 2);
    queue.addEdit('main', slow<number | null>().answer);
    await press('redo');
    await press('undo', { timeline: 'short-1' });
    expect(sent).toEqual(['redo main@5', 'undo short-1@2']);
  });

  it('drops the presses behind one that failed', async () => {
    const { queue, sent, press } = setup();
    queue.show('main', 5);
    await Promise.all([press('undo', { answer: async () => null }), press('undo'), press('undo')]);
    expect(sent).toEqual(['undo main@5']);
    await press('undo');
    expect(sent).toEqual(['undo main@5', 'undo main@5']);
  });

  it('follows the page, also to an older revision', async () => {
    const { queue, sent, press } = setup();
    await press('undo');
    queue.show('main', 9);
    // Another tab restored an older timeline.
    queue.show('main', 4);
    await press('undo', {
      // Someone else's edit comes with the answer, and the page shows it.
      refresh: async () => queue.show('main', 6),
    });
    await press('undo');
    expect(sent).toEqual(['undo main@undefined', 'undo main@4', 'undo main@6']);
  });

  it('goes on step by step while the key is held', async () => {
    const { queue, sent, press } = setup();
    const refresh = slow<void>();
    queue.show('main', 5);
    const first = press('undo', { refresh: () => refresh.answer });
    await press('undo', { isRepeat: true });
    refresh.settle();
    await first;
    expect(sent).toEqual(['undo main@5']);
    await press('undo', { isRepeat: true });
    await press('undo', { isRepeat: true });
    expect(sent).toEqual(['undo main@5', 'undo main@6', 'undo main@7']);
  });

  it.each([
    ['lands', 6, ['undo main@6']],
    ['fails', null, []],
  ])('undoes no older edit for a key still held when the edit %s', async (_, rev, expected) => {
    const { queue, sent, press } = setup();
    const edit = slow<number | null>();
    queue.show('main', 5);
    queue.addEdit('main', edit.answer);
    const first = press('undo');
    await press('undo', { isRepeat: true });
    edit.settle(rev);
    await first;
    await press('undo', { isRepeat: true });
    expect(sent).toEqual(expected);
    await press('undo');
    expect(sent).toHaveLength(expected.length + 1);
  });

  it('stops a held key at a refusal', async () => {
    const { queue, sent, press } = setup();
    queue.show('main', 5);
    await press('undo', { answer: async () => null });
    await press('undo', { isRepeat: true });
    expect(sent).toEqual(['undo main@5']);
  });
});
