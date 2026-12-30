import { useEffect, useRef, useState } from 'react';
import type { Verb } from '../lib/verbs.js';
import type { Composition } from '../types.js';
import { Choice } from './Choice.js';

const SHAPES = [
  { label: '16:9', ratio: 16 / 9 },
  { label: '9:16', ratio: 9 / 16 },
  { label: '1:1', ratio: 1 },
  { label: '4:5', ratio: 4 / 5 },
] as const;
export const OUTPUT_FILLS = [
  {
    label: 'Fill frame',
    fit: 'cover',
    hint: 'Clips fill the frame and the overflow is cropped. Pick the part that shows in each clip’s Framing.',
  },
  {
    label: 'Show all',
    fit: 'contain',
    hint: 'Clips show whole, with bars where their shape differs.',
  },
  {
    label: 'Blurred fill',
    fit: 'blur',
    hint: 'A blurred, darkened copy fills the space around the sharp picture.',
  },
] as const;

const LOUDNESS = [
  { label: 'Off', targetLufs: null },
  { label: '-14 LUFS', targetLufs: -14 },
  { label: '-16 LUFS', targetLufs: -16 },
] as const;

type ShapeLabel = (typeof SHAPES)[number]['label'];
type FillLabel = (typeof OUTPUT_FILLS)[number]['label'];

/** The choices that differ from the timeline. */
interface Picked {
  shape?: string;
  fill?: FillLabel;
  loudness?: string;
}

/** The loudness choices, plus the timeline's own value when it was set to
 *  another one (CLI or agent), so Apply never turns it off by accident. */
function loudnessOptions(current: number | null): { label: string; targetLufs: number | null }[] {
  const options: { label: string; targetLufs: number | null }[] = [...LOUDNESS];
  if (current !== null && !options.some((o) => o.targetLufs === current)) {
    options.push({ label: `${current} LUFS`, targetLufs: current });
  }
  return options;
}

/** The preset a canvas matches (presets round the long side to even pixels). */
function shapeOf(width: number, height: number): ShapeLabel | null {
  return SHAPES.find((s) => Math.abs(width / height - s.ratio) < 0.01)?.label ?? null;
}

function fillOf(fit: Composition['fit']): FillLabel {
  return OUTPUT_FILLS.find((f) => f.fit === fit)?.label ?? 'Show all';
}

/**
 * The timeline's Output button and its panel: the canvas shape (16:9, 9:16,
 * 1:1, 4:5), how clips fill it, and the loudness the mp4 export normalizes to,
 * as one undoable edit (`reframe` + `set_loudness`). What part of each clip
 * shows is set per clip in its inspector.
 */
export function OutputPanel({
  composition,
  busy,
  error,
  onApply,
}: {
  composition: Composition;
  busy: boolean;
  /** The last verb error, shown while the panel is open. */
  error: string | null;
  onApply: (verbs: Verb[]) => Promise<number | null>;
}) {
  const current = shapeOf(composition.width, composition.height);
  // A canvas no preset matches (made with `new --width/--height`) is its own
  // choice, so opening the panel never picks a shape the timeline doesn't have.
  const customSize = current ? null : `${composition.width}×${composition.height}`;
  const startShape: string = current ?? customSize ?? '16:9';
  const shapeChoices: { label: string }[] = customSize
    ? [...SHAPES, { label: customSize }]
    : [...SHAPES];
  const startFill = fillOf(composition.fit);
  const currentLufs = composition.loudness?.targetLufs ?? null;
  const loudnessChoices = loudnessOptions(currentLufs);
  const startLoudness = loudnessChoices.find((o) => o.targetLufs === currentLufs)?.label ?? 'Off';
  const [open, setOpen] = useState(false);
  // Only what was picked is kept: the rest follows the timeline, which an undo or an
  // agent can change while the panel is open.
  const [picked, setPicked] = useState<Picked>({});
  const pick = (choice: Picked) => setPicked((before) => ({ ...before, ...choice }));
  const shape = picked.shape ?? startShape;
  const fill = picked.fill ?? startFill;
  const loudness = picked.loudness ?? startLoudness;
  const selectedFill = OUTPUT_FILLS.find((option) => option.label === fill);
  const [note, setNote] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const root = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const onPointer = (e: PointerEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointerdown', onPointer);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onPointer);
    };
  }, [open]);

  const toggle = () => {
    // Opening starts from the timeline as it is now, not the last unapplied pick.
    if (!open) setPicked({});
    setOpen((o) => !o);
    setNote(null);
    setFailed(false);
  };

  const apply = async () => {
    setNote(null);
    setFailed(false);
    const fit = selectedFill?.fit;
    const targetLufs = loudnessChoices.find((o) => o.label === loudness)?.targetLufs ?? null;
    // Send only what was changed, so a loudness edit never touches the picture.
    const verbs: Verb[] = [];
    if (shape !== startShape || fill !== startFill) {
      verbs.push(
        shape === customSize
          ? { verb: 'reframe', width: composition.width, height: composition.height, fit }
          : { verb: 'reframe', aspect: shape, fit },
      );
    }
    if (targetLufs !== currentLufs) verbs.push({ verb: 'set_loudness', targetLufs });
    if (verbs.length === 0) {
      setNote('Nothing to change: the timeline is already set this way.');
      return;
    }
    const applied = await onApply(verbs);
    if (applied === null) setFailed(true);
    else if (applied === 0) setNote('Nothing to change: the timeline is already set this way.');
    else setOpen(false);
  };

  return (
    <div className="cap-root" ref={root}>
      <button
        type="button"
        className="btn-secondary cap-btn"
        aria-expanded={open}
        onClick={toggle}
        title="Output shape: 16:9, vertical 9:16, square or 4:5"
      >
        Output {current ?? `${composition.width}×${composition.height}`}
      </button>
      {open ? (
        <div className="cap-panel" role="dialog" aria-label="Output">
          <Choice
            label="Shape"
            options={shapeChoices}
            value={shape}
            onChange={(label) => pick({ shape: label === startShape ? undefined : label })}
          />
          <Choice
            label="Fill"
            options={OUTPUT_FILLS}
            value={fill}
            onChange={(label) => pick({ fill: label === startFill ? undefined : label })}
          />
          <Choice
            label="Loudness"
            options={loudnessChoices}
            value={loudness}
            onChange={(label) => pick({ loudness: label === startLoudness ? undefined : label })}
          />
          <p className="form-hint">
            {selectedFill?.hint} Loudness evens out the mp4's volume: -14 suits YouTube, Shorts,
            Reels and TikTok, -16 podcasts. Undo restores the old settings.
          </p>
          {failed && error ? <div className="form-error">{error}</div> : null}
          {note ? <p className="form-hint">{note}</p> : null}
          <button
            type="button"
            className="btn-primary"
            disabled={busy}
            onClick={() => void apply()}
          >
            Apply
          </button>
        </div>
      ) : null}
    </div>
  );
}
