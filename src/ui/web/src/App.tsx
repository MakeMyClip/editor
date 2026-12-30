import { useEffect, useMemo, useState } from 'react';
import { ClipInspector } from './components/ClipInspector.js';
import { DetailPane } from './components/DetailPane.js';
import { DocTimeline } from './components/DocTimeline.js';
import { AddCaptionsForm } from './components/forms/AddCaptionsForm.js';
import { AddTextForm } from './components/forms/AddTextForm.js';
import { AddTitleCardForm } from './components/forms/AddTitleCardForm.js';
import { ChromaKeyForm } from './components/forms/ChromaKeyForm.js';
import { ConcatForm } from './components/forms/ConcatForm.js';
import { HighlightReelForm } from './components/forms/HighlightReelForm.js';
import { RenderForm } from './components/forms/RenderForm.js';
import { SilenceRemoveForm } from './components/forms/SilenceRemoveForm.js';
import { SplitForm } from './components/forms/SplitForm.js';
import { TransitionForm } from './components/forms/TransitionForm.js';
import { TrimForm } from './components/forms/TrimForm.js';
import { Header } from './components/Header.js';
import { ImportZone } from './components/ImportZone.js';
import { OpList } from './components/OpList.js';
import { SidePanel } from './components/SidePanel.js';
import { Timeline } from './components/Timeline.js';
import { type TimelineNotice, TimelineTabs } from './components/TimelineTabs.js';
import { ToolPickerModal } from './components/ToolPickerModal.js';
import { Viewer } from './components/Viewer.js';
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts.js';
import { useSession } from './hooks/useSession.js';
import { useSessionSafety } from './hooks/useSessionSafety.js';
import { useSideTabs } from './hooks/useSideTabs.js';
import { useTimeline } from './hooks/useTimeline.js';
import { useTimelines } from './hooks/useTimelines.js';
import { bottomVideos, findClip, mediaNames, nextClipOnTrack } from './lib/composition.js';
import { createHistoryQueue, type HistoryDirection } from './lib/history-queue.js';
import type { SplitHalf } from './lib/playable-clips.js';
import { MAIN_TIMELINE, nextShortId, withTimeline } from './lib/timelines.js';
import { applyTimelineVerbs, type Verb } from './lib/verbs.js';
import type { Composition } from './types.js';

/** A short `POST /api/timelines/export` rendered, or why it couldn't. */
type ExportedShort =
  | {
      timeline: string;
      output: string;
      loudness?: { outputLufs: number | null };
      warnings?: string[];
    }
  | { timeline: string; error: string };

export function App() {
  const { session, loading, error, refresh } = useSession();
  const {
    timelines,
    current: timeline,
    select: selectTimeline,
    refresh: refreshTimelines,
  } = useTimelines();
  const {
    composition,
    isLoaded,
    missing,
    show: showComposition,
    refresh: refreshTimeline,
  } = useTimeline(timeline);
  const [historyQueue] = useState(createHistoryQueue);
  const safety = useSessionSafety();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedHalf, setSelectedHalf] = useState<SplitHalf>('before');
  const [selectedClipId, setSelectedClipId] = useState<string | null>(null);
  const [playheadSec, setPlayheadSec] = useState(0);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [activeTool, setActiveTool] = useState<string | null>(null);
  const [safetyError, setSafetyError] = useState<string | null>(null);
  const [verbBusy, setVerbBusy] = useState(false);
  const [verbError, setVerbError] = useState<string | null>(null);
  const [exportingAll, setExportingAll] = useState(false);
  const [notice, setNotice] = useState<TimelineNotice | null>(null);

  const selectedEntry =
    selectedId === null ? null : (session.entries.find((e) => e.id === selectedId) ?? null);
  const selected = selectedClipId === null ? null : findClip(composition, selectedClipId);
  const names = useMemo(() => mediaNames(session.entries), [session.entries]);
  const primaryId = selected?.clip.kind === 'media' ? selected.clip.mediaId : null;
  const cameras = useMemo(
    () => (primaryId ? bottomVideos(session.entries, primaryId) : []),
    [session.entries, primaryId],
  );
  const hasDetail =
    error !== null || activeTool !== null || selected !== null || selectedEntry !== null;
  const sideTabs = useSideTabs({ hasDetail, hasError: error !== null });
  const freeShortId = nextShortId(timelines.map((t) => t.id));

  useEffect(() => {
    if (isLoaded) historyQueue.show(timeline, composition.rev);
  }, [historyQueue, timeline, composition, isLoaded]);

  // Each timeline has its own clips and length, so switching starts clean.
  function openTimeline(id: string) {
    selectTimeline(id);
    setSelectedClipId(null);
    setPlayheadSec(0);
    setVerbError(null);
  }

  // A short deleted elsewhere (the agent, another tab) falls back to main.
  useEffect(() => {
    if (missing && timeline !== MAIN_TIMELINE) {
      historyQueue.forget(timeline);
      selectTimeline(MAIN_TIMELINE);
      setSelectedClipId(null);
      setPlayheadSec(0);
    }
  }, [missing, timeline, selectTimeline, historyQueue]);

  // Selecting an op and selecting a doc-clip are mutually exclusive — each owns
  // the inspector pane, so picking one clears the other.
  function selectOp(id: string, half: SplitHalf = 'before') {
    setSelectedId(id);
    setSelectedHalf(half);
    setSelectedClipId(null);
    setActiveTool(null);
    sideTabs.openDetail();
  }
  function selectClip(clipId: string | null) {
    sideTabs.openDetail();
    // A click on the selected clip clears it, unless another tab hides its settings.
    if (clipId === null && sideTabs.isDetailHidden) return;
    setSelectedClipId(clipId);
    setSelectedId(null);
    setActiveTool(null);
    setVerbError(null);
  }

  function applyVerbs(verbs: Verb[], id: string) {
    const edit = applyTimelineVerbs(verbs, id);
    // A short being made counts for the open timeline, which it is made from: an undo
    // pressed meanwhile is meant for the short, not for that timeline's last edit.
    historyQueue.addEdit(
      timeline,
      edit.then(
        ({ applied, document }) => {
          if (applied === 0 || id !== timeline) return null;
          // Before an undo is sent: the clip's fields only follow a change they see.
          showComposition(document);
          return document.rev;
        },
        () => null,
      ),
    );
    return edit;
  }

  /** Resolves to the number of ops applied, or null if the edit failed. */
  async function handleApplyVerbs(verbs: Verb[]): Promise<number | null> {
    setVerbBusy(true);
    setVerbError(null);
    try {
      const { applied, warnings } = await applyVerbs(verbs, timeline);
      await Promise.all([refreshTimeline(), refresh()]);
      if (warnings.length > 0) setNotice({ kind: 'warn', lines: warnings });
      return applied;
    } catch (err) {
      setVerbError(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      setVerbBusy(false);
    }
  }

  /** Return errors to the short controls so they stay visible beside the selection. */
  async function handleMakeShort(id: string, verb: Verb): Promise<string | null> {
    setVerbBusy(true);
    setVerbError(null);
    try {
      const { warnings } = await applyVerbs([verb], id);
      await Promise.all([refreshTimelines(), refresh()]);
      openTimeline(id);
      setNotice({
        kind: warnings.length > 0 ? 'warn' : 'info',
        lines: [`Made ${id}.`, ...warnings],
      });
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    } finally {
      setVerbBusy(false);
    }
  }

  async function handleDeleteTimeline(id: string): Promise<void> {
    if (
      !window.confirm(
        `Delete the short "${id}"? Its edits and undo history go with it; files you exported stay.`,
      )
    ) {
      return;
    }
    setSafetyError(null);
    try {
      const res = await fetch(`/api/timelines/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (!res.ok) {
        const json = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(json.error ?? `HTTP ${res.status}`);
      }
      historyQueue.forget(id);
      await refreshTimelines();
      if (id === timeline) openTimeline(MAIN_TIMELINE);
    } catch (err) {
      setSafetyError(`Delete failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function handleExportAll(): Promise<void> {
    setExportingAll(true);
    setSafetyError(null);
    setNotice(null);
    try {
      const res = await fetch('/api/timelines/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const json = (await res.json()) as {
        dir?: string;
        exported?: ExportedShort[];
        error?: string;
      };
      if (!res.ok || !json.exported) throw new Error(json.error ?? `HTTP ${res.status}`);
      await refresh(); // each short now shows under Media
      const saved = json.exported.flatMap((e) =>
        'error' in e
          ? []
          : [
              e.loudness?.outputLufs != null
                ? `${e.timeline} (${e.loudness.outputLufs.toFixed(1)} LUFS)`
                : e.timeline,
            ],
      );
      const failed = json.exported.flatMap((e) =>
        'error' in e ? [`${e.timeline} didn't render: ${e.error}`] : [],
      );
      const warned = json.exported.flatMap((e) =>
        'error' in e ? [] : (e.warnings ?? []).map((w) => `${e.timeline}: ${w}`),
      );
      setNotice({
        kind: failed.length > 0 || warned.length > 0 ? 'warn' : 'info',
        lines: [
          ...(saved.length > 0
            ? [`Saved ${saved.length} in ${json.dir ?? 'the workspace'}: ${saved.join(', ')}.`]
            : []),
          ...failed,
          ...warned,
        ],
      });
    } catch (err) {
      setSafetyError(`Export failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setExportingAll(false);
    }
  }

  function handleTimelineHistory(direction: HistoryDirection, isRepeat = false) {
    return historyQueue.press({
      timeline,
      direction,
      isRepeat,
      send: async (rev) => {
        setVerbError(null);
        setSafetyError(null);
        try {
          const forRev = direction === 'undo' && rev !== undefined ? `?rev=${rev}` : '';
          const res = await fetch(withTimeline(`/api/timeline/${direction}${forRev}`, timeline), {
            method: 'POST',
          });
          if (res.status === 409) {
            setSafetyError('Nothing was undone: the timeline was changed at the same time.');
            void refreshTimeline();
            return null;
          }
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const { undone, redone, document } = (await res.json()) as {
            undone?: boolean;
            redone?: boolean;
            document: Composition;
          };
          showComposition(document);
          return undone || redone ? document.rev : (rev ?? document.rev);
        } catch (err) {
          setSafetyError(
            `Timeline ${direction} failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          return null;
        }
      },
    });
  }

  async function handleExport(): Promise<void> {
    setVerbBusy(true);
    setSafetyError(null);
    setNotice(null);
    try {
      const res = await fetch(withTimeline('/api/timeline/export', timeline), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const json = (await res.json()) as { id?: string; error?: string; warnings?: string[] };
      if (!res.ok || !json.id) throw new Error(json.error ?? `HTTP ${res.status}`);
      await refresh(); // the export op now shows under Media
      selectOp(json.id); // and plays in the inspector
      if (json.warnings?.length) setNotice({ kind: 'warn', lines: json.warnings });
    } catch (err) {
      setSafetyError(`Export failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setVerbBusy(false);
    }
  }

  function handlePickTool(name: string) {
    setActiveTool(name);
    sideTabs.openDetail();
    setPickerOpen(false);
    setSelectedId(null);
    setSelectedClipId(null);
  }

  async function handleFormSuccess(): Promise<void> {
    setActiveTool(null);
    await refresh();
  }

  function handleFormCancel() {
    setActiveTool(null);
  }

  async function handleImported(): Promise<void> {
    await refresh();
  }

  async function handleUndo() {
    setSafetyError(null);
    const result = await safety.popOrRestore();
    if (!result && safety.error) {
      setSafetyError(safety.error);
      return;
    }
    setActiveTool(null);
    await refresh();
  }

  async function handleSnapshot() {
    setSafetyError(null);
    const label = window.prompt(
      'Snapshot label (letters, digits, _, -). Leave blank for the default snap-<N>.',
    );
    // null = user hit cancel; "" = user hit OK with empty input → default name
    if (label === null) return;
    const result = await safety.takeSnapshot(label || undefined);
    if (!result && safety.error) setSafetyError(safety.error);
  }

  async function handleRestore(label: string) {
    if (
      !window.confirm(
        `Restore snapshot "${label}"? The current session log will be replaced (output files are not deleted).`,
      )
    ) {
      return;
    }
    setSafetyError(null);
    const result = await safety.popOrRestore(label);
    if (!result && safety.error) {
      setSafetyError(safety.error);
      return;
    }
    setActiveTool(null);
    setSelectedId(null);
    await refresh();
  }

  // The hook reads the latest handler refs internally, so passing fresh
  // closures here doesn't thrash the window event listener.
  useKeyboardShortcuts({
    // What the timeline's own arrows do. The header's Undo takes back a file step.
    onUndo: (isRepeat) => void handleTimelineHistory('undo', isRepeat),
    onRedo: (isRepeat) => void handleTimelineHistory('redo', isRepeat),
    onSnapshot: () => void handleSnapshot(),
    onNewOp: () => setPickerOpen(true),
    onEscape: () => {
      if (pickerOpen) setPickerOpen(false);
      else if (activeTool) setActiveTool(null);
    },
  });

  return (
    <div className="app">
      <Header
        totalOps={session.entries.length}
        onNewOp={() => setPickerOpen(true)}
        onUndo={() => void handleUndo()}
        onSnapshot={() => void handleSnapshot()}
        snapshots={safety.snapshots}
        onRestore={(label) => void handleRestore(label)}
        safetyLoading={safety.loading}
      />
      {safetyError ? <div className="safety-error-bar">{safetyError}</div> : null}
      <main className={`main${sideTabs.isNarrow ? ' is-narrow' : ''}`}>
        <ImportZone onImported={handleImported}>
          <SidePanel
            media={
              <Timeline
                session={session}
                selected={selectedId === null ? null : { opId: selectedId, half: selectedHalf }}
                onSelect={(clip) => selectOp(clip.opId, clip.subId)}
                onConcatSuccess={refresh}
              />
            }
            history={
              <OpList entries={session.entries} selectedId={selectedId} onSelect={selectOp} />
            }
            current={sideTabs.current}
            hasSelectedTab={sideTabs.isNarrow}
            isSelectionEmpty={!hasDetail}
            onSelect={sideTabs.open}
          />
        </ImportZone>
        <Viewer key={timeline} timeline={timeline} atSec={playheadSec} rev={composition.rev} />
        <div className="stage-detail" {...sideTabs.detailProps}>
          {error ? (
            <section className="detail">
              <div className="placeholder">Could not load session: {error}</div>
            </section>
          ) : loading ? (
            <section className="detail">
              <div className="placeholder">Loading…</div>
            </section>
          ) : activeTool ? (
            <section className="detail">
              <ActiveForm
                name={activeTool}
                session={session}
                onSuccess={handleFormSuccess}
                onCancel={handleFormCancel}
              />
            </section>
          ) : selected ? (
            <ClipInspector
              key={selected.clip.id}
              timeline={timeline}
              clip={selected.clip}
              mediaNames={names}
              cameras={cameras}
              playheadSec={playheadSec}
              hasNext={nextClipOnTrack(selected.track, selected.clip) !== null}
              canvasFit={composition.fit}
              trackMediaIds={selected.track.clips
                .filter((c) => c.kind === 'media')
                .map((c) => c.id)}
              busy={verbBusy}
              error={verbError}
              nextShortId={freeShortId}
              onApply={handleApplyVerbs}
              onMakeShort={handleMakeShort}
              onSeek={setPlayheadSec}
              onClose={() => setSelectedClipId(null)}
            />
          ) : (
            // Keyed by op, so a refused file is asked about again on reselect.
            <DetailPane
              key={`${selectedEntry?.id}#${selectedHalf}`}
              entry={selectedEntry}
              half={selectedHalf}
            />
          )}
        </div>
      </main>
      <TimelineTabs
        timelines={timelines}
        current={timeline}
        exportingAll={exportingAll}
        notice={notice}
        onSelect={openTimeline}
        onDelete={(id) => void handleDeleteTimeline(id)}
        onExportAll={() => void handleExportAll()}
        onDismissNotice={() => setNotice(null)}
      />
      <DocTimeline
        timeline={timeline}
        composition={composition}
        mediaNames={names}
        selectedClipId={selectedClipId}
        onSelectClip={selectClip}
        playheadSec={playheadSec}
        onScrub={setPlayheadSec}
        onExport={() => void handleExport()}
        exporting={verbBusy}
        onUndo={() => void handleTimelineHistory('undo')}
        onRedo={() => void handleTimelineHistory('redo')}
        onApply={handleApplyVerbs}
        verbError={verbError}
      />
      <ToolPickerModal
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        onPick={handlePickTool}
      />
    </div>
  );
}

/**
 * Dispatch by tool name. Each form takes the same `(session, onSuccess,
 * onCancel)` shape — adding a new form means one new import + one new case.
 */
function ActiveForm({
  name,
  session,
  onSuccess,
  onCancel,
}: {
  name: string;
  session: ReturnType<typeof useSession>['session'];
  onSuccess: () => void | Promise<void>;
  onCancel: () => void;
}) {
  const handleSuccess = () => {
    void onSuccess();
  };
  switch (name) {
    case 'trim':
      return <TrimForm session={session} onSuccess={handleSuccess} onCancel={onCancel} />;
    case 'split':
      return <SplitForm session={session} onSuccess={handleSuccess} onCancel={onCancel} />;
    case 'concat':
      return <ConcatForm session={session} onSuccess={handleSuccess} onCancel={onCancel} />;
    case 'add_text':
      return <AddTextForm session={session} onSuccess={handleSuccess} onCancel={onCancel} />;
    case 'add_title_card':
      return <AddTitleCardForm session={session} onSuccess={handleSuccess} onCancel={onCancel} />;
    case 'add_captions':
      return <AddCaptionsForm session={session} onSuccess={handleSuccess} onCancel={onCancel} />;
    case 'transition':
      return <TransitionForm session={session} onSuccess={handleSuccess} onCancel={onCancel} />;
    case 'render':
      return <RenderForm session={session} onSuccess={handleSuccess} onCancel={onCancel} />;
    case 'highlight_reel':
      return <HighlightReelForm session={session} onSuccess={handleSuccess} onCancel={onCancel} />;
    case 'silence_remove':
      return <SilenceRemoveForm session={session} onSuccess={handleSuccess} onCancel={onCancel} />;
    case 'chroma_key':
      return <ChromaKeyForm session={session} onSuccess={handleSuccess} onCancel={onCancel} />;
    default:
      return <div className="placeholder">No form for "{name}".</div>;
  }
}
