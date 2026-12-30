import { describe, expect, it } from 'vitest';
import { type DemoResult, formatDemoReport } from '../src/demo/demo.js';
import { type SyntheticSpeaker, spokenWords } from '../src/demo/footage.js';
import { DEMO_STEPS, type DemoFootage, GUEST, HOST, lineOnTimeline } from '../src/demo/steps.js';
import { checkExportable, type MediaInfo } from '../src/timeline/compile.js';
import {
  type Composition,
  compositionDuration,
  emptyComposition,
  findClip,
} from '../src/timeline/composition.js';
import { applyOps } from '../src/timeline/ops.js';
import { RECIPE_CATALOG } from '../src/timeline/recipes.js';
import type { MediaId, MediaRef } from '../src/timeline/schema.js';
import { planSilenceCut } from '../src/timeline/silence.js';
import type { Transcript } from '../src/timeline/transcript.js';
import { type CompositionVerb, lowerVerbs, type VerbContext } from '../src/timeline/verbs.js';

const HOST_ID = 'm_aaaaaaaaaaaa' as MediaId;
const GUEST_ID = 'm_bbbbbbbbbbbb' as MediaId;
const SPEAKERS = new Map<MediaId, SyntheticSpeaker>([
  [HOST_ID, HOST],
  [GUEST_ID, GUEST],
]);

const transcriptOf = (mediaId: MediaId, speaker: SyntheticSpeaker): Transcript => ({
  version: 1,
  mediaId,
  language: 'en',
  source: 'whisper-cpp',
  model: 'demo',
  modelKey: 'demo',
  requestedLanguage: 'en',
  sourceSize: 1,
  sourceMtimeMs: 1,
  words: speaker.lines.flatMap(spokenWords),
});

const footage: DemoFootage = {
  hostPath: '/demo/host.mp4',
  guestPath: '/demo/guest.mp4',
  hostId: HOST_ID,
  host: transcriptOf(HOST_ID, HOST),
};

/** What silencedetect prints for a speaker: silence before, between and after the lines. */
function silences({ lines, lengthSec }: SyntheticSpeaker): string {
  const edges = [0, ...lines.flatMap((line) => [line.fromSec, line.toSec]), lengthSec];
  const gaps: string[] = [];
  for (let i = 0; i < edges.length; i += 2) {
    const [start = 0, end = 0] = edges.slice(i, i + 2);
    gaps.push(`silence_start: ${start}`, `silence_end: ${end} | silence_duration: ${end - start}`);
  }
  return gaps.map((line) => `[silencedetect @ 0x0] ${line}`).join('\n');
}

const media = new Map<MediaId, MediaInfo>(
  [...SPEAKERS].map(([id, { file, lengthSec }]) => [
    id,
    { path: `/demo/${file}`, hasAudio: true, hasVideo: true, durationSec: lengthSec },
  ]),
);

function speakerOf(doc: Composition, clipId: string) {
  const clip = findClip(doc, clipId)?.clip;
  const speaker = clip?.kind === 'media' ? SPEAKERS.get(clip.mediaId) : undefined;
  if (clip?.kind !== 'media' || !speaker) throw new Error(`No recording for ${clipId}.`);
  return { clip, speaker };
}

const context: VerbContext = {
  defaultTrack: 'v0',
  ingest: async (path) => {
    const mediaId = path === footage.hostPath ? HOST_ID : GUEST_ID;
    const info = media.get(mediaId);
    return { mediaId, ...info, durationSec: info?.durationSec ?? 0 };
  },
  analyzeSilence: async (doc, clipId) =>
    planSilenceCut(doc, clipId, silences(speakerOf(doc, clipId).speaker), { media }),
  transcript: async (doc, clipId) => {
    const { clip, speaker } = speakerOf(doc, clipId);
    return { clip, transcript: transcriptOf(clip.mediaId, speaker), media };
  },
  media: async () => media,
  mediaRefs: async () => new Map<MediaId, MediaRef>(),
  speechLevels: async () => null,
  readTimeline: async () => {
    throw new Error('not used');
  },
};

async function runSteps(steps = DEMO_STEPS) {
  let doc = emptyComposition();
  const verbs: CompositionVerb[] = [];
  const commands: string[] = [];
  for (const step of steps) {
    const planned = step.plan(doc, footage);
    doc = applyOps(doc, await lowerVerbs(doc, planned.verbs, context));
    verbs.push(...planned.verbs);
    commands.push(...planned.commands);
  }
  return { doc, verbs, commands };
}

describe('clip demo', () => {
  it('builds a timeline that can be exported', async () => {
    const { doc } = await runSteps();

    expect(checkExportable(doc, media, '/demo')).toMatchObject({ exportable: true });
    expect(doc).toMatchObject({ width: 1080, height: 1920 });
  });

  it('still makes an exportable cut without the steps that draw text', async () => {
    const { doc } = await runSteps(DEMO_STEPS.filter((step) => !step.isText));

    expect(checkExportable(doc, media, '/demo')).toMatchObject({ exportable: true });
    expect(doc.tracks.flatMap((t) => t.clips).filter((c) => c.kind === 'text')).toEqual([]);
  });

  it('cuts pauses that are there to cut', async () => {
    const { doc } = await runSteps(DEMO_STEPS.slice(0, 3));

    expect(compositionDuration(doc)).toBeLessThan((HOST.lengthSec + GUEST.lengthSec) * 0.75);
  });

  it('places a line where it plays after the pauses before it are cut', async () => {
    const line = HOST.lines[1];
    if (!line) throw new Error('The host has no second line.');
    const before = (await runSteps(DEMO_STEPS.slice(0, 1))).doc;
    const after = (await runSteps(DEMO_STEPS.slice(0, 3))).doc;

    expect(lineOnTimeline(before, footage, line).fromSec).toBeCloseTo(line.fromSec);
    // 0.7 s goes before the first line and 1.2 s between the two; 0.1 s stays at each edge.
    expect(lineOnTimeline(after, footage, line).fromSec).toBeCloseTo(line.fromSec - 1.9);
  });

  it("uses the talking-head recipe's zooms, captions and end card", async () => {
    const { verbs } = await runSteps();
    const presets = verbs.flatMap((v) => (v.verb === 'apply_preset' ? [v.preset] : []));
    const captions = verbs.flatMap((v) => (v.verb === 'caption_speech' ? [v.style] : []));
    const beats = RECIPE_CATALOG.find((r) => r.name === 'talking-head')?.beats ?? [];

    expect(presets.filter((p) => p !== 'hook-card')).toEqual(
      beats.flatMap((b) =>
        b.kind === 'zoom' ? [b.preset] : b.kind === 'end-card' ? [b.kind] : [],
      ),
    );
    expect(captions).toEqual(beats.flatMap((b) => (b.kind === 'captions' ? [b.style] : [])));
  });

  it('prints a command for each edit it makes, and for the transcripts it brings', async () => {
    const { commands } = await runSteps();

    for (const file of [HOST.file, GUEST.file]) {
      expect(commands).toContain(`clip timeline silence <clipId of ${file}>`);
      expect(commands).toContain(`clip timeline transcribe <clipId of ${file}>`);
    }
  });

  it('shows the times it used in the commands it prints', async () => {
    const { commands, verbs } = await runSteps();
    const punchIn = verbs.find((v) => v.verb === 'apply_preset' && v.preset === 'punch-in');
    if (punchIn?.verb !== 'apply_preset') throw new Error('The demo has no punch-in.');

    expect(commands).toContain(
      `clip timeline preset punch-in ${punchIn.fromSec.toFixed(2)} ${punchIn.toSec.toFixed(2)}`,
    );
  });
});

describe('formatDemoReport', () => {
  const result: DemoResult = {
    workspace: '/demo',
    output: '/demo/demo.mp4',
    durationSec: 15.3,
    skipped: [],
    ffmpeg: { path: '/bundled/ffmpeg', source: 'bundled' },
  };

  it('says where the video is and how to go on', () => {
    const report = formatDemoReport(result);

    expect(report).toContain('Done: /demo/demo.mp4 (15.3 s)');
    expect(report).toContain('npx -y --allow-scripts=ffmpeg-static @makemyclip/editor@latest ui');
    expect(report).not.toContain('Left out');
  });

  it('says why steps were left out and where the fix is', () => {
    const report = formatDemoReport({ ...result, skipped: ['Caption the speech'] });

    expect(report).toContain('no FFmpeg here can draw text: caption the speech.');
    expect(report).toContain(
      'For the fix, run npx -y --allow-scripts=ffmpeg-static @makemyclip/editor@latest doctor',
    );
  });

  it.each([
    {
      ffmpeg: { path: '/opt/ffmpeg', source: 'env' },
      reason: "the FFmpeg that MAKEMYCLIP_FFMPEG_PATH points at can't draw text",
    },
    {
      ffmpeg: { path: '/usr/local/bin/ffmpeg', source: 'system' },
      reason: "the installed FFmpeg at /usr/local/bin/ffmpeg can't draw text",
    },
  ] as const)('names the only FFmpeg it asked: $ffmpeg.source', ({ ffmpeg, reason }) => {
    const report = formatDemoReport({ ...result, skipped: ['Caption the speech'], ffmpeg });

    expect(report).toContain(`Left out, because ${reason}: caption the speech.`);
  });
});
