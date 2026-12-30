import { z } from 'zod';
import { type FontChoice, fontFamilyNotes } from '../ffmpeg/font.js';
import {
  CARD_TRACK,
  CaptionStyleNameSchema,
  captionSideMargin,
  DEFAULT_CAPTION_TRACK,
  DEFAULT_CAPTION_WORDS,
  HOOK_TRACK,
  planCaptions,
} from './captions.js';
import { anchoredBaselineY } from './cards.js';
import { ColorSchema } from './color.js';
import { type MediaInfo, videoLayers } from './compile.js';
import {
  AnchorSchema,
  type Composition,
  clipEndSec,
  drawnText,
  FitSchema,
  findClip,
  MAX_SPLIT_EDIT_SEC,
  type MediaClip,
  makeClipId,
  TargetLufsSchema,
  type TextStyle,
  TextStyleSchema,
  TransitionKindSchema,
} from './composition.js';
import {
  followPicture,
  isPresetTrack,
  moveOps,
  type PictureEdit,
  removedRanges,
} from './follow-picture.js';
import { applyOps, type CompositionOp, colorClip, mediaClip, textClip, videoTrack } from './ops.js';
import { PRESET_CATALOG, PresetNameSchema, planPreset } from './presets.js';
import {
  planRecipe,
  RECIPE_CATALOG,
  RecipeNameSchema,
  type RecipeRangeName,
  recipeListing,
  recipesUsing,
} from './recipes.js';
import {
  AspectSchema,
  FramingFitSchema,
  MAX_ZOOM,
  MIN_ZOOM,
  planFraming,
  planReframe,
} from './reframe.js';
import { MAIN_TIMELINE, type MediaId, type MediaRef, TimelineIdSchema } from './schema.js';
import {
  checkShortTimelines,
  planShort,
  ShortLayoutSchema,
  type ShortSources,
  type SpeechLevelsLookup,
} from './shorts.js';
import { SensitivitySchema, type SilenceCut } from './silence.js';
import { planSplitEdit, SplitEditKindSchema } from './split-edit.js';
import {
  needsRecordedRates,
  planTarget,
  recordedFrameRate,
  TARGET_CATALOG,
  TargetNameSchema,
  TargetPositionSchema,
} from './targets.js';
import {
  clipWords,
  findRetakes,
  planWordCutInPauses,
  type Transcript,
  TranscriptError,
} from './transcript.js';

/**
 * The VERB layer — a small, natural-language-shaped editing vocabulary that the
 * agent and the `clip ui` emit, lowered to the wire-level `CompositionOp`s the
 * reducer applies. Verbs exist so the impure parts of an edit — ingesting a file
 * to learn its id/duration, minting clip ids, choosing an append point — live
 * OUTSIDE the pure `applyOp` reducer, in `lowerVerb`. The agent and `clip ui`
 * emit verbs through `applyVerbs`; the CLI builds the same ops directly through
 * `mutateComposition` (and shares `trackEnd`/`ensureTrack` here). Either way every
 * edit lands on one op-aware, undoable document — not the legacy file-tools that
 * bypassed it.
 *
 * Per-field `.describe()` text is surfaced to the model by the AI SDK, so the
 * verb schema doubles as the agent's tool documentation.
 */
const FontFamilyField = TextStyleSchema.shape.fontFamily
  .unwrap()
  .describe(
    'An installed font family, such as Montserrat (`clip fonts` lists recommended ones and whether each is installed). One that is not installed falls back to a system font, and the reply warns.',
  );
/** A recipe's range input, described with the recipes that use it. */
function recipeRange(range: RecipeRangeName, what: string) {
  return z
    .strictObject({
      fromSec: z.number().nonnegative().describe('Timeline second it starts at.'),
      toSec: z.number().positive().describe('Timeline second it ends at.'),
    })
    .optional()
    .describe(
      `${recipesUsing(range).join(' and ')}: ${what} Required by those, refused by the others.`,
    );
}
const FontWeightField = z
  .number()
  .int()
  .min(100)
  .max(900)
  .describe("100 (thin) to 900 (black); 700 is bold. The family's nearest installed weight.");
const OutlineField = z
  .object({ width: TextStyleSchema.shape.outline.unwrap().shape.width, color: ColorSchema })
  .describe(
    'A border around each letter, width pixels thick, such as {"width":6,"color":"black"}.',
  );
const ShadowField = z
  .object({
    x: TextStyleSchema.shape.shadow.unwrap().shape.x,
    y: TextStyleSchema.shape.shadow.unwrap().shape.y,
    color: ColorSchema,
  })
  .describe(
    'A copy of the text drawn under it, x and y pixels away (right and down are positive), such as {"x":6,"y":6,"color":"black"}.',
  );
const UppercaseField = z
  .boolean()
  .describe('Draw the text in capitals; the clip keeps its text as written.');

const EDITABLE_VERB_SCHEMAS = [
  z.object({
    verb: z.literal('add_media'),
    id: z
      .string()
      .optional()
      .describe(
        'Optional clip id — supply one to reference this clip in a later verb of the SAME batch.',
      ),
    path: z.string().describe('Absolute or workspace-relative path to a video/audio/image file.'),
    track: z
      .string()
      .optional()
      .describe('Track id to place it on (default: the main video track).'),
    startSec: z
      .number()
      .nonnegative()
      .optional()
      .describe('Timeline start; default appends after the last clip.'),
    sourceInSec: z
      .number()
      .nonnegative()
      .optional()
      .describe('Trim in-point within the source (default 0).'),
    sourceOutSec: z
      .number()
      .positive()
      .optional()
      .describe('Trim out-point within the source (default the full duration).'),
  }),
  z.object({
    verb: z.literal('add_text'),
    id: z
      .string()
      .optional()
      .describe(
        'Optional clip id — supply one to reference this clip in a later verb of the SAME batch.',
      ),
    text: z.string().min(1).describe('The text to show.'),
    durationSec: z.number().positive().describe('How long the text is on screen.'),
    track: z.string().optional(),
    startSec: z
      .number()
      .nonnegative()
      .optional()
      .describe('Timeline start; default appends after the last clip.'),
    fontSize: z.number().int().positive().optional(),
    color: z.string().optional(),
    background: z
      .string()
      .nullable()
      .optional()
      .describe('Box color behind the text, or null for none.'),
    anchor: AnchorSchema.optional(),
    fontFamily: FontFamilyField.optional(),
    fontWeight: FontWeightField.optional(),
    outline: OutlineField.optional(),
    shadow: ShadowField.optional(),
    uppercase: UppercaseField.optional(),
  }),
  z.object({
    verb: z.literal('edit_text'),
    clipId: z.string(),
    text: z.string().min(1).optional().describe('New text; omit to keep it.'),
    fontSize: z.number().int().positive().optional(),
    color: ColorSchema.optional(),
    background: ColorSchema.nullable()
      .optional()
      .describe('Box color behind the text, or null for none.'),
    anchor: AnchorSchema.optional(),
    fontFamily: FontFamilyField.nullable()
      .optional()
      .describe(`${FontFamilyField.description} null goes back to the system font.`),
    fontWeight: FontWeightField.nullable()
      .optional()
      .describe(`${FontWeightField.description} null goes back to regular.`),
    outline: OutlineField.nullable()
      .optional()
      .describe(`${OutlineField.description} null for none.`),
    shadow: ShadowField.nullable().optional().describe(`${ShadowField.description} null for none.`),
    uppercase: UppercaseField.optional(),
  }),
  z.object({
    verb: z.literal('set_duration'),
    clipId: z.string(),
    durationSec: z.number().positive().describe('New on-screen length of a text or color clip.'),
  }),
  z.object({
    verb: z.literal('add_color'),
    id: z
      .string()
      .optional()
      .describe(
        'Optional clip id — supply one to reference this clip in a later verb of the SAME batch.',
      ),
    durationSec: z.number().positive(),
    color: ColorSchema.optional().describe(
      'Card color: a name like black or white, or hex like #ffcc00 (default black).',
    ),
    track: z.string().optional(),
    startSec: z.number().nonnegative().optional(),
  }),
  z.object({
    verb: z.literal('trim'),
    clipId: z.string(),
    sourceInSec: z.number().nonnegative().optional(),
    sourceOutSec: z.number().positive().optional(),
  }),
  z.object({
    verb: z.literal('move'),
    clipId: z.string(),
    startSec: z.number().nonnegative().optional().describe('New timeline start.'),
    toTrack: z.string().optional().describe('Move the clip to this track.'),
  }),
  z.object({
    verb: z.literal('split'),
    clipId: z.string(),
    atSec: z.number().describe('Timeline time to cut at (must fall inside the clip).'),
  }),
  z.object({ verb: z.literal('remove'), clipId: z.string() }),
  z.object({
    verb: z.literal('remove_silence'),
    clipId: z
      .string()
      .describe(
        'Media clip to cut the pauses out of. It is split into back-to-back sub-clips that keep the speech, and later clips on its track move up.',
      ),
    sensitivity: SensitivitySchema.optional(),
  }),
  z.object({
    verb: z.literal('cut_words'),
    clipId: z.string().describe('Media clip to cut the words out of.'),
    fromIndex: z
      .number()
      .int()
      .nonnegative()
      .describe('First word to cut: its `index` from timeline_transcript.'),
    toIndex: z
      .number()
      .int()
      .nonnegative()
      .describe('Last word to cut (inclusive). Later clips on the track move up.'),
    transcriptId: z
      .string()
      .describe(
        'The `transcriptId` from the timeline_transcript call the indices came from; the cut is refused if the clip was transcribed again since.',
      ),
  }),
  z.object({
    verb: z.literal('remove_retakes'),
    clipId: z
      .string()
      .describe(
        'Media clip to cut repeated takes from: each phrase said twice in a row loses its earlier take (see `retakes` in timeline_transcript).',
      ),
    transcriptId: z
      .string()
      .optional()
      .describe('Optional `transcriptId` the retakes were read from; refused if it changed.'),
  }),
  z.object({
    verb: z.literal('caption_speech'),
    clipId: z
      .string()
      .optional()
      .describe(
        'Media clip to caption. Default: every media clip whose source has a transcript, replacing the whole caption track. Refused if that would remove captions over a clip whose source has none.',
      ),
    transcriptId: z
      .string()
      .optional()
      .describe(
        'Optional `transcriptId` (with clipId) the words were read from; refused if it changed.',
      ),
    maxWords: z
      .number()
      .int()
      .min(1)
      .max(12)
      .optional()
      .describe(
        `Most words per caption (default ${DEFAULT_CAPTION_WORDS}, or the style's); 1 shows one word at a time. A pause or a sentence end also starts a new caption. Words that start within a frame of each other share one.`,
      ),
    track: z
      .string()
      .optional()
      .describe(
        `Caption track id (default "${DEFAULT_CAPTION_TRACK}"), kept above the video. Not "${CARD_TRACK}" or "${HOOK_TRACK}".`,
      ),
    style: CaptionStyleNameSchema.optional().describe(
      'A caption look to start from; the fields below override it. bold-yellow: yellow, heavy, black outline and shadow, up to 3 words, no box, for short-form talking videos. clean-box: white on a dark box, up to 5 words, sentence case, for calmer or explainer videos. word-highlight: white capitals, up to 3 words, the spoken word in yellow. sentence-highlight: like word-highlight in sentence case, a little larger, so most captions hold 2 words. word-box: white capitals, up to 3 words, the spoken word on a purple box. one-word: one big word at a time that pops in. All use Montserrat where it is installed (`clip fonts`), else the system bold.',
    ),
    fontSize: z.number().int().positive().optional(),
    color: z.string().optional().describe('Text color (default white).'),
    background: z
      .string()
      .nullable()
      .optional()
      .describe('Box color behind the text (default black@0.6), or null for none.'),
    anchor: AnchorSchema.optional().describe('Where captions sit (default bottom-center).'),
    fontFamily: FontFamilyField.optional(),
    fontWeight: FontWeightField.optional(),
    outline: OutlineField.optional(),
    shadow: ShadowField.optional(),
    uppercase: UppercaseField.optional(),
    margin: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe(
        'How far, in pixels, captions keep from the bottom (or top) edge. Default: a quarter of the height on a portrait canvas, clear of the Shorts, Reels and TikTok overlays; 40 otherwise.',
      ),
  }),
  z.object({
    verb: z.literal('reframe'),
    aspect: AspectSchema.optional().describe(
      'Output shape: 9:16 (vertical: Shorts, Reels, TikTok), 1:1, 4:5 (feed) or 16:9. Keeps the canvas short side, so 1920x1080 becomes 1080x1920.',
    ),
    width: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Exact canvas width in pixels (even), with height, instead of aspect.'),
    height: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Exact canvas height in pixels (even), with width, instead of aspect.'),
    fit: FitSchema.optional().describe(
      'cover (default): fill the frame and crop what overflows. contain: show the whole picture with bars. blur: show the whole picture over a blurred, darkened copy of itself that fills the frame (a landscape clip in 9:16, or a phone video in 16:9, without bars).',
    ),
    x: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe(
        'Horizontal position for every media clip now on the timeline: 0 shows the left edge of the source, 0.5 the center, 1 the right edge. Clips added later start centered; frame them with set_framing.',
      ),
    y: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe('Vertical position for every media clip now on the timeline: 0 top, 1 bottom.'),
  }),
  z.object({
    verb: z.literal('set_framing'),
    clipId: z.string().describe('Media clip to frame.'),
    fit: FramingFitSchema.optional().describe(
      "This clip's fit: cover fills the frame, contain shows all of it, blur shows all of it over a blurred copy of itself, inherit follows the canvas again.",
    ),
    scale: z
      .number()
      .min(MIN_ZOOM)
      .max(MAX_ZOOM)
      .optional()
      .describe(
        'Zoom: 1 = fitted size, 1.3 = a punch-in, below 1 = smaller, over the blurred copy with fit blur or with bars otherwise.',
      ),
    x: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe('Horizontal position: 0 shows the left edge of the source, 0.5 center, 1 right.'),
    y: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe('Vertical position: 0 top, 0.5 center, 1 bottom.'),
    reset: z
      .boolean()
      .optional()
      .describe('Start from the canvas default (its fit, centered, unzoomed) before the rest.'),
  }),
  z.object({
    verb: z.literal('apply_preset'),
    preset: PresetNameSchema.describe(
      `Editing preset to apply over a timeline range:\n${PRESET_CATALOG.filter(
        (p) => p.status === 'ready',
      )
        .map(
          (p) =>
            `- ${p.name}: ${p.summary} When: ${p.when} Rule: ${p.rule}${p.defaults.scale === undefined ? '' : ` Default scale ${p.defaults.scale}.`}`,
        )
        .join('\n')}`,
    ),
    fromSec: z
      .number()
      .nonnegative()
      .describe(
        'Timeline second the preset starts at, e.g. a sentence start from timeline_transcript. A cut there moves into the nearest pause. An end-card starts where the picture ends (timeline_show durationSec).',
      ),
    toSec: z
      .number()
      .positive()
      .describe(
        'Timeline second it ends at. For a zoom preset the range must lie on one source: one clip, or the pieces a silence or word cut left of it; a name-tag or a hook lies over the picture.',
      ),
    scale: z
      .number()
      .gt(1)
      .max(MAX_ZOOM)
      .optional()
      .describe(
        "How tight: punch-in's zoom, push-in's end zoom, pull-back's start zoom (defaults 1.3, 1.15, 1.4).",
      ),
    name: z
      .string()
      .min(1)
      .optional()
      .describe(
        "name-tag and end-card: the name to show, such as the speaker's. Required for them.",
      ),
    role: z
      .string()
      .min(1)
      .optional()
      .describe("name-tag: the second line, such as the speaker's title and company."),
    handle: z
      .string()
      .min(1)
      .optional()
      .describe('end-card: the second line, such as an @handle or a site.'),
    cta: z
      .string()
      .min(1)
      .optional()
      .describe('end-card: the third line, a short call to action such as "Follow for part 2".'),
    text: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe(
        "hook-title and hook-card: the hook's words, from the user; never make them up. It wraps into up to 3 balanced lines; a line break (\\n) sets where a line ends. Required for them.",
      ),
    fontFamily: FontFamilyField.optional().describe(
      `name-tag, end-card and the hooks: the font for every line instead of Montserrat. ${FontFamilyField.description}`,
    ),
  }),
  z.strictObject({
    verb: z.literal('apply_recipe'),
    recipe: RecipeNameSchema.describe(
      `Apply a starter recipe as one edit. Give the timeline ranges for zooms and name tags. Captions use stored transcripts. The end card starts after the picture.\n${RECIPE_CATALOG.map(
        (r) => {
          const { summary, when, beats } = recipeListing(r);
          return `- ${r.name}: ${summary} When: ${when} Beats, in order: ${beats.join('; ')}.`;
        },
      ).join('\n')}`,
    ),
    hook: recipeRange('hook', 'the opening line, from a sentence in timeline_transcript.'),
    key: recipeRange('key', 'the line that matters most.'),
    reveal: recipeRange('reveal', 'the moment that opens on a detail and widens.'),
    tag: recipeRange('tag', 'where the name tag shows, while the speaker talks early on.'),
    endCardSec: z
      .number()
      .positive()
      .describe(
        'How long the end card plays after the picture, in seconds (at least 0.5), such as 3. It makes the video that much longer.',
      ),
    name: z
      .string()
      .min(1)
      .describe("The cards' name, such as the speaker's. Take it from the user; never invent it."),
    role: z
      .string()
      .min(1)
      .optional()
      .describe("The name tag's second line, such as the speaker's title and company."),
    handle: z
      .string()
      .min(1)
      .optional()
      .describe("The end card's second line, such as an @handle or a site."),
    cta: z
      .string()
      .min(1)
      .optional()
      .describe('The end card\'s third line, a short call to action such as "Follow for part 2".'),
    fontFamily: FontFamilyField.optional().describe(
      `The captions' and cards' font instead of Montserrat. ${FontFamilyField.description}`,
    ),
  }),
  z.object({
    verb: z.literal('set_loudness'),
    targetLufs: TargetLufsSchema.nullable().describe(
      'Normalize the exported mp4 to this integrated loudness in LUFS: -14 for YouTube, Shorts, Reels and TikTok, -16 for podcasts. null turns it off. Applies to mp4 export only.',
    ),
  }),
  z.strictObject({
    verb: z.literal('set_target'),
    target: TargetNameSchema.describe(
      `Platform to make the timeline ready for, in one edit: canvas, fill, frame rate and the editor's -14 LUFS (no platform publishes a level). Warnings name what it can't fix, such as the length or a frame rate it had to keep; run it again after later edits to re-check.\n${TARGET_CATALOG.map(
        (t) => `- ${t.name}: ${t.summary}`,
      ).join('\n')}`,
    ),
    x: TargetPositionSchema.optional().describe(
      'Horizontal position of the picture on every media clip now on the picture track: 0 shows the left edge of the source, 0.5 the center, 1 the right edge. Keeps the speaker in frame on a vertical target.',
    ),
  }),
  z.object({
    verb: z.literal('make_short'),
    ranges: z
      .array(
        z.object({
          clipId: z
            .string()
            .describe(
              'A media clip on the source timeline whose transcript the indices come from.',
            ),
          fromIndex: z
            .number()
            .int()
            .nonnegative()
            .describe('First word of the range: its `index` from timeline_transcript.'),
          toIndex: z.number().int().nonnegative().describe('Last word of the range (inclusive).'),
          transcriptId: z
            .string()
            .optional()
            .describe(
              'The `transcriptId` the indices were read from; refused if the clip was transcribed again since.',
            ),
        }),
      )
      .min(1)
      .max(20)
      .describe(
        'Word ranges, played in this order (a later moment can open the short as its hook). Pick whole sentences from the timeline_transcript sentence outline; 15–60 s in all is typical. A range that starts or ends mid-sentence is made anyway, with a warning.',
      ),
    source: TimelineIdSchema.optional().describe(
      'Timeline to cut from (default "main"). Its silence and retake cuts carry into the short.',
    ),
    aspect: AspectSchema.optional().describe('Output shape (default 9:16).'),
    layout: ShortLayoutSchema.optional().describe(
      'Crop to fill (default), blur behind the full picture, or split into equal top and bottom panels.',
    ),
    bottomPath: z
      .string()
      .min(1)
      .optional()
      .describe(
        'For split only. Muted second video in the workspace. It follows the primary recording’s cuts.',
      ),
    offsetSec: z
      .number()
      .optional()
      .describe(
        'For split only. Bottom source time equals primary source time plus these seconds (default 0).',
      ),
    x: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe(
        'Horizontal position of the picture: 0 shows the left edge of the source, 0.5 the center, 1 the right edge. Put the speaker in frame.',
      ),
    y: z.number().min(0).max(1).optional().describe('Vertical position: 0 top, 1 bottom.'),
    captions: z
      .boolean()
      .optional()
      .describe('Burn in captions from the transcript (default true).'),
    maxWords: z
      .number()
      .int()
      .min(1)
      .max(12)
      .optional()
      .describe(
        `Most words per caption (default ${DEFAULT_CAPTION_WORDS}); 1 shows one word at a time. Words that start within a frame of each other share one.`,
      ),
    targetLufs: TargetLufsSchema.nullable()
      .optional()
      .describe(
        'Export loudness in LUFS (default -14, for Shorts, Reels and TikTok); null for off.',
      ),
    replace: z
      .boolean()
      .optional()
      .describe('Rebuild this timeline when it already holds a short (default: refuse).'),
  }),
  z.object({
    verb: z.literal('split_edit'),
    clipId: z.string().describe('The media clip the cut leads into: the clip right after the cut.'),
    kind: SplitEditKindSchema.describe(
      "L: this clip's picture comes in before the outgoing clip's voice ends, and the voice finishes over it. J: this clip's sound starts while the outgoing clip's picture holds. none: make the cut straight again.",
    ),
    wordIndex: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe(
        "The picture cuts just before this word (its `index` from timeline_transcript): for L a word of the clip before the cut, for J a word of this clip. Default: L cuts before the outgoing clip's last phrase, J on the first pause in this clip's speech.",
      ),
    transcriptId: z
      .string()
      .optional()
      .describe('The `transcriptId` the wordIndex was read from; refused if it changed.'),
    offsetSec: z
      .number()
      .positive()
      .max(MAX_SPLIT_EDIT_SEC)
      .optional()
      .describe(
        'Seconds between the picture cut and the sound cut, instead of timing it from the speech.',
      ),
  }),
  z.object({
    verb: z.literal('transition'),
    afterClipId: z
      .string()
      .describe('Add a transition after this clip, into the one that follows it.'),
    kind: TransitionKindSchema.optional(),
    durationSec: z.number().positive().max(10).optional(),
    track: z.string().optional(),
  }),
] as const;

/**
 * `set_transform` is split out from the editable set: it can rotate a clip or
 * make it partly transparent, which export refuses (see `assertCompilable` in
 * compile.ts), so the MCP server omits it and offers `set_framing` for fit, zoom
 * and position. The op layer still accepts it.
 */
const TRANSFORM_VERB_SCHEMA = z.object({
  verb: z.literal('set_transform'),
  clipId: z.string(),
  scale: z.number().positive().optional(),
  x: z.number().optional().describe('Horizontal center in [0,1].'),
  y: z.number().optional().describe('Vertical center in [0,1].'),
  rotationDeg: z.number().optional(),
  opacity: z.number().min(0).max(1).optional(),
});

/** Renderable editing verbs only — no `set_transform`. What the MCP
 *  `timeline_edit` accepts, so it can't author a doc the compiler refuses. */
export const EditableVerbSchema = z.discriminatedUnion('verb', EDITABLE_VERB_SCHEMAS);

/** The full verb vocabulary, including `set_transform` (accepted by the CLI/op layer). */
export const CompositionVerbSchema = z.discriminatedUnion('verb', [
  ...EDITABLE_VERB_SCHEMAS,
  TRANSFORM_VERB_SCHEMA,
]);
export type CompositionVerb = z.infer<typeof CompositionVerbSchema>;
export type CompositionVerbKind = CompositionVerb['verb'];

/** The impure capabilities `lowerVerb` needs — supplied by the I/O layer so the
 *  lowering stays unit-testable with stubs. */
export interface VerbContext {
  /** Probe media, deferring registration until the edit can use the file. */
  ingest: (
    path: string,
  ) => Promise<
    { mediaId: MediaId; durationSec: number; register?: () => Promise<void> } & Partial<MediaInfo>
  >;
  hasSplitPicture?: ShortSources['hasSplitPicture'];
  /** Plan a silence cut for a media clip (runs FFmpeg's silencedetect). */
  analyzeSilence: (comp: Composition, clipId: string, sensitivity?: number) => Promise<SilenceCut>;
  /** A media clip, its source's STORED transcript (the one whose word indices
   *  the caller saw) and the media the timeline uses; throws if it hasn't been
   *  transcribed. */
  transcript: (
    comp: Composition,
    clipId: string,
    transcriptId?: string,
  ) => Promise<{ clip: MediaClip; transcript: Transcript; media: Map<MediaId, MediaInfo> }>;
  /** Read another timeline of the workspace (make_short's source). */
  readTimeline: (timeline: string) => Promise<Composition>;
  /** The registered media, for source lengths (split_edit). */
  media?: (comp: Composition) => Promise<Map<MediaId, MediaInfo>>;
  /** The registered media's probed streams, for recorded frame rates (set_target). */
  mediaRefs?: () => Promise<Map<MediaId, MediaRef>>;
  /** A media clip's source audio levels around a time (runs FFmpeg), for
   *  placing cut and short edges in pauses; null when the source has no sound. */
  speechLevels: SpeechLevelsLookup;
  silenceGaps?: ShortSources['silenceGaps'];
  /** Track a clip is placed on when the verb doesn't say. */
  defaultTrack: string;
  /** The timeline being edited (default `main`); `applyVerbs` sets it. */
  timeline?: string;
  /** Hears what a verb did that the caller may not have meant (e.g. a short
   *  cut mid-sentence); `applyVerbs` collects them. */
  warn?: (message: string) => void;
}

const DEFAULT_TRACK = 'v0';

/** End time of the last clip on a track (0 if empty/missing) — the append point.
 *  Exported so the CLI shares one definition instead of a drifting copy. */
export function trackEnd(comp: Composition, trackId: string): number {
  const track = comp.tracks.find((t) => t.id === trackId);
  if (!track) return 0;
  return track.clips.reduce((end, c) => Math.max(end, clipEndSec(c)), 0);
}

/** Ops to create the named video track if it doesn't exist yet. */
export function ensureTrack(comp: Composition, trackId: string): CompositionOp[] {
  return comp.tracks.some((t) => t.id === trackId)
    ? []
    : [{ op: 'addTrack', track: videoTrack({ id: trackId }) }];
}

/** Tell the caller when a text's family isn't installed and a system font stands in. */
function warnFont(ctx: VerbContext, face: FontChoice, text: string): void {
  for (const note of fontFamilyNotes(face, [text])) ctx.warn?.(note);
}

/**
 * Lower one verb to the `CompositionOp`s that carry it out, against the CURRENT
 * document. Impure (mints ids, may `ingest`), but it never mutates `comp` — the
 * caller applies the returned ops through `mutateComposition` so the edit is
 * validated, recorded, and undoable. Text over the picture follows in
 * `lowerVerbs`, not here.
 */
export async function lowerVerb(
  comp: Composition,
  verb: CompositionVerb,
  ctx: VerbContext,
): Promise<CompositionOp[]> {
  switch (verb.verb) {
    case 'add_media': {
      const { mediaId, durationSec, register } = await ctx.ingest(verb.path);
      await register?.();
      const trackId = verb.track ?? ctx.defaultTrack;
      const clip = mediaClip({
        id: verb.id ?? makeClipId(),
        mediaId,
        sourceInSec: verb.sourceInSec ?? 0,
        sourceOutSec: verb.sourceOutSec ?? durationSec,
        startSec: verb.startSec ?? trackEnd(comp, trackId),
      });
      return [...ensureTrack(comp, trackId), { op: 'addClip', trackId, clip }];
    }
    case 'add_text': {
      const trackId = verb.track ?? ctx.defaultTrack;
      const style: Record<string, unknown> = {};
      if (verb.fontSize !== undefined) style.fontSize = verb.fontSize;
      if (verb.color !== undefined) style.color = verb.color;
      if (verb.background !== undefined) style.background = verb.background;
      if (verb.anchor !== undefined) style.anchor = verb.anchor;
      if (verb.fontFamily !== undefined) style.fontFamily = verb.fontFamily;
      if (verb.fontWeight !== undefined) style.fontWeight = verb.fontWeight;
      if (verb.outline !== undefined) style.outline = verb.outline;
      if (verb.shadow !== undefined) style.shadow = verb.shadow;
      if (verb.uppercase !== undefined) style.uppercase = verb.uppercase;
      warnFont(
        ctx,
        { family: verb.fontFamily, weight: verb.fontWeight },
        drawnText(verb.text, { uppercase: verb.uppercase }),
      );
      const clip = textClip({
        id: verb.id ?? makeClipId(),
        text: verb.text,
        durationSec: verb.durationSec,
        startSec: verb.startSec ?? trackEnd(comp, trackId),
        style,
      });
      return [...ensureTrack(comp, trackId), { op: 'addClip', trackId, clip }];
    }
    case 'edit_text': {
      const { clipId, verb: _verb, text, ...fields } = verb;
      // A field passed as undefined is the same as one left out.
      const style = Object.fromEntries(
        Object.entries(fields).filter(([, value]) => value !== undefined),
      );
      const hasStyle = Object.keys(style).length > 0;
      if (text === undefined && !hasStyle) return [];
      const found = findClip(comp, clipId);
      const edited = found?.clip;
      // An anchor asked for places the text up and down again, not its baseline.
      if (
        fields.anchor !== undefined &&
        edited?.kind === 'text' &&
        edited.style.baselineY !== undefined
      ) {
        // Off its own track, the baseline tells a card or hook line from a caption.
        style.baselineY =
          edited.style.margin && !isPresetTrack(found?.track.id)
            ? anchoredBaselineY(comp, {
                ...edited.style,
                anchor: fields.anchor,
                fontSize: fields.fontSize ?? edited.style.fontSize,
              })
            : null;
      }
      const isFontTouched = [text, fields.fontFamily, fields.fontWeight, fields.uppercase].some(
        (v) => v !== undefined,
      );
      if (edited?.kind === 'text' && isFontTouched) {
        // null takes the field off; undefined keeps the clip's.
        const face: FontChoice = {
          family:
            fields.fontFamily === undefined
              ? edited.style.fontFamily
              : (fields.fontFamily ?? undefined),
          weight:
            fields.fontWeight === undefined
              ? edited.style.fontWeight
              : (fields.fontWeight ?? undefined),
        };
        const uppercase = fields.uppercase ?? edited.style.uppercase;
        warnFont(ctx, face, drawnText(text ?? edited.text, { uppercase }));
      }
      if (edited?.kind === 'text' && edited.words && text !== undefined && text !== edited.text) {
        ctx.warn?.(
          `Text clip "${clipId}" drops its word timings with the new text, so its highlight no longer follows the speech. Run timeline captions again to time it.`,
        );
      } else if (
        edited?.kind === 'text' &&
        edited.words &&
        edited.style.highlight &&
        fields.background
      ) {
        ctx.warn?.(
          `Text clip "${clipId}" on a box of its own is drawn whole, without the word highlight, since FFmpeg sizes the box to the whole line and a word could fall outside it; take the box off (background: null) to keep the highlight.`,
        );
      }
      return [
        {
          op: 'setText',
          clipId,
          ...(text !== undefined ? { text } : {}),
          ...(hasStyle ? { style } : {}),
        },
      ];
    }
    case 'set_duration':
      return [{ op: 'setDuration', clipId: verb.clipId, durationSec: verb.durationSec }];
    case 'add_color': {
      const trackId = verb.track ?? ctx.defaultTrack;
      const clip = colorClip({
        id: verb.id ?? makeClipId(),
        color: verb.color,
        durationSec: verb.durationSec,
        startSec: verb.startSec ?? trackEnd(comp, trackId),
      });
      return [...ensureTrack(comp, trackId), { op: 'addClip', trackId, clip }];
    }
    case 'trim':
    case 'move':
    case 'remove':
    case 'remove_silence':
    case 'cut_words':
    case 'remove_retakes':
    case 'split_edit':
      return (await lowerPictureVerb(comp, verb, ctx)).ops;
    case 'split':
      return [{ op: 'splitClip', clipId: verb.clipId, atSec: verb.atSec, newClipId: makeClipId() }];
    case 'caption_speech': {
      const style: Partial<TextStyle> = {};
      if (verb.fontSize !== undefined) style.fontSize = verb.fontSize;
      if (verb.color !== undefined) style.color = verb.color;
      if (verb.background !== undefined) style.background = verb.background;
      if (verb.anchor !== undefined) style.anchor = verb.anchor;
      if (verb.margin !== undefined) style.margin = { x: captionSideMargin(comp), y: verb.margin };
      if (verb.fontFamily !== undefined) style.fontFamily = verb.fontFamily;
      if (verb.fontWeight !== undefined) style.fontWeight = verb.fontWeight;
      if (verb.outline !== undefined) style.outline = verb.outline;
      if (verb.shadow !== undefined) style.shadow = verb.shadow;
      if (verb.uppercase !== undefined) style.uppercase = verb.uppercase;
      const plan = await planCaptions(
        comp,
        {
          clipId: verb.clipId,
          transcriptId: verb.transcriptId,
          maxWords: verb.maxWords,
          track: verb.track,
          preset: verb.style,
          style,
        },
        (clipId, transcriptId) => ctx.transcript(comp, clipId, transcriptId),
      );
      for (const warning of plan.warnings) ctx.warn?.(warning);
      return plan.ops;
    }
    case 'reframe':
      return planReframe(comp, verb).ops;
    case 'set_framing':
      return planFraming(comp, verb);
    case 'apply_preset': {
      const plan = await planPreset(comp, verb, ctx.speechLevels);
      for (const warning of plan.warnings) ctx.warn?.(warning);
      return plan.ops;
    }
    case 'apply_recipe': {
      const { verb: _verb, ...request } = verb;
      const plan = await planRecipe(comp, request, {
        transcript: ctx.transcript,
        levels: ctx.speechLevels,
      });
      for (const warning of plan.warnings) ctx.warn?.(warning);
      return plan.ops;
    }
    case 'set_loudness':
      return (comp.loudness?.targetLufs ?? null) === verb.targetLufs
        ? []
        : [{ op: 'setLoudness', targetLufs: verb.targetLufs }];
    case 'set_target': {
      const refs = needsRecordedRates(comp, verb.target) ? await ctx.mediaRefs?.() : undefined;
      const plan = planTarget(comp, verb, (mediaId) => recordedFrameRate(refs?.get(mediaId)));
      for (const warning of plan.warnings) ctx.warn?.(warning);
      return plan.ops;
    }
    case 'make_short': {
      const sourceId = verb.source ?? MAIN_TIMELINE;
      checkShortTimelines(ctx.timeline ?? MAIN_TIMELINE, sourceId);
      let registerBottom: (() => Promise<void>) | undefined;
      const plan = await planShort(
        comp,
        await ctx.readTimeline(sourceId),
        {
          ranges: verb.ranges,
          aspect: verb.aspect,
          layout: verb.layout,
          bottomPath: verb.bottomPath,
          offsetSec: verb.offsetSec,
          x: verb.x,
          y: verb.y,
          captions: verb.captions,
          maxWords: verb.maxWords,
          targetLufs: verb.targetLufs,
          replace: verb.replace,
        },
        {
          transcript: ctx.transcript,
          levels: ctx.speechLevels,
          silenceGaps: ctx.silenceGaps,
          hasSplitPicture: ctx.hasSplitPicture,
          ingest: async (path) => {
            const media = await ctx.ingest(path);
            registerBottom = media.register;
            return media;
          },
        },
      );
      await registerBottom?.();
      for (const warning of plan.warnings) ctx.warn?.(warning);
      return plan.ops;
    }
    case 'transition':
      return [
        {
          op: 'addTransition',
          trackId: verb.track ?? ctx.defaultTrack,
          transition: {
            afterClipId: verb.afterClipId,
            kind: verb.kind ?? 'fade',
            durationSec: verb.durationSec ?? 1,
          },
        },
      ];
    case 'set_transform': {
      const transform: Record<string, number> = {};
      if (verb.scale !== undefined) transform.scale = verb.scale;
      if (verb.x !== undefined) transform.x = verb.x;
      if (verb.y !== undefined) transform.y = verb.y;
      if (verb.rotationDeg !== undefined) transform.rotationDeg = verb.rotationDeg;
      if (verb.opacity !== undefined) transform.opacity = verb.opacity;
      if (Object.keys(transform).length === 0) return []; // nothing to set — no-op.
      return [{ op: 'setTransform', clipId: verb.clipId, transform }];
    }
    default: {
      const _exhaustive: never = verb;
      throw new Error(`Unknown verb: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

/** The verbs that change what the picture track plays, or when. */
type PictureVerb = Extract<
  CompositionVerb,
  {
    verb:
      | 'trim'
      | 'move'
      | 'remove'
      | 'remove_silence'
      | 'cut_words'
      | 'remove_retakes'
      | 'split_edit';
  }
>;

const PICTURE_VERBS: ReadonlySet<CompositionVerbKind> = new Set<PictureVerb['verb']>([
  'trim',
  'move',
  'remove',
  'remove_silence',
  'cut_words',
  'remove_retakes',
  'split_edit',
]);

function isPictureVerb(verb: CompositionVerb): verb is PictureVerb {
  return PICTURE_VERBS.has(verb.verb);
}

/** Lower a verb that can change the picture, with what it cuts, so the text
 *  over the picture can follow (see `followPicture`). */
async function lowerPictureVerb(
  comp: Composition,
  verb: PictureVerb,
  ctx: VerbContext,
): Promise<PictureEdit> {
  switch (verb.verb) {
    case 'trim':
      // An intent-free verb lowers to nothing; `mutateComposition`'s empty-batch
      // guard then makes it a true no-op (no rev bump, no spurious undo entry).
      if (verb.sourceInSec === undefined && verb.sourceOutSec === undefined) return { ops: [] };
      return {
        ops: [
          {
            op: 'setTrim',
            clipId: verb.clipId,
            ...(verb.sourceInSec !== undefined ? { sourceInSec: verb.sourceInSec } : {}),
            ...(verb.sourceOutSec !== undefined ? { sourceOutSec: verb.sourceOutSec } : {}),
          },
        ],
      };
    case 'move':
      if (verb.startSec === undefined && verb.toTrack === undefined) return { ops: [] };
      return {
        ops: moveOps(comp, {
          clipId: verb.clipId,
          ...(verb.startSec !== undefined ? { startSec: verb.startSec } : {}),
          ...(verb.toTrack !== undefined ? { toTrackId: verb.toTrack } : {}),
        }),
      };
    case 'remove':
      return { ops: [{ op: 'removeClip', clipId: verb.clipId }] };
    case 'remove_silence': {
      // Nothing to cut lowers to an empty batch, which is a true no-op.
      const { op } = await ctx.analyzeSilence(comp, verb.clipId, verb.sensitivity);
      return op ? { ops: [op], silence: removedRanges(comp, op) } : { ops: [] };
    }
    case 'cut_words':
    case 'remove_retakes': {
      const { clip, transcript, media } = await ctx.transcript(
        comp,
        verb.clipId,
        verb.transcriptId,
      );
      const cutWords =
        verb.verb === 'cut_words'
          ? [{ fromIndex: verb.fromIndex, toIndex: verb.toIndex }]
          : findRetakes(clipWords(transcript, clip));
      const op = await planWordCutInPauses(comp, clip, transcript, cutWords, {
        media,
        levels: (atSec) => ctx.speechLevels(comp, clip.id, atSec),
        warn: ctx.warn,
      });
      if (!op && verb.verb === 'cut_words') {
        throw new TranscriptError(
          `Words ${verb.fromIndex}..${verb.toIndex} aren't inside clip "${verb.clipId}".`,
        );
      }
      return op ? { ops: [op], cutWords } : { ops: [] };
    }
    case 'split_edit': {
      const plan = await planSplitEdit(
        comp,
        {
          clipId: verb.clipId,
          kind: verb.kind,
          wordIndex: verb.wordIndex,
          transcriptId: verb.transcriptId,
          offsetSec: verb.offsetSec,
        },
        { transcript: ctx.transcript, media: ctx.media },
      );
      for (const note of plan.notes) ctx.warn?.(note);
      return { ops: plan.ops };
    }
  }
}

/**
 * Lower a batch of verbs against the CURRENT doc, threading state so each verb
 * sees the effect of the ones before it (e.g. a default append point shifts as
 * earlier verbs add clips). Returns the flat op list to apply atomically.
 *
 * Text over the picture follows each run of verbs that change the picture as a
 * whole, not verb by verb: clips being reordered overlap on the way, where it
 * can't be told which of them a text belongs to.
 */
export async function lowerVerbs(
  comp: Composition,
  verbs: CompositionVerb[],
  ctx: VerbContext,
): Promise<CompositionOp[]> {
  let doc = comp;
  const all: CompositionOp[] = [];
  const apply = (ops: CompositionOp[]): void => {
    all.push(...ops);
    doc = applyOps(doc, ops);
  };
  let runStart = comp;
  let run: PictureEdit[] = [];
  const goneWithPicture = new Set<string>();
  const followRun = async (): Promise<void> => {
    if (run.length === 0) return;
    const follow = await followPicture(runStart, doc, run, ctx.transcript);
    run = [];
    for (const clipId of follow.removed) goneWithPicture.add(clipId);
    for (const warning of follow.warnings) ctx.warn?.(warning);
    apply(follow.ops);
  };
  for (const verb of verbs) {
    // A clip added in the place of one just removed keeps the text there, so
    // it belongs to the same run.
    if (run.length > 0 && (verb.verb === 'add_media' || verb.verb === 'add_color')) {
      const ops = await lowerVerb(doc, verb, ctx);
      run.push({ ops });
      apply(ops);
      if (verb.id) goneWithPicture.delete(verb.id);
      continue;
    }
    // With its last clip gone, the text left would count as the picture.
    const isPictureEdit =
      isPictureVerb(verb) && !isTextOverPicture(run.length > 0 ? runStart : doc, verb.clipId);
    if (!isPictureEdit) await followRun();
    // This verb gives the id of a removed text to a new one.
    if ('id' in verb && verb.id) goneWithPicture.delete(verb.id);
    if ('clipId' in verb && verb.clipId && goneWithPicture.has(verb.clipId)) {
      // Removing a card clip by clip still works once its background took its lines.
      if (verb.verb !== 'remove') {
        ctx.warn?.(
          `Skipped ${verb.verb} on "${verb.clipId}": this edit removed it with the picture under it.`,
        );
      }
      continue;
    }
    if (!isPictureEdit) {
      apply(await lowerVerb(doc, verb, ctx));
      continue;
    }
    if (run.length === 0) runStart = doc;
    const edit = await lowerPictureVerb(doc, verb, ctx);
    run.push(edit);
    apply(edit.ops);
  }
  await followRun();
  return all;
}

function isTextOverPicture(comp: Composition, clipId: string): boolean {
  return videoLayers(comp).overlays.some((t) => t.clips.some((c) => c.id === clipId));
}

export { DEFAULT_TRACK as DEFAULT_VERB_TRACK };
