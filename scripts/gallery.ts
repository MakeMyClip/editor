/**
 * `pnpm gallery [<name>…]` remakes `docs/gallery.md` and the stills in
 * `docs/gallery/`: one per editing preset, caption style and starter recipe,
 * shown on a synthetic talking video with a hand-written transcript. The edits
 * go through the same planners as the CLI and MCP, and the frames through the
 * frame preview, so a still shows what the code does now. Zoom presets,
 * caption styles and recipes also get a silent looping WebP of the edit
 * playing, cut from an mp4 export of it. With names, only those stills and
 * clips are made again.
 *
 * Needs an FFmpeg that can draw text and the Montserrat font installed
 * (`clip fonts` says where to get it): a still drawn in a fallback font would
 * show the wrong look, so any warning stops the run. Animated entries also
 * need FFmpeg's `libwebp_anim` encoder.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { quoteFilterArg } from '../src/ffmpeg/escape.js';
import { familyFontFile, fontFamilyNotes } from '../src/ffmpeg/font.js';
import { listFilters, runFfmpeg } from '../src/ffmpeg/run.js';
import { type CaptionStyleName, planCaptions } from '../src/timeline/captions.js';
import { buildFrameAtPlan, compileTimeline, type MediaInfo } from '../src/timeline/compile.js';
import {
  type Composition,
  clipEndSec,
  emptyComposition,
  findClip,
  type MediaClip,
} from '../src/timeline/composition.js';
import { applyOps, mediaClip, videoTrack } from '../src/timeline/ops.js';
import { measureSpeechLevels } from '../src/timeline/pauses.js';
import { PRESET_CATALOG, planPreset } from '../src/timeline/presets.js';
import { planRecipe, RECIPE_CATALOG, type RecipeRequest } from '../src/timeline/recipes.js';
import { runPlan } from '../src/timeline/run-plan.js';
import type { MediaId } from '../src/timeline/schema.js';
import type { ShortTranscriptLookup, SpeechLevelsLookup } from '../src/timeline/shorts.js';
import { planSplitEdit } from '../src/timeline/split-edit.js';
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

/** A stretch of an edit to show playing, as a silent looping clip. */
interface Moving {
  doc: Composition;
  fromSec: number;
  /** Where the clip ends: the end of the edit when unset. */
  toSec?: number;
}

interface Shot {
  rows: Row[];
  warnings: string[];
  /** Set exactly when the entry `isAnimated`. */
  moving?: Moving;
}

interface GalleryPlan {
  name: string;
  rows: Row[];
  moving?: Moving;
}

export type GallerySection =
  | 'Zoom presets'
  | 'Author cards'
  | 'Hook titles'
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
  /** Whether the entry also has a clip of the edit playing, `docs/gallery/<name>.webp`. */
  isAnimated?: boolean;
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

function spokenWord(text: string): Transcript['words'][number] {
  const word = HOST.lines.flatMap(words).find((w) => w.text.replace(/\W/g, '') === text);
  if (!word) throw new Error(`The gallery transcript has no word "${text}".`);
  return word;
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

async function makeSource(speaker: Speaker, dir: string): Promise<void> {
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
}

export function galleryScene(dir: string, levels?: SpeechLevelsLookup): Scene {
  const media = new Map<MediaId, MediaInfo>();
  const transcripts = new Map<MediaId, Transcript>();
  for (const speaker of [HOST, GUEST]) {
    const path = join(dir, speaker.file);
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
    transcript: async (doc, clipId) => {
      const clip = mediaClipOf(doc, clipId);
      const transcript = transcripts.get(clip.mediaId);
      if (!transcript) throw new Error(`No transcript for ${clip.mediaId}.`);
      return { clip, transcript };
    },
    levels:
      levels ??
      (async (doc, clipId, aroundSec) => {
        const info = media.get(mediaClipOf(doc, clipId).mediaId);
        return info ? measureSpeechLevels(info.path, aroundSec) : null;
      }),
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

/** How much of the edit a zoom's clip shows on each side of it. */
const MOTION_LEAD_SEC = 0.8;
const MOTION_FPS = 15;
const MOTION_W = 360;

const seconds = (sec: number): string => `${(Math.round(sec * 10) / 10).toFixed(1)} s`;
const mid = (fromSec: number, toSec: number): number => (fromSec + toSec) / 2;
export function shellArg(value: string): string {
  return /^[\w./@+-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

function zoomEntry(
  preset: 'punch-in' | 'push-in' | 'pull-back',
  fromSec: number,
  toSec: number,
): GalleryEntry {
  return {
    name: preset,
    section: 'Zoom presets',
    commands: [`clip timeline preset ${preset} ${fromSec} ${toSec}`],
    isAnimated: true,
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
                at(mid(plan.fromSec, plan.toSec), 'zooming in'),
                at(plan.toSec - 0.1, 'near full zoom'),
                at(plan.toSec + 0.6, 'cut back wide'),
              ]
            : [
                at(plan.fromSec - 0.6, 'wide'),
                at(plan.fromSec + 0.1, 'cut in tight'),
                at(mid(plan.fromSec, plan.toSec), 'zooming out'),
                at(plan.toSec + 0.2, 'pulled back wide'),
              ];
      const moving = {
        doc,
        fromSec: Math.max(0, plan.fromSec - MOTION_LEAD_SEC),
        toSec: Math.min(HOST.lengthSec, plan.toSec + MOTION_LEAD_SEC),
      };
      return { rows: [{ frames }], warnings: plan.warnings, moving };
    },
  };
}

function captionsEntry(style: CaptionStyleName): GalleryEntry {
  return {
    name: style,
    section: 'Caption styles',
    commands: [`clip timeline captions --style ${style}`],
    isAnimated: true,
    shoot: async (scene) => {
      const doc = hostTimeline();
      const plan = await planCaptions(
        doc,
        { preset: style },
        (clipId, transcriptId) => scene.transcript(doc, clipId, transcriptId),
        scene.mintId,
      );
      const captioned = applyOps(doc, plan.ops);
      const saying = (text: string): Frame => {
        const word = spokenWord(text);
        return {
          doc: captioned,
          atSec: mid(word.startSec, word.endSec),
          label: `saying "${text}"`,
        };
      };
      const editing = saying('editing');
      const frames = [editing, saying('zooms'), saying('matters')];
      if (style === 'one-word') {
        const cue = captioned.tracks
          .find((track) => track.id === plan.track)
          ?.clips.find(
            (clip) =>
              clip.kind === 'text' && clip.text.toLowerCase() === 'editing' && clip.style.pop,
          );
        if (!cue) throw new Error('The gallery has no popping caption for "editing".');
        // Leave room for preview to advance to the next canvas frame while the pop is active.
        frames.unshift({
          doc: captioned,
          atSec: cue.startSec + 0.5 / captioned.fps,
          label: '"editing" pops in',
        });
        editing.label = '"editing" settles';
      }
      return {
        rows: [{ frames }],
        warnings: plan.warnings,
        // The first two lines: enough to see how the style breaks and times its words.
        moving: { doc: captioned, fromSec: 0, toSec: (HOST.lines[2]?.fromSec ?? 0) - 0.2 },
      };
    },
  };
}

const NAME_TAG = { fromSec: 0.3, toSec: 2.6 };

const nameTagEntry: GalleryEntry = {
  name: 'name-tag',
  section: 'Author cards',
  commands: [
    'clip timeline captions --style bold-yellow',
    `clip timeline preset name-tag ${NAME_TAG.fromSec} ${NAME_TAG.toSec} --name ${shellArg(AUTHOR.name)} --role ${shellArg(AUTHOR.role)}`,
  ],
  note: 'The first frame shows the tag by itself. The second shows the same tag above the captions.',
  shoot: async (scene) => {
    const doc = hostTimeline();
    const captions = await planCaptions(
      doc,
      { preset: 'bold-yellow' },
      (clipId, transcriptId) => scene.transcript(doc, clipId, transcriptId),
      scene.mintId,
    );
    const captioned = applyOps(doc, captions.ops);
    // The tag planner can check for overlap only when the captions are already there.
    const tag = await planPreset(
      captioned,
      { preset: 'name-tag', ...NAME_TAG, name: AUTHOR.name, role: AUTHOR.role },
      undefined,
      scene.mintId,
    );
    const word = spokenWord('editing');
    const atSec = mid(word.startSec, word.endSec);
    return {
      rows: [
        {
          frames: [
            { doc: applyOps(doc, tag.ops), atSec, label: 'name tag' },
            { doc: applyOps(captioned, tag.ops), atSec, label: 'over captions' },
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
  note: `The first time is where the picture ends (\`durationSec\` in \`clip timeline show\`), not the last word, and the second adds how long the card plays: here ${END_CARD.toSec - END_CARD.fromSec} s.`,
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
            { doc, atSec: plan.fromSec - 0.3, label: 'last shot' },
            { doc, atSec: mid(plan.fromSec, plan.toSec), label: 'end card' },
          ],
        },
      ],
      warnings: plan.warnings,
    };
  },
};

/** The host's opening line, as a user would give it for the hook. */
const HOOK = { fromSec: 0, toSec: 2.6, text: 'Stop editing your videos by hand' };

function hookEntry(preset: 'hook-title' | 'hook-card'): GalleryEntry {
  return {
    name: preset,
    section: 'Hook titles',
    commands: [
      'clip timeline captions --style bold-yellow',
      `clip timeline preset ${preset} ${HOOK.fromSec} ${HOOK.toSec} --text ${shellArg(HOOK.text)}`,
      `clip timeline preset name-tag ${NAME_TAG.fromSec} ${NAME_TAG.toSec} --name ${shellArg(AUTHOR.name)} --role ${shellArg(AUTHOR.role)}`,
    ],
    note: 'The first frame shows the hook by itself. The second shows it with the captions and a name tag over the same seconds.',
    shoot: async (scene) => {
      const doc = hostTimeline();
      const captions = await planCaptions(
        doc,
        { preset: 'bold-yellow' },
        (clipId, transcriptId) => scene.transcript(doc, clipId, transcriptId),
        scene.mintId,
      );
      const captioned = applyOps(doc, captions.ops);
      const hook = await planPreset(
        captioned,
        { preset, fromSec: HOOK.fromSec, toSec: HOOK.toSec, text: HOOK.text },
        undefined,
        scene.mintId,
      );
      const hooked = applyOps(captioned, hook.ops);
      const tag = await planPreset(
        hooked,
        { preset: 'name-tag', ...NAME_TAG, name: AUTHOR.name, role: AUTHOR.role },
        undefined,
        scene.mintId,
      );
      const word = spokenWord('editing');
      const atSec = mid(word.startSec, word.endSec);
      return {
        rows: [
          {
            frames: [
              { doc: applyOps(doc, hook.ops), atSec, label: preset.replace('-', ' ') },
              { doc: applyOps(hooked, tag.ops), atSec, label: 'with captions, tag' },
            ],
          },
        ],
        warnings: [...hook.warnings, ...tag.warnings, ...captions.warnings],
      };
    },
  };
}

const GUEST_CLIP_ID = 'guest';
const HOST_OUT_SEC = 6.5;
const GUEST_IN_SEC = 2;
const SPLIT_KINDS = ['L', 'J'] as const;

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
        id: GUEST_CLIP_ID,
        mediaId: GUEST.mediaId,
        sourceInSec: GUEST_IN_SEC,
        sourceOutSec: GUEST.lengthSec,
        startSec: HOST_OUT_SEC,
      }),
    },
  ]);
}

function speakingAt(
  speaker: Speaker,
  clip: MediaClip,
  fromSec: number,
  toSec: number,
  isLast = false,
): number {
  const shift = clip.startSec - clip.sourceInSec;
  const windows = speaker.lines.map((line) => ({
    from: Math.max(fromSec, line.fromSec + shift),
    to: Math.min(toSec, line.toSec + shift),
  }));
  // Leave room for frame selection and for the rounded time printed on the still.
  const fits = ({ from, to }: (typeof windows)[number]): boolean => to - from > 0.2;
  const line = isLast ? windows.findLast(fits) : windows.find(fits);
  if (!line) throw new Error(`No audible line from "${clip.id}" at ${fromSec}–${toSec} s.`);
  return mid(line.from, line.to);
}

const splitEditEntry: GalleryEntry = {
  name: 'split-edit',
  section: 'Split edits',
  commands: SPLIT_KINDS.map((kind) => `clip timeline split-edit GUEST_CLIP_ID ${kind}`),
  note: `A is the host, trimmed to its first ${HOST_OUT_SEC} s. B is the guest, trimmed to start at ${GUEST_IN_SEC} s of its recording. The clips have transcripts and meet at ${HOST_OUT_SEC} s on the timeline. Replace \`GUEST_CLIP_ID\` with the incoming clip ID from \`clip timeline show\`. Run the first command for the top row or the second for the bottom row. The labels identify the picture and whose tone is playing.`,
  shoot: async (scene) => {
    const rows: Row[] = [];
    const warnings: string[] = [];
    for (const kind of SPLIT_KINDS) {
      const doc = interviewTimeline();
      const plan = await planSplitEdit(
        doc,
        { clipId: GUEST_CLIP_ID, kind },
        {
          transcript: scene.transcript,
          media: async () => scene.media,
        },
      );
      // The first note reports the cut times. Any others describe a fallback or adjustment.
      const notices = plan.notes.slice(1);
      if (notices.length > 0) {
        warnings.push(...notices);
        continue;
      }
      const edited = applyOps(doc, plan.ops);
      const host = findClip(edited, 'host')?.clip;
      const guest = findClip(edited, GUEST_CLIP_ID)?.clip;
      if (host?.kind !== 'media' || guest?.kind !== 'media' || !guest.pictureOffsetSec) {
        throw new Error(`The ${kind}-cut did not split the host and guest cut.`);
      }
      const soundCut = guest.startSec;
      const pictureCut = soundCut + guest.pictureOffsetSec;
      const first = Math.min(soundCut, pictureCut);
      const second = Math.max(soundCut, pictureCut);
      rows.push({
        title:
          kind === 'L'
            ? "L-cut: A's sound runs on under B's picture"
            : "J-cut: B's sound starts under A's picture",
        frames: [
          {
            doc: edited,
            atSec: speakingAt(HOST, host, host.startSec, first, true),
            label: 'picture A, sound A',
          },
          {
            doc: edited,
            atSec:
              kind === 'L'
                ? speakingAt(HOST, host, first, second)
                : speakingAt(GUEST, guest, first, second),
            label: kind === 'L' ? 'picture B, sound A' : 'picture A, sound B',
          },
          {
            doc: edited,
            atSec: speakingAt(GUEST, guest, second, clipEndSec(guest)),
            label: 'picture B, sound B',
          },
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
    isAnimated: true,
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
        const atSec = mid(beat.fromSec, beat.toSec);
        if (beat.beat === 'push-in' || beat.beat === 'pull-back') {
          frames.push(
            { doc, atSec: mid(beat.fromSec, atSec), label: `${beat.beat} starts` },
            { doc, atSec: mid(atSec, beat.toSec), label: `${beat.beat} continues` },
          );
          continue;
        }
        const label =
          beat.beat === 'name-tag' || beat.beat === 'end-card'
            ? beat.beat.replace('-', ' ')
            : `${beat.beat} on ${beat.on}`;
        frames.push({ doc, atSec, label });
      }
      frames.sort((a, b) => a.atSec - b.atSec);
      return { rows: [{ frames }], warnings: plan.warnings, moving: { doc, fromSec: 0 } };
    },
  };
}

export const GALLERY: readonly GalleryEntry[] = [
  zoomEntry('punch-in', 6.8, 9.4),
  zoomEntry('push-in', 0.3, 2.85),
  zoomEntry('pull-back', 3.1, 6.2),
  nameTagEntry,
  endCardEntry,
  hookEntry('hook-title'),
  hookEntry('hook-card'),
  splitEditEntry,
  captionsEntry('bold-yellow'),
  captionsEntry('clean-box'),
  captionsEntry('word-highlight'),
  captionsEntry('sentence-highlight'),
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

/** Export `doc` to an mp4, then cut the moving stretch from it into a silent looping WebP. */
async function animate(
  scene: Scene,
  { doc, fromSec, toSec }: Moving,
  name: string,
  output: string,
): Promise<void> {
  const cut = join(scene.dir, `${name}-motion.mp4`);
  const plan = compileTimeline(doc, { media: scene.media, dir: scene.dir, output: cut });
  await runPlan(plan);
  const endSec = toSec ?? plan.durationSec;
  await runFfmpeg([
    ...['-hide_banner', '-loglevel', 'error', '-y'],
    ...['-ss', String(fromSec), '-t', String(endSec - fromSec), '-i', cut],
    ...['-an', '-vf', `fps=${MOTION_FPS},scale=${MOTION_W}:-2:flags=lanczos`],
    ...['-c:v', 'libwebp_anim', '-quality', '60', '-compression_level', '6', '-loop', '0'],
    output,
  ]);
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
    // -update 1 writes one image to the path as given, so a % in it isn't read as a frame pattern.
    ...['-filter_complex', graph.join(';'), '-map', '[out]', '-frames:v', '1', '-q:v', '3'],
    ...['-update', '1', output],
  ]);
}

const SECTIONS: readonly GallerySection[] = [
  'Zoom presets',
  'Author cards',
  'Hook titles',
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
    'Examples of editing presets, caption styles, split edits, and starter recipes on synthetic footage with hand-written transcripts. Frame times are rounded to a tenth of a timeline second.',
    '',
    `The examples use a ${W}×${H} timeline that fills the frame (\`--fit cover\`), with the host's ${HOST.lengthSec}-second recording on it; the split edits use two trimmed clips. Under each still are the CLI commands for that edit. They show how to run it on your own transcribed recording: the times fit the sample's lines, so take yours from \`clip timeline transcribe\`. Captions, recipes and speech-timed split edits need a stored transcript.`,
    '',
    `Zoom presets, caption styles and recipes also have a clip of the edit playing under the still: cut from an mp4 export of it, at ${MOTION_FPS} fps and without sound. The split edits have none, since they change only what you hear.`,
    '',
    'Run `pnpm gallery` to rebuild the page, all stills and clips locally or `pnpm gallery <name>` to rebuild the page and one entry. Rendering needs static Montserrat fonts and FFmpeg with the `drawtext` filter. Animated entries also need the `libwebp_anim` encoder. Set `MAKEMYCLIP_FFMPEG_PATH` if your default FFmpeg lacks them.',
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
        ...(entry.isAnimated ? [`![${entry.name} playing](gallery/${entry.name}.webp)`, ''] : []),
        '```bash',
        ...entry.commands,
        '```',
      );
    }
  }
  return `${out.join('\n')}\n`;
}

export async function planGallery(
  entries: readonly GalleryEntry[],
  scene: Scene,
): Promise<GalleryPlan[]> {
  const plans: GalleryPlan[] = [];
  for (const entry of entries) {
    const { rows, warnings, moving } = await entry.shoot(scene);
    if (warnings.length > 0) {
      throw new Error(
        `${entry.name} warned, so its still would not show the look:\n${warnings.join('\n')}`,
      );
    }
    if (Boolean(moving) !== Boolean(entry.isAnimated)) {
      throw new Error(
        `${entry.name} ${moving ? 'has' : 'lacks'} a moving clip it isn't marked for.`,
      );
    }
    plans.push({ name: entry.name, rows, moving });
  }
  return plans;
}

export function galleryLabelFont(): string {
  const face = { family: 'Montserrat', weight: 700 };
  const font = familyFontFile(face.family, face.weight);
  const warnings = fontFamilyNotes(face, []);
  if (warnings.length > 0) throw new Error(warnings.join('\n'));
  if (!font) throw new Error('No Montserrat font file. Run `clip fonts` to see where to get it.');
  return font;
}

export async function buildGallery(names: string[]): Promise<void> {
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
  const chosen = names.length > 0 ? GALLERY.filter((e) => names.includes(e.name)) : GALLERY;
  if (chosen.some((entry) => entry.isAnimated)) {
    const encoders = (await runFfmpeg(['-hide_banner', '-encoders'])).stdout;
    if (!/^\s*V\S*\s+libwebp_anim\s/m.test(encoders)) {
      throw new Error(
        "This FFmpeg can't write animated WebP (no libwebp_anim encoder). Set MAKEMYCLIP_FFMPEG_PATH to one that can.",
      );
    }
  }
  const font = galleryLabelFont();
  const dir = await mkdtemp(join(tmpdir(), 'mmc-gallery-'));
  try {
    const scene = galleryScene(dir);
    for (const speaker of [HOST, GUEST]) await makeSource(speaker, dir);
    // A warning should leave the existing gallery intact, even on a later entry.
    const plans = await planGallery(chosen, scene);
    await mkdir(GALLERY_DIR, { recursive: true });
    for (const { name, rows, moving } of plans) {
      await tile(scene, rows, name, font, join(GALLERY_DIR, `${name}.jpg`));
      process.stdout.write(`docs/gallery/${name}.jpg\n`);
      if (moving) {
        await animate(scene, moving, name, join(GALLERY_DIR, `${name}.webp`));
        process.stdout.write(`docs/gallery/${name}.webp\n`);
      }
    }
    await writeFile(GALLERY_PAGE, galleryMarkdown());
    process.stdout.write('docs/gallery.md\n');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  buildGallery(process.argv.slice(2)).catch((err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
