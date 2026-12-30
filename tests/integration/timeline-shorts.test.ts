import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runTimeline } from '../../src/cli-timeline.js';
import { probe } from '../../src/ffmpeg/probe.js';
import { listFilters, runFfmpeg } from '../../src/ffmpeg/run.js';
import { readSession } from '../../src/session/store.js';
import { applyVerbs, listTimelines, readComposition } from '../../src/timeline/document-store.js';
import type { Transcript } from '../../src/timeline/transcript.js';
import { makeVerbContext } from '../../src/ui/timeline-tools.js';

// A short cut from a 10-minute recording, end to end through the CLI: the
// source's cuts carry in, the export is 9:16 at -14 LUFS, main is untouched and
// one undo takes the short away. The transcript is a fixture, so no whisper.
const IS_CI = process.env.CI === 'true';
// CI's FFmpeg build has no drawtext, so captions are burned in only where it does.
const HAS_DRAWTEXT = IS_CI && (await listFilters()).has('drawtext');

let workspace: string;
let saved: string | undefined;

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'mmc-shorts-'));
  saved = process.env.MAKEMYCLIP_WORKSPACE;
  process.env.MAKEMYCLIP_WORKSPACE = workspace;
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (saved === undefined) delete process.env.MAKEMYCLIP_WORKSPACE;
  else process.env.MAKEMYCLIP_WORKSPACE = saved;
  await rm(workspace, { recursive: true, force: true });
});

/** Run a `clip timeline` subcommand and parse the JSON it prints. */
async function cli<T = Record<string, unknown>>(args: string[]): Promise<T> {
  let printed = '';
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    printed += String(chunk);
    return true;
  });
  try {
    await runTimeline(args);
  } finally {
    spy.mockRestore();
  }
  return JSON.parse(printed) as T;
}

/** Integrated loudness of a file, LUFS, measured by ebur128. */
async function integratedLufs(path: string): Promise<number> {
  const { stderr } = await runFfmpeg([
    ...['-hide_banner', '-nostats', '-i', path, '-map', '0:a:0'],
    ...['-af', 'ebur128', '-f', 'null', '-'],
  ]);
  const summary = stderr.slice(stderr.lastIndexOf('Summary:'));
  const match = /I:\s+(-?[\d.]+) LUFS/.exec(summary);
  if (!match?.[1]) throw new Error(`No integrated loudness in:\n${summary}`);
  return Number(match[1]);
}

/** 10 minutes of 720p30 test pattern over a quiet tone stepping between two
 *  levels (about -26 LUFS), with a 2 s GOP: a 30 s piece looped by stream copy,
 *  which takes seconds instead of minutes to make. */
async function tenMinuteRecording(path: string): Promise<void> {
  const piece = join(workspace, 'piece.mp4');
  await runFfmpeg([
    ...['-hide_banner', '-loglevel', 'error'],
    ...['-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=30:duration=30'],
    ...['-f', 'lavfi', '-i', "aevalsrc='(0.05+0.05*lt(mod(t,4),2))*sin(2*PI*220*t)':s=48000:d=30"],
    ...['-c:v', 'libx264', '-preset', 'ultrafast', '-g', '60', '-pix_fmt', 'yuv420p'],
    ...['-c:a', 'aac', '-shortest', piece],
  ]);
  await runFfmpeg([
    ...['-hide_banner', '-loglevel', 'error'],
    ...['-stream_loop', '19', '-i', piece, '-c', 'copy', path],
  ]);
}

/** Word i spoken from i+0.2 s to i+0.7 s, as whisper would store it. */
async function storeTranscript(mediaId: string, source: string): Promise<void> {
  const file = await stat(source);
  const transcript: Transcript = {
    version: 1,
    mediaId: mediaId as Transcript['mediaId'],
    language: 'en',
    source: 'whisper-cpp',
    model: 'fixture',
    modelKey: 'fixture',
    requestedLanguage: 'auto',
    sourceSize: file.size,
    sourceMtimeMs: file.mtimeMs,
    words: Array.from({ length: 599 }, (_, i) => ({
      text: i % 8 === 7 ? `word${i}.` : `word${i}`,
      startSec: i + 0.2,
      endSec: i + 0.7,
    })),
  };
  await mkdir(join(workspace, 'transcripts'), { recursive: true });
  await writeFile(join(workspace, 'transcripts', `${mediaId}.json`), JSON.stringify(transcript));
}

describe.skipIf(!IS_CI)('shorts against real FFmpeg', () => {
  it('registers a second recording only after the agent or browser can use it', async () => {
    const source = join(workspace, 'talk.mp4');
    const second = join(workspace, 'camera.mp4');
    for (const file of [source, second]) {
      await runFfmpeg(['-f', 'lavfi', '-i', 'color=s=320x180:r=30:d=5', '-c:v', 'libx264', file]);
    }
    const { clipId, mediaId } = await cli<{ clipId: string; mediaId: string }>([
      'add-media',
      source,
    ]);
    await storeTranscript(mediaId, source);
    const before = await readSession();
    const make = (offsetSec: number) =>
      applyVerbs(
        [
          {
            verb: 'make_short',
            layout: 'split',
            bottomPath: 'camera.mp4',
            offsetSec,
            ranges: [{ clipId, fromIndex: 1, toIndex: 3 }],
            captions: false,
          },
        ],
        makeVerbContext(),
        'pair',
      );
    await expect(make(3)).rejects.toThrow(/bottom video/);
    expect((await listTimelines()).map(({ id }) => id)).toEqual(['main']);
    expect(await readSession()).toEqual(before);
    const { doc } = await make(0.5);
    const entries = (await readSession()).entries;
    expect(entries).toHaveLength(before.entries.length + 1);
    expect(doc.tracks[0]?.clips[0]).toMatchObject({
      bottom: { mediaId: entries.at(-1)?.result.mediaId, offsetSec: 0.5 },
    });
  }, 30_000);

  it('rejects a split that starts before the first picture, even if its audio starts earlier', async () => {
    const source = join(workspace, 'talk.mp4');
    const second = join(workspace, 'late.mp4');
    await runFfmpeg(['-f', 'lavfi', '-i', 'color=s=64x64:r=30:d=4', '-c:v', 'libx264', source]);
    await runFfmpeg([
      ...['-f', 'lavfi', '-i', 'color=red:s=64x64:r=30:d=2'],
      ...['-f', 'lavfi', '-i', 'sine=duration=4'],
      ...['-vf', 'setpts=PTS+2/TB', '-fps_mode', 'passthrough'],
      ...['-c:v', 'libx264', '-c:a', 'aac', second],
    ]);
    const { clipId, mediaId } = await cli<{ clipId: string; mediaId: string }>([
      'add-media',
      source,
    ]);
    await storeTranscript(mediaId, source);
    const args = ['--no-captions', '--layout', 'split', '--bottom', second, '--dry-run'];
    // Refuse a range entirely before the picture and one that straddles its start.
    await expect(cli(['short', 'pair', clipId, '0', '0', ...args])).rejects.toThrow(/bottom video/);
    await expect(cli(['short', 'pair', clipId, '1', '2', ...args])).rejects.toThrow(/bottom video/);
    // Word 1 starts at 1.2s, with 0.25s lead. Shift its start to the first video frame at 2s.
    await expect(
      cli(['short', 'pair', clipId, '1', '2', ...args, '--offset', '1.05']),
    ).resolves.toMatchObject({ dryRun: true });
  }, 30_000);

  it('refuses short bottom footage even when its soundtrack continues', async () => {
    const source = join(workspace, 'talk.mp4');
    const second = join(workspace, 'second.mp4');
    await runFfmpeg([
      '-f',
      'lavfi',
      '-i',
      'color=red:s=320x180:r=30:d=5',
      '-c:v',
      'libx264',
      source,
    ]);
    await runFfmpeg([
      ...['-f', 'lavfi', '-i', 'color=blue:s=320x180:r=10:d=2'],
      ...['-f', 'lavfi', '-i', 'sine=duration=5'],
      ...['-c:v', 'libx264', '-c:a', 'aac', second],
    ]);
    await cli(['new', '--width', '320', '--height', '180']);
    const { clipId, mediaId } = await cli<{ clipId: string; mediaId: string }>([
      'add-media',
      source,
    ]);
    await storeTranscript(mediaId, source);
    const args = ['--no-captions', '--layout', 'split', '--bottom', second];
    // Word 1 ends at 1.7s. A 0.3s offset uses the last frame of the 10 fps video.
    await cli(['short', 'pair', clipId, '1', '1', ...args, '--offset', '0.3']);
    const before = await readComposition('pair');
    const session = await readSession();
    await expect(cli(['short', 'pair', clipId, '1', '3', ...args, '--replace'])).rejects.toThrow(
      /bottom video/,
    );
    expect(await readComposition('pair')).toEqual(before);
    expect(await readSession()).toEqual(session);
  }, 30_000);

  it('checks the second video on dry runs and registers it only when building the short', async () => {
    const source = join(workspace, 'talk.mp4');
    const second = join(workspace, 'second camera.mp4');
    for (const [file, color] of [
      [source, 'red'],
      [second, 'blue'],
    ] as const) {
      await runFfmpeg([
        '-f',
        'lavfi',
        '-i',
        `color=${color}:s=320x180:r=30:d=5`,
        '-c:v',
        'libx264',
        file,
      ]);
    }
    await cli(['new', '--width', '320', '--height', '180']);
    const { clipId, mediaId } = await cli<{ clipId: string; mediaId: string }>([
      'add-media',
      source,
    ]);
    await storeTranscript(mediaId, source);
    const args = [
      'short',
      'pair',
      clipId,
      '1',
      '3',
      '--no-captions',
      '--layout',
      'split',
      '--bottom',
      second,
      '--offset',
      '-0.5',
    ];
    const before = await readSession();
    // A malformed layout option must not consume --dry-run as its value.
    await expect(cli([...args.slice(0, -2), '--offst', '--dry-run'])).rejects.toThrow(/offst/);
    await expect(cli([...args.slice(0, -1), '--dry-run', '--offset', '0'])).rejects.toThrow(
      /offset/,
    );
    expect(await readSession()).toEqual(before);
    const dry = await cli([...args, '--dry-run']);
    expect(dry).toMatchObject({ applied: false, layout: 'split', bottom: { offsetSec: -0.5 } });
    expect(await cli([...args.slice(0, -2), '--offset=-0.5', '--dry-run'])).toEqual(dry);
    expect(await readSession()).toEqual(before);
    await cli(args);
    const shown = await cli(['--timeline', 'pair', 'show']);
    expect(shown).toMatchObject({
      exportable: true,
      tracks: [{ clips: [{ bottom: dry.bottom }] }],
    });
    const out = join(workspace, 'pair.mp4');
    await cli(['--timeline', 'pair', 'export', out]);
    expect((await probe(out)).durationSec).toBeCloseTo(2.75, 1);
    await cli(['--timeline', 'pair', 'undo']);
    expect((await readComposition('pair')).tracks).toHaveLength(0);
    await cli(['--timeline', 'pair', 'redo']);
    expect((await readComposition('pair')).tracks[0]?.clips[0]).toMatchObject({
      bottom: dry.bottom,
    });
  }, 30_000);

  it('captions a word timed inside a pause cut from the recording', async () => {
    const source = join(workspace, 'pause.mp4');
    await runFfmpeg([
      ...['-hide_banner', '-loglevel', 'error'],
      ...['-f', 'lavfi', '-i', 'color=size=320x180:duration=4'],
      // A 40 ms click inside the pause is too short to keep as a clip.
      ...[
        '-f',
        'lavfi',
        '-i',
        "aevalsrc='0.25*sin(2*PI*220*t)*(not(between(t,1,2.4))+between(t,1.7,1.74))':s=48000:d=4",
      ],
      ...['-c:v', 'libx264', '-c:a', 'aac', source],
    ]);
    await cli(['new']);
    const { clipId, mediaId } = await cli<{ clipId: string; mediaId: string }>([
      'add-media',
      source,
    ]);
    await storeTranscript(mediaId, source);
    await cli(['silence', clipId]);
    await cli(['short', 'test', clipId, '0', '3']);
    const captions = (await readComposition('test')).tracks.find((t) => t.id === 'captions');
    expect(captions?.clips.flatMap((c) => (c.kind === 'text' ? [c.text] : [])).join(' ')).toBe(
      'word0 word1 word2 word3',
    );
  }, 30_000);

  it('cuts a 9:16 short at -14 LUFS from a 10-minute recording, leaving main alone', async () => {
    const source = join(workspace, 'podcast.mp4');
    await tenMinuteRecording(source);
    await cli(['new', '--width', '1280', '--height', '720']);
    const added = await cli<{ clipId: string; mediaId: string }>(['add-media', source]);
    await storeTranscript(added.mediaId, source);
    // A retake cut on main (words 545..547) carries into the short.
    await cli(['cut-words', added.clipId, '545', '547']);
    const main = await readComposition();

    const short = await cli<{
      durationSec: number;
      pieces: { sourceInSec: number; sourceOutSec: number }[];
      canvas: { width: number; height: number; fit: string };
      captions: number;
      rev: number;
    }>([
      'short',
      'best-1',
      ...[added.clipId, '540', '552'],
      ...[added.clipId, '100', '105'],
      ...['--x', '0.3'],
      ...(HAS_DRAWTEXT ? [] : ['--no-captions']),
    ]);
    expect(short.pieces).toEqual([
      expect.objectContaining({ sourceInSec: 539.95, sourceOutSec: 545.2 }),
      expect.objectContaining({ sourceInSec: 547.7, sourceOutSec: 552.7 }),
      expect.objectContaining({ sourceInSec: 99.95, sourceOutSec: 105.7 }),
    ]);
    expect(short.durationSec).toBe(16);
    expect(short.canvas).toEqual({ width: 720, height: 1280, fit: 'cover' });
    if (HAS_DRAWTEXT) expect(short.captions).toBeGreaterThan(0);

    const output = join(workspace, 'best-1.mp4');
    const exported = await cli<{ loudness: { mode: string } }>([
      ...['--timeline', 'best-1', 'export', output],
    ]);
    expect(exported.loudness.mode).not.toBe('skipped');
    const probed = await probe(output);
    expect(probed.video).toMatchObject({ width: 720, height: 1280 });
    // Each piece is its own segment, which export rounds up to a whole video
    // frame (and AAC frame): up to one frame per piece, plus one AAC frame.
    const slack = short.pieces.length / 30 + 1024 / 48000;
    expect(Math.abs(probed.durationSec - short.durationSec)).toBeLessThanOrEqual(slack);
    expect(Math.abs((await integratedLufs(output)) + 14)).toBeLessThan(1);

    expect(await readComposition()).toEqual(main);
    const listed = await cli<{ timelines: { id: string }[] }>(['list']);
    expect(listed.timelines.map((t) => t.id)).toEqual(['main', 'best-1']);

    const undo = await cli<{ undone: boolean }>(['--timeline', 'best-1', 'undo']);
    expect(undo.undone).toBe(true);
    const emptied = await cli<{ tracks: unknown[] }>(['--timeline', 'best-1', 'show']);
    expect(emptied.tracks).toEqual([]);
    expect((await readComposition()).rev).toBe(main.rev);
  }, 240_000);
});
