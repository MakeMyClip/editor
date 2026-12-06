/**
 * `pnpm gallery [<name>…]` remakes `docs/gallery.md` and the stills in
 * `docs/gallery/`: one per editing preset, caption style and starter recipe,
 * shown on a synthetic talking video with a hand-written transcript. The edits
 * go through the same planners as the CLI and MCP, and the frames through the
 * frame preview, so a still shows what the code does now. With names, only
 * those stills are made again.
 *
 * Needs an FFmpeg that can draw text and the Montserrat font installed
 * (`clip fonts` says where to get it): a still drawn in a fallback font would
 * show the wrong look, so any warning stops the run.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { quoteFilterArg } from '../src/ffmpeg/escape.js';
import { familyFontFile } from '../src/ffmpeg/font.js';
import { listFilters, runFfmpeg } from '../src/ffmpeg/run.js';
import { type CaptionStyleName, planCaptions } from '../src/timeline/captions.js';
import { buildFrameAtPlan, type MediaInfo } from '../src/timeline/compile.js';
import { type Composition, emptyComposition, findClip } from '../src/timeline/composition.js';
import { applyOps, mediaClip, videoTrack } from '../src/timeline/ops.js';
import { measureSpeechLevels } from '../src/timeline/pauses.js';
import { PRESET_CATALOG, planPreset } from '../src/timeline/presets.js';
import { planRecipe, RECIPE_CATALOG, type RecipeRequest } from '../src/timeline/recipes.js';
import { runPlan } from '../src/timeline/run-plan.js';
import type { MediaId } from '../src/timeline/schema.js';
import type { ShortTranscriptLookup, SpeechLevelsLookup } from '../src/timeline/shorts.js';
import { planSplitEdit, splitEditOf } from '../src/timeline/split-edit.js';
import type { Transcript } from '../src/timeline/transcript.js';

const ROOT = resolve(fileURLToPath(import.meta.url), '../..');
export const GALLERY_DIR = join(ROOT, 'docs/gallery');
export const GALLERY_PAGE = join(ROOT, 'docs/gallery.md');

const W = 1080;
const H = 1920;
const FPS = 30;

interface Line {
  text: string;
  fromSec: number;
  toSec: number;
}

/** A synthetic speaker: a still figure, a tone while each line is said, and the words timed evenly. */
interface Speaker {
  mediaId: MediaId;
  file: string;
  lengthSec: number;
  lines: Line[];
  /** Background top and bottom colors and the figure's x, so two speakers tell apart. */
  look: { top: [number, number, number]; bottom: [number, number, number]; faceX: number };
  /** Tone pitch in Hz. */
  pitch: number;
}

const HOST: Speaker = {
  mediaId: 'm_9a11e7000001' as MediaId,
  file: 'host.mp4',
  lengthSec: 12,
  lines: [
    { text: 'Stop editing your videos by hand.', fromSec: 0.3, toSec: 2.6 },
    { text: 'One command lays the captions, the zooms and the cards.', fromSec: 3.1, toSec: 6.2 },
    { text: 'Here is the line that matters most.', fromSec: 6.8, toSec: 9.4 },
    { text: 'Follow for part two.', fromSec: 9.9, toSec: 11.6 },
  ],
  look: { top: [26, 34, 74], bottom: [112, 72, 132], faceX: 540 },
  pitch: 220,
};

/** A second speaker for the split edits, in other colors and a little to the right. Its
 *  recording starts 2 s before it is cut in, so an L-cut has picture to bring in early. */
const GUEST: Speaker = {
  mediaId: 'm_9a11e7000002' as MediaId,
  file: 'guest.mp4',
  lengthSec: 8,
  lines: [
    { text: 'Thanks for having me.', fromSec: 2.4, toSec: 3.8 },
    { text: 'Here is what we found in the data.', fromSec: 4.3, toSec: 6.6 },
  ],
  look: { top: [16, 50, 58], bottom: [36, 116, 108], faceX: 600 },
  pitch: 330,
};

/** The card text every example uses: synthetic, never a real person. */
const AUTHOR = {
  name: 'Alex Rivera',
  role: 'Founder, Northwind',
  handle: '@alexrivera',
  cta: 'Follow for part 2',
};

interface Scene {
  dir: string;
  media: Map<MediaId, MediaInfo>;
  transcripts: Map<MediaId, Transcript>;
  transcript: ShortTranscriptLookup;
  levels: SpeechLevelsLookup;
  /** Mints clip ids in order, so a remade still matches the last one byte for byte. */
  mintId: () => string;
}

interface Frame {
  doc: Composition;
  atSec: number;
  /** What the frame shows, under its time. */
  label: string;
}

interface Row {
  /** Shown above the row when a still has more than one. */
  title?: string;
  frames: Frame[];
}

interface Shot {
  rows: Row[];
  warnings: string[];
}

export type GallerySection =
  | 'Zoom presets'
  | 'Author cards'
  | 'Split edits'
  | 'Caption styles'
  | 'Starter recipes';

export interface GalleryEntry {
  /** A preset, caption style or recipe name; the still is `docs/gallery/<name>.jpg`. */
  name: string;
  section: GallerySection;
  /** The commands that make the edits shown, built from the same values as the edits. */
  commands: string[];
  /** What the still's labels need explained, under the catalog summary. */
  note?: string;
  shoot: (scene: Scene) => Promise<Shot>;
}

function words(line: Line): Transcript['words'] {
  const list = line.text.split(' ');
  const step = (line.toSec - line.fromSec) / list.length;
  return list.map((text, i) => ({
    text,
    startSec: Math.round((line.fromSec + i * step) * 100) / 100,
    endSec: Math.round((line.fromSec + (i + 1) * step - 0.04) * 100) / 100,
  }));
}

function transcriptOf(speaker: Speaker): Transcript {
  return {
    version: 1,
    mediaId: speaker.mediaId,
    language: 'en',
    source: 'whisper-cpp',
    model: 'gallery',
    modelKey: 'gallery',
    requestedLanguage: 'en',
    sourceSize: 1,
    sourceMtimeMs: 1,
    words: speaker.lines.flatMap(words),
  };
}

/** A figure on a gradient: a face with eyes over a body, on a faint grid. */
function sceneFilter({ top, bottom, faceX }: Speaker['look']): string {
  const channel = (i: 0 | 1 | 2, skin: number, eye: number, body: number): string => {
    const eyes = `lte(hypot(X-${faceX - 42},Y-610),13)+lte(hypot(X-${faceX + 42},Y-610),13)`;
    const face = `lte(hypot(X-${faceX},Y-640),150)`;
    const torso = `lte(pow((X-${faceX})/390,2)+pow((Y-1520)/640,2),1)`;
    const sky = `${top[i]}+${bottom[i] - top[i]}*Y/H`;
    return quoteFilterArg(`if(${eyes},${eye},if(${face},${skin},if(${torso},${body},${sky})))`);
  };
  return [
    `geq=r=${channel(0, 232, 28, 38)}:g=${channel(1, 186, 28, 48)}:b=${channel(2, 142, 32, 66)}`,
    'drawgrid=w=90:h=90:t=2:c=white@0.06',
  ].join(',');
}

async function makeSource(speaker: Speaker, dir: string): Promise<string> {
  const still = join(dir, `${speaker.file}.png`);
  await runFfmpeg([
    ...['-hide_banner', '-loglevel', 'error', '-y'],
    ...['-f', 'lavfi', '-i', `color=c=black:s=${W}x${H}:d=1`],
    ...['-vf', sceneFilter(speaker.look), '-frames:v', '1', still],
  ]);
  const spoken = speaker.lines
    .map(({ fromSec, toSec }) => `between(t\\,${fromSec}\\,${toSec})`)
    .join('+');
  const path = join(dir, speaker.file);
  await runFfmpeg([
    ...['-hide_banner', '-loglevel', 'error', '-y'],
    ...['-loop', '1', '-framerate', String(FPS), '-t', String(speaker.lengthSec), '-i', still],
    ...[
      '-f',
      'lavfi',
      '-i',
      `aevalsrc=0.3*sin(2*PI*${speaker.pitch}*t)*(${spoken}):s=48000:c=stereo:d=${speaker.lengthSec}`,
    ],
    ...['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', path],
  ]);
  return path;
}

async function makeScene(dir: string, speakers: Speaker[]): Promise<Scene> {
  const media = new Map<MediaId, MediaInfo>();
  const transcripts = new Map<MediaId, Transcript>();
  for (const speaker of speakers) {
    const path = await makeSource(speaker, dir);
    media.set(speaker.mediaId, { path, hasAudio: true, durationSec: speaker.lengthSec });
    transcripts.set(speaker.mediaId, transcriptOf(speaker));
  }
  const mediaClipOf = (doc: Composition, clipId: string) => {
    const clip = findClip(doc, clipId)?.clip;
    if (clip?.kind !== 'media')
      throw new Error(`No media clip "${clipId}" in the gallery timeline.`);
    return clip;
  };
  let next = 0;
  return {
    dir,
    media,
    transcripts,
    transcript: async (doc, clipId) => {
      const clip = mediaClipOf(doc, clipId);
      const transcript = transcripts.get(clip.mediaId);
      if (!transcript) throw new Error(`No transcript for ${clip.mediaId}.`);
      return { clip, transcript };
    },
    levels: async (doc, clipId, aroundSec) => {
      const info = media.get(mediaClipOf(doc, clipId).mediaId);
      return info ? measureSpeechLevels(info.path, aroundSec) : null;
    },
    mintId: () => `clip_${(++next).toString(16).padStart(8, '0')}`,
  };
}

/** The host's whole recording on a 9:16 timeline that fills the frame. */
function hostTimeline(): Composition {
  return applyOps(emptyComposition({ width: W, height: H, fps: FPS, fit: 'cover' }), [
    { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
    {
      op: 'addClip',
      trackId: 'v0',
      clip: mediaClip({
        id: 'host',
        mediaId: HOST.mediaId,
        sourceOutSec: HOST.lengthSec,
        startSec: 0,
      }),
    },
  ]);
}

const seconds = (sec: number): string => `${(Math.round(sec * 10) / 10).toFixed(1)} s`;
const mid = (fromSec: number, toSec: number): number => (fromSec + toSec) / 2;
/** A value as the shell would need it: quoted when it has a space. */
const shellArg = (value: string): string =>
  /[\s"'$`\\]/.test(value) ? JSON.stringify(value) : value;

function zoomEntry(
  preset: 'punch-in' | 'push-in' | 'pull-back',
  fromSec: number,
  toSec: number,
): GalleryEntry {
  return {
    name: preset,
    section: 'Zoom presets',
    commands: [`clip timeline preset ${preset} ${fromSec} ${toSec}`],
    shoot: async (scene) => {
      const plan = await planPreset(
        hostTimeline(),
        { preset, fromSec, toSec },
        scene.levels,
        scene.mintId,
      );
      const doc = applyOps(hostTimeline(), plan.ops);
      const at = (atSec: number, label: string): Frame => ({ doc, atSec, label });
      const frames =
        preset === 'punch-in'
          ? [
              at(plan.fromSec - 0.6, 'wide'),
              at(mid(plan.fromSec, plan.toSec), `punch-in ${plan.scale}`),
              at(plan.toSec + 0.6, 'wide again'),
            ]
          : preset === 'push-in'
            ? [
                at(plan.fromSec + 0.1, 'push-in starts'),
                at(plan.toSec - 0.1, `pushed in to ${plan.scale}`),
                at(plan.toSec + 0.6, 'cut back wide'),
              ]
            : [
                at(plan.fromSec - 0.6, 'wide'),
                at(plan.fromSec + 0.1, `cut in at ${plan.scale}`),
                at(plan.toSec - 0.1, 'pulled back wide'),
              ];
      return { rows: [{ frames }], warnings: plan.warnings };
    },
  };
}

function captionsEntry(style: CaptionStyleName): GalleryEntry {
  return {
    name: style,
    section: 'Caption styles',
    commands: [`clip timeline captions --style ${style}`],
    shoot: async (scene) => {
      const doc = hostTimeline();
      const plan = await planCaptions(
        doc,
        { preset: style },
        (clipId, transcriptId) => scene.transcript(doc, clipId, transcriptId),
        scene.mintId,
      );
      const captioned = applyOps(doc, plan.ops);
      const spoken = HOST.lines.flatMap(words);
      // A frame in the middle of a word, where a highlight or a pop has settled.
      const saying = (text: string): Frame => {
        const word = spoken.find((w) => w.text.replace(/\W/g, '') === text);
        if (!word) throw new Error(`The gallery transcript has no word "${text}".`);
        return {
          doc: captioned,
          atSec: mid(word.startSec, word.endSec),
          label: `saying "${text}"`,
        };
      };
      return {
        rows: [{ frames: [saying('editing'), saying('zooms'), saying('matters')] }],
        warnings: plan.warnings,
      };
    },
  };
}

const NAME_TAG = { fromSec: 3.1, toSec: 6.2 };

const nameTagEntry: GalleryEntry = {
  name: 'name-tag',
  section: 'Author cards',
  commands: [
    `clip timeline preset name-tag ${NAME_TAG.fromSec} ${NAME_TAG.toSec} --name ${shellArg(AUTHOR.name)} --role ${shellArg(AUTHOR.role)}`,
    'clip timeline captions --style bold-yellow',
  ],
  shoot: async (scene) => {
    const tag = await planPreset(
      hostTimeline(),
      { preset: 'name-tag', ...NAME_TAG, name: AUTHOR.name, role: AUTHOR.role },
      undefined,
      scene.mintId,
    );
    const tagged = applyOps(hostTimeline(), tag.ops);
    const captions = await planCaptions(
      tagged,
      { preset: 'bold-yellow' },
      (clipId, transcriptId) => scene.transcript(tagged, clipId, transcriptId),
      scene.mintId,
    );
    const atSec = mid(tag.fromSec, tag.toSec);
    return {
      rows: [
        {
          frames: [
            { doc: tagged, atSec, label: 'name tag' },
            { doc: applyOps(tagged, captions.ops), atSec, label: 'over captions' },
          ],
        },
      ],
      warnings: [...tag.warnings, ...captions.warnings],
    };
  },
};

const END_CARD = { fromSec: HOST.lengthSec, toSec: HOST.lengthSec + 3 };

const endCardEntry: GalleryEntry = {
  name: 'end-card',
  section: 'Author cards',
  commands: [
    `clip timeline preset end-card ${END_CARD.fromSec} ${END_CARD.toSec} --name ${shellArg(AUTHOR.name)} --handle ${shellArg(AUTHOR.handle)} --cta ${shellArg(AUTHOR.cta)}`,
  ],
  shoot: async (scene) => {
    const plan = await planPreset(
      hostTimeline(),
      {
        preset: 'end-card',
        ...END_CARD,
        name: AUTHOR.name,
        handle: AUTHOR.handle,
        cta: AUTHOR.cta,
      },
      undefined,
      scene.mintId,
    );
    const doc = applyOps(hostTimeline(), plan.ops);
    return {
      rows: [
        {
          frames: [
            { doc, atSec: plan.fromSec - 0.3, label: 'the picture ends' },
            { doc, atSec: mid(plan.fromSec, plan.toSec), label: 'end card' },
          ],
        },
      ],
      warnings: plan.warnings,
    };
  },
};

/** Where the host's recording is cut to the guest in the split-edit examples. */
const HOST_OUT_SEC = 6.5;
const GUEST_IN_SEC = 2;

/** The host's first two lines, then the guest. */
function interviewTimeline(): Composition {
  return applyOps(emptyComposition({ width: W, height: H, fps: FPS, fit: 'cover' }), [
    { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
    {
      op: 'addClip',
      trackId: 'v0',
      clip: mediaClip({
        id: 'host',
        mediaId: HOST.mediaId,
        sourceOutSec: HOST_OUT_SEC,
        startSec: 0,
      }),
    },
    {
      op: 'addClip',
      trackId: 'v0',
      clip: mediaClip({
        id: 'guest',
        mediaId: GUEST.mediaId,
        sourceInSec: GUEST_IN_SEC,
        sourceOutSec: GUEST.lengthSec,
        startSec: HOST_OUT_SEC,
      }),
    },
  ]);
}

const splitEditEntry: GalleryEntry = {
  name: 'split-edit',
  section: 'Split edits',
  commands: ['clip timeline split-edit guest L', 'clip timeline split-edit guest J'],
  note: `A is the host's recording and B the guest's, cut together at ${HOST_OUT_SEC} s; each row is one split edit on that cut. The frames show the picture, and the labels say whose sound plays.`,
  shoot: async (scene) => {
    const rows: Row[] = [];
    const warnings: string[] = [];
    for (const kind of ['L', 'J'] as const) {
      const doc = interviewTimeline();
      const plan = await planSplitEdit(
        doc,
        { clipId: 'guest', kind },
        {
          transcript: scene.transcript,
          media: async () => scene.media,
        },
      );
      const edited = applyOps(doc, plan.ops);
      const guest = findClip(edited, 'guest')?.clip;
      const offset = guest ? splitEditOf(guest).splitEdit?.pictureOffsetSec : undefined;
      if (offset === undefined) throw new Error(`The ${kind}-cut set no picture offset.`);
      // The picture cut moves; the sound cut stays where the clips meet.
      const pictureCut = HOST_OUT_SEC + offset;
      const [first, second] =
        kind === 'L' ? [pictureCut, HOST_OUT_SEC] : [HOST_OUT_SEC, pictureCut];
      rows.push({
        title:
          kind === 'L'
            ? "L-cut: A's sound runs on under B's picture"
            : "J-cut: B's sound starts under A's picture",
        frames: [
          { doc: edited, atSec: first - 0.4, label: 'picture A, sound A' },
          {
            doc: edited,
            atSec: mid(first, second),
            label: kind === 'L' ? 'picture B, sound A' : 'picture A, sound B',
          },
          { doc: edited, atSec: second + 0.4, label: 'picture B, sound B' },
        ],
      });
    }
    return { rows, warnings };
  },
};

function recipeEntry(request: RecipeRequest): GalleryEntry {
  const range = (name: 'hook' | 'key' | 'reveal' | 'tag'): string[] => {
    const value = request[name];
    return value ? [`--${name}`, `${value.fromSec}-${value.toSec}`] : [];
  };
  const text = (flag: string, value: string | undefined): string[] =>
    value === undefined ? [] : [flag, shellArg(value)];
  return {
    name: request.recipe,
    section: 'Starter recipes',
    commands: [
      [
        'clip timeline recipe',
        request.recipe,
        ...range('hook'),
        ...range('key'),
        ...range('reveal'),
        ...range('tag'),
        ...['--end-card', String(request.endCardSec)],
        ...text('--name', request.name),
        ...text('--role', request.role),
        ...text('--handle', request.handle),
        ...text('--cta', request.cta),
      ].join(' '),
    ],
    shoot: async (scene) => {
      const plan = await planRecipe(
        hostTimeline(),
        request,
        { transcript: scene.transcript, levels: scene.levels },
        scene.mintId,
      );
      const doc = applyOps(hostTimeline(), plan.ops);
      const frames: Frame[] = [];
      for (const beat of plan.beats) {
        if (beat.fromSec === undefined || beat.toSec === undefined) continue;
        const label =
          beat.beat === 'name-tag' || beat.beat === 'end-card'
            ? beat.beat.replace('-', ' ')
            : `${beat.beat} on ${beat.on}`;
        frames.push({ doc, atSec: mid(beat.fromSec, beat.toSec), label });
      }
      frames.sort((a, b) => a.atSec - b.atSec);
      return { rows: [{ frames }], warnings: plan.warnings };
    },
  };
}

export const GALLERY: readonly GalleryEntry[] = [
  zoomEntry('punch-in', 6.8, 9.4),
  zoomEntry('push-in', 0.3, 2.85),
  zoomEntry('pull-back', 3.1, 6.2),
  nameTagEntry,
  endCardEntry,
  splitEditEntry,
  captionsEntry('bold-yellow'),
  captionsEntry('clean-box'),
  captionsEntry('word-highlight'),
  captionsEntry('word-box'),
  captionsEntry('one-word'),
  recipeEntry({
    recipe: 'talking-head',
    hook: { fromSec: 0.3, toSec: 2.85 },
    key: { fromSec: 6.8, toSec: 9.4 },
    tag: { fromSec: 3.1, toSec: 6.2 },
    endCardSec: 3,
    ...AUTHOR,
  }),
  recipeEntry({
    recipe: 'explainer',
    reveal: { fromSec: 3.1, toSec: 6.2 },
    tag: { fromSec: 0.3, toSec: 2.6 },
    endCardSec: 3,
    ...AUTHOR,
  }),
  recipeEntry({
    recipe: 'word-pop',
    hook: { fromSec: 0.3, toSec: 2.85 },
    key: { fromSec: 6.8, toSec: 9.4 },
    endCardSec: 3,
    name: AUTHOR.name,
    handle: AUTHOR.handle,
    cta: AUTHOR.cta,
  }),
];

/** One frame of `doc` as a jpg in the scene's folder. */
async function frameFile(
  scene: Scene,
  doc: Composition,
  atSec: number,
  file: string,
): Promise<string> {
  const output = join(scene.dir, file);
  await runPlan(buildFrameAtPlan(doc, { media: scene.media, dir: scene.dir, output }, atSec));
  return output;
}

const BG = '0x15171c';
const FRAME_W = 260;
const FRAME_H = 462;
const LABEL_H = 76;
const TITLE_H = 52;
const GAP = 12;
const MARGIN = 14;

/** Lay the rows of frames side by side, each with its time and what it shows under it. */
async function tile(
  scene: Scene,
  rows: Row[],
  name: string,
  font: string,
  output: string,
): Promise<void> {
  const inputs: string[] = [];
  const graph: string[] = [];
  const text = async (value: string, file: string): Promise<string> => {
    const path = join(scene.dir, file);
    await writeFile(path, value);
    return quoteFilterArg(path);
  };
  const fontArg = quoteFilterArg(font);
  const rowWidths = rows.map((row) => row.frames.length * FRAME_W + (row.frames.length - 1) * GAP);
  const width = Math.max(...rowWidths);
  let n = 0;
  for (const [r, row] of rows.entries()) {
    const labels: string[] = [];
    for (const frame of row.frames) {
      const i = n++;
      inputs.push('-i', await frameFile(scene, frame.doc, frame.atSec, `${name}-${i}.jpg`));
      const time = await text(seconds(frame.atSec), `${name}-${i}-time.txt`);
      const label = await text(frame.label, `${name}-${i}-label.txt`);
      graph.push(
        `[${i}:v]scale=${FRAME_W}:${FRAME_H},pad=${FRAME_W}:${FRAME_H + LABEL_H}:0:0:color=${BG},` +
          `drawtext=fontfile=${fontArg}:textfile=${time}:expansion=none:fontcolor=white:fontsize=24:x=(w-tw)/2:y=${FRAME_H + 12},` +
          `drawtext=fontfile=${fontArg}:textfile=${label}:expansion=none:fontcolor=0xFFE600:fontsize=22:x=(w-tw)/2:y=${FRAME_H + 44}[f${i}]`,
      );
      labels.push(`[f${i}]`);
    }
    const layout = row.frames.map((_, k) => `${k * (FRAME_W + GAP)}_0`).join('|');
    const stacked =
      labels.length > 1
        ? `${labels.join('')}xstack=inputs=${labels.length}:layout=${layout}:fill=${BG}`
        : `${labels[0]}null`;
    const titled =
      rows.length > 1
        ? `,pad=${width}:ih+${TITLE_H}:0:${TITLE_H}:color=${BG},drawtext=fontfile=${fontArg}:textfile=${await text(row.title ?? '', `${name}-row-${r}.txt`)}:expansion=none:fontcolor=white:fontsize=28:x=0:y=12`
        : `,pad=${width}:ih:0:0:color=${BG}`;
    graph.push(`${stacked}${titled}[r${r}]`);
  }
  const all = rows.map((_, r) => `[r${r}]`).join('');
  graph.push(
    `${rows.length > 1 ? `${all}vstack=inputs=${rows.length}` : `${all}null`},` +
      `pad=iw+${2 * MARGIN}:ih+${2 * MARGIN}:${MARGIN}:${MARGIN}:color=${BG}[out]`,
  );
  await runFfmpeg([
    ...['-hide_banner', '-loglevel', 'error', '-y'],
    ...inputs,
    ...['-filter_complex', graph.join(';'), '-map', '[out]', '-frames:v', '1', '-q:v', '3', output],
  ]);
}

const SECTIONS: readonly GallerySection[] = [
  'Zoom presets',
  'Author cards',
  'Split edits',
  'Caption styles',
  'Starter recipes',
];

function summaryOf(name: string): string {
  const entry =
    PRESET_CATALOG.find((p) => p.name === name) ?? RECIPE_CATALOG.find((r) => r.name === name);
  if (!entry) throw new Error(`"${name}" is in the gallery but not in a catalog.`);
  return entry.summary;
}

/** The gallery page: an entry per still, in catalog words, with the command that made it. */
export function galleryMarkdown(entries: readonly GalleryEntry[] = GALLERY): string {
  const out = [
    '# Example gallery',
    '',
    'What each editing preset, caption style and starter recipe does, on a synthetic 1080×1920 talking video with a hand-written transcript. Under each still is the command that made it; the times on the frames are timeline seconds. Remake the stills with `pnpm gallery` after changing a preset, or `pnpm gallery <name>` for one.',
  ];
  for (const section of SECTIONS) {
    const inSection = entries.filter((e) => e.section === section);
    if (inSection.length === 0) continue;
    out.push('', `## ${section}`);
    for (const entry of inSection) {
      out.push(
        '',
        `### ${entry.name}`,
        '',
        summaryOf(entry.name),
        '',
        ...(entry.note ? [entry.note, ''] : []),
        `![${entry.name}](gallery/${entry.name}.jpg)`,
        '',
        '```bash',
        ...entry.commands,
        '```',
      );
    }
  }
  return `${out.join('\n')}\n`;
}

async function main(names: string[]): Promise<void> {
  const unknown = names.filter((n) => !GALLERY.some((e) => e.name === n));
  if (unknown.length > 0) {
    throw new Error(
      `No gallery entry ${unknown.map((n) => `"${n}"`).join(', ')}. Entries: ${GALLERY.map((e) => e.name).join(', ')}.`,
    );
  }
  if (!(await listFilters()).has('drawtext')) {
    throw new Error(
      "This FFmpeg can't draw text (no drawtext filter). Set MAKEMYCLIP_FFMPEG_PATH to one that can.",
    );
  }
  const font = familyFontFile('Montserrat', 700);
  if (!font) {
    throw new Error(
      'The gallery is drawn in Montserrat, which is not installed. Run `clip fonts` to see where to get it.',
    );
  }
  const chosen = names.length > 0 ? GALLERY.filter((e) => names.includes(e.name)) : GALLERY;
  const dir = await mkdtemp(join(tmpdir(), 'mmc-gallery-'));
  try {
    const scene = await makeScene(dir, [HOST, GUEST]);
    await mkdir(GALLERY_DIR, { recursive: true });
    for (const entry of chosen) {
      const shot = await entry.shoot(scene);
      if (shot.warnings.length > 0) {
        throw new Error(
          `${entry.name} warned, so its still would not show the look:\n${shot.warnings.join('\n')}`,
        );
      }
      await tile(scene, shot.rows, entry.name, font, join(GALLERY_DIR, `${entry.name}.jpg`));
      process.stdout.write(`docs/gallery/${entry.name}.jpg\n`);
    }
    await writeFile(GALLERY_PAGE, galleryMarkdown());
    process.stdout.write('docs/gallery.md\n');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
