import { z } from 'zod';
import { pictureClips, speedFactor, videoLayers } from './compile.js';
import {
  type Clip,
  type Composition,
  clipDuration,
  clipEndSec,
  compositionDuration,
  type Fit,
  type Transition,
} from './composition.js';
import { standardRate } from './interchange-layout.js';
import type { CompositionOp } from './ops.js';
import { planReframe } from './reframe.js';
import type { MediaId, MediaRef } from './schema.js';

/**
 * Platform targets: one edit that sets what TikTok, Instagram Reels, YouTube
 * Shorts or YouTube expects (canvas, fill, frame rate, loudness) and warns
 * where the timeline breaks that platform's limits. Each value comes from the
 * platform's own help or spec pages, cited in `sources`; where a platform
 * publishes nothing, the target keeps the editor's own choice and says so.
 * The target isn't stored in the document, so running it again re-checks the
 * limits after later edits.
 */

export const TargetNameSchema = z.enum(['tiktok', 'reels', 'shorts', 'youtube']);
export type TargetName = z.infer<typeof TargetNameSchema>;
export const TargetPositionSchema = z.number().min(0).max(1);

/** When the sources below were read. */
const CHECKED = '2026-12-06';

/** Integrated loudness every target normalizes to. No platform publishes a
 *  target, so it is the level the editor already uses for these platforms. */
export const TARGET_LUFS = -14;

/** Reels asks for at least this frame rate. */
const REELS_MIN_FPS = 30;

export interface TargetSource {
  /** What the page says, in short. */
  fact: string;
  url: string;
  checked: string;
}

/** A platform target as `clip timeline targets` shows it. */
export interface TargetEntry {
  name: TargetName;
  platform: string;
  summary: string;
  canvas: { width: number; height: number };
  /** How media fill the canvas. */
  fill: string;
  frameRate: string;
  loudness: string;
  captions: string;
  /** What the target warns about. */
  limits: string[];
  sources: TargetSource[];
}

type FrameRateRule = 'keep' | 'recorded' | 'at-least-30';

interface LengthLimit {
  /** Longer than this, in seconds, gets the warning. */
  overSec: number;
  /** Completes "The timeline runs M:SS; …". */
  warning: string;
}

interface TargetDefinition extends TargetEntry {
  frameRateRule: FrameRateRule;
  /** Most severe first: only the first one broken is reported. */
  lengths: LengthLimit[];
}

const PORTRAIT = { width: 1080, height: 1920 };
const LANDSCAPE = { width: 1920, height: 1080 };

const PORTRAIT_FILL =
  'cover: a picture of another shape is cropped to fill the frame; x picks the part that shows. Clips with a fit of their own keep it.';
const PORTRAIT_CAPTIONS =
  'Captions made after it keep clear of the bottom quarter and of 14% of the width at each side. The platform publishes safe zones for ads only, so vertical targets share this one box.';
const NO_LOUDNESS = `${TARGET_LUFS} LUFS: the platform publishes no loudness target, so this is the level the editor uses for it.`;
const RECORDED_RATE =
  "The source's recorded frame rate, when every source on the timeline shares one, no clip would last less than a frame at it and export keeps every still image; otherwise kept as it is, with a warning.";

const TIKTOK_STUDIO = 'https://www.tiktok.com/tiktokstudio/upload';
const YOUTUBE_ENCODING = 'https://support.google.com/youtube/answer/1722171';
const GOOGLE_ADS_SPECS = 'https://support.google.com/google-ads/answer/13547298';
const NO_YOUTUBE_LOUDNESS: TargetSource = {
  fact: 'The upload encoding settings give the audio codec, channels and sample rate, and no loudness target.',
  url: YOUTUBE_ENCODING,
  checked: CHECKED,
};

const TARGETS: readonly TargetDefinition[] = [
  {
    name: 'tiktok',
    platform: 'TikTok',
    summary: 'Vertical 1080x1920 at -14 LUFS; warns past 60 minutes.',
    canvas: PORTRAIT,
    fill: PORTRAIT_FILL,
    frameRate: 'Kept as it is: TikTok publishes no frame rate.',
    frameRateRule: 'keep',
    loudness: NO_LOUDNESS,
    captions: PORTRAIT_CAPTIONS,
    limits: ['Longer than 60 minutes, the longest upload.'],
    lengths: [{ overSec: 60 * 60, warning: 'TikTok takes uploads up to 60 minutes.' }],
    sources: [
      {
        fact: '9:16 recommended for vertical video; 1080p, 1440p or 4K recommended; uploads up to 60 minutes and 30 GB.',
        url: TIKTOK_STUDIO,
        checked: CHECKED,
      },
      {
        fact: 'The app evens out playback volume across the feed ("auto volume adjustment") and publishes no level.',
        url: 'https://www.tiktok.com/support/faq_detail?category=web_posts&id=7640672608295623186',
        checked: CHECKED,
      },
      {
        fact: 'Safe zones are published for in-feed ads only, as downloadable templates.',
        url: 'https://ads.tiktok.com/resources/help/article/tiktok-auction-in-feed-ads?lang=en',
        checked: CHECKED,
      },
    ],
  },
  {
    name: 'reels',
    platform: 'Instagram Reels',
    summary: 'Vertical 1080x1920, at least 30 fps, at -14 LUFS; warns past 3 and 20 minutes.',
    canvas: PORTRAIT,
    fill: PORTRAIT_FILL,
    frameRate: `At least ${REELS_MIN_FPS} fps: a slower canvas is raised to ${REELS_MIN_FPS}.`,
    frameRateRule: 'at-least-30',
    loudness: NO_LOUDNESS,
    captions: PORTRAIT_CAPTIONS,
    limits: [
      'Longer than 20 minutes, the longest reel.',
      'Longer than 3 minutes, which Instagram does not recommend to new audiences.',
    ],
    lengths: [
      { overSec: 20 * 60, warning: 'a reel can be up to 20 minutes.' },
      {
        overSec: 3 * 60,
        warning: 'Instagram does not recommend reels over 3 minutes to new audiences.',
      },
    ],
    sources: [
      {
        fact: 'Aspect ratio between 1.91:1 and 9:16; at least 30 fps and 720 pixels.',
        url: 'https://help.instagram.com/1038071743007909',
        checked: CHECKED,
      },
      {
        fact: 'Reels up to 20 minutes; reels over 3 minutes are not recommended to new audiences.',
        url: 'https://help.instagram.com/2720958398006062',
        checked: CHECKED,
      },
      {
        fact: 'Reels ads: 9:16, 1440x2560 recommended; keep 14% at the top, 35% at the bottom and 6% at each side free of text. Published for ads only.',
        url: 'https://www.facebook.com/business/ads-guide/update/video/instagram-reels',
        checked: CHECKED,
      },
      {
        fact: "The reel's technical details give the audio channels and sample rate, and no loudness target.",
        url: 'https://help.instagram.com/1038071743007909',
        checked: CHECKED,
      },
    ],
  },
  {
    name: 'shorts',
    platform: 'YouTube Shorts',
    summary:
      'Vertical 1080x1920 at the recorded frame rate and -14 LUFS; warns past 3 minutes, when YouTube no longer counts it as a Short.',
    canvas: PORTRAIT,
    fill: PORTRAIT_FILL,
    frameRate: RECORDED_RATE,
    frameRateRule: 'recorded',
    loudness: NO_LOUDNESS,
    captions: PORTRAIT_CAPTIONS,
    limits: ['Longer than 3 minutes, which YouTube files as a regular video, not a Short.'],
    lengths: [
      {
        overSec: 3 * 60,
        warning: 'YouTube counts square and vertical videos up to 3 minutes as Shorts.',
      },
    ],
    sources: [
      {
        fact: 'Square or vertical videos up to 3 minutes are categorized as Shorts.',
        url: 'https://support.google.com/youtube/answer/15424877',
        checked: CHECKED,
      },
      {
        fact: '1080x1920 recommended for vertical video; ad safe zone at 1080x1920: 288 px top, 672 px bottom, 48 px left, 192 px right. Published for ads only.',
        url: GOOGLE_ADS_SPECS,
        checked: CHECKED,
      },
      {
        fact: 'Encode and upload at the frame rate it was recorded at.',
        url: YOUTUBE_ENCODING,
        checked: CHECKED,
      },
      NO_YOUTUBE_LOUDNESS,
    ],
  },
  {
    name: 'youtube',
    platform: 'YouTube',
    summary:
      'Landscape 1920x1080 at the recorded frame rate and -14 LUFS; warns past 15 minutes and 12 hours.',
    canvas: LANDSCAPE,
    fill: 'blur: a picture of another shape is shown whole over a blurred, darkened copy of itself, without cropping or bars. Clips with a fit of their own keep it.',
    frameRate: RECORDED_RATE,
    frameRateRule: 'recorded',
    loudness: NO_LOUDNESS,
    captions:
      'Captions keep 40 px from the edges: the player draws nothing over a video, and YouTube publishes safe zones for ads only.',
    limits: [
      'Longer than 12 hours, the longest upload.',
      'Longer than 15 minutes, which needs a verified account.',
    ],
    lengths: [
      { overSec: 12 * 60 * 60, warning: 'YouTube takes uploads up to 12 hours.' },
      {
        overSec: 15 * 60,
        warning: 'YouTube takes videos over 15 minutes from verified accounts only.',
      },
    ],
    sources: [
      {
        fact: '16:9 is the standard aspect ratio; 1920x1080 for 1080p. Avoid adding padding or black bars to the video.',
        url: 'https://support.google.com/youtube/answer/6375112',
        checked: CHECKED,
      },
      {
        fact: 'Encode and upload at the frame rate it was recorded at.',
        url: YOUTUBE_ENCODING,
        checked: CHECKED,
      },
      {
        fact: 'Uploads up to 15 minutes by default, longer from verified accounts; at most 12 hours or 256 GB.',
        url: 'https://support.google.com/youtube/answer/71673',
        checked: CHECKED,
      },
      NO_YOUTUBE_LOUDNESS,
    ],
  },
];

/** Every target, for `clip timeline targets`. */
export const TARGET_CATALOG: readonly TargetEntry[] = TARGETS.map(
  ({ frameRateRule: _rule, lengths: _lengths, ...entry }) => entry,
);

export function targetEntry(name: string): TargetEntry | undefined {
  return TARGET_CATALOG.find((t) => t.name === name);
}

/**
 * How media fill a target's canvas. A vertical feed crops to fill, the way
 * `reframe` and `make_short` do. YouTube uses blurred fill: it asks for no
 * bars, a vertical phone recording cropped to 16:9 keeps a third of its
 * height, and a picture that is already 16:9 fills the frame edge to edge.
 */
export function targetFit(target: TargetName): Fit {
  const { width, height } = definition(target).canvas;
  return width > height ? 'blur' : 'cover';
}

export interface TargetRequest {
  target: TargetName;
  /** Horizontal alignment for media on the picture track (0 left, 1 right). */
  x?: number;
}

export interface TargetPlan {
  target: TargetName;
  ops: CompositionOp[];
  canvas: { width: number; height: number; fps: number; fit: Fit };
  loudness: { targetLufs: number };
  /** Media clips whose position the plan changes. */
  clipIds: string[];
  warnings: string[];
}

/** A still image: no rate of its own, and one frame that lasts `frameSec`. */
export interface StillImage {
  frameSec: number;
}

/** Recorded frame rate, a still image, null for media with no picture
 *  (audio), or 0 or undefined when unknown. */
export type FrameRateLookup = (mediaId: MediaId) => number | StillImage | null | undefined;

/** Codecs FFmpeg reads a single image with. */
const STILL_CODECS = new Set([
  'png',
  'mjpeg',
  'bmp',
  'tiff',
  'webp',
  'gif',
  'jpeg2000',
  'jpegxl',
  'qoi',
  'ppm',
  'pgm',
  'pbm',
  'pam',
  'targa',
  'exr',
  'dpx',
  'sgi',
]);

/**
 * A source's recorded frame rate for `planTarget`. FFmpeg gives a still image
 * a made-up 25 fps and either no duration or one frame's worth, so a picture
 * with no duration in an image codec, or any source one frame long, is a
 * still with no rate to follow; a video with no duration (a browser
 * recording, say) keeps its rate, or 0 when that is unknown too.
 */
export function recordedFrameRate(
  ref: MediaRef | undefined,
): number | StillImage | null | undefined {
  if (!ref) return undefined;
  const { video } = ref;
  // A looped image is a picture of any length, with no rate to follow.
  if (video === null || ref.isImage) return null;
  if (video.fps > 0) {
    if (ref.durationSec === 0 && STILL_CODECS.has(video.codec)) {
      return { frameSec: 1 / video.fps };
    }
    // FFmpeg prints durations in hundredths, so one 60 fps frame reads 0.02 s.
    if (ref.durationSec > 0 && ref.durationSec <= 1 / video.fps + 0.005 + 1e-6) {
      return { frameSec: Math.min(ref.durationSec, 1 / video.fps) };
    }
  }
  return video.fps;
}

/** Whether planning `target` on `comp` reads the sources' recorded frame
 *  rates, so a caller can skip loading the media registry when it doesn't. */
export function needsRecordedRates(comp: Composition, target: TargetName): boolean {
  return (
    definition(target).frameRateRule === 'recorded' &&
    comp.tracks.some(
      (track) => track.kind === 'video' && track.clips.some((clip) => clip.kind === 'media'),
    )
  );
}

/**
 * Ops that set a timeline to a platform target, and the warnings for what the
 * target can't fix (length). Only what changes is emitted; an empty list means
 * the timeline already matches.
 */
export function planTarget(
  comp: Composition,
  request: TargetRequest,
  frameRates: FrameRateLookup,
): TargetPlan {
  const target = definition(request.target);
  const fit = targetFit(target.name);
  const warnings: string[] = [];
  const { picture } = videoLayers(comp);
  const clips = picture ? [...picture.clips].sort((a, b) => a.startSec - b.startSec) : [];

  const framed = planReframe(comp, { ...target.canvas, fit, x: request.x });
  const ops = [...framed.ops];

  let fps = targetFps(comp, target, frameRates, warnings);
  if (fps < comp.fps) {
    const short = clipUnderFrame(comp, fps);
    if (short) {
      const duration = short.durationSec < 1 / fps ? 'less than one frame' : 'about one frame';
      const fix = short.isShortenedBySplit
        ? 'Shorten the split edits next to it'
        : 'Lengthen or remove it';
      warnings.push(
        `At ${fps} fps, clip "${short.id}" would last ${duration}, so the canvas stays at ${comp.fps} fps. ${fix} and set the target again.`,
      );
      fps = comp.fps;
    }
  }
  if (fps !== comp.fps) {
    const canvas = ops.find(
      (op): op is Extract<CompositionOp, { op: 'setCanvas' }> => op.op === 'setCanvas',
    );
    if (canvas) canvas.fps = fps;
    else ops.unshift({ op: 'setCanvas', fps });
  }
  if (comp.loudness?.targetLufs !== TARGET_LUFS) {
    ops.push({ op: 'setLoudness', targetLufs: TARGET_LUFS });
  }

  const resized = comp.width !== target.canvas.width || comp.height !== target.canvas.height;
  const texts = comp.tracks.reduce(
    (n, track) => n + track.clips.filter((clip) => clip.kind === 'text').length,
    0,
  );
  if (resized && texts > 0) {
    warnings.push(
      `${texts} text clip${texts === 1 ? ' keeps its font size' : 's keep their font sizes'} and positioning settings when the canvas changes from ${comp.width}x${comp.height} to ${target.canvas.width}x${target.canvas.height}. Regenerate captions and check the placement of titles and cards.`,
    );
  }

  const durationSec = picture
    ? playbackDuration(clips, picture.transitions)
    : compositionDuration(comp);
  // Export counts whole frames from the start, so the picture runs to the
  // nearest frame (at 29.97 fps exactly three minutes is 5,395 frames, a hair
  // over), while the sound runs to the sample; the file is the longer of the
  // two. The tolerance absorbs floating-point error in the division.
  const renderedSec = Math.max(Math.round(durationSec * fps) / fps, durationSec);
  const broken = target.lengths.find((limit) => renderedSec - limit.overSec > 1e-6);
  if (broken) {
    const duration = Math.round(renderedSec) === broken.overSec ? 'just over ' : '';
    warnings.push(`The timeline runs ${duration}${clock(renderedSec)}; ${broken.warning}`);
  }

  return {
    target: target.name,
    ops,
    canvas: { ...target.canvas, fps, fit },
    loudness: { targetLufs: TARGET_LUFS },
    clipIds: framed.clipIds,
    warnings,
  };
}

function playbackDuration(clips: Clip[], transitions: Transition[]): number {
  // The mp4 plays the picture sequence at edited speeds. Crossfades overlap
  // adjacent clips, and text overlay tracks never extend the export.
  const overlaps = new Map(transitions.map((t) => [t.afterClipId, t.durationSec]));
  let durationSec = 0;
  let overlap = 0;
  for (const clip of clips) {
    durationSec = durationSec - overlap + playbackSec(clip);
    overlap = overlaps.get(clip.id) ?? 0;
  }
  return durationSec;
}

function playbackSec(clip: Clip): number {
  return clipDuration(clip) / (clip.kind === 'media' ? speedFactor(clip.effects) : 1);
}

interface ShortPicture {
  id: string;
  startSec: number;
  durationSec: number;
  isShortenedBySplit: boolean;
}

function clipUnderFrame(comp: Composition, fps: number): ShortPicture | undefined {
  // A split picture can fail export, a sub-frame card can hang it, and a short
  // caption can fall between frames. Keep a margin for clips on the boundary.
  const frameSec = 1 / fps + 1e-6;
  // Export retimes an overlay with the speed of the picture under it, so a
  // caption over a sped-up clip plays shorter than its timeline length; the
  // fastest clip it overlaps bounds how short.
  const { picture: pictureTrack } = videoLayers(comp);
  const speedUnder = (clip: Clip): number => {
    const speeds = (pictureTrack?.clips ?? []).flatMap((under) =>
      under.kind === 'media' &&
      under.startSec < clipEndSec(clip) &&
      clipEndSec(under) > clip.startSec
        ? [speedFactor(under.effects)]
        : [],
    );
    return speeds.length > 0 ? Math.max(...speeds) : 1;
  };
  let first: ShortPicture | undefined;
  for (const track of comp.tracks) {
    if (track.kind !== 'video') continue;
    const clips = [...track.clips].sort((a, b) => a.startSec - b.startSec);
    const pictures = pictureClips(clips);
    for (const [i, clip] of clips.entries()) {
      const picture = pictures[i] ?? clip;
      const retime = track === pictureTrack ? 1 : speedUnder(picture);
      const durationSec = playbackSec(picture) / retime;
      if (durationSec >= frameSec || (first && picture.startSec >= first.startSec)) continue;
      first = {
        id: clip.id,
        startSec: picture.startSec,
        durationSec,
        isShortenedBySplit: picture !== clip && playbackSec(clip) >= frameSec,
      };
    }
  }
  return first;
}

function targetFps(
  comp: Composition,
  target: TargetDefinition,
  frameRates: FrameRateLookup,
  warnings: string[],
): number {
  switch (target.frameRateRule) {
    case 'keep':
      return comp.fps;
    case 'at-least-30':
      // 29.97 is what phones and cameras call 30.
      return comp.fps >= (REELS_MIN_FPS * 1000) / 1001 - 0.005 ? comp.fps : REELS_MIN_FPS;
    case 'recorded': {
      const { rates, hasUnknownRate, stills } = recordedRates(comp, frameRates);
      const [only] = rates;
      if (rates.length === 1 && only !== undefined && !hasUnknownRate) {
        const dropped = only < comp.fps ? droppedStill(comp, stills, only) : undefined;
        if (!dropped) return only;
        warnings.push(
          `At ${only} fps, export would drop the still image in clip "${dropped.id}", whose one frame lasts ${Number(dropped.frameSec.toFixed(3))} s, so the canvas stays at ${comp.fps} fps. Remove it and set the target again.`,
        );
        return comp.fps;
      }
      if (rates.length > 1) {
        const sources = hasUnknownRate ? 'Some sources were' : 'The sources were';
        const unknown = hasUnknownRate
          ? ', and the recorded frame rate is unknown for one or more other sources'
          : '';
        warnings.push(
          `${sources} recorded at ${rates.join(', ')} fps${unknown}; ${target.platform} asks for the recorded frame rate, so the canvas stays at ${comp.fps} fps.`,
        );
      } else if (hasUnknownRate) {
        warnings.push(
          `The recorded frame rate is unknown for one or more sources; ${target.platform} asks for the recorded frame rate, so the canvas stays at ${comp.fps} fps.`,
        );
      }
      return comp.fps;
    }
  }
}

function recordedRates(
  comp: Composition,
  frameRates: FrameRateLookup,
): { rates: number[]; hasUnknownRate: boolean; stills: Map<MediaId, number> } {
  const sources = new Set<MediaId>();
  for (const track of comp.tracks) {
    if (track.kind !== 'video') continue;
    for (const clip of track.clips) {
      if (clip.kind === 'media') sources.add(clip.mediaId);
    }
  }
  const rates = new Set<number>();
  const stills = new Map<MediaId, number>();
  let hasUnknownRate = false;
  for (const mediaId of sources) {
    const fps = frameRates(mediaId);
    // Audio has no picture rate to follow.
    if (fps === null) continue;
    if (typeof fps === 'object') {
      stills.set(mediaId, fps.frameSec);
      continue;
    }
    const rate = recordedRate(fps ?? 0);
    if (rate === null) hasUnknownRate = true;
    else rates.add(rate);
  }
  return { rates: [...rates].sort((a, b) => a - b), hasUnknownRate, stills };
}

/** The earliest clip of a still image whose one frame export would drop at
 *  `fps`. Export keeps the frame when it covers half a frame at the canvas
 *  rate; a speed effect then resamples those frames and keeps only whole
 *  ones. The check asks for a little more. */
function droppedStill(
  comp: Composition,
  stills: Map<MediaId, number>,
  fps: number,
): { id: string; frameSec: number } | undefined {
  let earliest: { id: string; frameSec: number; startSec: number } | undefined;
  for (const track of comp.tracks) {
    if (track.kind !== 'video') continue;
    for (const clip of track.clips) {
      if (clip.kind !== 'media') continue;
      const frameSec = stills.get(clip.mediaId);
      if (frameSec === undefined) continue;
      const frames = frameSec * fps;
      const speed = speedFactor(clip.effects);
      const isKept =
        speed === 1
          ? frames >= 0.5 + 1e-6
          : Math.min(frames, Math.round(frames)) / speed >= 1 - 1e-9;
      if (isKept) continue;
      if (!earliest || clip.startSec < earliest.startSec) {
        earliest = { id: clip.id, frameSec, startSec: clip.startSec };
      }
    }
  }
  return earliest && { id: earliest.id, frameSec: earliest.frameSec };
}

/** A source's rate as the canvas takes it: a standard rate when it is close,
 *  whole frames within a tenth (phones record variable rates near 30), else
 *  the probed rate, so a constant 12.5 stays 12.5. Null when the probe found
 *  no rate. */
function recordedRate(fps: number): number | null {
  if (!(fps > 0)) return null;
  const standard = standardRate(fps);
  if (standard) return Math.round((standard.den / standard.num) * 1000) / 1000;
  const whole = Math.round(fps);
  if (whole >= 1 && Math.abs(fps - whole) <= 0.1) return whole;
  const rounded = Math.round(fps * 1000) / 1000;
  return rounded > 0 ? rounded : fps;
}

function definition(name: TargetName): TargetDefinition {
  const found = TARGETS.find((t) => t.name === name);
  if (!found) throw new Error(`No platform target "${name}".`);
  return found;
}

/** Seconds as H:MM:SS or M:SS. */
function clock(sec: number): string {
  const total = Math.round(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}
