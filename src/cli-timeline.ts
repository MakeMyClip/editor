import { fontFamilyNotes } from './ffmpeg/font.js';
import { appendOp } from './session/store.js';
import {
  CaptionError,
  CaptionStyleNameSchema,
  captionSideMargin,
  DEFAULT_CAPTION_WORDS,
  planCaptions,
} from './timeline/captions.js';
import { isTextCard } from './timeline/cards.js';
import { invalidColorMessage, isColor } from './timeline/color.js';
import {
  buildFrameAtPlan,
  checkExportable,
  clipFraming,
  exportWarnings,
} from './timeline/compile.js';
import {
  AnchorSchema,
  type Clip,
  type Composition,
  clipDuration,
  clipEndSec,
  clipsAtTime,
  compositionDuration,
  drawnText,
  emptyComposition,
  type Fit,
  FitSchema,
  findClip,
  LOUDNESS_MAX_LUFS,
  LOUDNESS_MIN_LUFS,
  makeClipId,
  TargetLufsSchema,
  type TextStyle,
} from './timeline/composition.js';
import { canRedo, canUndo, historyBlockedMessage, isReadableEntry } from './timeline/doc-op-log.js';
import {
  CompositionConflictError,
  deleteTimeline,
  listTimelines,
  mutateComposition,
  NoTimelineError,
  readComposition,
  readDocOpLog,
  redoDocOp,
  resetComposition,
  TimelineIdError,
  undoLastDocOp,
} from './timeline/document-store.js';
import {
  followPicture,
  moveOps,
  type PictureEdit,
  removedRanges,
} from './timeline/follow-picture.js';
import {
  exportInterchange,
  InterchangeFormatSchema,
  interchangeExtension,
  interchangeFormatFor,
} from './timeline/interchange.js';
import {
  buildMediaMap,
  buildMediaRefs,
  type PreparedMedia,
  prepareMedia,
} from './timeline/media-registry.js';
import { applyOps, type CompositionOp, colorClip, mediaClip, textClip } from './timeline/ops.js';
import { measureSpeechLevels } from './timeline/pauses.js';
import { PRESET_CATALOG, PresetNameSchema, planPreset, presetEntry } from './timeline/presets.js';
import {
  planRecipe,
  RECIPE_CATALOG,
  RecipeNameSchema,
  type RecipeRangeName,
  RecipeRangeNameSchema,
  RecipeTimeRangeSchema,
  recipeEntry,
  recipeListing,
  type TimeRange,
} from './timeline/recipes.js';
import {
  AspectSchema,
  type FramingFit,
  FramingFitSchema,
  ownFraming,
  planFraming,
  planReframe,
} from './timeline/reframe.js';
import { reviewCuts } from './timeline/review.js';
import { compileExport, exportTimelines, runPlan } from './timeline/run-plan.js';
import { MAIN_TIMELINE, TimelineIdSchema } from './timeline/schema.js';
import {
  checkShortTimelines,
  hasSplitPicture,
  planShort,
  ShortLayoutSchema,
  type ShortRange,
} from './timeline/shorts.js';
import {
  analyzeSilence,
  DEFAULT_SENSITIVITY,
  detectSilenceGaps,
  SensitivitySchema,
} from './timeline/silence.js';
import { planSplitEdit, SplitEditKindSchema, splitEditOf } from './timeline/split-edit.js';
import {
  needsRecordedRates,
  planTarget,
  recordedFrameRate,
  TARGET_CATALOG,
  TargetNameSchema,
  TargetPositionSchema,
  targetEntry,
} from './timeline/targets.js';
import {
  clipWords,
  findRetakes,
  planWordCutInPauses,
  storedTranscriptForClip,
  timelineOutline,
  transcribeClip,
} from './timeline/transcript.js';
import { DEFAULT_VERB_TRACK as DEFAULT_TRACK, ensureTrack, trackEnd } from './timeline/verbs.js';
import { ingest } from './tools/ingest.js';
import { getWorkspace, newOutputPath, resolveInput } from './workspace.js';

const TIMELINE_HELP = `clip timeline — build and export a non-destructive composition

Every command works on the main timeline unless --timeline <id> names another
(a short made with \`short\` is a timeline of its own). Write --option=VALUE for a
value that looks like an option.

  clip timeline new [--width W --height H --fps F --background C --fit contain|cover|blur]
  clip timeline add-media <path> [<inSec> <outSec>] [--start S] [--track T]
  clip timeline add-text <text> <durationSec> [--start S] [--track T] [--font N --color C --anchor A --background C] [--font-family F --font-weight W] [--outline W[,C] --shadow X,Y[,C] --uppercase]
  clip timeline add-color <durationSec> [--color C] [--start S] [--track T]
  clip timeline transition <afterClipId> [<kind>] [<durationSec>] [--track T]
  clip timeline split-edit <clipId> <L|J|none> [--word N] [--transcript <id>] [--offset S] [--dry-run]
  clip timeline trim <clipId> <inSec> <outSec>
  clip timeline move <clipId> <startSec> [--track T]
  clip timeline split <clipId> <atSec>
  clip timeline remove <clipId>
  clip timeline silence <clipId> [--sensitivity 0..1] [--dry-run]
  clip timeline check [--sheet <output.jpg>]
  clip timeline transcribe [<clipId>] [--sentences] [--from S] [--to S] [--model <model.bin>] [--language <code>]
  clip timeline cut-words <clipId> <fromIndex> <toIndex> [--dry-run] [--transcript <id>]
  clip timeline remove-retakes <clipId> [--dry-run] [--transcript <id>]
  clip timeline captions [<clipId>] [--style bold-yellow|clean-box|word-highlight|sentence-highlight|word-box|one-word] [--words N] [--track T] [--font N --color C --anchor A --background C|none --margin PX] [--font-family F --font-weight W] [--outline W[,C] --shadow X,Y[,C] --uppercase] [--dry-run] [--transcript <id>]
  clip timeline reframe <9:16|1:1|4:5|16:9|WxH> [--fit cover|contain|blur] [--x 0..1] [--y 0..1] [--dry-run]
  clip timeline framing <clipId> [--fit cover|contain|blur|inherit] [--scale 0.1..4] [--x 0..1] [--y 0..1] [--reset]
  clip timeline presets [<name>]
  clip timeline preset <punch-in|push-in|pull-back> <fromSec> <toSec> [--scale N] [--dry-run]
  clip timeline preset name-tag <fromSec> <toSec> --name N [--role R] [--font-family F] [--dry-run]
  clip timeline preset end-card <fromSec> <toSec> --name N [--handle H] [--cta C] [--font-family F] [--dry-run]
  clip timeline preset <hook-title|hook-card> <fromSec> <toSec> --text T [--font-family F] [--dry-run]
  clip timeline recipe <talking-head|explainer|word-pop> [--hook F-T] [--key F-T] [--reveal F-T] [--tag F-T] --end-card SEC --name N [--role R] [--handle H] [--cta C] [--font-family F] [--dry-run]
  clip timeline loudness <-14|-16|LUFS|off>
  clip timeline targets [tiktok|reels|shorts|youtube]
  clip timeline target <tiktok|reels|shorts|youtube> [--x 0..1] [--dry-run]
  clip timeline short <id> <clipId> <from> <to> [<clipId> <from> <to> …] [--source T] [--aspect 9:16|1:1|4:5|16:9] [--layout crop|blur|split] [--bottom <file>] [--offset <seconds>] [--x 0..1] [--y 0..1] [--words N] [--no-captions] [--loudness LUFS|off] [--replace] [--dry-run]
  clip timeline list
  clip timeline delete <id>
  clip timeline show
  clip timeline at <atSec>
  clip timeline frame <atSec> [<output>]
  clip timeline undo
  clip timeline redo
  clip timeline log
  clip timeline export [<output>] [--format mp4|fcpxml|xmeml]
  clip timeline export --all <dir>      (every short, as <dir>/<id>.mp4)
`;

interface CommandArgs {
  /** Most arguments besides the options. */
  maxArgs: number;
  options: string[];
}

/** How often an edit is planned again after another landed first. */
const MAX_EDIT_ATTEMPTS = 8;

const TEXT_LOOK = ['font-family', 'font-weight', 'outline', 'shadow', 'uppercase'];
const TEXT_STYLE = ['font', 'color', 'anchor', 'background', ...TEXT_LOOK];
const CARD_LINES = ['name', 'role', 'handle', 'cta', 'font-family'];

/** What each command takes. Every command also takes `--timeline`. */
export const TIMELINE_COMMANDS: Record<string, CommandArgs> = {
  new: { maxArgs: 0, options: ['width', 'height', 'fps', 'background', 'fit'] },
  'add-media': { maxArgs: 3, options: ['start', 'track'] },
  'add-text': { maxArgs: 2, options: ['start', 'track', ...TEXT_STYLE] },
  'add-color': { maxArgs: 1, options: ['color', 'start', 'track'] },
  transition: { maxArgs: 3, options: ['track'] },
  'split-edit': { maxArgs: 2, options: ['word', 'transcript', 'offset', 'dry-run'] },
  trim: { maxArgs: 3, options: [] },
  move: { maxArgs: 2, options: ['track'] },
  split: { maxArgs: 2, options: [] },
  remove: { maxArgs: 1, options: [] },
  silence: { maxArgs: 1, options: ['sensitivity', 'dry-run'] },
  check: { maxArgs: 0, options: ['sheet'] },
  transcribe: { maxArgs: 1, options: ['sentences', 'from', 'to', 'model', 'language'] },
  'cut-words': { maxArgs: 3, options: ['dry-run', 'transcript'] },
  'remove-retakes': { maxArgs: 1, options: ['dry-run', 'transcript'] },
  captions: {
    maxArgs: 1,
    options: ['style', 'words', 'track', 'transcript', 'margin', ...TEXT_STYLE, 'dry-run'],
  },
  reframe: { maxArgs: 1, options: ['fit', 'x', 'y', 'dry-run'] },
  framing: { maxArgs: 1, options: ['fit', 'scale', 'x', 'y', 'reset'] },
  presets: { maxArgs: 1, options: [] },
  preset: { maxArgs: 3, options: ['scale', 'text', ...CARD_LINES, 'dry-run'] },
  recipe: {
    maxArgs: 1,
    options: [...RecipeRangeNameSchema.options, 'end-card', ...CARD_LINES, 'dry-run'],
  },
  loudness: { maxArgs: 1, options: [] },
  targets: { maxArgs: 1, options: [] },
  target: { maxArgs: 1, options: ['x', 'dry-run'] },
  short: {
    maxArgs: Number.POSITIVE_INFINITY,
    options: [
      'source',
      'aspect',
      'layout',
      'bottom',
      'offset',
      'x',
      'y',
      'words',
      'no-captions',
      'loudness',
      'replace',
      'dry-run',
    ],
  },
  list: { maxArgs: 0, options: [] },
  delete: { maxArgs: 1, options: [] },
  show: { maxArgs: 0, options: [] },
  at: { maxArgs: 1, options: [] },
  frame: { maxArgs: 2, options: [] },
  undo: { maxArgs: 0, options: [] },
  redo: { maxArgs: 0, options: [] },
  log: { maxArgs: 0, options: [] },
  export: { maxArgs: 1, options: ['all', 'format'] },
};

/** Flags that take no value, so they don't swallow the next argument. */
const BOOLEAN_FLAGS = new Set([
  'all',
  'dry-run',
  'help',
  'reset',
  'no-captions',
  'replace',
  'sentences',
  'uppercase',
]);

interface GivenOption {
  name: string;
  /** Undefined for a flag that takes no value, or when the arguments end first. */
  value: string | undefined;
  /** Written as `--name=value`. */
  isLiteral: boolean;
}

interface Parsed {
  positional: string[];
  options: GivenOption[];
  flags: Record<string, string>;
}

function parseArgs(args: string[]): Parsed {
  const positional: string[] = [];
  const options: GivenOption[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const equals = arg.indexOf('=');
    if (equals !== -1) {
      options.push({ name: arg.slice(2, equals), value: arg.slice(equals + 1), isLiteral: true });
      continue;
    }
    const name = arg.slice(2);
    const value = BOOLEAN_FLAGS.has(name) ? undefined : args[++i];
    options.push({ name, value, isLiteral: false });
  }
  const flags = Object.fromEntries(options.map((o) => [o.name, o.value ?? 'true']));
  return { positional, options, flags };
}

/** The command's lines in the help, as a usage message. */
function commandUsage(command: string): string {
  const prefix = `  clip timeline ${command}`;
  const lines = TIMELINE_HELP.split('\n')
    .filter((line) => line === prefix || line.startsWith(`${prefix} `))
    .map((line) => line.trim());
  return `Usage: ${lines.join('\n       ')}`;
}

/**
 * Refuse what the command doesn't take, before it changes anything. A mistyped
 * option would otherwise be dropped, and an option left without its value takes
 * the next argument, so either one can turn a `--dry-run` into an edit.
 */
function checkArgs(command: string, { positional, options }: Parsed): void {
  const known = Object.hasOwn(TIMELINE_COMMANDS, command) ? TIMELINE_COMMANDS[command] : undefined;
  if (!known) return;
  const usage = commandUsage(command);
  for (const { name, value, isLiteral } of options) {
    if (name !== 'timeline' && !known.options.includes(name)) {
      throw new Error(`Unknown ${command} option "--${name}". ${usage}`);
    }
    if (BOOLEAN_FLAGS.has(name)) {
      if (isLiteral) throw new Error(`--${name} takes no value. ${usage}`);
      continue;
    }
    const looksLikeOption = !isLiteral && /^-(?:-|[a-z])\S*$/i.test(value ?? '');
    if (looksLikeOption || !value?.trim()) {
      const hint = looksLikeOption ? ` Use --${name}=VALUE for one that looks like an option.` : '';
      throw new Error(`--${name} needs a value.${hint} ${usage}`);
    }
  }
  const extra = positional[known.maxArgs];
  if (extra !== undefined) {
    throw new Error(`Unexpected argument "${extra}". ${usage}`);
  }
}

/** Point a name that isn't laid with `preset` to the command that takes it. */
function checkPresetName(name: string): void {
  const own = presetEntry(name);
  if (own?.status === 'own-command') throw new Error(`${own.name}: ${own.lowersTo}`);
  if (recipeEntry(name)) {
    throw new Error(
      `${name} is a recipe: run clip timeline recipe ${name} (see clip timeline presets ${name}).`,
    );
  }
}

function out(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function num(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  if (Number.isNaN(n)) throw new Error(`Expected a number, got "${value}".`);
  return n;
}

/** A number flag, or undefined when the flag wasn't given. */
function optionalNum(name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (value.trim() === '' || Number.isNaN(n)) throw new Error(`--${name} needs a number.`);
  return n;
}

function colorFlag(name: string, value: string | undefined): string | undefined {
  if (value === undefined || isColor(value)) return value;
  throw new Error(`--${name} ${invalidColorMessage(value)}`);
}

function fitFlag(value: string | undefined): Fit | undefined {
  if (value === undefined) return undefined;
  const parsed = FitSchema.safeParse(value);
  if (!parsed.success) throw new Error(`--fit must be cover, contain or blur, got "${value}".`);
  return parsed.data;
}

function framingFitFlag(value: string | undefined): FramingFit | undefined {
  if (value === undefined) return undefined;
  const parsed = FramingFitSchema.safeParse(value);
  if (!parsed.success)
    throw new Error(`--fit must be cover, contain, blur or inherit, got "${value}".`);
  return parsed.data;
}

function timelineId(value: string): string {
  const parsed = TimelineIdSchema.safeParse(value);
  if (!parsed.success) {
    throw new TimelineIdError(
      `Invalid timeline id "${value}". ${parsed.error.issues[0]?.message ?? ''}`.trim(),
    );
  }
  return parsed.data;
}

/** Timeline time as m:ss, or h:mm:ss from an hour. */
function clock(sec: number): string {
  const whole = Math.floor(sec);
  const s = String(whole % 60).padStart(2, '0');
  const m = Math.floor(whole / 60) % 60;
  const h = Math.floor(whole / 3600);
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

function wordIndex(value: string | undefined): number {
  const n = Number(value);
  if (value === undefined || value.trim() === '' || !Number.isInteger(n) || n < 0) {
    throw new Error(`A word index is a whole number from 0, got "${value}".`);
  }
  return n;
}

/** A recipe's range flag, `<fromSec>-<toSec>` such as `0.3-2.85`. */
function rangeFlag(range: RecipeRangeName, value: string): TimeRange {
  const match = /^(\d+(?:\.\d*)?|\.\d+)\s*-\s*(\d+(?:\.\d*)?|\.\d+)$/.exec(value.trim());
  const parsed = RecipeTimeRangeSchema.safeParse(
    match && { fromSec: Number(match[1]), toSec: Number(match[2]) },
  );
  if (parsed.success) return parsed.data;
  throw new Error(`--${range} takes <fromSec>-<toSec>, such as 0.3-2.85, got "${value}".`);
}

/** `off`, or a loudness target within the export's range. */
function loudnessValue(value: string, usage: string): number | null {
  if (value === 'off') return null;
  const parsed = TargetLufsSchema.safeParse(Number(value));
  if (!parsed.success) {
    throw new Error(
      `Loudness must be off or a LUFS value from ${LOUDNESS_MIN_LUFS} to ${LOUDNESS_MAX_LUFS}, got "${value}". ${usage}`,
    );
  }
  return parsed.data;
}

/** `--font-family` and `--font-weight`, checked, as text style fields. */
function fontFlags(flags: Record<string, string>): Pick<TextStyle, 'fontFamily' | 'fontWeight'> {
  const face: Pick<TextStyle, 'fontFamily' | 'fontWeight'> = {};
  if (flags['font-family']) face.fontFamily = flags['font-family'];
  const weight = optionalNum('font-weight', flags['font-weight']);
  if (weight !== undefined) {
    if (!Number.isInteger(weight) || weight < 100 || weight > 900) {
      throw new Error(
        `--font-weight must be a whole number from 100 to 900 (700 is bold), got "${flags['font-weight']}".`,
      );
    }
    face.fontWeight = weight;
  }
  return face;
}

/** `--outline W[,COLOR]`, `--shadow X,Y[,COLOR]` and `--uppercase`; colors default to black. */
function lookFlags(
  flags: Record<string, string>,
): Pick<TextStyle, 'outline' | 'shadow' | 'uppercase'> {
  const look: Pick<TextStyle, 'outline' | 'shadow' | 'uppercase'> = {};
  const whole = (flag: string, value: string | undefined, min: number, max: number): number => {
    const n = Number(value);
    if (!value?.trim() || !Number.isInteger(n) || n < min || n > max) {
      throw new Error(`--${flag} takes whole numbers from ${min} to ${max}, got "${flags[flag]}".`);
    }
    return n;
  };
  const fields = (flag: string, count: number, usage: string): string[] => {
    const parts = (flags[flag] ?? '').split(',');
    if (!flags[flag]?.trim() || parts.length < count || parts.length > count + 1) {
      throw new Error(`--${flag} takes ${usage}, got "${flags[flag]}".`);
    }
    return parts;
  };
  if (flags.outline !== undefined) {
    const [width, color] = fields('outline', 1, 'a width and an optional color (6 or 6,black)');
    look.outline = {
      width: whole('outline', width, 1, 40),
      color: colorFlag('outline', color) ?? 'black',
    };
  }
  if (flags.shadow !== undefined) {
    const [x, y, color] = fields(
      'shadow',
      2,
      'x,y offsets and an optional color (4,4 or 4,4,black)',
    );
    look.shadow = {
      x: whole('shadow', x, -100, 100),
      y: whole('shadow', y, -100, 100),
      color: colorFlag('shadow', color) ?? 'black',
    };
  }
  if (flags.uppercase) look.uppercase = true;
  return look;
}

/** A short, human-readable label for a clip (for `show` / `at`). */
function clipLabel(clip: Clip): string {
  switch (clip.kind) {
    case 'media':
      return clip.mediaId;
    case 'text':
      return clip.text.length > 30 ? `${clip.text.slice(0, 30)}…` : clip.text;
    case 'color':
      return clip.color;
  }
}

/** Make an edit to the picture with the text over it following, and report
 *  both. A dry run plans the same and changes nothing. */
async function editPicture(
  comp: Composition,
  edit: PictureEdit,
  opts: { timeline: string; isDryRun?: boolean },
): Promise<{ rev?: number; text?: Record<string, number>; warnings: string[] }> {
  const follow = await followPicture(comp, applyOps(comp, edit.ops), [edit], async (doc, clipId) =>
    storedTranscriptForClip(doc, clipId, await buildMediaMap()),
  );
  const { moved, shortened, removed, warnings } = follow;
  const report = {
    ...(follow.ops.length > 0 ? { text: { moved, shortened, removed: removed.length } } : {}),
    warnings,
  };
  if (opts.isDryRun) return report;
  // Planned from `comp`, outside the write lock; reject if the doc moved since.
  const doc = await mutateComposition([...edit.ops, ...follow.ops], {
    expectedBaseRev: comp.rev,
    timeline: opts.timeline,
  });
  return { ...report, rev: doc.rev };
}

/** `editPicture` for ops that hold for whatever the document is when they land:
 *  planned again when another edit lands first. */
async function editClip(
  op: CompositionOp | ((comp: Composition) => CompositionOp[]),
  timeline: string,
): Promise<{ text?: Record<string, number>; warnings: string[] }> {
  for (let attempt = 1; ; attempt++) {
    try {
      const comp = await readComposition(timeline);
      const ops = typeof op === 'function' ? op(comp) : [op];
      return await editPicture(comp, { ops }, { timeline });
    } catch (err) {
      if (!(err instanceof CompositionConflictError) || attempt === MAX_EDIT_ATTEMPTS) throw err;
    }
  }
}

/** `{ warnings }` for a report, left out when there are none. */
function warned(warnings: string[]): { warnings?: string[] } {
  return warnings.length > 0 ? { warnings } : {};
}

export async function runTimeline(args: string[]): Promise<void> {
  const parsed = parseArgs(args);
  const [sub, ...positional] = parsed.positional;
  const { flags } = parsed;
  if (sub === undefined || sub === 'help' || sub === '-h' || flags.help) {
    process.stdout.write(TIMELINE_HELP);
    return;
  }
  // First, since a preset with a command of its own takes that command's options.
  if (sub === 'preset') checkPresetName(positional[0] ?? '');
  checkArgs(sub, { ...parsed, positional });
  const timeline = flags.timeline !== undefined ? timelineId(flags.timeline) : MAIN_TIMELINE;

  switch (sub) {
    case 'new': {
      const comp = await resetComposition(
        emptyComposition({
          width: flags.width ? num(flags.width, 1920) : undefined,
          height: flags.height ? num(flags.height, 1080) : undefined,
          fps: flags.fps ? num(flags.fps, 30) : undefined,
          background: colorFlag('background', flags.background),
          fit: fitFlag(flags.fit),
        }),
        timeline,
      );
      out({
        created: true,
        timeline,
        width: comp.width,
        height: comp.height,
        fps: comp.fps,
        fit: comp.fit,
      });
      return;
    }

    case 'add-media': {
      const [path, inSec, outSec] = positional;
      if (!path) throw new Error('Usage: clip timeline add-media <path> [<inSec> <outSec>]');
      const resolved = resolveInput(path);
      const result = await ingest({ path: resolved });
      await appendOp({
        tool: 'ingest',
        args: { path: resolved },
        result: result as unknown as Record<string, unknown>,
      });

      const trackId = flags.track || DEFAULT_TRACK;
      const comp = await readComposition(timeline);
      const start = flags.start !== undefined ? num(flags.start, 0) : trackEnd(comp, trackId);
      const clip = mediaClip({
        id: makeClipId(),
        mediaId: result.mediaId,
        sourceInSec: num(inSec, 0),
        sourceOutSec: num(outSec, result.ref.durationSec),
        startSec: start,
      });
      await mutateComposition([...ensureTrack(comp, trackId), { op: 'addClip', trackId, clip }], {
        timeline,
      });
      out({ added: 'media', clipId: clip.id, mediaId: result.mediaId, trackId, startSec: start });
      return;
    }

    case 'add-text': {
      const [text, duration] = positional;
      if (!text || duration === undefined) {
        throw new Error('Usage: clip timeline add-text <text> <durationSec>');
      }
      const trackId = flags.track || DEFAULT_TRACK;
      const comp = await readComposition(timeline);
      const start = flags.start !== undefined ? num(flags.start, 0) : trackEnd(comp, trackId);
      const style: Record<string, unknown> = {};
      if (flags.font) style.fontSize = num(flags.font, 48);
      if (flags.color) style.color = flags.color;
      if (flags.background) style.background = flags.background;
      if (flags.anchor) style.anchor = flags.anchor;
      const face = fontFlags(flags);
      const look = lookFlags(flags);
      Object.assign(style, face, look);
      const clip = textClip({
        id: makeClipId(),
        text,
        durationSec: num(duration, 2),
        startSec: start,
        style,
      });
      await mutateComposition([...ensureTrack(comp, trackId), { op: 'addClip', trackId, clip }], {
        timeline,
      });
      const notes = fontFamilyNotes({ family: face.fontFamily, weight: face.fontWeight }, [
        drawnText(text, look),
      ]);
      out({
        added: 'text',
        clipId: clip.id,
        trackId,
        startSec: start,
        ...(notes.length > 0 ? { warnings: notes } : {}),
      });
      return;
    }

    case 'add-color': {
      const [duration] = positional;
      if (duration === undefined) throw new Error('Usage: clip timeline add-color <durationSec>');
      const trackId = flags.track || DEFAULT_TRACK;
      const comp = await readComposition(timeline);
      const start = flags.start !== undefined ? num(flags.start, 0) : trackEnd(comp, trackId);
      const clip = colorClip({
        id: makeClipId(),
        color: colorFlag('color', flags.color),
        durationSec: num(duration, 2),
        startSec: start,
      });
      await mutateComposition([...ensureTrack(comp, trackId), { op: 'addClip', trackId, clip }], {
        timeline,
      });
      out({ added: 'color', clipId: clip.id, trackId, startSec: start });
      return;
    }

    case 'transition': {
      const [afterClipId, kind, duration] = positional;
      if (!afterClipId)
        throw new Error('Usage: clip timeline transition <afterClipId> [<kind>] [<durationSec>]');
      const trackId = flags.track || DEFAULT_TRACK;
      await mutateComposition(
        [
          {
            op: 'addTransition',
            trackId,
            transition: {
              afterClipId,
              kind: (kind as never) ?? 'fade',
              durationSec: num(duration, 1),
            },
          },
        ],
        { timeline },
      );
      out({ added: 'transition', afterClipId, kind: kind ?? 'fade', trackId });
      return;
    }

    case 'trim': {
      const [clipId, inSec, outSec] = positional;
      if (!clipId || inSec === undefined || outSec === undefined) {
        throw new Error('Usage: clip timeline trim <clipId> <inSec> <outSec>');
      }
      const range = { sourceInSec: num(inSec, 0), sourceOutSec: num(outSec, 0) };
      const { text, warnings } = await editClip({ op: 'setTrim', clipId, ...range }, timeline);
      out({ trimmed: clipId, ...range, text, ...warned(warnings) });
      return;
    }

    case 'move': {
      const [clipId, startSec] = positional;
      if (!clipId || startSec === undefined)
        throw new Error('Usage: clip timeline move <clipId> <startSec>');
      const start = num(startSec, 0);
      const toTrackId = flags.track || undefined;
      const { text, warnings } = await editClip(
        (comp) => moveOps(comp, { clipId, startSec: start, toTrackId }),
        timeline,
      );
      out({ moved: clipId, startSec: start, trackId: toTrackId, text, ...warned(warnings) });
      return;
    }

    case 'split': {
      const [clipId, atSec] = positional;
      if (!clipId || atSec === undefined)
        throw new Error('Usage: clip timeline split <clipId> <atSec>');
      const newClipId = makeClipId();
      await mutateComposition([{ op: 'splitClip', clipId, atSec: num(atSec, 0), newClipId }], {
        timeline,
      });
      out({ split: clipId, into: [clipId, newClipId], atSec: num(atSec, 0) });
      return;
    }

    case 'remove': {
      const [clipId] = positional;
      if (!clipId) throw new Error('Usage: clip timeline remove <clipId>');
      const { text, warnings } = await editClip({ op: 'removeClip', clipId }, timeline);
      out({ removed: clipId, text, ...warned(warnings) });
      return;
    }

    case 'silence': {
      const [clipId] = positional;
      if (!clipId) {
        throw new Error('Usage: clip timeline silence <clipId> [--sensitivity 0..1] [--dry-run]');
      }
      const parsed = SensitivitySchema.safeParse(num(flags.sensitivity, DEFAULT_SENSITIVITY));
      if (!parsed.success) {
        throw new Error(`--sensitivity must be between 0 and 1, got "${flags.sensitivity}".`);
      }
      const sensitivity = parsed.data;
      const comp = await readComposition(timeline);
      const cut = await analyzeSilence(comp, clipId, { media: await buildMediaMap(), sensitivity });
      const report = {
        clipId,
        sensitivity,
        silenceCount: cut.silenceCount,
        removedSec: cut.removedSec,
        keepRegions: cut.keepRegions,
      };
      if (cut.op?.op !== 'silenceCut') {
        out({ ...report, applied: false, message: 'No silence to remove at this sensitivity.' });
        return;
      }
      const { rev, text, warnings } = await editPicture(
        comp,
        { ops: [cut.op], silence: removedRanges(comp, cut.op) },
        { timeline, isDryRun: Boolean(flags['dry-run']) },
      );
      if (flags['dry-run']) {
        out({ ...report, applied: false, dryRun: true, text, ...warned(warnings) });
        return;
      }
      const clipIds = [clipId, ...cut.op.newClipIds];
      out({ ...report, applied: true, clipIds, text, rev, ...warned(warnings) });
      return;
    }

    case 'reframe': {
      const [shape] = positional;
      if (!shape) {
        throw new Error(
          'Usage: clip timeline reframe <9:16|1:1|4:5|16:9|WxH> [--fit cover|contain|blur] [--x 0..1] [--y 0..1] [--dry-run]',
        );
      }
      const aspect = AspectSchema.safeParse(shape);
      const size = /^(\d+)x(\d+)$/.exec(shape);
      if (!aspect.success && !size) {
        throw new Error(`Unknown shape "${shape}": use 9:16, 1:1, 4:5, 16:9 or WIDTHxHEIGHT.`);
      }
      const comp = await readComposition(timeline);
      const plan = planReframe(comp, {
        ...(aspect.success
          ? { aspect: aspect.data }
          : { width: Number(size?.[1]), height: Number(size?.[2]) }),
        fit: fitFlag(flags.fit),
        x: optionalNum('x', flags.x),
        y: optionalNum('y', flags.y),
      });
      const report = { canvas: plan.canvas, clipIds: plan.clipIds };
      if (flags['dry-run'] || plan.ops.length === 0) {
        out({ ...report, applied: false, ...(flags['dry-run'] ? { dryRun: true } : {}) });
        return;
      }
      const doc = await mutateComposition(plan.ops, { expectedBaseRev: comp.rev, timeline });
      out({ ...report, applied: true, rev: doc.rev });
      return;
    }

    case 'framing': {
      const [clipId] = positional;
      if (!clipId) {
        throw new Error(
          'Usage: clip timeline framing <clipId> [--fit cover|contain|blur|inherit] [--scale 0.1..4] [--x 0..1] [--y 0..1] [--reset]',
        );
      }
      const comp = await readComposition(timeline);
      const ops = planFraming(comp, {
        clipId,
        fit: framingFitFlag(flags.fit),
        scale: optionalNum('scale', flags.scale),
        x: optionalNum('x', flags.x),
        y: optionalNum('y', flags.y),
        reset: flags.reset === 'true',
      });
      if (ops.length === 0) {
        out({ clipId, applied: false, message: 'Nothing to change.' });
        return;
      }
      const doc = await mutateComposition(ops, { expectedBaseRev: comp.rev, timeline });
      const framed = findClip(doc, clipId);
      out({
        clipId,
        applied: true,
        framing: framed ? clipFraming(doc, framed.clip) : undefined,
        rev: doc.rev,
      });
      return;
    }

    case 'presets': {
      const [name] = positional;
      if (name === undefined) {
        out({
          presets: PRESET_CATALOG.map(({ name, status, summary }) => ({ name, status, summary })),
          recipes: RECIPE_CATALOG.map(({ name, summary }) => ({ name, summary })),
          more: 'clip timeline presets <name> shows when to use one, its rule and defaults; for a recipe, its beats and what it takes.',
        });
        return;
      }
      const recipe = recipeEntry(name);
      if (recipe) {
        out(recipeListing(recipe));
        return;
      }
      const entry = presetEntry(name);
      if (!entry) {
        throw new Error(
          `No preset "${name}". Presets: ${PRESET_CATALOG.map((p) => p.name).join(', ')}. Recipes: ${RECIPE_CATALOG.map((r) => r.name).join(', ')}.`,
        );
      }
      out(entry);
      return;
    }

    case 'preset': {
      const [name, fromArg, toArg] = positional;
      const usage =
        'Usage: clip timeline preset <punch-in|push-in|pull-back> <fromSec> <toSec> [--scale N] [--dry-run], or name-tag <fromSec> <toSec> --name N [--role R], or end-card <fromSec> <toSec> --name N [--handle H] [--cta C], or <hook-title|hook-card> <fromSec> <toSec> --text T (cards and hooks also take --font-family F)';
      const preset = PresetNameSchema.safeParse(name);
      if (!preset.success || fromArg === undefined || toArg === undefined) {
        throw new Error(usage);
      }
      const comp = await readComposition(timeline);
      const media = isTextCard(preset.data) ? undefined : await buildMediaMap();
      const plan = await planPreset(
        comp,
        {
          preset: preset.data,
          fromSec: num(fromArg, Number.NaN),
          toSec: num(toArg, Number.NaN),
          scale: optionalNum('scale', flags.scale),
          name: flags.name,
          role: flags.role,
          handle: flags.handle,
          cta: flags.cta,
          text: flags.text,
          fontFamily: flags['font-family'],
        },
        async (doc, clipId, aroundSec) => {
          const clip = findClip(doc, clipId)?.clip;
          const info = clip?.kind === 'media' ? media?.get(clip.mediaId) : undefined;
          return info?.hasAudio ? measureSpeechLevels(info.path, aroundSec) : null;
        },
      );
      const { ops: _ops, ...report } = plan;
      if (flags['dry-run']) {
        out({ ...report, applied: false, dryRun: true });
        return;
      }
      // The audio was measured outside the write lock; reject if the doc moved since.
      const doc = await mutateComposition(plan.ops, { expectedBaseRev: comp.rev, timeline });
      out({ ...report, applied: true, rev: doc.rev });
      return;
    }

    case 'recipe': {
      const recipe = RecipeNameSchema.safeParse(positional[0]);
      if (!recipe.success) {
        throw new Error(
          'Usage: clip timeline recipe <talking-head|explainer|word-pop> [--hook F-T] [--key F-T] [--reveal F-T] [--tag F-T] --end-card SEC --name N [--role R] [--handle H] [--cta C] [--font-family F] [--dry-run]. clip timeline presets <recipe> lists its beats and the ranges it takes.',
        );
      }
      const ranges: Partial<Record<RecipeRangeName, TimeRange>> = {};
      for (const range of RecipeRangeNameSchema.options) {
        const value = flags[range];
        if (value !== undefined) ranges[range] = rangeFlag(range, value);
      }
      const comp = await readComposition(timeline);
      const media = await buildMediaMap();
      const plan = await planRecipe(
        comp,
        {
          recipe: recipe.data,
          ...ranges,
          endCardSec: optionalNum('end-card', flags['end-card']),
          name: flags.name,
          role: flags.role,
          handle: flags.handle,
          cta: flags.cta,
          fontFamily: flags['font-family'],
        },
        {
          transcript: (doc, clipId, transcriptId) =>
            storedTranscriptForClip(doc, clipId, media, transcriptId),
          levels: async (doc, clipId, aroundSec) => {
            const clip = findClip(doc, clipId)?.clip;
            const info = clip?.kind === 'media' ? media.get(clip.mediaId) : undefined;
            return info?.hasAudio ? measureSpeechLevels(info.path, aroundSec) : null;
          },
        },
      );
      const { ops: _ops, warnings, ...report } = plan;
      const reply = { ...report, ...(warnings.length > 0 ? { warnings } : {}) };
      if (flags['dry-run']) {
        out({ ...reply, applied: false, dryRun: true });
        return;
      }
      // The audio and transcripts were read outside the write lock; reject if the doc moved since.
      const doc = await mutateComposition(plan.ops, { expectedBaseRev: comp.rev, timeline });
      out({ ...reply, applied: true, rev: doc.rev });
      return;
    }

    case 'loudness': {
      const [value] = positional;
      const usage = 'Usage: clip timeline loudness <LUFS, e.g. -14 or -16 | off>';
      if (!value) throw new Error(usage);
      const targetLufs = loudnessValue(value, usage);
      const comp = await readComposition(timeline);
      if ((comp.loudness?.targetLufs ?? null) === targetLufs) {
        out({ loudness: comp.loudness, applied: false });
        return;
      }
      const doc = await mutateComposition([{ op: 'setLoudness', targetLufs }], {
        expectedBaseRev: comp.rev,
        timeline,
      });
      out({ loudness: doc.loudness, applied: true, rev: doc.rev });
      return;
    }

    case 'targets': {
      const [name] = positional;
      if (name === undefined) {
        out({
          targets: TARGET_CATALOG.map(({ name, platform, summary }) => ({
            name,
            platform,
            summary,
          })),
          more: 'clip timeline targets <name> shows what one sets, what it warns about and its sources.',
        });
        return;
      }
      const entry = targetEntry(name);
      if (!entry) {
        throw new Error(
          `No target "${name}". Targets: ${TARGET_CATALOG.map((t) => t.name).join(', ')}.`,
        );
      }
      out(entry);
      return;
    }

    case 'target': {
      let x: number | undefined;
      // A repeated option is checked each time, though the last one counts.
      for (const { name, value } of parsed.options) {
        if (name === 'timeline') timelineId(value ?? '');
        if (name !== 'x') continue;
        const position = TargetPositionSchema.safeParse(optionalNum('x', value));
        if (!position.success) throw new Error('--x must be between 0 and 1.');
        x = position.data;
      }
      const target = TargetNameSchema.safeParse(positional[0]);
      if (!target.success) {
        throw new Error(
          `Usage: clip timeline target <${TargetNameSchema.options.join('|')}> [--x 0..1] [--dry-run]`,
        );
      }
      const comp = await readComposition(timeline);
      const refs = needsRecordedRates(comp, target.data) ? await buildMediaRefs() : undefined;
      const plan = planTarget(comp, { target: target.data, x }, (mediaId) =>
        recordedFrameRate(refs?.get(mediaId)),
      );
      const { ops, ...report } = plan;
      if (flags['dry-run'] || ops.length === 0) {
        out({ ...report, applied: false, ...(flags['dry-run'] ? { dryRun: true } : {}) });
        return;
      }
      const doc = await mutateComposition(ops, { expectedBaseRev: comp.rev, timeline });
      out({ ...report, applied: true, rev: doc.rev });
      return;
    }

    case 'short': {
      const [id, ...rangeArgs] = positional;
      const usage =
        'Usage: clip timeline short <id> <clipId> <fromIndex> <toIndex> [<clipId> <fromIndex> <toIndex> …] ' +
        '[--source T] [--aspect 9:16|1:1|4:5|16:9] [--layout crop|blur|split] [--bottom <file>] [--offset <seconds>] ' +
        '[--x 0..1] [--y 0..1] [--words N] [--no-captions] ' +
        '[--loudness LUFS|off] [--replace] [--dry-run]';
      if (!id || rangeArgs.length === 0 || rangeArgs.length % 3 !== 0) throw new Error(usage);
      const target = timelineId(id);
      if (flags.timeline !== undefined && timeline !== target) {
        throw new Error(
          `\`short\` builds the timeline named by its first argument ("${target}"), not --timeline. Use --source for the timeline to cut from.`,
        );
      }
      const sourceId = flags.source !== undefined ? timelineId(flags.source) : MAIN_TIMELINE;
      checkShortTimelines(target, sourceId);
      const ranges: ShortRange[] = [];
      for (let i = 0; i < rangeArgs.length; i += 3) {
        ranges.push({
          clipId: rangeArgs[i] ?? '',
          fromIndex: wordIndex(rangeArgs[i + 1]),
          toIndex: wordIndex(rangeArgs[i + 2]),
        });
      }
      const aspect = flags.aspect === undefined ? undefined : AspectSchema.safeParse(flags.aspect);
      if (aspect && !aspect.success) {
        throw new Error(`--aspect must be 9:16, 1:1, 4:5 or 16:9, got "${flags.aspect}".`);
      }
      const layout = ShortLayoutSchema.safeParse(flags.layout ?? 'crop');
      if (!layout.success) throw new Error('--layout must be crop, blur or split.');
      const offsetSec = optionalNum('offset', flags.offset);
      if (offsetSec !== undefined && !Number.isFinite(offsetSec)) {
        throw new Error('--offset needs a finite number of seconds.');
      }
      const maxWords = num(flags.words, DEFAULT_CAPTION_WORDS);
      if (!Number.isInteger(maxWords) || maxWords < 1 || maxWords > 12) {
        throw new CaptionError(
          `--words must be a whole number from 1 to 12, got "${flags.words}".`,
        );
      }

      let current: Composition;
      try {
        current = await readComposition(target);
      } catch (err) {
        if (!(err instanceof NoTimelineError)) throw err;
        current = emptyComposition();
      }
      const media = await buildMediaMap();
      let bottom: PreparedMedia | undefined;
      const plan = await planShort(
        current,
        await readComposition(sourceId),
        {
          ranges,
          aspect: aspect?.data,
          layout: layout.data,
          bottomPath: flags.bottom,
          offsetSec,
          x: optionalNum('x', flags.x),
          y: optionalNum('y', flags.y),
          captions: flags['no-captions'] !== 'true',
          maxWords,
          targetLufs:
            flags.loudness === undefined ? undefined : loudnessValue(flags.loudness, usage),
          replace: flags.replace === 'true',
        },
        {
          hasSplitPicture,
          ingest: async (path) => {
            bottom = await prepareMedia(path);
            return bottom;
          },
          transcript: async (comp, clipId, transcriptId) => ({
            ...(await storedTranscriptForClip(comp, clipId, media, transcriptId)),
            media,
          }),
          silenceGaps: (comp, clipId, start, end) => {
            const clip = findClip(comp, clipId)?.clip;
            return detectSilenceGaps(
              clip?.kind === 'media' ? media.get(clip.mediaId) : undefined,
              start,
              end,
            );
          },
          levels: async (comp, clipId, aroundSec) => {
            const clip = findClip(comp, clipId)?.clip;
            const info = clip?.kind === 'media' ? media.get(clip.mediaId) : undefined;
            return info?.hasAudio ? measureSpeechLevels(info.path, aroundSec) : null;
          },
        },
      );
      const report = {
        timeline: target,
        source: sourceId,
        layout: layout.data,
        ...(bottom && { bottom: { mediaId: bottom.mediaId, offsetSec: offsetSec ?? 0 } }),
        durationSec: plan.durationSec,
        pieces: plan.pieces,
        captions: plan.captions,
        warnings: plan.warnings,
      };
      if (flags['dry-run']) {
        out({ ...report, applied: false, dryRun: true });
        return;
      }
      await bottom?.register();
      // The source and transcripts were read outside the write lock; reject if
      // the short's timeline moved since.
      const doc = await mutateComposition(plan.ops, {
        expectedBaseRev: current.rev,
        timeline: target,
        create: true,
      });
      out({
        ...report,
        applied: true,
        canvas: { width: doc.width, height: doc.height, fit: doc.fit },
        loudness: doc.loudness,
        rev: doc.rev,
      });
      return;
    }

    case 'list':
      out({ timelines: await listTimelines() });
      return;

    case 'delete': {
      const [id] = positional;
      if (!id) throw new Error('Usage: clip timeline delete <id>');
      const target = timelineId(id);
      if (flags.timeline !== undefined && timeline !== target) {
        throw new Error(
          `\`delete\` removes the timeline named by its argument ("${target}"), not --timeline.`,
        );
      }
      await deleteTimeline(target);
      out({ deleted: target });
      return;
    }

    case 'check': {
      const comp = await readComposition(timeline);
      const media = await buildMediaMap();
      const sheetPath = flags.sheet ? resolveInput(flags.sheet) : newOutputPath('cut-sheet', 'jpg');
      out(await reviewCuts(comp, media, sheetPath, getWorkspace()));
      return;
    }

    case 'transcribe': {
      const [clipId] = positional;
      const hasRange = flags.from !== undefined || flags.to !== undefined;
      if (clipId && hasRange && flags.sentences !== 'true') {
        throw new Error('--from and --to pick sentences: add --sentences, or leave them out.');
      }
      const comp = await readComposition(timeline);
      const opts = {
        model: flags.model ? resolveInput(flags.model) : undefined,
        language: flags.language || undefined,
      };
      if (clipId && flags.sentences !== 'true') {
        out(await transcribeClip(comp, clipId, await buildMediaMap(), opts));
        return;
      }
      // One line per sentence, cheap to read and to `head`: no page limit here.
      const outline = await timelineOutline(comp, await buildMediaMap(), {
        ...opts,
        clipId,
        fromSec: optionalNum('from', flags.from),
        toSec: optionalNum('to', flags.to),
        maxBytes: Number.POSITIVE_INFINITY,
      });
      const lines = Object.entries(outline.transcriptIds).map(
        ([mediaId, id]) => `transcript ${mediaId}: ${id}`,
      );
      for (const s of outline.sentences) {
        // With more than one source, its media id, to match a transcript line.
        const source = s.mediaId ? `  ${s.mediaId}` : '';
        lines.push(
          `${clock(s.startSec)}  #${s.fromIndex}–${s.toIndex}  ${s.clipId}${source}  ${s.text}`,
        );
      }
      // `| head` closes the pipe early: that ends the listing, not with an error.
      process.stdout.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code !== 'EPIPE') throw err;
      });
      process.stdout.write(lines.length > 0 ? `${lines.join('\n')}\n` : '');
      return;
    }

    case 'cut-words':
    case 'remove-retakes': {
      const [clipId, from, to] = positional;
      const isCutWords = sub === 'cut-words';
      if (!clipId || (isCutWords && (from === undefined || to === undefined))) {
        throw new Error(
          isCutWords
            ? 'Usage: clip timeline cut-words <clipId> <fromIndex> <toIndex> [--dry-run]'
            : 'Usage: clip timeline remove-retakes <clipId> [--dry-run]',
        );
      }
      const comp = await readComposition(timeline);
      const media = await buildMediaMap();
      const { clip, transcript } = await storedTranscriptForClip(
        comp,
        clipId,
        media,
        flags.transcript || undefined,
      );
      const ranges = isCutWords
        ? [{ fromIndex: num(from, 0), toIndex: num(to, 0) }]
        : findRetakes(clipWords(transcript, clip));
      const info = media.get(clip.mediaId);
      const warnings: string[] = [];
      const op = await planWordCutInPauses(comp, clip, transcript, ranges, {
        media,
        levels: async (atSec) => (info?.hasAudio ? measureSpeechLevels(info.path, atSec) : null),
        warn: (message) => warnings.push(message),
      });
      if (!op) {
        out({ clipId, applied: false, ranges, message: 'Nothing to cut in this clip.' });
        return;
      }
      const { rev, text, ...followed } = await editPicture(
        comp,
        { ops: [op], cutWords: ranges },
        { timeline, isDryRun: Boolean(flags['dry-run']) },
      );
      warnings.push(...followed.warnings);
      if (flags['dry-run']) {
        out({ clipId, applied: false, dryRun: true, ranges, text, ...warned(warnings) });
        return;
      }
      out({ clipId, applied: true, ranges, text, rev, ...warned(warnings) });
      return;
    }

    case 'split-edit': {
      const [clipId, kindArg] = positional;
      const kind = SplitEditKindSchema.safeParse(kindArg);
      if (!clipId || !kind.success) {
        throw new Error(
          'Usage: clip timeline split-edit <clipId> <L|J|none> [--word N] [--transcript <id>] [--offset S] [--dry-run]',
        );
      }
      const comp = await readComposition(timeline);
      const media = await buildMediaMap();
      const plan = await planSplitEdit(
        comp,
        {
          clipId,
          kind: kind.data,
          wordIndex: optionalNum('word', flags.word),
          transcriptId: flags.transcript || undefined,
          offsetSec: optionalNum('offset', flags.offset),
        },
        {
          transcript: (doc, id, transcriptId) =>
            storedTranscriptForClip(doc, id, media, transcriptId),
          media: async () => media,
        },
      );
      if (plan.ops.length === 0) {
        out({
          clipId,
          applied: false,
          ...(flags['dry-run'] ? { dryRun: true } : {}),
          notes: plan.notes,
        });
        return;
      }
      const { rev, text, warnings } = await editPicture(
        comp,
        { ops: plan.ops },
        { timeline, isDryRun: Boolean(flags['dry-run']) },
      );
      const report = { notes: plan.notes, text, ...warned(warnings) };
      if (flags['dry-run']) out({ clipId, applied: false, dryRun: true, ...report });
      else out({ clipId, applied: true, ...report, rev });
      return;
    }

    case 'captions': {
      const [clipId] = positional;
      // Absent, the style's count or the default applies.
      const maxWords = optionalNum('words', flags.words);
      if (
        maxWords !== undefined &&
        (!Number.isInteger(maxWords) || maxWords < 1 || maxWords > 12)
      ) {
        throw new CaptionError(
          `--words must be a whole number from 1 to 12, got "${flags.words}".`,
        );
      }
      const preset =
        flags.style !== undefined ? CaptionStyleNameSchema.safeParse(flags.style) : undefined;
      if (preset && !preset.success) {
        throw new CaptionError(
          `--style must be one of ${CaptionStyleNameSchema.options.join(', ')}, got "${flags.style}".`,
        );
      }
      const style: Partial<TextStyle> = {};
      if (flags.font) style.fontSize = num(flags.font, 48);
      if (flags.color) style.color = flags.color;
      if (flags.background)
        style.background = flags.background === 'none' ? null : flags.background;
      if (flags.anchor) style.anchor = AnchorSchema.parse(flags.anchor);
      Object.assign(style, fontFlags(flags), lookFlags(flags));
      const comp = await readComposition(timeline);
      const margin = optionalNum('margin', flags.margin);
      if (margin !== undefined) {
        if (!Number.isInteger(margin) || margin < 0) {
          throw new CaptionError(
            `--margin must be a whole number of pixels, got "${flags.margin}".`,
          );
        }
        style.margin = { x: captionSideMargin(comp), y: margin };
      }
      const media = await buildMediaMap();
      const plan = await planCaptions(
        comp,
        {
          clipId,
          transcriptId: flags.transcript || undefined,
          maxWords,
          track: flags.track,
          preset: preset?.data,
          style,
        },
        (id, transcriptId) => storedTranscriptForClip(comp, id, media, transcriptId),
      );
      const report = {
        captions: plan.captions,
        clipIds: plan.clipIds,
        track: plan.track,
        ...(plan.warnings.length > 0 ? { warnings: plan.warnings } : {}),
      };
      if (flags['dry-run'] || plan.ops.length === 0) {
        out({ ...report, applied: false, ...(flags['dry-run'] ? { dryRun: true } : {}) });
        return;
      }
      // The transcripts were read outside the write lock; reject if the doc moved since.
      const doc = await mutateComposition(plan.ops, { expectedBaseRev: comp.rev, timeline });
      out({ ...report, applied: true, rev: doc.rev });
      return;
    }

    case 'show': {
      const comp = await readComposition(timeline);
      const { exportable, blockers } = checkExportable(comp, await buildMediaMap(), getWorkspace());
      out({
        timeline,
        rev: comp.rev,
        durationSec: compositionDuration(comp),
        canvas: { width: comp.width, height: comp.height, fps: comp.fps, fit: comp.fit },
        loudness: comp.loudness,
        exportable,
        blockers,
        tracks: comp.tracks.map((t) => ({
          id: t.id,
          kind: t.kind,
          muted: t.muted,
          clips: t.clips.map((c) => {
            const framing = ownFraming(comp, c);
            return {
              id: c.id,
              kind: c.kind,
              startSec: c.startSec,
              endSec: clipEndSec(c),
              durationSec: clipDuration(c),
              label: clipLabel(c),
              ...(c.kind === 'media' && c.bottom ? { bottom: c.bottom } : {}),
              ...(framing ? { framing } : {}),
              ...splitEditOf(c),
            };
          }),
          transitions: t.transitions.map((tr) => ({
            afterClipId: tr.afterClipId,
            kind: tr.kind,
            durationSec: tr.durationSec,
          })),
        })),
      });
      return;
    }

    case 'at': {
      const [at] = positional;
      if (!at) throw new Error('Usage: clip timeline at <atSec>');
      const atSec = num(at, 0);
      const comp = await readComposition(timeline);
      out({
        atSec,
        clips: clipsAtTime(comp, atSec).map((h) => ({
          track: h.track.id,
          clipId: h.clip.id,
          kind: h.clip.kind,
          localOffsetSec: h.localOffsetSec,
          label: clipLabel(h.clip),
          ...(h.clip.kind === 'media' && h.clip.bottom ? { bottom: h.clip.bottom } : {}),
        })),
      });
      return;
    }

    case 'frame': {
      const [at, output] = positional;
      if (!at) throw new Error('Usage: clip timeline frame <atSec> [<output>]');
      const atSec = num(at, 0);
      const comp = await readComposition(timeline);
      const media = await buildMediaMap();
      const finalOutput = output ? resolveInput(output) : newOutputPath('timeline-frame', 'jpg');
      const plan = buildFrameAtPlan(
        comp,
        { media, dir: getWorkspace(), output: finalOutput },
        atSec,
      );
      const result = await runPlan(plan);
      out({ frame: result.output, atSec });
      return;
    }

    case 'undo': {
      const { undone, blocked, doc, label } = await undoLastDocOp(timeline);
      out(
        undone
          ? { undone: true, label, rev: doc.rev }
          : {
              undone: false,
              message: blocked ? historyBlockedMessage('undo') : 'Nothing to undo.',
            },
      );
      return;
    }

    case 'redo': {
      const { redone, blocked, doc, label } = await redoDocOp(timeline);
      out(
        redone
          ? { redone: true, label, rev: doc.rev }
          : {
              redone: false,
              message: blocked ? historyBlockedMessage('redo') : 'Nothing to redo.',
            },
      );
      return;
    }

    case 'log': {
      const log = await readDocOpLog(timeline);
      out({
        rev: log.rev,
        cursor: log.cursor,
        canUndo: canUndo(log),
        canRedo: canRedo(log),
        entries: log.entries.map((e, i) => ({
          id: e.id,
          label: e.label,
          ...(isReadableEntry(e) ? {} : { unreadable: true }),
          state: i < log.cursor ? 'applied' : 'undone',
        })),
      });
      return;
    }

    case 'export': {
      if (flags.all === 'true') {
        const [dir] = positional;
        if (!dir) throw new Error('Usage: clip timeline export --all <dir>');
        if (flags.timeline !== undefined || (flags.format && flags.format !== 'mp4')) {
          throw new Error(
            '--all renders every short as mp4. Export one timeline with --timeline <id>, or a project with --format.',
          );
        }
        const shorts = (await listTimelines())
          .map((t) => t.id)
          .filter((id) => id !== MAIN_TIMELINE);
        if (shorts.length === 0) {
          throw new Error('No shorts to export. Make one with `clip timeline short`.');
        }
        const exported = await exportTimelines(shorts, resolveInput(dir));
        out({ exported });
        if (exported.some((e) => 'error' in e)) process.exitCode = 1;
        return;
      }
      const [output] = positional;
      const format = flags.format || (output && interchangeFormatFor(output)) || 'mp4';
      if (format !== 'mp4') {
        const parsed = InterchangeFormatSchema.safeParse(format);
        if (!parsed.success) {
          throw new Error(`--format must be mp4, fcpxml or xmeml, got "${format}".`);
        }
        const target = output
          ? resolveInput(output)
          : newOutputPath('timeline-export', interchangeExtension(parsed.data));
        const result = await exportInterchange(
          await readComposition(timeline),
          await buildMediaRefs(),
          {
            format: parsed.data,
            output: target,
          },
        );
        out({
          exported: target,
          format: result.format,
          files: result.files.map((f) => f.path),
          durationSec: result.durationSec,
          notes: result.notes,
        });
        return;
      }
      const comp = await readComposition(timeline);
      const media = await buildMediaMap();
      const finalOutput = output ? resolveInput(output) : newOutputPath('timeline-export', 'mp4');
      const plan = compileExport(comp, media, finalOutput);
      const result = await runPlan(plan);
      const warnings = exportWarnings(comp);
      out({
        exported: result.output,
        steps: result.steps,
        durationSec: plan.durationSec,
        durationMs: result.durationMs,
        ...(result.loudness ? { loudness: result.loudness } : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
      });
      return;
    }

    default:
      throw new Error(`Unknown timeline command: ${sub}\n\n${TIMELINE_HELP}`);
  }
}
