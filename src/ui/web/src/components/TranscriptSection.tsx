import { useCallback, useEffect, useRef, useState } from 'react';
import type { BottomVideo } from '../lib/composition.js';
import { isTimelineId, MAIN_TIMELINE, withTimeline } from '../lib/timelines.js';
import type { Verb } from '../lib/verbs.js';
import type { MediaClip } from '../types.js';
import { Slider } from './FramingSection.js';

const SHORT_LAYOUTS = [
  { layout: 'crop', label: 'Crop' },
  { layout: 'blur', label: 'Blurred fill' },
  { layout: 'split', label: 'Split screen' },
] as const;

/** Mirrors ClipTranscript in src/timeline/transcript.ts. */
interface ClipWord {
  index: number;
  text: string;
  startSec: number;
  endSec: number;
}

interface ClipTranscript {
  words: ClipWord[];
  retakes: { fromIndex: number; toIndex: number; text: string }[];
  transcriptId: string;
}

/**
 * Edit a media clip by its words: transcribe on request (the local whisper.cpp
 * is optional, so its setup message shows here when it's missing), click a word
 * to move the playhead, shift-click to select a range, then cut it or make a
 * short of it. Phrases said twice in a row are marked and can all be cut at
 * once. Every cut is one undoable edit through the verb layer.
 */
export function TranscriptSection({
  timeline,
  clip,
  cameras,
  busy,
  nextShortId,
  onApply,
  onMakeShort,
  onSeek,
}: {
  /** The timeline the clip is on, which a short is cut from. */
  timeline: string;
  clip: MediaClip;
  cameras: BottomVideo[];
  busy: boolean;
  /** A name no timeline uses yet, offered for a new short. */
  nextShortId: string;
  onApply: (verbs: Verb[]) => Promise<number | null>;
  onMakeShort: (id: string, verb: Verb) => Promise<string | null>;
  onSeek: (sec: number) => void;
}) {
  const [transcript, setTranscript] = useState<ClipTranscript | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [anchor, setAnchor] = useState<number | null>(null);
  const [focus, setFocus] = useState<number | null>(null);
  // null until the name is edited, so the offered name follows the timelines.
  const [shortName, setShortName] = useState<string | null>(null);
  const [shortX, setShortX] = useState(0.5);
  const [layout, setLayout] = useState<(typeof SHORT_LAYOUTS)[number]['layout']>('crop');
  const [camera, setCamera] = useState<string | null>(null);
  const [offset, setOffset] = useState('0.00');
  const [shortError, setShortError] = useState<string | null>(null);
  const shortAlert = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (shortError) shortAlert.current?.scrollIntoView({ block: 'nearest' });
  }, [shortError]);
  // Set once the transcript has been asked for; `latest` numbers requests so a
  // response for an older clip window is dropped instead of shown.
  const wanted = useRef(false);
  const latest = useRef(0);

  const load = useCallback(async () => {
    wanted.current = true;
    const request = ++latest.current;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(
        withTimeline(`/api/timeline/transcript/${encodeURIComponent(clip.id)}`, timeline),
      );
      const json = (await res.json()) as ClipTranscript & { error?: string };
      if (request !== latest.current) return;
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      setTranscript(json);
    } catch (err) {
      if (request === latest.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (request === latest.current) setLoading(false);
    }
  }, [clip.id, timeline]);

  // A cut or trim changes the clip's window: reload a transcript that was asked
  // for, even one still loading (its response is then dropped as outdated). The
  // old words' times and indices no longer match, so they go until it's back.
  const windowKey = `${clip.startSec}:${clip.sourceInSec}:${clip.sourceOutSec}`;
  useEffect(() => {
    if (windowKey && wanted.current) {
      setTranscript(null);
      setAnchor(null);
      setFocus(null);
      void load();
    }
  }, [windowKey, load]);

  const from = anchor !== null && focus !== null ? Math.min(anchor, focus) : null;
  const to = anchor !== null && focus !== null ? Math.max(anchor, focus) : null;
  const words = transcript?.words ?? [];
  const retakes = transcript?.retakes ?? [];
  const selectedCount =
    from === null || to === null ? 0 : words.filter((w) => w.index >= from && w.index <= to).length;
  const inRetake = (index: number): boolean =>
    retakes.some((r) => index >= r.fromIndex && index <= r.toIndex);
  const name = shortName ?? nextShortId;
  const bottomPath =
    camera === null && cameras.length === 1
      ? cameras[0]?.path
      : cameras.find(({ path }) => path === camera)?.path;
  const offsetSec = Number(offset);
  const validOffset =
    /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(offset.trim()) && Number.isFinite(offsetSec);
  const splitReady = layout !== 'split' || (bottomPath !== undefined && validOffset);

  const makeShort = async (): Promise<void> => {
    if (from === null || to === null || !transcript || !splitReady) return;
    const id = name.trim();
    if (!isTimelineId(id)) {
      setShortError('Name it with lowercase letters, digits and dashes, like best-1.');
      return;
    }
    if (id === MAIN_TIMELINE || id === timeline) {
      setShortError(`The name "${id}" is reserved. Give the short a name of its own.`);
      return;
    }
    setShortError(null);
    const failure = await onMakeShort(id, {
      verb: 'make_short',
      ranges: [
        { clipId: clip.id, fromIndex: from, toIndex: to, transcriptId: transcript.transcriptId },
      ],
      source: timeline,
      layout,
      ...(layout !== 'blur' && { x: shortX }),
      ...(layout === 'split' && { bottomPath, offsetSec }),
    });
    if (failure) {
      setShortError(failure);
    } else {
      setAnchor(null);
      setFocus(null);
      setShortName(null);
    }
  };

  return (
    <div className="ci-section">
      <div className="ci-section-title">Transcript</div>
      {error ? <div className="form-error">{error}</div> : null}
      {transcript === null ? (
        <>
          <p className="form-hint">
            Transcribe this clip to cut it by its words. The first time takes a while.
          </p>
          <button
            type="button"
            className="btn-secondary"
            disabled={busy || loading}
            onClick={() => void load()}
          >
            {loading ? 'Transcribing…' : 'Show transcript'}
          </button>
        </>
      ) : words.length === 0 ? (
        <p className="form-hint">No speech found in this clip.</p>
      ) : (
        <>
          <div className="ci-transcript">
            {words.map((w) => {
              const selected = from !== null && to !== null && w.index >= from && w.index <= to;
              const cls = `ci-word${selected ? ' is-selected' : inRetake(w.index) ? ' is-retake' : ''}`;
              return (
                <button
                  type="button"
                  key={w.index}
                  className={cls}
                  title={`${w.startSec.toFixed(2)}s`}
                  onClick={(e) => {
                    setShortError(null);
                    if (e.shiftKey && anchor !== null) {
                      setFocus(w.index);
                    } else {
                      setAnchor(w.index);
                      setFocus(w.index);
                    }
                    onSeek(w.startSec);
                  }}
                >
                  {w.text}
                </button>
              );
            })}
          </div>
          {retakes.length > 0 ? (
            <p className="ci-retake-note">
              {retakes.length === 1 ? '1 repeated take' : `${retakes.length} repeated takes`} found:
              “{retakes[0]?.text}”
            </p>
          ) : null}
          <div className="ci-transcript-actions">
            <button
              type="button"
              className="btn-primary"
              disabled={busy || loading || from === null || to === null}
              onClick={async () => {
                if (from === null || to === null) return;
                const applied = await onApply([
                  {
                    verb: 'cut_words',
                    clipId: clip.id,
                    fromIndex: from,
                    toIndex: to,
                    transcriptId: transcript.transcriptId,
                  },
                ]);
                if (applied !== null) {
                  setAnchor(null);
                  setFocus(null);
                }
              }}
            >
              {selectedCount > 0
                ? `Cut ${selectedCount} selected word${selectedCount === 1 ? '' : 's'}`
                : 'Cut selected words'}
            </button>
            {retakes.length > 0 ? (
              <button
                type="button"
                className="btn-secondary"
                disabled={busy || loading}
                onClick={() =>
                  void onApply([
                    {
                      verb: 'remove_retakes',
                      clipId: clip.id,
                      transcriptId: transcript.transcriptId,
                    },
                  ])
                }
              >
                Remove repeated takes
              </button>
            ) : null}
          </div>
          {selectedCount > 0 ? (
            <div className="ci-short" onChange={() => setShortError(null)}>
              <label className="ci-slider">
                <span className="cap-row-label">Short</span>
                <input
                  className="form-input ci-short-name"
                  value={name}
                  aria-label="Name of the new short"
                  spellCheck={false}
                  onChange={(e) => setShortName(e.target.value)}
                />
              </label>
              <fieldset
                className="cap-row ci-layouts"
                aria-label="Short layout"
                disabled={busy || loading}
              >
                {SHORT_LAYOUTS.map((choice) => (
                  <button
                    type="button"
                    key={choice.layout}
                    className={`cap-seg${layout === choice.layout ? ' is-on' : ''}`}
                    data-layout={choice.layout}
                    aria-pressed={layout === choice.layout}
                    onClick={() => {
                      setLayout(choice.layout);
                      setShortError(null);
                    }}
                  >
                    {choice.label}
                  </button>
                ))}
              </fieldset>
              {layout !== 'blur' ? (
                <Slider
                  label={layout === 'split' ? 'Top framing' : 'Left–right'}
                  value={shortX}
                  min={0}
                  max={1}
                  step={0.01}
                  onChange={setShortX}
                  percent
                />
              ) : null}
              {layout === 'split' ? (
                cameras.length === 0 ? (
                  <p className="form-hint">Import a second video above to use split screen.</p>
                ) : (
                  <>
                    <label className="ci-slider">
                      <span className="cap-row-label">Bottom video</span>
                      <select
                        className="form-input ci-short-name"
                        value={bottomPath ?? ''}
                        disabled={busy || loading}
                        onChange={(e) => setCamera(e.target.value)}
                      >
                        <option value="" disabled>
                          Choose a video
                        </option>
                        {cameras.map(({ path, label }) => (
                          <option key={path} value={path} title={path}>
                            {label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="ci-slider">
                      <span className="cap-row-label">Offset (s)</span>
                      <input
                        className="form-input ci-short-name"
                        value={offset}
                        aria-invalid={!validOffset}
                        disabled={busy || loading}
                        onChange={(e) => setOffset(e.target.value)}
                      />
                    </label>
                    {!validOffset ? (
                      <div className="form-error">Enter seconds, such as 0, 0.5 or -0.5.</div>
                    ) : null}
                    <p className="form-hint">
                      Positive offsets start the bottom video later in its recording. Audio and
                      captions come from the top video.
                    </p>
                  </>
                )
              ) : null}
              {shortError ? (
                <div className="form-error" role="alert" ref={shortAlert}>
                  {shortError}
                </div>
              ) : null}
              <button
                type="button"
                className="btn-primary"
                disabled={busy || loading || !splitReady}
                onClick={() => void makeShort()}
              >
                Make short from {selectedCount} word{selectedCount === 1 ? '' : 's'}
              </button>
              <p className="form-hint">
                A 9:16 short of these words with captions, at -14 LUFS, its edges in the pauses. It
                opens when made; Undo there takes it apart.
              </p>
            </div>
          ) : null}
          <p className="form-hint">
            Click a word to move the playhead; shift-click to select a range. Undo restores.
          </p>
        </>
      )}
    </div>
  );
}
