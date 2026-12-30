import { z } from 'zod';
import { CaptionError, type CaptionStyleName, planCaptions } from './captions.js';
import type { CardPlan } from './cards.js';
import { videoLayers } from './compile.js';
import { type Composition, clipEndSec, makeClipId } from './composition.js';
import { applyOps, type CompositionOp } from './ops.js';
import { planPreset, presetEntry } from './presets.js';
import type { ShortTranscriptLookup, SpeechLevelsLookup } from './shorts.js';

/**
 * Starter recipes: catalog presets laid one after another to dress a cut
 * video, as one undoable edit. A recipe fixes which presets go where and in
 * what order (zooms, then captions, then the cards); the caller gives every
 * range and every line of text, so nothing is timed or written for them.
 */

export const RecipeNameSchema = z.enum(['talking-head', 'explainer', 'word-pop']);
export type RecipeName = z.infer<typeof RecipeNameSchema>;

/** The stretches of the timeline a recipe's beats go on. */
export const RecipeRangeNameSchema = z.enum(['hook', 'key', 'reveal', 'tag']);
export type RecipeRangeName = z.infer<typeof RecipeRangeNameSchema>;

export const RecipeTimeRangeSchema = z.strictObject({
  fromSec: z.number().nonnegative(),
  toSec: z.number().positive(),
});

export interface TimeRange {
  fromSec: number;
  toSec: number;
}

type ZoomPreset = 'punch-in' | 'push-in' | 'pull-back';

export type RecipeBeat =
  | { kind: 'zoom'; preset: ZoomPreset; on: RecipeRangeName }
  | { kind: 'captions'; style: CaptionStyleName }
  | { kind: 'name-tag'; on: RecipeRangeName }
  | { kind: 'end-card' };

export interface RecipeEntry {
  name: RecipeName;
  /** What it lays, in one line. */
  summary: string;
  when: string;
  /** In the order they're applied. */
  beats: readonly RecipeBeat[];
}

export const RECIPE_CATALOG: readonly RecipeEntry[] = [
  {
    name: 'talking-head',
    summary:
      'A slow push-in on the hook, a punch-in on the key line, bold yellow captions, a name tag and an end card.',
    when: 'One person talking to camera, cut and ready to dress. Take the hook (the opening line) and the key line from the transcript sentences, and the name and lines from the user.',
    beats: [
      { kind: 'zoom', preset: 'push-in', on: 'hook' },
      { kind: 'zoom', preset: 'punch-in', on: 'key' },
      { kind: 'captions', style: 'bold-yellow' },
      { kind: 'name-tag', on: 'tag' },
      { kind: 'end-card' },
    ],
  },
  {
    name: 'explainer',
    summary:
      'A pull-back that opens on a detail and widens at the reveal, captions on a dark box, a name tag and an end card.',
    when: 'A calmer video that explains or shows something, with one moment that widens from a detail to the whole picture.',
    beats: [
      { kind: 'zoom', preset: 'pull-back', on: 'reveal' },
      { kind: 'captions', style: 'clean-box' },
      { kind: 'name-tag', on: 'tag' },
      { kind: 'end-card' },
    ],
  },
  {
    name: 'word-pop',
    summary:
      'A punch-in on the hook and on the key line, one big word at a time, and an end card. No name tag, since one-word captions sit where it goes.',
    when: 'Punchy, fast talking clips, where each word lands on its own.',
    beats: [
      { kind: 'zoom', preset: 'punch-in', on: 'hook' },
      { kind: 'zoom', preset: 'punch-in', on: 'key' },
      { kind: 'captions', style: 'one-word' },
      { kind: 'end-card' },
    ],
  },
];

export interface RecipeRequest {
  recipe: RecipeName;
  hook?: TimeRange;
  key?: TimeRange;
  reveal?: TimeRange;
  tag?: TimeRange;
  /** How long the end card plays after the picture. */
  endCardSec?: number;
  /** The cards' lines: a name, with the name tag's role and the end card's
   *  handle and call to action (cta). */
  name?: string;
  role?: string;
  handle?: string;
  cta?: string;
  /** The captions' and cards' font family, instead of Montserrat. */
  fontFamily?: string;
}

interface CheckedRecipeRequest extends RecipeRequest {
  endCardSec: number;
  name: string;
}

/** What `planRecipe` reads beyond the document: stored transcripts for the
 *  captions, and audio levels for placing the zooms' cuts in pauses. */
export interface RecipeSources {
  transcript: ShortTranscriptLookup;
  levels?: SpeechLevelsLookup;
}

/** What one beat did. */
export interface RecipeBeatReport {
  beat: ZoomPreset | 'captions' | 'name-tag' | 'end-card';
  on?: RecipeRangeName;
  style?: CaptionStyleName;
  /** The range after a zoom's cuts moved into pauses, or a card's range. */
  fromSec?: number;
  toSec?: number;
  cuts?: number[];
  captions?: number;
  track?: string;
  /** Clips a zoom framed, captions were made for, or a card added. */
  clipIds: string[];
}

export interface RecipePlan {
  ops: CompositionOp[];
  recipe: RecipeName;
  beats: RecipeBeatReport[];
  warnings: string[];
}

/** A recipe as `timeline presets` and the MCP verb describe it. */
export interface RecipeListing {
  name: RecipeName;
  summary: string;
  when: string;
  beats: string[];
  /** The inputs it needs, then the optional ones. */
  takes: string[];
}

/** Thrown when a recipe's inputs don't fit it. */
export class RecipeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecipeError';
  }
}

/** A recipe by name, or undefined. */
export function recipeEntry(name: string): RecipeEntry | undefined {
  return RECIPE_CATALOG.find((r) => r.name === name);
}

export function recipeListing(entry: RecipeEntry): RecipeListing {
  return {
    name: entry.name,
    summary: entry.summary,
    when: entry.when,
    beats: entry.beats.map(beatLine),
    takes: [
      ...rangesOf(entry),
      'endCardSec',
      'name',
      ...(hasNameTag(entry) ? ['role (optional)'] : []),
      'handle (optional)',
      'cta (optional)',
      'fontFamily (optional)',
    ],
  };
}

/** The recipes that put a beat on a range, for describing that input. */
export function recipesUsing(range: RecipeRangeName): RecipeName[] {
  return RECIPE_CATALOG.filter((r) => rangesOf(r).includes(range)).map((r) => r.name);
}

/**
 * Plan a recipe: each beat planned against the document the beats before it
 * left, so a zoom's cuts are there when captions are made over them and the
 * end card goes after the picture as it then ends. One batch of ops, so one
 * undo removes the lot. A beat that can't apply refuses the whole recipe,
 * naming the beat.
 */
export async function planRecipe(
  comp: Composition,
  request: RecipeRequest,
  sources: RecipeSources,
  mintId: () => string = makeClipId,
): Promise<RecipePlan> {
  const entry = recipeEntry(request.recipe);
  if (!entry) {
    throw new RecipeError(
      `No recipe "${request.recipe}". Recipes: ${RECIPE_CATALOG.map((r) => r.name).join(', ')}.`,
    );
  }
  checkInputs(entry, request);
  const ops: CompositionOp[] = [];
  const beats: RecipeBeatReport[] = [];
  const warnings: string[] = [];
  let doc = comp;
  for (const beat of entry.beats) {
    const label = beatLabel(beat);
    try {
      const planned = await planBeat(doc, beat, request, sources, mintId);
      doc = applyOps(doc, planned.ops);
      ops.push(...planned.ops);
      beats.push(planned.report);
      warnings.push(...planned.warnings.map((w) => `${label}: ${w}`));
    } catch (err) {
      // Keep the error's own class, which callers sort refusals by.
      if (err instanceof Error) err.message = `${label}: ${err.message}`;
      throw err;
    }
  }
  return { ops, recipe: entry.name, beats, warnings };
}

interface BeatPlan {
  ops: CompositionOp[];
  report: RecipeBeatReport;
  warnings: string[];
}

async function planBeat(
  doc: Composition,
  beat: RecipeBeat,
  request: CheckedRecipeRequest,
  sources: RecipeSources,
  mintId: () => string,
): Promise<BeatPlan> {
  const { name, role, handle, cta, fontFamily } = request;
  switch (beat.kind) {
    case 'zoom': {
      const range = rangeOf(request, beat.on);
      const plan = await planPreset(doc, { preset: beat.preset, ...range }, sources.levels, mintId);
      return {
        ops: plan.ops,
        report: {
          beat: beat.preset,
          on: beat.on,
          fromSec: plan.fromSec,
          toSec: plan.toSec,
          cuts: plan.cuts,
          clipIds: plan.clipIds,
        },
        warnings: plan.warnings,
      };
    }
    case 'captions': {
      const plan = await planCaptions(
        doc,
        { preset: beat.style, style: fontFamily === undefined ? {} : { fontFamily } },
        // The clips as the beats before left them: a zoom's cuts split them.
        (clipId, transcriptId) => sources.transcript(doc, clipId, transcriptId),
        mintId,
      );
      if (plan.captions === 0) {
        throw new CaptionError(
          'No caption cues can be made from the stored transcripts. Check that the current cut includes transcribed speech.',
        );
      }
      return {
        ops: plan.ops,
        report: {
          beat: 'captions',
          style: beat.style,
          captions: plan.captions,
          track: plan.track,
          clipIds: plan.clipIds,
        },
        warnings: plan.warnings,
      };
    }
    case 'name-tag': {
      const range = rangeOf(request, beat.on);
      const plan = await planPreset(
        doc,
        { preset: 'name-tag', ...range, name, role, fontFamily },
        undefined,
        mintId,
      );
      return cardPlan(plan, beat.on);
    }
    case 'end-card': {
      const fromSec = pictureEnd(doc);
      const plan = await planPreset(
        doc,
        {
          preset: 'end-card',
          fromSec,
          toSec: fromSec + request.endCardSec,
          name,
          handle,
          cta,
          fontFamily,
        },
        undefined,
        mintId,
      );
      return cardPlan(plan);
    }
  }
}

function cardPlan(plan: CardPlan, on?: RecipeRangeName): BeatPlan {
  return {
    ops: plan.ops,
    report: {
      beat: plan.preset,
      ...(on && { on }),
      fromSec: plan.fromSec,
      toSec: plan.toSec,
      track: plan.track,
      clipIds: plan.clipIds,
    },
    warnings: plan.warnings,
  };
}

/** Refuse a missing input, or one the recipe has no beat for. */
function checkInputs(
  entry: RecipeEntry,
  request: RecipeRequest,
): asserts request is CheckedRecipeRequest {
  const ranges = rangesOf(entry);
  for (const range of RecipeRangeNameSchema.options) {
    const isUsed = ranges.includes(range);
    if (isUsed && request[range] === undefined) {
      throw new RecipeError(
        `The ${entry.name} recipe needs a ${range} range: where its ${rangeUse(entry, range)} goes.`,
      );
    }
    if (!isUsed && request[range] !== undefined) {
      throw new RecipeError(
        `The ${entry.name} recipe has no beat on a ${range} range, so it takes none. Its ranges: ${ranges.join(', ')}.`,
      );
    }
  }
  if (request.endCardSec === undefined) {
    throw new RecipeError(
      `The ${entry.name} recipe needs the end card's length in seconds (endCardSec, --end-card), such as 3.`,
    );
  }
  if (request.name === undefined) {
    throw new RecipeError(
      `The ${entry.name} recipe needs a name for its cards. Take it from the user; never make one up.`,
    );
  }
  if (request.role !== undefined && !hasNameTag(entry)) {
    throw new RecipeError(`The ${entry.name} recipe has no name tag, so it takes no role.`);
  }
}

/** The ranges a recipe's beats go on, in beat order. */
function rangesOf(entry: RecipeEntry): RecipeRangeName[] {
  return entry.beats.flatMap((b) => ('on' in b ? [b.on] : []));
}

function hasNameTag(entry: RecipeEntry): boolean {
  return entry.beats.some((b) => b.kind === 'name-tag');
}

/** What goes on a range: "push-in", or "name tag". */
function rangeUse(entry: RecipeEntry, range: RecipeRangeName): string {
  const beat = entry.beats.find((b) => 'on' in b && b.on === range);
  return beat?.kind === 'zoom' ? beat.preset : 'name tag';
}

function rangeOf(request: RecipeRequest, range: RecipeRangeName): TimeRange {
  const given = request[range];
  // checkInputs has refused a recipe missing one of its ranges.
  if (!given) throw new RecipeError(`No ${range} range.`);
  return { fromSec: given.fromSec, toSec: given.toSec };
}

/** Where the picture ends, which is where an end card starts. */
export function pictureEnd(comp: Composition): number {
  const { picture } = videoLayers(comp);
  return picture?.clips.reduce((end, c) => Math.max(end, clipEndSec(c)), 0) ?? 0;
}

function beatLabel(beat: RecipeBeat): string {
  switch (beat.kind) {
    case 'zoom':
      return `${beat.preset} on ${beat.on}`;
    case 'captions':
      return `captions (${beat.style})`;
    case 'name-tag':
      return `name-tag on ${beat.on}`;
    case 'end-card':
      return 'end-card';
  }
}

function beatLine(beat: RecipeBeat): string {
  switch (beat.kind) {
    case 'zoom':
      return `${beat.preset} on ${beat.on} (zoom ${presetEntry(beat.preset)?.defaults.scale})`;
    case 'captions':
      return `captions in ${beat.style}`;
    case 'name-tag':
      return `name-tag on ${beat.on}: name and role`;
    case 'end-card':
      return 'end-card for endCardSec after the picture: name, handle and cta';
  }
}
