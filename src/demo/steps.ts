import type { Composition } from '../timeline/composition.js';
import { pictureEnd } from '../timeline/recipes.js';
import type { MediaId } from '../timeline/schema.js';
import { clipWords, type Transcript } from '../timeline/transcript.js';
import type { CompositionVerb } from '../timeline/verbs.js';
import { type SpokenLine, type SyntheticSpeaker, spokenWords } from './footage.js';

/**
 * What `clip demo` edits and in what order: the `talking-head` recipe's push-in,
 * punch-in, captions and end card, with the pauses cut first and a hook card on
 * top. Each step is its own edit, so the browser shows it land and undo takes
 * back one at a time.
 */

const HOOK_LINE: SpokenLine = {
  text: 'Nobody edited this video by hand.',
  fromSec: 0.8,
  toSec: 3.4,
};
const KEY_LINE: SpokenLine = {
  text: 'Every step is a command you can undo.',
  fromSec: 8.9,
  toSec: 11.7,
};

export const HOST: SyntheticSpeaker = {
  file: 'host.mp4',
  lengthSec: 12.6,
  lines: [
    HOOK_LINE,
    { text: 'The long pauses are already gone.', fromSec: 4.8, toSec: 7.4 },
    KEY_LINE,
  ],
  look: { top: [26, 34, 74], bottom: [112, 72, 132], faceX: 540 },
  pitch: 220,
};

export const GUEST: SyntheticSpeaker = {
  file: 'guest.mp4',
  lengthSec: 7.2,
  lines: [
    { text: 'This is a second clip.', fromSec: 1, toSec: 2.8 },
    { text: 'Now try it on your own.', fromSec: 4.2, toSec: 6.2 },
  ],
  look: { top: [16, 50, 58], bottom: [36, 116, 108], faceX: 600 },
  pitch: 330,
};

const HOOK_TEXT = 'Made with one command';
const END_CARD_SEC = 2.5;
const END_CARD = { name: 'Your name here', handle: '@yourhandle', cta: 'Follow for part 2' };

export interface DemoFootage {
  hostPath: string;
  guestPath: string;
  hostId: MediaId;
  host: Transcript;
}

export interface DemoStep {
  title: string;
  /** Draws text, which FFmpeg can do only when built with drawtext. */
  isText?: boolean;
  /** The edit, and the CLI commands that make the same one. */
  plan: (
    doc: Composition,
    footage: DemoFootage,
  ) => { commands: string[]; verbs: CompositionVerb[] };
}

/** Where a spoken line plays on the timeline, after whatever has been cut before it. */
export function lineOnTimeline(
  doc: Composition,
  footage: Pick<DemoFootage, 'hostId' | 'host'>,
  line: SpokenLine,
): { fromSec: number; toSec: number } {
  const first = footage.host.words.findIndex((w) => w.startSec === spokenWords(line)[0]?.startSec);
  const last = first + spokenWords(line).length - 1;
  const spoken = doc.tracks
    .flatMap((track) => track.clips)
    .flatMap((clip) =>
      clip.kind === 'media' && clip.mediaId === footage.hostId ? clipWords(footage.host, clip) : [],
    )
    .filter(({ index }) => first >= 0 && index >= first && index <= last);
  if (spoken.length === 0) throw new Error(`The demo timeline has no line "${line.text}".`);
  return {
    fromSec: Math.min(...spoken.map((w) => w.startSec)),
    toSec: Math.max(...spoken.map((w) => w.endSec)),
  };
}

const at = ({ fromSec, toSec }: { fromSec: number; toSec: number }): string =>
  `${fromSec.toFixed(2)} ${toSec.toFixed(2)}`;

export const DEMO_STEPS: readonly DemoStep[] = [
  {
    title: 'Put two clips on the timeline',
    plan: (_doc, { hostPath, guestPath }) => ({
      commands: [HOST, GUEST].map(({ file }) => `clip timeline add-media ${file}`),
      verbs: [
        { verb: 'add_media', id: 'host', path: hostPath },
        { verb: 'add_media', id: 'guest', path: guestPath },
      ],
    }),
  },
  {
    title: 'Make it vertical, ready for Shorts',
    plan: () => ({
      commands: ['clip timeline target shorts'],
      verbs: [{ verb: 'set_target', target: 'shorts' }],
    }),
  },
  {
    title: 'Cut the pauses out of both clips',
    plan: () => ({
      commands: [HOST, GUEST].map(({ file }) => `clip timeline silence <clipId of ${file}>`),
      verbs: [
        { verb: 'remove_silence', clipId: 'host' },
        { verb: 'remove_silence', clipId: 'guest' },
      ],
    }),
  },
  {
    title: 'Zoom in slowly on the opening line',
    plan: (doc, footage) => {
      const range = lineOnTimeline(doc, footage, HOOK_LINE);
      return {
        commands: [`clip timeline preset push-in ${at(range)}`],
        verbs: [{ verb: 'apply_preset', preset: 'push-in', ...range }],
      };
    },
  },
  {
    title: 'Punch in on the key line',
    plan: (doc, footage) => {
      const range = lineOnTimeline(doc, footage, KEY_LINE);
      return {
        commands: [`clip timeline preset punch-in ${at(range)}`],
        verbs: [{ verb: 'apply_preset', preset: 'punch-in', ...range }],
      };
    },
  },
  {
    title: 'Caption the speech',
    isText: true,
    plan: () => ({
      commands: [
        ...[HOST, GUEST].map(({ file }) => `clip timeline transcribe <clipId of ${file}>`),
        'clip timeline captions --style bold-yellow',
      ],
      verbs: [{ verb: 'caption_speech', style: 'bold-yellow' }],
    }),
  },
  {
    title: 'Open on a hook card',
    isText: true,
    plan: (doc, footage) => {
      const range = { fromSec: 0, toSec: lineOnTimeline(doc, footage, HOOK_LINE).toSec };
      return {
        commands: [`clip timeline preset hook-card ${at(range)} --text "${HOOK_TEXT}"`],
        verbs: [{ verb: 'apply_preset', preset: 'hook-card', ...range, text: HOOK_TEXT }],
      };
    },
  },
  {
    title: 'Close on an end card',
    isText: true,
    plan: (doc) => {
      const fromSec = pictureEnd(doc);
      const range = { fromSec, toSec: fromSec + END_CARD_SEC };
      const { name, handle, cta } = END_CARD;
      return {
        commands: [
          `clip timeline preset end-card ${at(range)} --name "${name}" --handle "${handle}" --cta "${cta}"`,
        ],
        verbs: [{ verb: 'apply_preset', preset: 'end-card', ...range, ...END_CARD }],
      };
    },
  },
];
