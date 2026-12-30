import { type DragEvent, useMemo, useState } from 'react';
import { useRunTool } from '../hooks/useRunTool.js';
import {
  allPlayableClips,
  clipKey,
  type PlayableClip,
  placeInQueue,
  type SplitHalf,
} from '../lib/playable-clips.js';
import type { Session } from '../types.js';
import { CLIP_DRAG_TYPE, TimelineCard } from './TimelineCard.js';

interface ConcatResult {
  path: string;
  inputCount: number;
}

/** An op's output; `half` says which one of a split's two. */
export interface SelectedOutput {
  opId: string;
  half: SplitHalf;
}

function isSelected(clip: PlayableClip, selected: SelectedOutput | null): boolean {
  return clip.opId === selected?.opId && (clip.subId ?? selected.half) === selected.half;
}

interface DragPayload {
  key: string;
  source: 'outputs' | 'queue';
}

/**
 * The Media tab:
 *   - Outputs: every playable video clip the session has produced or ingested
 *   - Queue:   staged ordering for the next concat; built by dragging from Outputs
 *
 * The Queue stores clip keys (opId or opId#subId), not full objects, so it
 * stays valid across session refreshes — a card the user dragged in still
 * resolves to the same backing entry the next render.
 */
export function Timeline({
  session,
  selected,
  onSelect,
  onConcatSuccess,
}: {
  session: Session;
  /** What the DetailPane plays now, for highlighting the matching card. */
  selected: SelectedOutput | null;
  /** Click a card → preview that clip in the DetailPane. */
  onSelect: (clip: PlayableClip) => void;
  /** Called after a successful concat from the queue (so App can refresh session). */
  onConcatSuccess?: () => void | Promise<void>;
}) {
  const outputs = useMemo(() => allPlayableClips(session.entries), [session.entries]);
  const clipByKey = useMemo(() => {
    const map = new Map<string, PlayableClip>();
    for (const c of outputs) map.set(clipKey(c), c);
    return map;
  }, [outputs]);

  // Queue is local; only clip keys survive across session refreshes.
  const [queueKeys, setQueueKeys] = useState<string[]>([]);
  const { run, loading, error } = useRunTool<ConcatResult>('concat');

  // Drop a card from Outputs, or reorder within Queue: it lands in front of the
  // card with `beforeKey`, or at the end when that is null.
  function handleDrop(e: DragEvent<HTMLElement>, beforeKey: string | null) {
    // A file dropped on the queue is left to the import column around it.
    const raw = e.dataTransfer.getData(CLIP_DRAG_TYPE);
    if (!raw) return;
    e.preventDefault();
    e.stopPropagation();
    let payload: DragPayload;
    try {
      payload = JSON.parse(raw) as DragPayload;
    } catch {
      return;
    }
    // Adding skips a clip already in the queue; reordering needs it there.
    const isReorder = payload.source === 'queue';
    setQueueKeys((prev) =>
      prev.includes(payload.key) === isReorder ? placeInQueue(prev, payload.key, beforeKey) : prev,
    );
  }

  function allowDrop(e: DragEvent<HTMLElement>) {
    if (e.dataTransfer.types.includes(CLIP_DRAG_TYPE)) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  function removeFromQueue(key: string) {
    setQueueKeys((prev) => prev.filter((k) => k !== key));
  }

  async function handleConcat() {
    const paths = queueKeys
      .map((k) => clipByKey.get(k)?.path)
      .filter((p): p is string => typeof p === 'string');
    if (paths.length < 2) return;
    const result = await run({ inputs: paths });
    if (result) {
      // Only what went in: a clip added while this ran stays queued.
      setQueueKeys((prev) => prev.filter((k) => !queueKeys.includes(k)));
      await onConcatSuccess?.();
    }
  }

  // Resolve queue keys to clips for rendering. A key with no backing clip
  // (e.g. its op was deleted) gets filtered out so the queue self-heals.
  const queueClips = queueKeys
    .map((k) => ({ key: k, clip: clipByKey.get(k) }))
    .filter((q): q is { key: string; clip: PlayableClip } => q.clip !== undefined);

  return (
    <section className="timeline" aria-label="Media">
      <TimelineTrack
        emptyHint="Import or run a tool to see clips here."
        clips={outputs}
        selected={selected}
        source="outputs"
        onCardClick={onSelect}
      />
      <TimelineQueue
        clips={queueClips}
        selected={selected}
        onCardClick={onSelect}
        onRemove={removeFromQueue}
        onDrop={handleDrop}
        onDragOver={allowDrop}
        onConcat={handleConcat}
        loading={loading}
        error={error?.message ?? null}
      />
    </section>
  );
}

function TimelineTrack({
  emptyHint,
  clips,
  selected,
  source,
  onCardClick,
}: {
  emptyHint: string;
  clips: PlayableClip[];
  selected: SelectedOutput | null;
  source: 'outputs' | 'queue';
  onCardClick: (clip: PlayableClip) => void;
}) {
  return (
    <div className="timeline-outputs">
      <div className="timeline-cards">
        {clips.length === 0 ? (
          <div className="timeline-empty">{emptyHint}</div>
        ) : (
          clips.map((clip) => (
            <TimelineCard
              key={clipKey(clip)}
              clip={clip}
              selected={isSelected(clip, selected)}
              source={source}
              onClick={() => onCardClick(clip)}
            />
          ))
        )}
      </div>
    </div>
  );
}

function TimelineQueue({
  clips,
  selected,
  onCardClick,
  onRemove,
  onDrop,
  onDragOver,
  onConcat,
  loading,
  error,
}: {
  clips: Array<{ key: string; clip: PlayableClip }>;
  selected: SelectedOutput | null;
  onCardClick: (clip: PlayableClip) => void;
  onRemove: (key: string) => void;
  onDrop: (e: DragEvent<HTMLElement>, beforeKey: string | null) => void;
  onDragOver: (e: DragEvent<HTMLElement>) => void;
  onConcat: () => Promise<void> | void;
  loading: boolean;
  error: string | null;
}) {
  const canConcat = clips.length >= 2 && !loading;

  return (
    <div className="timeline-queue">
      <div className="timeline-track-label">Render queue</div>
      {/* The strip is a generic drop region — using <section> so the
          a11y rules accept the interactive handlers without ignores. */}
      <section
        className="timeline-track-strip timeline-track-droptarget"
        aria-label="Render queue drop zone"
        onDragOver={onDragOver}
        onDrop={(e) => onDrop(e, null)}
      >
        {clips.length === 0 ? (
          <div className="timeline-empty">Drop clips here to stage a concat.</div>
        ) : (
          clips.map(({ key, clip }) => (
            // Each queue slot is also a drop target so the user can insert
            // a reordered card at this exact position rather than always
            // appending at the end of the strip.
            // biome-ignore lint/a11y/noStaticElementInteractions: per-card drop slot, same reason as the strip
            <div
              key={key}
              className="timeline-card-wrap"
              onDragOver={onDragOver}
              onDrop={(e) => onDrop(e, key)}
            >
              <TimelineCard
                clip={clip}
                selected={isSelected(clip, selected)}
                source="queue"
                onClick={() => onCardClick(clip)}
              />
              <button
                type="button"
                className="timeline-card-remove"
                aria-label="Remove from queue"
                title="Remove"
                onClick={() => onRemove(key)}
              >
                ×
              </button>
            </div>
          ))
        )}
      </section>
      <button
        type="button"
        className="btn-primary"
        onClick={() => void onConcat()}
        disabled={!canConcat}
        title={clips.length < 2 ? 'Drop at least two clips into the queue first.' : 'Run concat'}
      >
        {loading ? 'Concatting…' : `Concat ▶ ${clips.length || ''}`}
      </button>
      {error ? <span className="timeline-queue-error">{error}</span> : null}
    </div>
  );
}
