import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { type FontChoice, MissingFontError } from '../src/ffmpeg/font.js';
import {
  buildFrameAtPlan,
  type CompileContext,
  CompileError,
  clipFraming,
  compileTimeline,
  exportWarnings,
  isDrawnByAdvances,
  MAX_HIGHLIGHTED_WORDS,
  maxFoldInputs,
  picturesPastHighlightBudget,
} from '../src/timeline/compile.js';
import {
  type Composition,
  emptyComposition,
  type TextStyle,
  type TextWord,
} from '../src/timeline/composition.js';
import { applyOps, colorClip, mediaClip, textClip, videoTrack } from '../src/timeline/ops.js';
import type { MediaId } from '../src/timeline/schema.js';
import { parseFilter } from './ffmpeg-parse.js';
import { metricFont } from './font-fixtures.js';

const M1 = 'm_aaaaaaaaaaaa' as MediaId;
const M2 = 'm_bbbbbbbbbbbb' as MediaId;

function ctx(over: Partial<CompileContext> = {}): CompileContext {
  return {
    media: new Map([
      [M1, { path: '/ws/a.mp4', hasAudio: true }],
      [M2, { path: '/ws/b.mp4', hasAudio: true }],
    ]),
    dir: '/ws',
    output: '/ws/out.mp4',
    ...over,
  };
}

function oneTrack(...ops: Parameters<typeof applyOps>[1]) {
  return applyOps(emptyComposition(), [
    { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
    ...ops,
  ]);
}

describe('compileTimeline — single clip', () => {
  it('writes the lone segment straight to the final output', () => {
    const comp = oneTrack({
      op: 'addClip',
      trackId: 'v0',
      clip: mediaClip({ id: 'c1', mediaId: M1, sourceInSec: 1, sourceOutSec: 6, startSec: 0 }),
    });
    const plan = compileTimeline(comp, ctx());
    expect(plan.steps).toHaveLength(1);
    expect(plan.output).toBe('/ws/out.mp4');
    expect(plan.durationSec).toBe(5);
    const args = plan.steps[0]?.args ?? [];
    // input-seek to the trim point, bounded to the trimmed duration
    expect(args.slice(0, 5)).toEqual(['-y', '-ss', '1', '-i', '/ws/a.mp4']);
    expect(args).toContain('-t');
    expect(args[args.indexOf('-t') + 1]).toBe('5');
    expect(args.at(-1)).toBe('/ws/out.mp4');
    // canvas geometry + encode
    const fc = args[args.indexOf('-filter_complex') + 1] ?? '';
    expect(fc).toContain('scale=1920:1080:force_original_aspect_ratio=decrease');
    expect(fc).toContain('fps=30');
    expect(args).toContain('libx264');
  });

  it('loops a still image so it lasts the clip', () => {
    const comp = oneTrack({
      op: 'addClip',
      trackId: 'v0',
      clip: mediaClip({ id: 'c1', mediaId: M1, sourceOutSec: 2, startSec: 0 }),
    });
    const media = new Map([[M1, { path: '/ws/photo.png', hasAudio: false, isStill: true }]]);
    const args = compileTimeline(comp, ctx({ media })).steps[0]?.args ?? [];
    expect(args.slice(0, 6)).toEqual(['-y', '-loop', '1', '-ss', '0', '-i']);
    expect(args[6]).toBe('/ws/photo.png');
    expect(args[args.indexOf('-t') + 1]).toBe('2');
    const frame = buildFrameAtPlan(comp, ctx({ media, output: '/ws/f.jpg' }), 1).steps[0]?.args;
    expect(frame?.slice(0, 4)).toEqual(['-y', '-noaccurate_seek', '-loop', '1']);
  });

  it('keeps the one frame of a still clip shorter than a frame', () => {
    // FFmpeg parses these lengths down to under half a frame at 30 fps, and a
    // looped input would never end.
    const media = new Map([[M1, { path: '/ws/photo.png', hasAudio: false, isStill: true }]]);
    for (const sourceOutSec of [0.015, 1 / 60, 0.03]) {
      const comp = oneTrack({
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'c1', mediaId: M1, sourceOutSec, startSec: 0 }),
      });
      expect(compileTimeline(comp, ctx({ media })).steps[0]?.args).not.toContain('-loop');
    }
  });

  it('does not loop a video input', () => {
    const comp = oneTrack({
      op: 'addClip',
      trackId: 'v0',
      clip: mediaClip({ id: 'c1', mediaId: M1, sourceOutSec: 2, startSec: 0 }),
    });
    expect(compileTimeline(comp, ctx()).steps[0]?.args).not.toContain('-loop');
  });

  it('generates silence for a media clip without an audio stream', () => {
    const comp = oneTrack({
      op: 'addClip',
      trackId: 'v0',
      clip: mediaClip({ id: 'c1', mediaId: M1, sourceOutSec: 3, startSec: 0 }),
    });
    const plan = compileTimeline(
      comp,
      ctx({ media: new Map([[M1, { path: '/ws/a.mp4', hasAudio: false }]]) }),
    );
    const args = plan.steps[0]?.args ?? [];
    expect(args.join(' ')).toContain('anullsrc=channel_layout=stereo:sample_rate=48000');
    // The generated silence (input 1) flows through the normalize chain and is
    // mapped from the chain's [a] output.
    const fc = args[args.indexOf('-filter_complex') + 1] ?? '';
    expect(fc).toContain('[1:a]aformat=sample_rates=48000:channel_layouts=stereo');
    const mapIdxs = args.map((a, i) => (a === '-map' ? i : -1)).filter((i) => i >= 0);
    expect(args[(mapIdxs[1] ?? -2) + 1]).toBe('[a]');
  });

  it('generates silence for the clips of a muted track', () => {
    const comp = applyOps(emptyComposition(), [
      { op: 'addTrack', track: videoTrack({ id: 'v0', muted: true }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'c1', mediaId: M1, sourceOutSec: 2, startSec: 0 }),
      },
    ]);
    const args = compileTimeline(comp, ctx()).steps[0]?.args ?? [];
    const graph = args[args.indexOf('-filter_complex') + 1] ?? '';
    expect(args.join(' ')).toContain('anullsrc');
    expect(graph).toContain('[1:a]');
    expect(graph).not.toContain('[0:a]');
  });

  it('normalizes every segment audio to stereo/48k (uniform layout for the fold)', () => {
    // A media clip WITH audio and no audio effects must still run aformat, or a
    // mono source would silently downmix the whole timeline at concat/acrossfade.
    const comp = oneTrack({
      op: 'addClip',
      trackId: 'v0',
      clip: mediaClip({ id: 'c1', mediaId: M1, sourceOutSec: 3, startSec: 0 }),
    });
    const plan = compileTimeline(comp, ctx());
    const args = plan.steps[0]?.args ?? [];
    const fc = args[args.indexOf('-filter_complex') + 1] ?? '';
    expect(fc).toContain(
      '[0:a]aresample=async=1:min_hard_comp=0.001:first_pts=0,aformat=sample_rates=48000:channel_layouts=stereo',
    );
    const mapIdxs = args.map((a, i) => (a === '-map' ? i : -1)).filter((i) => i >= 0);
    expect(args[(mapIdxs[1] ?? -2) + 1]).toBe('[a]');
  });
});

describe('compileTimeline — generated clips', () => {
  it('renders a color clip from a lavfi color source', () => {
    const comp = oneTrack({
      op: 'addClip',
      trackId: 'v0',
      clip: colorClip({ id: 'card', color: 'black', durationSec: 2, startSec: 0 }),
    });
    const plan = compileTimeline(comp, ctx());
    const args = plan.steps[0]?.args ?? [];
    expect(args.join(' ')).toContain('color=c=black:s=1920x1080:r=30');
    expect(plan.durationSec).toBe(2);
  });

  it('burns a text clip via a drawtext textfile (text never enters the graph)', () => {
    const comp = oneTrack({
      op: 'addClip',
      trackId: 'v0',
      clip: textClip({
        id: 'title',
        text: "It's a title: colons & commas",
        durationSec: 3,
        startSec: 0,
      }),
    });
    const plan = compileTimeline(comp, ctx());
    const step = plan.steps[0];
    expect(step?.textFiles).toHaveLength(1);
    expect(step?.textFiles[0]?.content).toBe("It's a title: colons & commas");
    const fc = step?.args[step.args.indexOf('-filter_complex') + 1] ?? '';
    const drawtext = parseFilter(fc.slice(fc.indexOf('drawtext=')));
    expect(drawtext.name).toBe('drawtext');
    expect(drawtext.options.textfile).toBe(step?.textFiles[0]?.path);
    // The raw text must NOT be inlined in the filter graph.
    expect(fc).not.toContain('a title: colons');
  });
});

describe('compileTimeline — text margins', () => {
  const placed = (style: Record<string, unknown>) => {
    const comp = oneTrack({
      op: 'addClip',
      trackId: 'v0',
      clip: textClip({ id: 't', text: 'Hi', durationSec: 1, startSec: 0, style }),
    });
    const step = compileTimeline(comp, ctx({ fontFor: () => undefined })).steps[0];
    const fc = step?.args[step.args.indexOf('-filter_complex') + 1] ?? '';
    const options = parseFilter(fc.slice(fc.indexOf('drawtext='))).options;
    return { x: options.x, y: options.y };
  };

  it('keeps text its margin in from the edges it is anchored to', () => {
    const margin = { x: 151, y: 480 };
    expect(placed({ anchor: 'bottom-center', margin })).toEqual({
      x: '(w-text_w)/2',
      y: 'h-text_h-480',
    });
    expect(placed({ anchor: 'bottom-left', margin })).toEqual({ x: '151', y: 'h-text_h-480' });
    expect(placed({ anchor: 'top-right', margin })).toEqual({ x: 'w-text_w-151', y: '480' });
    expect(placed({ anchor: 'center', margin })).toEqual({
      x: '(w-text_w)/2',
      y: '(h-text_h)/2',
    });
  });

  it('keeps 40 px without a margin, as before', () => {
    expect(placed({ anchor: 'bottom-center' })).toEqual({ x: '(w-text_w)/2', y: 'h-text_h-40' });
    expect(placed({ anchor: 'top-left' })).toEqual({ x: '40', y: '40' });
  });

  it('puts the baseline at baselineY whatever the anchor, which still places the text across', () => {
    const margin = { x: 163, y: 480 };
    expect(placed({ anchor: 'top-left', margin, baselineY: 1180 })).toEqual({
      x: '163',
      y: '1180-ascent',
    });
    expect(placed({ anchor: 'bottom-center', margin, baselineY: 900 })).toEqual({
      x: '(w-text_w)/2',
      y: '900-ascent',
    });
  });
});

describe('compileTimeline — effects', () => {
  it('maps adjust → eq, volume → volume, speed → setpts/atempo, fades → fade/afade', () => {
    const comp = oneTrack(
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'c1', mediaId: M1, sourceOutSec: 8, startSec: 0 }),
      },
      {
        op: 'addEffect',
        clipId: 'c1',
        effect: { type: 'adjust', brightness: 0.1, contrast: 1.2, saturation: 1 },
      },
      { op: 'addEffect', clipId: 'c1', effect: { type: 'volume', gain: 0.5 } },
      { op: 'addEffect', clipId: 'c1', effect: { type: 'speed', factor: 2 } },
      { op: 'addEffect', clipId: 'c1', effect: { type: 'fadeOut', durationSec: 1 } },
    );
    const plan = compileTimeline(comp, ctx());
    // 8s source at 2× → 4s output
    expect(plan.durationSec).toBe(4);
    const args = plan.steps[0]?.args ?? [];
    const fc = args[args.indexOf('-filter_complex') + 1] ?? '';
    expect(fc).toContain('eq=brightness=0.1:contrast=1.2');
    expect(fc).toContain('setpts=PTS/2');
    expect(fc).toContain('atempo=2.0');
    expect(fc).toContain('volume=0.5');
    // fadeOut starts at outDur − d = 3
    expect(fc).toContain('fade=t=out:st=3:d=1');
    expect(fc).toContain('afade=t=out:st=3:d=1');
  });
});

/** The files a fold takes its pictures from: its inputs before the first one it
 *  reads again for sound. */
function picturesOf(args: string[]): string[] {
  const inputs = args.filter((_, i) => args[i - 1] === '-i');
  return inputs.slice(0, inputs.indexOf(inputs[0] ?? '', 1));
}

describe('compileTimeline — fold (cuts & transitions)', () => {
  it('hard-cuts three clips in one fold that writes the output', () => {
    const comp = oneTrack(
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M1, sourceOutSec: 2, startSec: 0 }),
      },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'b', mediaId: M2, sourceOutSec: 2, startSec: 2 }),
      },
      { op: 'addClip', trackId: 'v0', clip: colorClip({ id: 'c', durationSec: 2, startSec: 4 }) },
    );
    const plan = compileTimeline(comp, ctx());
    const labels = plan.steps.map((s) => s.label);
    expect(labels).toEqual(['segment:a', 'segment:b', 'segment:c', 'fold:cut:1']);
    expect(plan.steps.at(-1)?.output).toBe('/ws/out.mp4');
    expect(plan.durationSec).toBe(6);
    const cut = plan.steps.find((s) => s.label === 'fold:cut:1')?.args ?? [];
    expect(cut.join(' ')).toContain(
      ';[v0][v1][v2]concat=n=3:v=1:a=0,setpts=round(N/(30*TB)),fps=30[v];',
    );
    expect(cut.join(' ')).toContain(';[a0][a1][a2]concat=n=3:v=0:a=1[a] ');
  });

  it('cuts each side of a join to the frame nearest its timeline end, carrying the rounding', () => {
    // Three 1.01 s clips at 30 fps end at 30.3, 60.6 and 90.9 frames. Joined as
    // encoded (31 frames each, plus AAC padding) they would run 2 frames long.
    const clip = (id: string, startSec: number) => ({
      op: 'addClip' as const,
      trackId: 'v0',
      clip: mediaClip({ id, mediaId: M1, sourceOutSec: 1.01, startSec }),
    });
    const plan = compileTimeline(oneTrack(clip('a', 0), clip('b', 1.01), clip('c', 2.02)), ctx());
    const fold = plan.steps.at(-1)?.args ?? [];
    const picture = (input: number, frames: number): string =>
      `[${input}:v]fps=30:start_time=0,tpad=stop_mode=clone:stop=${frames},trim=end_frame=${frames}[v${input}]`;
    const sound = (input: number, samples: number): string =>
      `[${3 + input}:a]aresample=async=1:min_hard_comp=0.001:first_pts=0,apad=whole_len=${samples},atrim=end_sample=${samples}[a${input}]`;
    expect(fold[fold.indexOf('-filter_complex') + 1]?.split(';')).toEqual([
      picture(0, 30),
      picture(1, 31),
      picture(2, 30),
      '[v0][v1][v2]concat=n=3:v=1:a=0,setpts=round(N/(30*TB)),fps=30[v]',
      sound(0, 48480),
      sound(1, 48480),
      sound(2, 48480),
      '[a0][a1][a2]concat=n=3:v=0:a=1[a]',
    ]);
  });

  it('counts a fold in the middle from the timeline start', () => {
    // At 30 fps, b starts at frame 30.3 and ends at 60.9, and its 0.51 s blend
    // into c starts at 45.6 and needs 16 frames: up to 62, one past b's end.
    const clip = (id: string, startSec: number, durationSec: number) => ({
      op: 'addClip' as const,
      trackId: 'v0',
      clip: mediaClip({ id, mediaId: M1, sourceOutSec: durationSec, startSec }),
    });
    const plan = compileTimeline(
      oneTrack(clip('a', 0, 1.01), clip('b', 1.01, 1.02), clip('c', 2.03, 1.01), {
        op: 'addTransition',
        trackId: 'v0',
        transition: { afterClipId: 'b', kind: 'fade', durationSec: 0.51 },
      }),
      ctx(),
    );
    const [blend, last] = plan.steps
      .filter((s) => s.label.startsWith('fold:'))
      .map((s) => s.args[s.args.indexOf('-filter_complex') + 1] ?? '');
    expect(blend).toContain(',trim=end_frame=32[v0];');
    expect(blend).toContain(',trim=end_frame=30[v1];');
    expect(blend).toContain(`:duration=0.51:offset=${16 / 30},trim=end_frame=46[vx1];`);
    expect(blend).toContain(',atrim=end_sample=48960[a0];');
    expect(blend).toContain('acrossfade=ns=24480,atrim=end_sample=72960[ax1];');
    expect(last).toContain(',trim=end_frame=30[v0];');
    expect(last).toContain(',trim=end_frame=46[v1];');
    expect(last).toContain(',atrim=end_sample=48480[a0];');
    expect(last).toContain(',atrim=end_sample=72960[a1];');
  });

  it('keeps one frame of a timeline shorter than half a frame', () => {
    const clip = (id: string, startSec: number) => ({
      op: 'addClip' as const,
      trackId: 'v0',
      clip: mediaClip({ id, mediaId: M1, sourceOutSec: 0.005, startSec }),
    });
    const fold = compileTimeline(oneTrack(clip('a', 0), clip('b', 0.005)), ctx()).steps.at(-1);
    const fc = fold?.args[fold.args.indexOf('-filter_complex') + 1] ?? '';
    expect(fc).toContain(',trim=end_frame=1[v0];[v0]setpts=');
    expect(fc).not.toContain('[1:v]');
  });

  it('joins the sound of a clip too short for a frame of its own, but no picture', () => {
    // At 30 fps a 0.985 s clip and a 0.02 s one both end on frame 30.
    const plan = compileTimeline(
      oneTrack(
        {
          op: 'addClip',
          trackId: 'v0',
          clip: mediaClip({ id: 'a', mediaId: M1, sourceOutSec: 0.985, startSec: 0 }),
        },
        {
          op: 'addClip',
          trackId: 'v0',
          clip: mediaClip({ id: 'b', mediaId: M2, sourceOutSec: 0.02, startSec: 0.985 }),
        },
      ),
      ctx(),
    );
    const fold = plan.steps.at(-1)?.args ?? [];
    const fc = fold[fold.indexOf('-filter_complex') + 1] ?? '';
    expect(fc).toContain('trim=end_frame=30[v0]');
    expect(fc).not.toContain('[1:v]');
    expect(fc).toContain(';[v0]setpts=round(N/(30*TB)),fps=30[v];');
    expect(fc).toMatch(/;\[a0\]\[a1\]concat=n=2:v=0:a=1\[a\]$/);
  });

  it('starts the picture with the second clip when the first is too short for a frame', () => {
    // At 30 fps a 0.01 s clip ends on frame 0, so the 1 s clip after it fills
    // frames 0-29.
    const plan = compileTimeline(
      oneTrack(
        {
          op: 'addClip',
          trackId: 'v0',
          clip: mediaClip({ id: 'a', mediaId: M1, sourceOutSec: 0.01, startSec: 0 }),
        },
        {
          op: 'addClip',
          trackId: 'v0',
          clip: mediaClip({ id: 'b', mediaId: M2, sourceOutSec: 1, startSec: 0.01 }),
        },
      ),
      ctx(),
    );
    const fold = plan.steps.at(-1)?.args ?? [];
    const fc = fold[fold.indexOf('-filter_complex') + 1] ?? '';
    expect(fc).not.toContain('[0:v]');
    expect(fc).toContain(
      '[1:v]fps=30:start_time=0,tpad=stop_mode=clone:stop=30,trim=end_frame=30[v1]',
    );
    expect(fc).toContain(';[v1]setpts=round(N/(30*TB)),fps=30[v];');
    expect(fc).toMatch(/;\[a0\]\[a1\]concat=n=2:v=0:a=1\[a\]$/);
  });

  it('xfades where a transition follows a clip and accounts for overlap in duration', () => {
    const comp = oneTrack(
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M1, sourceOutSec: 4, startSec: 0 }),
      },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'b', mediaId: M2, sourceOutSec: 4, startSec: 4 }),
      },
      {
        op: 'addTransition',
        trackId: 'v0',
        transition: { afterClipId: 'a', kind: 'dissolve', durationSec: 1 },
      },
    );
    const plan = compileTimeline(comp, ctx());
    const fold = plan.steps.find((s) => s.label === 'fold:xfade:1')?.args ?? [];
    const fc = fold[fold.indexOf('-filter_complex') + 1] ?? '';
    expect(fc).toContain('xfade=transition=dissolve:duration=1:offset=3,trim=end_frame=210[vx1]'); // offset = accDur(4) − 1
    // Each side is cut to its stretch of the timeline first: a ends at 4 s, b
    // runs from the blend's start (3 s) to 7 s.
    expect(fc).toContain('trim=end_frame=120[v0];');
    expect(fc).toContain('trim=end_frame=120[v1];');
    // The sound has inputs of its own, so reading it ahead of the picture, for
    // a blend or a J-cut, doesn't pile up pictures in memory.
    expect(fold.filter((_, i, args) => args[i - 1] === '-i')).toEqual(
      [0, 1, 0, 1].map((i) => plan.steps[i]?.output),
    );
    expect(fc).toContain(
      ';[2:a]aresample=async=1:min_hard_comp=0.001:first_pts=0,apad=whole_len=192000,atrim=end_sample=192000[a0];',
    );
    // The incoming sound never ends on its own, or FFmpeg 7 drops the blend of
    // a short clip; the joined sound is cut at 7 s instead.
    expect(fc).toContain(
      ';[3:a]aresample=async=1:min_hard_comp=0.001:first_pts=0,apad[a1];' +
        '[a0][a1]acrossfade=ns=48000,atrim=end_sample=336000[ax1];',
    );
    // 4 + 4 − 1 overlap = 7s
    expect(plan.durationSec).toBe(7);
  });

  it('ends a blend that outlasts the incoming picture on the timeline end', () => {
    // A 0.51 s blend into a 0.516 s clip starts on frame 15 and needs 16
    // frames, but the timeline ends on frame 30.
    const comp = oneTrack(
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M1, sourceOutSec: 1, startSec: 0 }),
      },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'b', mediaId: M2, sourceOutSec: 0.516, startSec: 1 }),
      },
      {
        op: 'addTransition',
        trackId: 'v0',
        transition: { afterClipId: 'a', kind: 'fade', durationSec: 0.51 },
      },
    );
    const fold = compileTimeline(comp, ctx()).steps.at(-1)?.args ?? [];
    const fc = fold[fold.indexOf('-filter_complex') + 1] ?? '';
    expect(fc).toContain('trim=end_frame=16[v1]');
    expect(fc).toContain('xfade=transition=fade:duration=0.51:offset=0.5,trim=end_frame=30[vx1]');
  });

  it('keeps a frame of a blend whose timeline ends before the first frame', () => {
    // At 1 fps two 0.2 s clips with a 0.1 s fade end at 0.3 s, frame 0.
    const clip = (id: string, startSec: number) => ({
      op: 'addClip' as const,
      trackId: 'v0',
      clip: mediaClip({ id, mediaId: M1, sourceOutSec: 0.2, startSec }),
    });
    const comp = applyOps(emptyComposition({ fps: 1 }), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      clip('a', 0),
      clip('b', 0.2),
      {
        op: 'addTransition',
        trackId: 'v0',
        transition: { afterClipId: 'a', kind: 'fade', durationSec: 0.1 },
      },
    ]);
    const fold = compileTimeline(comp, ctx()).steps.at(-1)?.args ?? [];
    const fc = fold[fold.indexOf('-filter_complex') + 1] ?? '';
    expect(fc).toContain(',trim=end_frame=1[vx1]');
  });

  it('cuts the sound where a blend is too short to share a sample', () => {
    // Both ends of a 0.00002 s blend after 1.00001 s round to sample 48000.
    const comp = oneTrack(
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M1, sourceOutSec: 1.00001, startSec: 0 }),
      },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'b', mediaId: M2, sourceOutSec: 1, startSec: 1.00001 }),
      },
      {
        op: 'addTransition',
        trackId: 'v0',
        transition: { afterClipId: 'a', kind: 'fade', durationSec: 0.00002 },
      },
    );
    const fold = compileTimeline(comp, ctx()).steps.at(-1)?.args ?? [];
    const fc = fold[fold.indexOf('-filter_complex') + 1] ?? '';
    expect(fc).not.toContain('acrossfade');
    expect(fc).toContain('[a0][a1]concat=n=2:v=0:a=1[a]');
  });

  it('drops a per-clip fade on a transition boundary but keeps outer fades', () => {
    const comp = oneTrack(
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M1, sourceOutSec: 4, startSec: 0 }),
      },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'b', mediaId: M2, sourceOutSec: 4, startSec: 4 }),
      },
      { op: 'addEffect', clipId: 'a', effect: { type: 'fadeIn', durationSec: 1 } },
      { op: 'addEffect', clipId: 'a', effect: { type: 'fadeOut', durationSec: 1 } },
      { op: 'addEffect', clipId: 'b', effect: { type: 'fadeIn', durationSec: 1 } },
      { op: 'addEffect', clipId: 'b', effect: { type: 'fadeOut', durationSec: 1 } },
      {
        op: 'addTransition',
        trackId: 'v0',
        transition: { afterClipId: 'a', kind: 'dissolve', durationSec: 1 },
      },
    );
    const plan = compileTimeline(comp, ctx());
    const segA = plan.steps.find((s) => s.label === 'segment:a')?.args ?? [];
    const fcA = segA[segA.indexOf('-filter_complex') + 1] ?? '';
    const segB = plan.steps.find((s) => s.label === 'segment:b')?.args ?? [];
    const fcB = segB[segB.indexOf('-filter_complex') + 1] ?? '';

    // Clip a opens from black (leading fadeIn kept) but its trailing fadeOut is
    // dropped — the dissolve already blends that cut.
    expect(fcA).toContain('fade=t=in:st=0:d=1');
    expect(fcA).not.toContain('fade=t=out');
    expect(fcA).not.toContain('afade=t=out');
    // Clip b's leading fadeIn is dropped (xfade owns it); its trailing fadeOut to
    // black at the timeline end is kept.
    expect(fcB).not.toContain('fade=t=in');
    expect(fcB).not.toContain('afade=t=in');
    expect(fcB).toContain('fade=t=out');
    // The transition fold itself is unaffected.
    expect(plan.steps.some((s) => s.label === 'fold:xfade:1')).toBe(true);
  });

  it('keeps the last clip fadeOut when a transition dangles on it (no following clip to xfade)', () => {
    // A transition keyed to the LAST clip blends nothing (the fold only xfades a
    // transition with a following clip — e.g. one left dangling after the next
    // clip was removed). The fade-to-black must survive, not drop to a hard cut.
    const comp = oneTrack(
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M1, sourceOutSec: 4, startSec: 0 }),
      },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'b', mediaId: M2, sourceOutSec: 4, startSec: 4 }),
      },
      { op: 'addEffect', clipId: 'b', effect: { type: 'fadeOut', durationSec: 1 } },
      {
        op: 'addTransition',
        trackId: 'v0',
        transition: { afterClipId: 'b', kind: 'dissolve', durationSec: 1 },
      },
    );
    const plan = compileTimeline(comp, ctx());
    const segB = plan.steps.find((s) => s.label === 'segment:b')?.args ?? [];
    const fcB = segB[segB.indexOf('-filter_complex') + 1] ?? '';
    expect(fcB).toContain('fade=t=out:st=3:d=1'); // preserved
    // No xfade exists for a transition with nothing after it; the join is a cut.
    expect(plan.steps.some((s) => s.label.startsWith('fold:xfade'))).toBe(false);
  });
});

describe('compileTimeline — v1 guards (explicit, not silent-wrong)', () => {
  it('rejects an empty composition', () => {
    expect(() => compileTimeline(emptyComposition(), ctx())).toThrow(CompileError);
  });

  it('rejects more than one populated video track', () => {
    const comp = applyOps(emptyComposition(), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      { op: 'addTrack', track: videoTrack({ id: 'v1' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M1, sourceOutSec: 2, startSec: 0 }),
      },
      {
        op: 'addClip',
        trackId: 'v1',
        clip: mediaClip({ id: 'b', mediaId: M2, sourceOutSec: 2, startSec: 0 }),
      },
    ]);
    expect(() => compileTimeline(comp, ctx())).toThrow(/single video track/i);
  });

  it('rejects a rotated or partly transparent clip', () => {
    for (const transform of [{ rotationDeg: 90 }, { opacity: 0.5 }]) {
      const comp = oneTrack(
        {
          op: 'addClip',
          trackId: 'v0',
          clip: mediaClip({ id: 'a', mediaId: M1, sourceOutSec: 2, startSec: 0 }),
        },
        { op: 'setTransform', clipId: 'a', transform },
      );
      expect(() => compileTimeline(comp, ctx())).toThrow(/rotation and opacity/i);
    }
  });

  it('rejects a position outside 0..1', () => {
    const comp = oneTrack(
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M1, sourceOutSec: 2, startSec: 0 }),
      },
      { op: 'setTransform', clipId: 'a', transform: { x: 1.2 } },
    );
    expect(() => compileTimeline(comp, ctx())).toThrow(/between 0 and 1/);
  });

  it('rejects a zoom or position on a text or color clip', () => {
    const color = oneTrack(
      { op: 'addClip', trackId: 'v0', clip: colorClip({ id: 'k', durationSec: 2, startSec: 0 }) },
      { op: 'setTransform', clipId: 'k', transform: { scale: 2 } },
    );
    expect(() => compileTimeline(color, ctx())).toThrow(/Color clip "k".*media clips only/);
    const text = oneTrack(
      {
        op: 'addClip',
        trackId: 'v0',
        clip: textClip({ id: 't', text: 'Hi', durationSec: 2, startSec: 0 }),
      },
      { op: 'setTransform', clipId: 't', transform: { y: 0.9 } },
    );
    expect(() => compileTimeline(text, ctx({ fontFor: () => undefined }))).toThrow(/anchor/);
  });

  it('rejects chromaKey in single-track export', () => {
    const comp = oneTrack(
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M1, sourceOutSec: 2, startSec: 0 }),
      },
      {
        op: 'addEffect',
        clipId: 'a',
        effect: { type: 'chromaKey', color: 'green', similarity: 0.3, blend: 0.1 },
      },
    );
    expect(() => compileTimeline(comp, ctx())).toThrow(/chromaKey/i);
  });

  it('rejects a missing media registration', () => {
    const comp = oneTrack({
      op: 'addClip',
      trackId: 'v0',
      clip: mediaClip({ id: 'a', mediaId: M2, sourceOutSec: 2, startSec: 0 }),
    });
    expect(() => compileTimeline(comp, ctx({ media: new Map() }))).toThrow(/No media registered/);
  });

  it('rejects a transition longer than an adjacent clip (degenerate/failing fold)', () => {
    const comp = oneTrack(
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M1, sourceOutSec: 2, startSec: 0 }),
      },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'b', mediaId: M2, sourceOutSec: 2, startSec: 2 }),
      },
      {
        op: 'addTransition',
        trackId: 'v0',
        transition: { afterClipId: 'a', kind: 'fade', durationSec: 3 },
      },
    );
    expect(() => compileTimeline(comp, ctx())).toThrow(
      /shorter than\s+both adjacent clips|must be shorter/i,
    );
  });

  it('rejects a timeline gap between clips instead of silently collapsing it', () => {
    const comp = oneTrack(
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M1, sourceOutSec: 2, startSec: 0 }),
      },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'b', mediaId: M2, sourceOutSec: 2, startSec: 5 }),
      },
    );
    expect(() => compileTimeline(comp, ctx())).toThrow(/gap/i);
  });

  it('rejects a timeline overlap between clips', () => {
    const comp = oneTrack(
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M1, sourceOutSec: 4, startSec: 0 }),
      },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'b', mediaId: M2, sourceOutSec: 4, startSec: 2 }),
      },
    );
    expect(() => compileTimeline(comp, ctx())).toThrow(/overlap/i);
  });
});

describe('exportWarnings', () => {
  const clipAt = (startSec: number) =>
    ({
      op: 'addClip',
      trackId: 'v0',
      clip: colorClip({ id: 'c1', color: 'red', durationSec: 3, startSec }),
    }) as const;

  it('says how much the export leaves out when the timeline starts with a gap', () => {
    const late = oneTrack(clipAt(2));
    expect(compileTimeline(late, ctx()).durationSec).toBe(3);
    expect(exportWarnings(late)).toEqual([
      expect.stringMatching(
        /empty until "c1" starts at 2s.*the first 2s of the timeline are left out\. .*color clip of 2s at 0s on track "v0"/,
      ),
    ]);
    expect(exportWarnings(oneTrack(clipAt(0)))).toEqual([]);
  });

  it('gives a filler length that leaves no gap of its own', () => {
    // Where a silence cut puts a clip: to the microsecond.
    const late = oneTrack(clipAt(3.321333));
    const [, filler] = /color clip of ([\d.]+)s/.exec(exportWarnings(late)[0] ?? '') ?? [];
    const filled = applyOps(late, [
      {
        op: 'addClip',
        trackId: 'v0',
        clip: colorClip({ id: 'c0', color: 'black', durationSec: Number(filler), startSec: 0 }),
      },
    ]);
    expect(exportWarnings(filled)).toEqual([]);
    expect(compileTimeline(filled, ctx()).durationSec).toBeCloseTo(6.321333, 6);
  });

  it('names text that sits in the gap', () => {
    const withTitle = applyOps(oneTrack(clipAt(2)), [
      { op: 'addTrack', track: videoTrack({ id: 'titles' }) },
      {
        op: 'addClip',
        trackId: 'titles',
        clip: textClip({ id: 't1', text: 'Hi', durationSec: 1, startSec: 0.5 }),
      },
    ]);
    expect(exportWarnings(withTitle)[0]).toContain('left out, with the text there');
  });
});

describe('compileTimeline — fade clamping', () => {
  it('clamps a fadeOut longer than the clip to the clip duration', () => {
    const comp = oneTrack(
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M1, sourceOutSec: 2, startSec: 0 }),
      },
      { op: 'addEffect', clipId: 'a', effect: { type: 'fadeOut', durationSec: 5 } },
    );
    const plan = compileTimeline(comp, ctx());
    const args = plan.steps[0]?.args ?? [];
    const fc = args[args.indexOf('-filter_complex') + 1] ?? '';
    // d clamped to outDur (2), start = 0 — a full fade within the window.
    expect(fc).toContain('fade=t=out:st=0:d=2');
    expect(fc).toContain('afade=t=out:st=0:d=2');
  });
});

describe('compileTimeline — text over the picture (captions)', () => {
  const caption = (id: string, text: string, startSec: number, durationSec: number) =>
    textClip({ id, text, startSec, durationSec, style: { anchor: 'bottom-center' } });

  /** Two abutting media clips on v0 and the given text clips on a track above. */
  function captioned(texts: ReturnType<typeof caption>[], speed?: number) {
    return applyOps(emptyComposition(), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      { op: 'addTrack', track: videoTrack({ id: 'captions' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({
          id: 'a',
          mediaId: M1,
          sourceInSec: 10,
          sourceOutSec: 14,
          startSec: 0,
          effects: speed ? [{ type: 'speed', factor: speed }] : [],
        }),
      },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'b', mediaId: M2, sourceOutSec: 3, startSec: 4 }),
      },
      ...texts.map((clip) => ({ op: 'addClip' as const, trackId: 'captions', clip })),
    ]);
  }

  /** Every drawtext in a step's graph, parsed the way FFmpeg reads it. */
  function drawtexts(args: string[] | undefined) {
    const fc = args?.[args.indexOf('-filter_complex') + 1] ?? '';
    return fc
      .split('drawtext=')
      .slice(1)
      .map((rest) => parseFilter(`drawtext=${rest}`).options);
  }

  it('draws each caption in the segment it falls in, timed in segment seconds', () => {
    const comp = captioned([
      caption('c1', 'hello there', 0.5, 1.5),
      caption('c2', 'and you', 4.2, 1),
    ]);
    const plan = compileTimeline(comp, ctx({ fontFor: () => undefined }));
    const [segA, segB] = plan.steps;
    expect(drawtexts(segA?.args).map((o) => o.enable)).toEqual(['gte(t,0.5)*lt(t,2)']);
    expect(drawtexts(segB?.args).map((o) => o.enable)).toEqual(['gte(t,0.2)*lt(t,1.2)']);
    expect(segA?.textFiles.map((f) => f.content)).toEqual(['hello there']);
    expect(segB?.textFiles.map((f) => f.content)).toEqual(['and you']);
    // The picture runs only as long as v0; captions don't lengthen the export.
    expect(plan.durationSec).toBe(7);
  });

  it('splits a caption across a cut and draws it over the effects', () => {
    const comp = captioned([caption('c1', 'across', 3.5, 1)]);
    const plan = compileTimeline(comp, ctx({ fontFor: () => undefined }));
    expect(drawtexts(plan.steps[0]?.args)[0]?.enable).toBe('gte(t,3.5)*lt(t,4)');
    expect(drawtexts(plan.steps[1]?.args)[0]?.enable).toBe('gte(t,0)*lt(t,0.5)');
    const fc = plan.steps[0]?.args.join(' ') ?? '';
    expect(fc.indexOf('fps=30')).toBeLessThan(fc.indexOf('drawtext='));
  });

  it('scales caption times with a speed effect so they stay on the speech', () => {
    const comp = captioned([caption('c1', 'fast', 1, 2)], 2);
    const plan = compileTimeline(comp, ctx({ fontFor: () => undefined }));
    expect(drawtexts(plan.steps[0]?.args)[0]?.enable).toBe('gte(t,0.5)*lt(t,1.5)');
  });

  it('turns off % expansion and uses the font that has the glyphs', () => {
    const comp = captioned([caption('c1', 'Привет 50%', 0, 1), caption('c2', 'plain', 1, 1)]);
    const fontFor = (text: string) => (text.startsWith('П') ? '/fonts/Cyr.ttf' : undefined);
    const [cyr, plain] = drawtexts(compileTimeline(comp, ctx({ fontFor })).steps[0]?.args);
    expect(cyr).toMatchObject({ fontfile: '/fonts/Cyr.ttf', expansion: 'none' });
    expect(plain?.fontfile).toBeUndefined();
    expect(plain?.expansion).toBe('none');
  });

  it('asks for a font file for captions even in Latin, not for a title on the picture', () => {
    const comp = applyOps(captioned([caption('c1', 'caption', 0, 1)]), [
      { op: 'removeClip', clipId: 'b' },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: textClip({ id: 't', text: 'Title', startSec: 4, durationSec: 3 }),
      },
    ]);
    const asked: [string, boolean][] = [];
    const fontFor = (text: string, always: boolean) => {
      asked.push([text, always]);
      return always ? '/fonts/Sans.ttf' : undefined;
    };
    const plan = compileTimeline(comp, ctx({ fontFor }));
    expect(asked).toEqual([
      ['caption', true],
      ['Title', false],
    ]);
    expect(drawtexts(plan.steps[0]?.args)[0]?.fontfile).toBe('/fonts/Sans.ttf');
  });

  it('asks for the font by the family and weight the style names', () => {
    const styled = textClip({
      id: 'c1',
      text: 'Bold',
      startSec: 0,
      durationSec: 1,
      style: { anchor: 'bottom-center', fontFamily: 'Montserrat', fontWeight: 900 },
    });
    const asked: FontChoice[] = [];
    const fontFor = (_text: string, _always: boolean, face: FontChoice) => {
      asked.push(face);
      return face.family === 'Montserrat' ? '/fonts/Montserrat-Black.ttf' : undefined;
    };
    const comp = captioned([styled, caption('c2', 'plain', 1, 1)]);
    const [bold, plain] = drawtexts(compileTimeline(comp, ctx({ fontFor })).steps[0]?.args);
    expect(asked).toEqual([{ family: 'Montserrat', weight: 900 }, {}]);
    expect(bold?.fontfile).toBe('/fonts/Montserrat-Black.ttf');
    expect(plain?.fontfile).toBeUndefined();
  });

  it('draws an outline, a shadow, a padded box and capitals when the style asks', () => {
    const styled = textClip({
      id: 'c1',
      text: 'Big news',
      startSec: 0,
      durationSec: 1,
      style: {
        anchor: 'bottom-center',
        background: 'black@0.6',
        padding: 18,
        outline: { width: 6, color: 'black' },
        shadow: { x: 6, y: -4, color: 'black@0.5' },
        uppercase: true,
      },
    });
    const asked: string[] = [];
    const fontFor = (text: string) => {
      asked.push(text);
      return undefined;
    };
    const plan = compileTimeline(
      captioned([styled, caption('c2', 'plain', 1, 1)]),
      ctx({ fontFor }),
    );
    const [big, plain] = drawtexts(plan.steps[0]?.args);
    expect(big).toMatchObject({
      borderw: '6',
      bordercolor: 'black',
      shadowx: '6',
      shadowy: '-4',
      shadowcolor: 'black@0.5',
      boxborderw: '18',
    });
    expect(plain).not.toHaveProperty('borderw');
    expect(plain).not.toHaveProperty('shadowx');
    expect(plain?.boxborderw).toBeUndefined();
    // The clip keeps its text as written; the drawn text and its font are in capitals.
    expect(plan.steps[0]?.textFiles.map((f) => f.content)).toEqual(['BIG NEWS', 'plain']);
    expect(asked).toEqual(['BIG NEWS', 'plain']);
  });

  describe('a caption timed word by word', () => {
    const dir = mkdtempSync(join(tmpdir(), 'word-font-'));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const font = join(dir, 'words.ttf');
    // A space 0.25 em wide, capitals 0.6 em, and ascender and descender lines
    // 0.8 em above and 0.2 em below the baseline.
    writeFileSync(
      font,
      metricFont(
        [
          [0x20, 0x20, 0.25],
          [0x41, 0x5a, 0.6],
          [0xad, 0xad, 0.39],
          [0x5d0, 0x5ea, 0.5],
          [0x900, 0x97f, 0.5],
          [0x2661, 0x2661, 0.8],
        ],
        { ascender: 0.8, descender: 0.2 },
      ),
    );
    const fontFor = () => font;
    const spoken: TextWord[] = [
      { text: 'one', startSec: 0 },
      { text: 'big', startSec: 0.3 },
      { text: 'trick', startSec: 0.5 },
    ];
    const timed = (
      style: Partial<TextStyle>,
      words = spoken,
      over: { text?: string; startSec?: number } = {},
    ) =>
      textClip({
        id: 'c1',
        text: over.text ?? 'one big trick',
        startSec: over.startSec ?? 1,
        durationSec: 1,
        words,
        style: {
          anchor: 'bottom-center',
          fontSize: 100,
          margin: { x: 100, y: 200 },
          uppercase: true,
          outline: { width: 6, color: 'black' },
          ...style,
        },
      });
    const drawn = (clip: ReturnType<typeof timed>, font = fontFor) =>
      compileTimeline(captioned([clip]), ctx({ fontFor: font })).steps;

    it('draws each word in its place, and the spoken one in the highlight color', () => {
      const [step] = drawn(timed({ highlight: { color: '#FFE600' } }));
      expect(step?.textFiles.map((f) => f.content)).toEqual(['ONE', 'BIG', 'TRICK']);
      // "ONE BIG TRICK" is 7.1 em, 710 px, centered; each word starts after
      // the ones before it, and all sit on one baseline above the descender.
      const line = '(w-710)/2';
      const y = 'h-200-20-ascent';
      const filters = drawtexts(step?.args);
      // The words not being spoken are drawn last, over any highlight box.
      expect(filters.map((f) => [f.x, f.y, f.fontcolor, f.enable])).toEqual([
        [`${line}+0`, y, '#FFE600', 'gte(t,1)*lt(t,1.3)'],
        [`${line}+205`, y, '#FFE600', 'gte(t,1.3)*lt(t,1.5)'],
        [`${line}+410`, y, '#FFE600', 'gte(t,1.5)*lt(t,2)'],
        [`${line}+0`, y, 'white', 'gte(t,1)*lt(t,2)*not(gte(t,1)*lt(t,1.3))'],
        [`${line}+205`, y, 'white', 'gte(t,1)*lt(t,2)*not(gte(t,1.3)*lt(t,1.5))'],
        [`${line}+410`, y, 'white', 'gte(t,1)*lt(t,2)*not(gte(t,1.5)*lt(t,2))'],
      ]);
      expect(filters.every((f) => f.borderw === '6' && f.fontsize === '100')).toBe(true);
    });

    it('puts the spoken word on the highlight box, without its outline, and spreads the words to clear it', () => {
      const filters = drawtexts(
        drawn(timed({ highlight: { background: '#7C3AED', padding: 10 } }))[0]?.args,
      );
      const line = '(w-730)/2';
      expect(filters.map((f) => f.x)).toEqual(
        [0, 215, 430, 0, 215, 430].map((x) => `${line}+${x}`),
      );
      const [said, , , word] = filters;
      expect(word).not.toHaveProperty('box');
      expect(word?.borderw).toBe('6');
      expect(said).toMatchObject({
        box: '1',
        boxcolor: '#7C3AED',
        boxborderw: '10',
        fontcolor: 'white',
      });
      expect(said).not.toHaveProperty('borderw');
    });

    it('draws a line on a box of its own whole, since FFmpeg sizes the box to its shaped line', () => {
      const [step] = drawn(
        timed({ background: 'black@0.6', highlight: { background: '#7C3AED', padding: 10 } }),
      );
      const filters = drawtexts(step?.args);
      expect(filters).toHaveLength(1);
      expect(filters[0]).toMatchObject({ box: '1', boxcolor: 'black@0.6', fontcolor: 'white' });
      expect(step?.textFiles.map((f) => f.content)).toEqual(['ONE BIG TRICK']);
    });

    it('lines the words up from the anchor', () => {
      const at = (anchor: TextStyle['anchor']) =>
        drawtexts(drawn(timed({ anchor, highlight: { color: 'yellow' } }))[0]?.args)
          .slice(0, 2)
          .map((f) => [f.x, f.y]);
      // Each word's top sits its own ascent above the line's one baseline.
      expect(at('top-left')).toEqual([
        ['100+0', '200+80-ascent'],
        ['100+205', '200+80-ascent'],
      ]);
      expect(at('center-right')).toEqual([
        ['w-100-710+0', '(h+80-20)/2-ascent'],
        ['w-100-710+205', '(h+80-20)/2-ascent'],
      ]);
    });

    it('lines the words up on baselineY when the style sets one', () => {
      const filters = drawtexts(
        drawn(timed({ anchor: 'top-left', baselineY: 1262, highlight: { color: 'yellow' } }))[0]
          ?.args,
      );
      expect(filters.slice(0, 2).map((f) => [f.x, f.y])).toEqual([
        ['100+0', '1262-ascent'],
        ['100+205', '1262-ascent'],
      ]);
    });

    it('keeps each word inside the part of the caption a segment shows', () => {
      // Over the cut at 4 s: "big" is spoken across it, "trick" only after it.
      const steps = drawn(
        timed(
          { highlight: { color: 'yellow' } },
          [
            { text: 'one', startSec: 0 },
            { text: 'big', startSec: 0.3 },
            { text: 'trick', startSec: 0.6 },
          ],
          { startSec: 3.5 },
        ),
      );
      expect(drawtexts(steps[0]?.args).map((f) => f.enable)).toEqual([
        'gte(t,3.5)*lt(t,3.8)',
        'gte(t,3.8)*lt(t,4)',
        'gte(t,3.5)*lt(t,4)*not(gte(t,3.5)*lt(t,3.8))',
        'gte(t,3.5)*lt(t,4)*not(gte(t,3.8)*lt(t,4))',
        'gte(t,3.5)*lt(t,4)',
      ]);
      expect(drawtexts(steps[1]?.args).map((f) => f.enable)).toEqual([
        'gte(t,0)*lt(t,0.1)',
        'gte(t,0.1)*lt(t,0.5)',
        'gte(t,0)*lt(t,0.5)',
        'gte(t,0)*lt(t,0.5)*not(gte(t,0)*lt(t,0.1))',
        'gte(t,0)*lt(t,0.5)*not(gte(t,0.1)*lt(t,0.5))',
      ]);
    });

    it('preserves tab spacing by drawing the line whole', () => {
      const clip = timed(
        { highlight: { color: 'yellow' } },
        [
          { text: 'one', startSec: 0 },
          { text: 'big', startSec: 0.5 },
        ],
        { text: 'one\tbig' },
      );
      expect(drawn(clip)[0]?.textFiles.map((f) => f.content)).toEqual(['ONE\tBIG']);
    });

    it('preserves a space missing from the font by drawing the line whole', () => {
      const text = 'BONJOUR\u202fMONDE';
      const [step] = drawn(
        timed(
          { highlight: { color: 'yellow' } },
          [
            { text: 'BONJOUR', startSec: 0 },
            { text: 'MONDE', startSec: 0.5 },
          ],
          { text },
        ),
      );
      expect(drawtexts(step?.args)).toHaveLength(1);
      expect(step?.textFiles.map((f) => f.content)).toEqual([text]);
    });

    it('lets FFmpeg shape a soft hyphen even when its glyph has an advance', () => {
      const text = 'CAP\u00adTION WORDS';
      const [step] = drawn(
        timed(
          { highlight: { color: 'yellow' } },
          [
            { text: 'CAP\u00adTION', startSec: 0 },
            { text: 'WORDS', startSec: 0.5 },
          ],
          { text },
        ),
      );
      expect(drawtexts(step?.args)).toHaveLength(1);
      expect(step?.textFiles.map((f) => f.content)).toEqual([text]);
    });

    it('draws the line whole when a timed word is just a space', () => {
      const [step] = drawn(
        timed(
          { highlight: { background: '#7C3AED' } },
          [
            { text: 'one', startSec: 0 },
            { text: ' ', startSec: 0.3 },
            { text: 'big', startSec: 0.5 },
          ],
          { text: 'one big' },
        ),
      );
      expect(drawtexts(step?.args)).toHaveLength(1);
      expect(step?.textFiles.map((f) => f.content)).toEqual(['ONE BIG']);
    });

    it('asks for a font file it can measure for timed text on the main track too', () => {
      const asked: boolean[] = [];
      const recording = (_text: string, always: boolean) => {
        asked.push(always);
        return always ? font : undefined;
      };
      const title = (style: Partial<TextStyle>) =>
        applyOps(emptyComposition(), [
          { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
          { op: 'addClip', trackId: 'v0', clip: timed(style, spoken, { startSec: 0 }) },
        ]);
      const plan = compileTimeline(
        title({ highlight: { color: 'yellow' } }),
        ctx({ fontFor: recording }),
      );
      expect(drawtexts(plan.steps[0]?.args)).toHaveLength(6);
      compileTimeline(title({}), ctx({ fontFor: recording }));
      expect(asked).toEqual([true, false]);
    });

    it("draws a clip's captions whole past the most words it highlights", () => {
      const many = (words: number) => {
        const text = Array(words).fill('A').join(' ');
        return timed(
          { highlight: { color: 'yellow' } },
          Array.from({ length: words }, (_, i) => ({ text: 'A', startSec: i / words })),
          { text },
        );
      };
      const count = (clip: ReturnType<typeof timed>) => drawtexts(drawn(clip)[0]?.args).length;
      expect(count(many(MAX_HIGHLIGHTED_WORDS))).toBe(2 * MAX_HIGHLIGHTED_WORDS);
      expect(count(many(MAX_HIGHLIGHTED_WORDS + 1))).toBe(1);
      // Counted over all the clip's captions, not each one.
      const half = Math.ceil((MAX_HIGHLIGHTED_WORDS + 1) / 2);
      const two = compileTimeline(
        captioned([
          { ...many(half), id: 'c1', startSec: 0.5, durationSec: 0.5 },
          { ...many(half), id: 'c2', startSec: 1.5, durationSec: 0.5 },
        ]),
        ctx({ fontFor }),
      );
      expect(drawtexts(two.steps[0]?.args)).toHaveLength(2);
      // A caption on a box of its own is drawn whole, so its words don't count.
      const first = { ...many(half), id: 'c1', startSec: 0.5, durationSec: 0.5 };
      const boxed = many(half);
      const byWord = drawtexts(
        compileTimeline(captioned([first]), ctx({ fontFor })).steps[0]?.args,
      );
      expect(byWord.length).toBeGreaterThan(half);
      const withBox = compileTimeline(
        captioned([
          first,
          {
            ...boxed,
            id: 'c2',
            startSec: 1.5,
            durationSec: 0.5,
            style: { ...boxed.style, background: 'black' },
          },
        ]),
        ctx({ fontFor }),
      );
      expect(drawtexts(withBox.steps[0]?.args)).toHaveLength(byWord.length + 1);
      // Nor do the words of a caption they don't spell, which is drawn whole too.
      const misspelled = compileTimeline(
        captioned([first, { ...many(half), id: 'c2', startSec: 1.5, durationSec: 0.5, text: 'B' }]),
        ctx({ fontFor }),
      );
      expect(drawtexts(misspelled.steps[0]?.args)).toHaveLength(byWord.length + 1);
    });

    it.each(['unmeasurable font', 'empty highlight'])(
      'excludes a whole line with %s from the highlight cap',
      (reason) => {
        const text = Array(MAX_HIGHLIGHTED_WORDS).fill('A').join(' ');
        const long = timed(
          reason === 'empty highlight' ? { highlight: {} } : { highlight: { color: 'yellow' } },
          Array.from({ length: MAX_HIGHLIGHTED_WORDS }, (_, i) => ({
            text: 'A',
            startSec: i / MAX_HIGHLIGHTED_WORDS,
          })),
          { text, startSec: 2 },
        );
        const comp = captioned([
          timed({ highlight: { color: 'yellow' } }),
          { ...long, id: 'long' },
        ]);
        const context = ctx({
          fontFor: (line) => (reason === 'unmeasurable font' && line === text ? undefined : font),
        });
        const filters = drawtexts(compileTimeline(comp, context).steps[0]?.args);
        expect(filters.filter((f) => f.fontcolor === 'yellow')).toHaveLength(3);
        expect(picturesPastHighlightBudget(comp, context)).toEqual([]);
      },
    );

    it('changes the highlight on the same frame after a split of its caption', () => {
      const caption = timed(
        { highlight: { color: 'yellow' } },
        [
          { text: 'one', startSec: 0 },
          { text: 'big', startSec: 0.2 },
        ],
        { text: 'one big', startSec: 0 },
      );
      const split = applyOps(captioned([caption]), [
        { op: 'splitClip', clipId: 'c1', atSec: 0.0625, newClipId: 'c1b' },
      ]);
      const enables = drawtexts(compileTimeline(split, ctx({ fontFor })).steps[0]?.args).map(
        (f) => f.enable,
      );
      // "big" is lit from 0.2 s in both halves' filters, not a rounded 0.201.
      expect(enables).toContain('gte(t,0.2)*lt(t,1)');
      expect(enables.join(' ')).not.toContain('0.201');
    });

    it('draws the whole line with its variation selector even without a glyph for it', () => {
      const first = '♡\uFE0F';
      const text = `${first} ONE`;
      const [step] = drawn(
        timed(
          { highlight: { color: 'yellow' } },
          [
            { text: first, startSec: 0 },
            { text: 'ONE', startSec: 0.5 },
          ],
          { text },
        ),
      );
      expect(step?.textFiles.map((f) => f.content)).toEqual([text]);
      expect(drawtexts(step?.args)).toHaveLength(1);
    });

    it('names word files apart from the line files, for the caption and the picture under it', () => {
      const doc = captioned([
        timed({ highlight: { color: 'yellow' } }, spoken, { startSec: 0.5 }),
        textClip({
          id: 'c1-w0',
          text: 'other',
          startSec: 2,
          durationSec: 1,
          style: { anchor: 'top-center' },
        }),
      ]);
      const wordFiles = (comp: Composition) =>
        (compileTimeline(comp, ctx({ fontFor })).steps[0]?.textFiles ?? [])
          .map((f) => f.path)
          .filter((p) => p.includes('tl-word-'));
      const paths = compileTimeline(doc, ctx({ fontFor })).steps[0]?.textFiles.map((f) => f.path);
      expect(paths).toHaveLength(4);
      expect(new Set(paths).size).toBe(4);
      const words = wordFiles(doc);
      expect(words).toHaveLength(3);
      for (const [i, path] of words.entries()) {
        expect(dirname(path)).toBe(resolve('/ws'));
        expect(basename(path)).toMatch(new RegExp(`^tl-word-0-1-[0-9a-f]{16}-${i}\\.txt$`));
      }
      // Another timeline rendered at once, with another picture under the
      // same caption, writes files of its own.
      const repictured = structuredClone(doc);
      const picture = repictured.tracks[0]?.clips[0];
      if (picture) picture.id = 'b';
      expect(wordFiles(repictured).some((p) => words.includes(p))).toBe(false);
    });

    it('keeps word files in the folder, and their names short, whatever the clip id', () => {
      const named = (id: string) =>
        compileTimeline(
          captioned([{ ...timed({ highlight: { color: 'yellow' } }), id }]),
          ctx({ fontFor }),
        )
          .steps[0]?.textFiles.map((f) => f.path)
          .filter((p) => p.includes('tl-word-')) ?? [];
      const seen = new Set<string>();
      for (const id of ['/..', '../../x', 'a/b', 'a\\b', '..', 'a_b', 'é'.repeat(200)]) {
        const paths = named(id);
        expect(paths, id).toHaveLength(3);
        for (const path of paths) {
          expect(dirname(path), id).toBe(resolve('/ws'));
          expect(basename(path).length, id).toBeLessThan(40);
          expect(seen.has(path), id).toBe(false);
          seen.add(path);
        }
      }
    });

    it('knows the scripts FFmpeg draws letter after letter at their advances', () => {
      for (const text of [
        'hello',
        'ONE BIG TRICK!',
        'Привет',
        'Γειά',
        '你好，世界',
        'こんにちは',
        '안녕',
        'café',
        '♡\uFE0E',
      ]) {
        expect(isDrawnByAdvances(text), text).toBe(true);
      }
      // Right-to-left scripts, in and past the Basic Multilingual Plane, the
      // scripts FFmpeg shapes, a combining mark and a bidi control.
      for (const text of [
        'שלום',
        'مرحبا',
        '\u{1E900}\u{1E901}',
        '\u{10D00}\u{10D01}',
        'नमस्ते',
        'สวัสดี',
        'cafe\u0301',
        'a\u202Eb',
      ]) {
        expect(isDrawnByAdvances(text), text).toBe(false);
      }
    });

    it('draws the line whole when it cannot lay it out word by word', () => {
      const highlight = { highlight: { color: 'yellow' } };
      const count = (clip: ReturnType<typeof timed>, font = fontFor) =>
        drawtexts(drawn(clip, font)[0]?.args).length;
      expect(count(timed(highlight))).toBe(6);
      // No highlight, no font file to measure, a glyph the font lacks, or
      // words that don't spell the text.
      expect(count(timed({}))).toBe(1);
      expect(count(timed(highlight), () => undefined)).toBe(1);
      expect(
        count(
          timed(
            highlight,
            [
              { text: 'one', startSec: 0 },
              { text: 'b1g', startSec: 0.3 },
            ],
            { text: 'one b1g' },
          ),
        ),
      ).toBe(1);
      expect(
        count(
          timed(highlight, [
            { text: 'one', startSec: 0 },
            { text: 'trick', startSec: 0.5 },
          ]),
        ),
      ).toBe(1);
      // A line break, which one baseline can't hold.
      expect(count(timed(highlight, spoken, { text: 'one big\ntrick' }))).toBe(1);
      // A line FFmpeg shapes itself: alone, each word would be drawn at the
      // width of its letters unjoined.
      expect(
        count(
          timed(
            highlight,
            [
              { text: 'नमस्ते', startSec: 0 },
              { text: 'दुनिया', startSec: 0.5 },
            ],
            { text: 'नमस्ते दुनिया' },
          ),
        ),
      ).toBe(1);
      // A right-to-left line, whose words FFmpeg orders itself.
      expect(
        count(
          timed(
            highlight,
            [
              { text: 'שלום', startSec: 0 },
              { text: 'עולם', startSec: 0.5 },
            ],
            { text: 'שלום עולם' },
          ),
        ),
      ).toBe(1);
    });
  });

  it('pops text in from its own start, scaled with speed, and not again after a cut', () => {
    const popped = (startSec: number) =>
      textClip({
        id: 'c1',
        text: 'wow',
        startSec,
        durationSec: 1,
        style: { anchor: 'center', fontSize: 100, pop: true },
      });
    const steps = compileTimeline(
      captioned([popped(3.5)]),
      ctx({ fontFor: () => undefined }),
    ).steps;
    expect(drawtexts(steps[0]?.args)[0]?.fontsize).toBe('100*(1+0.14*clip(1-(t-(3.5))/0.1,0,1))');
    // The second segment starts after the pop is over.
    expect(drawtexts(steps[1]?.args)[0]?.fontsize).toBe('100*(1+0.14*clip(1-(t-(-0.5))/0.1,0,1))');
    const fast = compileTimeline(captioned([popped(1)], 2), ctx({ fontFor: () => undefined }));
    expect(drawtexts(fast.steps[0]?.args)[0]?.fontsize).toBe(
      '100*(1+0.14*clip(1-(t-(0.5))/0.05,0,1))',
    );
    // A caption split from one carries on the pop that started before it.
    const carried = compileTimeline(
      captioned([{ ...popped(1), popStartSec: -0.05 }]),
      ctx({ fontFor: () => undefined }),
    );
    expect(drawtexts(carried.steps[0]?.args)[0]?.fontsize).toBe(
      '100*(1+0.14*clip(1-(t-(0.95))/0.1,0,1))',
    );
  });

  it('keeps a nonzero pop duration at high playback speeds', () => {
    const clip = caption('c1', 'fast', 0, 1);
    clip.style.pop = true;
    const comp = captioned([clip], 250);
    const [first, second] = comp.tracks[0]?.clips ?? [];
    if (first?.kind !== 'media' || !second) throw new Error('expected two picture clips');
    first.sourceOutSec = 1010;
    second.startSec = 1000;
    const plan = compileTimeline(comp, ctx({ fontFor: () => undefined }));
    expect(drawtexts(plan.steps[0]?.args)[0]?.fontsize).toContain('/0.0004,');
  });

  it('reports a missing font as a blocker on the text clip', () => {
    const comp = captioned([caption('c1', '你好', 0, 1)]);
    const fontFor = () => {
      throw new MissingFontError('你好');
    };
    expect(() => compileTimeline(comp, ctx({ fontFor }))).toThrow(/Text clip "c1".*glyphs/);
  });

  it('rejects text under the picture, text past its end, and effects on text over it', () => {
    const under = applyOps(emptyComposition(), [
      { op: 'addTrack', track: videoTrack({ id: 'captions' }) },
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      { op: 'addClip', trackId: 'captions', clip: caption('c1', 'hidden', 0, 1) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M1, sourceOutSec: 2, startSec: 0 }),
      },
    ]);
    expect(() => compileTimeline(under, ctx())).toThrow(/under track "v0"/);
    expect(() => compileTimeline(captioned([caption('c1', 'late', 6.5, 1)]), ctx())).toThrow(
      /past the end of the picture/,
    );
    const faded = textClip({
      id: 'c1',
      text: 'x',
      startSec: 0,
      durationSec: 1,
      effects: [{ type: 'fadeIn', durationSec: 0.2 }],
    });
    expect(() => compileTimeline(captioned([faded]), ctx())).toThrow(/has effects/);
  });

  it('draws a higher track over a lower one, whatever their start times', () => {
    const comp = applyOps(captioned([caption('low', 'caption', 2, 1)]), [
      { op: 'addTrack', track: videoTrack({ id: 'titles' }) },
      { op: 'addClip', trackId: 'titles', clip: caption('high', 'title', 0, 3) },
    ]);
    const plan = compileTimeline(comp, ctx({ fontFor: () => undefined }));
    const order = plan.steps[0]?.textFiles.map((f) => f.content);
    expect(order).toEqual(['caption', 'title']);
  });

  it('rejects transitions on a text track instead of dropping them', () => {
    const comp = applyOps(captioned([caption('c1', 'a', 0, 1), caption('c2', 'b', 1, 1)]), [
      {
        op: 'addTransition',
        trackId: 'captions',
        transition: { afterClipId: 'c1', kind: 'fade', durationSec: 0.5 },
      },
    ]);
    expect(() => compileTimeline(comp, ctx())).toThrow(/has transitions/);
  });

  it('still treats a lone text track as the picture (a title sequence)', () => {
    const comp = oneTrack({ op: 'addClip', trackId: 'v0', clip: caption('t', 'Title', 0, 2) });
    const plan = compileTimeline(comp, ctx({ fontFor: () => undefined }));
    expect(drawtexts(plan.steps[0]?.args)[0]?.enable).toBeUndefined();
  });
});

describe('compileTimeline — framing (fit, zoom, position)', () => {
  function framed(canvas: Partial<Composition>, transform?: Record<string, unknown>) {
    const comp = applyOps(emptyComposition(canvas), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M1, sourceOutSec: 2, startSec: 0 }),
      },
      ...(transform ? [{ op: 'setTransform' as const, clipId: 'a', transform }] : []),
    ]);
    const args = compileTimeline(comp, ctx()).steps[0]?.args ?? [];
    return { comp, fc: args[args.indexOf('-filter_complex') + 1] ?? '' };
  }

  it('keeps the plain fit-and-center chain for default framing', () => {
    const { fc } = framed({ width: 1080, height: 1920 });
    expect(fc).toBe(
      '[0:v]scale=1080:1920:force_original_aspect_ratio=decrease,' +
        'pad=1080:1920:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=30,format=yuv420p[v];' +
        '[0:a]aresample=async=1:min_hard_comp=0.001:first_pts=0,aformat=sample_rates=48000:channel_layouts=stereo[a]',
    );
  });

  it('covers a 9:16 canvas: scale up, crop at the alignment, pad as a no-op', () => {
    const { fc } = framed({ width: 1080, height: 1920, fit: 'cover' }, { x: 0.4 });
    expect(fc).toContain(
      '[0:v]scale=1080:1920:force_original_aspect_ratio=increase:force_divisible_by=2,' +
        "crop=w='min(iw,1080)':h='min(ih,1920)':x='(iw-ow)*0.4':y='(ih-oh)*0.5'," +
        "pad=1080:1920:x='(ow-iw)*0.4':y='(oh-ih)*0.5':color=black,setsar=1,fps=30,format=yuv420p[v]",
    );
  });

  it('lets a clip override the canvas fit', () => {
    const { fc } = framed({ width: 1080, height: 1920, fit: 'cover' }, { fit: 'contain' });
    expect(fc).toContain('scale=1080:1920:force_original_aspect_ratio=decrease,pad=');
    const { fc: covered } = framed({ width: 1080, height: 1920 }, { fit: 'cover' });
    expect(covered).toContain('force_original_aspect_ratio=increase');
  });

  it('zooms by scaling the target size, rounded to even pixels', () => {
    const { fc } = framed({ width: 1080, height: 1350 }, { scale: 1.15 });
    expect(fc).toContain(
      'scale=1242:1552:force_original_aspect_ratio=decrease:force_divisible_by=2',
    );
    const { fc: tiny } = framed({}, { scale: 0.0001 });
    expect(tiny).toContain('scale=2:2:');
  });

  it('quotes the crop and pad expressions so their commas survive the graph parser', () => {
    const { fc } = framed({ fit: 'cover', width: 1080, height: 1080 }, { x: 0, y: 1 });
    const crop = parseFilter(fc.slice(fc.indexOf('crop=')));
    expect(crop.options).toMatchObject({
      w: 'min(iw,1080)',
      h: 'min(ih,1080)',
      x: '(iw-ow)*0',
      y: '(ih-oh)*1',
    });
    // The graph parser stops at the comma AFTER the quoted crop, not inside it.
    expect(crop.rest.startsWith(',pad=1080:1080:')).toBe(true);
    expect(fc).toContain("pad=1080:1080:x='(ow-iw)*0':y='(oh-ih)*1':color=black");
  });

  it('draws a moving zoom with perspective, from the picture cropped to its widest frame', () => {
    const { fc } = framed(
      { fit: 'cover' },
      { x: 0.25, motion: { scale: 1.5, fromSec: 0.5, toSec: 1.5 } },
    );
    // Covered once at the tightest zoom, cropped to what the widest (1) shows.
    expect(fc).toContain(
      '[0:v]scale=2880:1620:force_original_aspect_ratio=increase:force_divisible_by=2,',
    );
    const crop = parseFilter(fc.slice(fc.indexOf('crop=')));
    expect(crop.options).toMatchObject({
      w: 'min(iw,2880)',
      h: 'min(ih,1620)',
      x: '(iw-ow)*0.25',
      y: '(ih-oh)*0.5',
    });
    expect(crop.rest.startsWith(',fps=30,perspective=')).toBe(true);
    // Each frame's window, eased from zoom 1 to 1.5 over source 0.5–1.5 s;
    // `in` counts from 1 at the in-point.
    const share = 'st(0,clip((0+(in-1)/30-0.5)/1,0,1));st(1,1/(1+0.5*ld(0)*ld(0)*(3-2*ld(0))));';
    const persp = parseFilter(fc.slice(fc.indexOf('perspective=')));
    expect(persp.options).toMatchObject({
      x0: `${share}W*(1-ld(1))*0.25`,
      y0: `${share}H*(1-ld(1))*0.5`,
      x3: `${share}W*(1-ld(1))*0.25+W*ld(1)`,
      y3: `${share}H*(1-ld(1))*0.5+H*ld(1)`,
      interpolation: 'linear',
      eval: 'frame',
    });
    expect(persp.rest.startsWith(',scale=1920:1080,setsar=1,fps=30,format=yuv420p[v]')).toBe(true);
  });

  it('crops a zoom-out to its widest frame and reads the move from the clip in-point', () => {
    const comp = applyOps(emptyComposition({ fit: 'cover' }), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M1, sourceInSec: 2, sourceOutSec: 5, startSec: 0 }),
      },
      {
        op: 'setTransform',
        clipId: 'a',
        transform: { scale: 1.4, motion: { scale: 1.2, fromSec: 2.5, toSec: 4.5 } },
      },
    ]);
    const args = compileTimeline(comp, ctx()).steps[0]?.args ?? [];
    const fc = args[args.indexOf('-filter_complex') + 1] ?? '';
    expect(fc).toContain('scale=2688:1512:force_original_aspect_ratio=increase');
    expect(parseFilter(fc.slice(fc.indexOf('crop='))).options).toMatchObject({
      w: 'min(iw,2240)',
      h: 'min(ih,1260)',
    });
    expect(parseFilter(fc.slice(fc.indexOf('perspective='))).options.x0).toBe(
      'st(0,clip((2+(in-1)/30-2.5)/2,0,1));st(1,1.2/(1.4+-0.2*ld(0)*ld(0)*(3-2*ld(0))));W*(1-ld(1))*0.5',
    );
  });

  it('reads a move on a split-edited clip from where its picture starts', () => {
    // b's picture starts 0.5 s before its sound (an L-cut from a), at source 4.5.
    const comp = applyOps(emptyComposition({ fit: 'cover' }), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M1, sourceOutSec: 4, startSec: 0 }),
      },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'b', mediaId: M2, sourceInSec: 5, sourceOutSec: 9, startSec: 4 }),
      },
      {
        op: 'setTransform',
        clipId: 'b',
        transform: { motion: { scale: 1.5, fromSec: 5, toSec: 7 } },
      },
      { op: 'setSplitEdit', clipId: 'b', pictureOffsetSec: -0.5 },
    ]);
    const args = compileTimeline(comp, ctx()).steps[1]?.args ?? [];
    const fc = args[args.indexOf('-filter_complex') + 1] ?? '';
    expect(parseFilter(fc.slice(fc.indexOf('perspective='))).options.x0).toMatch(
      /^st\(0,clip\(\(4\.5\+\(in-1\)\/30-5\)\/2,0,1\)\)/,
    );
    const still = (atSec: number): string => {
      const frame = buildFrameAtPlan(comp, ctx({ output: '/ws/f.jpg' }), atSec).steps[0]?.args;
      return frame?.[frame.indexOf('-filter_complex') + 1] ?? '';
    };
    // Timeline 5 s is source 6 s, halfway through the move: eased zoom 1.25.
    expect(still(5)).toContain('scale=2400:1350:force_original_aspect_ratio=increase');
    expect(still(3.6)).toContain('scale=1920:1080:force_original_aspect_ratio=increase');
  });

  it('frames a preview of a moving zoom at the zoom its frame shows', () => {
    const comp = applyOps(emptyComposition({ fit: 'cover' }), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M1, sourceInSec: 1, sourceOutSec: 5, startSec: 0 }),
      },
      {
        op: 'setTransform',
        clipId: 'a',
        transform: { motion: { scale: 2, fromSec: 1, toSec: 5 } },
      },
    ]);
    const graph = (atSec: number): string => {
      const args = buildFrameAtPlan(comp, ctx({ output: '/ws/f.jpg' }), atSec).steps[0]?.args ?? [];
      return args[args.indexOf('-filter_complex') + 1] ?? '';
    };
    // Halfway through the move (source 3 s) the eased zoom is 1.5: a still
    // frame at that zoom, not the moving chain.
    expect(graph(2)).toContain('scale=2880:1620:force_original_aspect_ratio=increase');
    expect(graph(2)).not.toContain('perspective');
    expect(graph(0)).toContain('scale=1920:1080:force_original_aspect_ratio=increase');
    expect(graph(3.99)).toContain('scale=3840:2160:force_original_aspect_ratio=increase');
  });

  it('refuses a moving zoom that would show bars, and one on a text clip', () => {
    const moving = (canvas: Partial<Composition>, transform: Record<string, unknown>) => () =>
      framed(canvas, transform);
    expect(moving({}, { motion: { scale: 1.2, fromSec: 0, toSec: 1 } })).toThrow(
      /zooms over time but shows the whole picture \(fit contain\).*--fit cover/,
    );
    expect(moving({ fit: 'blur' }, { motion: { scale: 1.2, fromSec: 0, toSec: 1 } })).toThrow(
      /zooms over time but shows the whole picture \(fit blur\).*--fit cover/,
    );
    expect(
      moving({ fit: 'cover' }, { scale: 0.8, motion: { scale: 1.2, fromSec: 0, toSec: 1 } }),
    ).toThrow(/down to 0\.8, below the frame-filling size 1/);
    const text = applyOps(emptyComposition(), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      { op: 'addClip', trackId: 'v0', clip: colorClip({ id: 'k', durationSec: 2, startSec: 0 }) },
      {
        op: 'setTransform',
        clipId: 'k',
        transform: { motion: { scale: 2, fromSec: 0, toSec: 1 } },
      },
    ]);
    expect(() => compileTimeline(text, ctx())).toThrow(CompileError);
  });

  it('lays the whole picture over a blurred, dimmed copy of itself on a blur canvas', () => {
    const { fc } = framed({ width: 1080, height: 1920, fit: 'blur' });
    expect(fc).toBe(
      '[0:v]split=2[blurbg][blurfg];' +
        // The background covers the canvas at a quarter size, centered, goes
        // to limited-range 8-bit for the dimming's black and gray points, and is
        // blurred, dimmed to 75% and scaled back up.
        '[blurbg]scale=270:480:force_original_aspect_ratio=increase:out_range=tv,crop=270:480,format=yuv420p,' +
        "gblur=sigma=10,lutyuv=y='16+(val-16)*0.75':u='128+(val-128)*0.75':v='128+(val-128)*0.75'," +
        'scale=1080:1920,' +
        // Each branch goes on the canvas rate after its scaling and blur, and
        // gets cloned frames, the sharp one fewer. The overlay ends with that
        // shorter input, leaving its clone out: every source frame, on FFmpeg 6
        // and 7 alike.
        'fps=30,tpad=stop_mode=clone:stop=2[blurred];' +
        // The picture is fitted as contain fits it, to even sides of at least
        // 2 px, then laid over it.
        "[blurfg]scale=w='max(2,round(min(1080,1920*iw/ih)/2)*2)':h='max(2,round(min(1920,1080*ih/iw)/2)*2)':out_range=tv," +
        "crop=w='min(iw,1080)':h='min(ih,1920)':x='(iw-ow)*0.5':y='(ih-oh)*0.5'," +
        'fps=30,tpad=stop_mode=clone:stop=1[sharp];' +
        "[blurred][sharp]overlay=x='(W-w)*0.5':y='(H-h)*0.5':shortest=1,setsar=1,fps=30,format=yuv420p[v];" +
        '[0:a]aresample=async=1:min_hard_comp=0.001:first_pts=0,aformat=sample_rates=48000:channel_layouts=stereo[a]',
    );
    expect(fc).not.toMatch(/(^|[,;\]])pad=/);
  });

  it('blurs at a quarter of any canvas, even-sized, with the sigma following its short side', () => {
    const background = (canvas: Partial<Composition>): string => {
      const { fc } = framed({ ...canvas, fit: 'blur' });
      return fc.slice(fc.indexOf('[blurbg]'), fc.indexOf('[blurred]'));
    };
    expect(background({ width: 1920, height: 1080 })).toContain(
      'scale=480:270:force_original_aspect_ratio=increase:out_range=tv,crop=480:270,format=yuv420p,gblur=sigma=10,',
    );
    // 4:5 at a quarter is 270x337.5, rounded to even sides.
    expect(background({ width: 1080, height: 1350 })).toContain('crop=270:338,');
    expect(background({ width: 720, height: 1280 })).toContain('gblur=sigma=6.666667,');
    expect(background({ width: 720, height: 1280 })).toContain(',scale=720:1280,fps=30,');
  });

  it('rounds an odd canvas side down to even, as pad does for the other fits', () => {
    const { fc } = framed({ width: 360, height: 641, fit: 'blur' });
    expect(fc).toContain(',scale=360:640,fps=30,');
    expect(fc).toContain("crop=w='min(iw,360)':h='min(ih,640)'");
    expect(framed({ width: 360, height: 641 }).fc).toContain('pad=360:641:');
  });

  it("zooms and positions blur's sharp picture as contain does, over a centered background", () => {
    const { fc } = framed({ width: 1080, height: 1920, fit: 'blur' }, { scale: 1.3, x: 0.2 });
    expect(fc).toContain(
      '[blurbg]scale=270:480:force_original_aspect_ratio=increase:out_range=tv,crop=270:480,',
    );
    expect(fc).toContain(
      "[blurfg]scale=w='max(2,round(min(1404,2496*iw/ih)/2)*2)':h='max(2,round(min(2496,1404*ih/iw)/2)*2)':out_range=tv,",
    );
    const crop = parseFilter(fc.slice(fc.indexOf('crop=w=')));
    expect(crop.options).toMatchObject({ x: '(iw-ow)*0.2', y: '(ih-oh)*0.5' });
    const overlay = parseFilter(fc.slice(fc.indexOf('overlay=')));
    expect(overlay.options).toMatchObject({ x: '(W-w)*0.2', y: '(H-h)*0.5' });
    expect(overlay.rest.startsWith(',setsar=1,fps=30,format=yuv420p[v]')).toBe(true);
  });

  it('lets a clip take or leave blurred fill whatever the canvas fit', () => {
    const { fc: own } = framed({ width: 1080, height: 1920, fit: 'cover' }, { fit: 'blur' });
    expect(own).toContain('[0:v]split=2[blurbg][blurfg];');
    const { fc: whole } = framed({ width: 1080, height: 1920, fit: 'blur' }, { fit: 'contain' });
    expect(whole).not.toContain('split=');
    expect(whole).toContain('force_original_aspect_ratio=decrease,pad=1080:1920:');
  });

  it('draws blurred fill in the frame preview and at a split edit, as export does', () => {
    const comp = applyOps(emptyComposition({ width: 1080, height: 1920, fit: 'blur' }), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M1, sourceOutSec: 4, startSec: 0 }),
      },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'b', mediaId: M2, sourceInSec: 5, sourceOutSec: 9, startSec: 4 }),
      },
      { op: 'setSplitEdit', clipId: 'b', pictureOffsetSec: -0.5 },
    ]);
    const graph = (args: string[] | undefined): string =>
      args?.[args.indexOf('-filter_complex') + 1] ?? '';
    const preview = graph(buildFrameAtPlan(comp, ctx({ output: '/ws/f.jpg' }), 1).steps[0]?.args);
    expect(preview).toContain(',trim=start=0,split=2[blurbg][blurfg];[blurbg]scale=270:480:');
    expect(preview).toMatch(/\[blurred\]\[sharp\]overlay=[^;]*,trim=start=1\[v\]$/);
    const atSplitEdit = graph(compileTimeline(comp, ctx()).steps[1]?.args);
    expect(atSplitEdit).toContain('[0:v]split=2[blurbg][blurfg];');
    expect(atSplitEdit).toMatch(/\[blurred\]\[sharp\]overlay=[^;]*,trim=duration=4\.5\[v\];/);
  });

  it('keeps captions and title cards at canvas size on a cover canvas', () => {
    const comp = applyOps(emptyComposition({ width: 1080, height: 1920, fit: 'cover' }), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      { op: 'addTrack', track: videoTrack({ id: 'captions' }) },
      { op: 'addClip', trackId: 'v0', clip: colorClip({ id: 'k', durationSec: 1, startSec: 0 }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: M1, sourceOutSec: 2, startSec: 1 }),
      },
      {
        op: 'addClip',
        trackId: 'captions',
        clip: textClip({ id: 'cap', text: 'Hello', durationSec: 1, startSec: 1.5 }),
      },
    ]);
    const plan = compileTimeline(comp, ctx({ fontFor: () => '/fonts/x.ttf' }));
    const graph = (i: number) => {
      const args = plan.steps[i]?.args ?? [];
      return args[args.indexOf('-filter_complex') + 1] ?? '';
    };
    expect(graph(0)).toContain('force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2');
    expect(graph(1)).toContain('force_original_aspect_ratio=increase');
    expect(graph(1)).toContain('drawtext=');
    expect(clipFraming(comp, comp.tracks[0]?.clips[0] as never).fit).toBe('contain');
  });
});

describe('compileTimeline — one lossy encode', () => {
  const codecs = (args: string[]) => ({
    video: args[args.indexOf('-c:v') + 1],
    audio: args[args.indexOf('-c:a') + 1],
    crf: args.includes('-crf') ? args[args.indexOf('-crf') + 1] : undefined,
    qp: args.includes('-qp') ? args[args.indexOf('-qp') + 1] : undefined,
    bitrate: args.includes('-b:a') ? args[args.indexOf('-b:a') + 1] : undefined,
  });
  const lossless = {
    video: 'libx264',
    audio: 'pcm_f32le',
    crf: undefined,
    qp: '0',
    bitrate: undefined,
  };
  const delivery = { video: 'libx264', audio: 'aac', crf: '23', qp: undefined, bitrate: '192k' };
  const at = (id: string, mediaId: MediaId, startSec: number, sourceInSec = 0) => ({
    op: 'addClip' as const,
    trackId: 'v0',
    clip: mediaClip({ id, mediaId, sourceInSec, sourceOutSec: sourceInSec + 2, startSec }),
  });

  it('keeps every segment and fold lossless and encodes only the export', () => {
    // A clip can pass through several folds: a lossy codec there would encode
    // its sound and picture once in each.
    const comp = oneTrack(
      at('a', M1, 0),
      at('b', M2, 2),
      at('c', M1, 4),
      // Starts 1 s into its source, so its L-cut has picture to show early.
      at('d', M2, 6, 1),
      {
        op: 'addTransition',
        trackId: 'v0',
        transition: { afterClipId: 'b', kind: 'fade', durationSec: 0.5 },
      },
      { op: 'setSplitEdit', clipId: 'd', pictureOffsetSec: -0.5 },
    );
    const plan = compileTimeline(comp, ctx());
    expect(plan.steps.map((s) => s.label)).toEqual([
      'segment:a',
      'segment:b',
      'segment:c',
      'segment:d',
      'fold:xfade:1',
      'fold:cut:2',
    ]);
    for (const step of plan.steps.slice(0, -1)) {
      expect(codecs(step.args), step.label).toEqual(lossless);
      expect(step.output, step.label).toMatch(/\/ws\/tl-(seg|fold)-.*\.mov$/);
    }
    const last = plan.steps.at(-1);
    expect(codecs(last?.args ?? [])).toEqual(delivery);
    expect(last?.args.at(-1)).toBe('/ws/out.mp4');
    expect(last?.output).toBe('/ws/out.mp4');
  });

  it('encodes a lone clip once, straight to the export', () => {
    const plan = compileTimeline(oneTrack(at('a', M1, 0)), ctx());
    expect(plan.steps).toHaveLength(1);
    expect(codecs(plan.steps[0]?.args ?? [])).toEqual(delivery);
    expect(plan.steps[0]?.args.at(-1)).toBe('/ws/out.mp4');
  });

  it('releases each segment and fold after the last step that reads it', () => {
    const plan = compileTimeline(
      oneTrack(at('a', M1, 0), at('b', M2, 2), at('c', M1, 4), {
        op: 'addTransition',
        trackId: 'v0',
        transition: { afterClipId: 'a', kind: 'fade', durationSec: 0.5 },
      }),
      ctx(),
    );
    const [a, b, c, ab, abc] = plan.steps.map((step) => step.output);
    expect(plan.steps.map((step) => step.releases)).toEqual([
      undefined,
      undefined,
      undefined,
      [a, b],
      [ab, c],
    ]);
    expect(abc).toBe('/ws/out.mp4');
  });

  it('releases nothing for a lone clip, whose one step writes the export', () => {
    const plan = compileTimeline(oneTrack(at('a', M1, 0)), ctx());
    expect(plan.steps[0]?.releases).toBeUndefined();
  });
});

describe('compileTimeline — fold sizes', () => {
  const at = (id: string, startSec: number, durationSec: number) => ({
    op: 'addClip' as const,
    trackId: 'v0',
    clip: mediaClip({ id, mediaId: M1, sourceOutSec: durationSec, startSec }),
  });
  const timeline = (
    count: number,
    {
      size = {},
      durationSec = 2,
      fadeSec = 0,
    }: {
      size?: { width?: number; height?: number };
      durationSec?: number;
      fadeSec?: number;
    } = {},
  ) =>
    applyOps(emptyComposition(size), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      ...Array.from({ length: count }, (_, i) => at(`c${i}`, i * durationSec, durationSec)),
      ...Array.from({ length: fadeSec > 0 ? count - 1 : 0 }, (_, i) => ({
        op: 'addTransition' as const,
        trackId: 'v0',
        transition: { afterClipId: `c${i}`, kind: 'fade' as const, durationSec: fadeSec },
      })),
    ]);
  const uhd = { width: 3840, height: 2160 };
  /** Which clips each fold's inputs hold, by number, in order. */
  function folds(comp: Composition): number[][][] {
    const held = new Map<string, number[]>();
    const joined: number[][][] = [];
    compileTimeline(comp, ctx()).steps.forEach((step, i) => {
      if (step.label.startsWith('segment:')) {
        held.set(step.output, [i]);
        return;
      }
      const inputs = picturesOf(step.args).map((path) => held.get(path) ?? []);
      joined.push(inputs);
      held.set(step.output, inputs.flat());
    });
    return joined;
  }
  const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);

  it('joins as many clips in one fold as the canvas size leaves memory for', () => {
    expect(maxFoldInputs({ width: 640, height: 360 })).toBe(32);
    expect(maxFoldInputs({ width: 1920, height: 1080 })).toBe(16);
    expect(maxFoldInputs({ width: 1080, height: 1920 })).toBe(16);
    expect(maxFoldInputs(uhd)).toBe(4);
    expect(maxFoldInputs({ width: 15360, height: 8640 })).toBe(2);
    expect(folds(timeline(16))).toEqual([range(0, 16).map((i) => [i])]);
  });

  it('first joins only enough clips to leave one last fold', () => {
    expect(folds(timeline(40))).toEqual([
      range(0, 16).map((i) => [i]),
      range(16, 26).map((i) => [i]),
      [range(0, 16), range(16, 26), ...range(26, 40).map((i) => [i])],
    ]);
  });

  it('passes a clip through two or three folds however many cuts there are', () => {
    for (const [count, most] of [
      [40, 2],
      [200, 2],
      [1000, 3],
    ] as const) {
      const joined = folds(timeline(count));
      const passes = range(0, count).map(
        (clip) => joined.filter((inputs) => inputs.some((held) => held.includes(clip))).length,
      );
      expect(Math.max(...passes), `${count} clips`).toBe(most);
      expect(Math.max(...joined.map((inputs) => inputs.length))).toBeLessThanOrEqual(16);
      expect(joined.at(-1)?.flat()).toEqual(range(0, count));
    }
  });

  it('does the same when every cut is a dissolve', () => {
    const joined = folds(timeline(20, { size: uhd, fadeSec: 0.5 }));
    expect(joined.map((inputs) => inputs.map((held) => held.length))).toEqual([
      ...Array(5).fill([1, 1, 1, 1]),
      [4, 4],
      [8, 4, 4, 4],
    ]);
    expect(joined.at(-1)?.flat()).toEqual(range(0, 20));
  });

  it('never folds apart clips that one blend ties together', () => {
    // Each 1 s clip is shorter than its two 0.6 s dissolves, so every blend
    // overlaps the next, and no fold can start inside the run.
    const joined = folds(timeline(12, { size: uhd, durationSec: 1, fadeSec: 0.6 }));
    expect(joined).toEqual([
      [[0], [1], [2], [3]],
      [range(0, 4), [4], [5], [6]],
      [range(0, 7), [7], [8]],
      [range(0, 9), [9], [10], [11]],
    ]);
    // A 1 s dissolve out of a 0.2 s clip starts on the clip before it.
    const reaching = applyOps(emptyComposition(), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      at('a', 0, 2),
      at('b', 2, 2),
      at('c', 4, 0.2),
      at('d', 4.2, 2),
      at('e', 6.2, 2),
      {
        op: 'addTransition',
        trackId: 'v0',
        transition: { afterClipId: 'c', kind: 'fade', durationSec: 1 },
      },
    ]);
    expect(folds(reaching)).toEqual([
      [[1], [2], [3]],
      [[0], [1, 2, 3], [4]],
    ]);
    // The cut before that dissolve hands its sound on in samples, not microseconds.
    const graphs = compileTimeline(reaching, ctx()).steps.map((s) => s.args.join(' '));
    expect(graphs.some((g) => /concat=n=2:v=0:a=1,asettb=1\/48000\[ac2\]/.test(g))).toBe(true);
  });

  it('ties clips together over less than a frame', () => {
    const fadeAfter = (afterClipId: string, durationSec: number) => ({
      op: 'addTransition' as const,
      trackId: 'v0',
      transition: { afterClipId, kind: 'fade' as const, durationSec },
    });
    // The dissolve starts 5 ms before b: on b's first frame, but in a's sound.
    const bySound = applyOps(emptyComposition(), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      at('a', 0, 2),
      at('b', 2, 0.2),
      at('c', 2.2, 2),
      fadeAfter('b', 0.205),
    ]);
    expect(folds(bySound)).toEqual([[[0], [1], [2]]]);
    // The blend into c is over when the next one starts, but it takes whole
    // frames, one of them the next blend's first, so no fold can end on b.
    const byPicture = applyOps(emptyComposition(uhd), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      at('a', 0, 1.007),
      at('b', 1.007, 1),
      at('c', 2.007, 0.22),
      at('d', 2.227, 1),
      at('e', 3.227, 1),
      ...['a', 'b', 'c', 'd'].map((id) => fadeAfter(id, 0.11)),
    ]);
    expect(folds(byPicture)).toEqual([
      [[1], [2]],
      [[0], [1, 2], [3], [4]],
    ]);
  });

  it('gives a fold in the middle the color of the first picture', () => {
    const colorOf = (comp: Composition) =>
      compileTimeline(comp, ctx())
        .steps.filter(({ label }) => label.startsWith('fold:'))
        .map(({ args }) => {
          const inputs = args.filter((_, i) => args[i - 1] === '-i');
          const [color] = inputs.slice(2 * picturesOf(args).length);
          const graph = args[args.indexOf('-filter_complex') + 1] ?? '';
          expect(graph.includes('[color]')).toBe(color !== undefined);
          return color && Number(/tl-seg-(\d+)-/.exec(color)?.[1]);
        });
    // The first fold starts on the first clip and the last on a fold of it;
    // the second starts on clip 16.
    expect(colorOf(timeline(40))).toEqual([undefined, 0, undefined]);
    // A first clip too short for a frame leaves the color to the second.
    const blankFirst = applyOps(emptyComposition(), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      at('a', 0, 0.01),
      at('b', 0.01, 2),
      at('c', 2.01, 2),
      at('d', 4.01, 2),
      {
        op: 'addTransition',
        trackId: 'v0',
        transition: { afterClipId: 'c', kind: 'fade', durationSec: 0.5 },
      },
    ]);
    expect(colorOf(blankFirst)).toEqual([1, undefined]);
  });
});

describe('compileTimeline — chroma through dissolves', () => {
  const at = (id: string, mediaId: MediaId, startSec: number) => ({
    op: 'addClip' as const,
    trackId: 'v0',
    clip: mediaClip({ id, mediaId, sourceInSec: 0, sourceOutSec: 2, startSec }),
  });
  const fade = (afterClipId: string) => ({
    op: 'addTransition' as const,
    trackId: 'v0',
    transition: { afterClipId, kind: 'fade' as const, durationSec: 0.5 },
  });

  const pixelFormats = (plan: ReturnType<typeof compileTimeline>) =>
    plan.steps
      .filter(({ label }) => label.startsWith('fold:'))
      .map(({ label, args }) => [label, args[args.indexOf('-pix_fmt') + 1]]);

  it('folds each run of dissolves apart at 4:2:0, so clips outside it are never converted', () => {
    const comp = oneTrack(
      at('a', M1, 0),
      at('b', M2, 2),
      at('c', M1, 4),
      at('d', M2, 6),
      at('e', M1, 8),
      fade('a'),
      fade('d'),
    );
    const plan = compileTimeline(comp, ctx());
    expect(pixelFormats(plan)).toEqual([
      ['fold:xfade:1', 'yuv420p'],
      ['fold:xfade:2', 'yuv420p'],
      ['fold:cut:3', 'yuv420p'],
    ]);
    const [a, b, c, d, e, ab, de, all] = plan.steps;
    const read = (step: (typeof plan.steps)[number] | undefined) => picturesOf(step?.args ?? []);
    expect(read(ab)).toEqual([a?.output, b?.output]);
    expect(read(de)).toEqual([d?.output, e?.output]);
    expect(read(all)).toEqual([ab?.output, c?.output, de?.output]);
  });

  it('keeps a run of dissolves too long for one fold at 4:4:4 until its last', () => {
    // At 4K one fold joins four clips at most.
    const clips = Array.from({ length: 5 }, (_, i) => at(`c${i}`, M1, i * 2));
    const fades = clips.slice(1).map((_, i) => fade(`c${i}`));
    const uhd = applyOps(emptyComposition({ width: 3840, height: 2160 }), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      ...clips,
      ...fades,
      at('last', M2, 10),
    ]);
    expect(pixelFormats(compileTimeline(uhd, ctx()))).toEqual([
      ['fold:xfade:1', 'yuv444p'],
      ['fold:xfade:2', 'yuv420p'],
      ['fold:cut:3', 'yuv420p'],
    ]);
  });

  it('keeps joins at 4:2:0 on a timeline with no dissolve', () => {
    const plan = compileTimeline(oneTrack(at('a', M1, 0), at('b', M2, 2), at('c', M1, 4)), ctx());
    expect(plan.steps.every(({ args }) => args[args.indexOf('-pix_fmt') + 1] === 'yuv420p')).toBe(
      true,
    );
  });
});

describe('compileTimeline — loudness', () => {
  const clip = {
    op: 'addClip' as const,
    trackId: 'v0',
    clip: mediaClip({ id: 'a', mediaId: M1, sourceOutSec: 2, startSec: 0 }),
  };

  it('carries the target on the export plan, single clip or folded', () => {
    expect(compileTimeline(oneTrack(clip), ctx()).loudness).toBeUndefined();
    const loud = oneTrack(clip, { op: 'setLoudness', targetLufs: -16 });
    expect(compileTimeline(loud, ctx()).loudness).toEqual({
      targetLufs: -16,
      input: expect.stringMatching(/^\/ws\/tl-fold-mix-[0-9a-f]{16}\.mov$/),
    });
    const two = oneTrack(
      clip,
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'b', mediaId: M2, sourceOutSec: 1, startSec: 2 }),
      },
      { op: 'setLoudness', targetLufs: -14 },
    );
    const plan = compileTimeline(two, ctx());
    expect(plan.loudness).toEqual({
      targetLufs: -14,
      input: expect.stringMatching(/^\/ws\/tl-fold-mix-[0-9a-f]{16}\.mov$/),
    });
    expect(plan.output).toBe('/ws/out.mp4');
    // The last step writes the mix the pass reads: the export's picture, and
    // its sound still lossless, so the pass encodes it once.
    const last = plan.steps.at(-1)?.args ?? [];
    expect(last.at(-1)).toBe(plan.loudness?.input);
    expect(last).toContain('-crf');
    expect(last[last.indexOf('-c:a') + 1]).toBe('pcm_f32le');
    const tagged = compileTimeline(two, ctx({ tag: 'run1' }));
    expect(tagged.loudness?.input).toMatch(/^\/ws\/tl-fold-run1-mix-[0-9a-f]{16}\.mov$/);
    // Exports to different files never share a mix.
    const elsewhere = compileTimeline(two, ctx({ output: '/ws/other.mp4' }));
    expect(elsewhere.loudness?.input).not.toBe(plan.loudness?.input);
    const lone = compileTimeline(loud, ctx({ output: '/ws/other.mp4' }));
    expect(lone.loudness?.input).not.toBe(compileTimeline(loud, ctx()).loudness?.input);
  });

  it('never sets it on a frame plan', () => {
    const loud = oneTrack(clip, { op: 'setLoudness', targetLufs: -14 });
    expect(buildFrameAtPlan(loud, ctx({ output: '/ws/f.jpg' }), 1).loudness).toBeUndefined();
  });
});

describe('compileTimeline — join fades at hard cuts', () => {
  const graph = (plan: ReturnType<typeof compileTimeline>, label: string): string => {
    const args = plan.steps.find((s) => s.label === label)?.args ?? [];
    return args[args.indexOf('-filter_complex') + 1] ?? '';
  };
  const audio = (fc: string): string => fc.slice(fc.indexOf('[0:a]'));
  const media = (id: string, startSec: number, sourceOutSec = 2) => ({
    op: 'addClip' as const,
    trackId: 'v0',
    clip: mediaClip({ id, mediaId: M1, sourceOutSec, startSec }),
  });

  it('fades the audio 8 ms into and out of each hard cut, not at the outer edges', () => {
    const plan = compileTimeline(oneTrack(media('a', 0), media('b', 2), media('c', 4)), ctx());
    expect(audio(graph(plan, 'segment:a'))).toBe(
      '[0:a]aresample=async=1:min_hard_comp=0.001:first_pts=0,aformat=sample_rates=48000:channel_layouts=stereo,afade=t=out:st=1.992:d=0.008[a]',
    );
    expect(audio(graph(plan, 'segment:b'))).toBe(
      '[0:a]aresample=async=1:min_hard_comp=0.001:first_pts=0,aformat=sample_rates=48000:channel_layouts=stereo,afade=t=in:st=0:d=0.008,afade=t=out:st=1.992:d=0.008[a]',
    );
    expect(audio(graph(plan, 'segment:c'))).toBe(
      '[0:a]aresample=async=1:min_hard_comp=0.001:first_pts=0,aformat=sample_rates=48000:channel_layouts=stereo,afade=t=in:st=0:d=0.008[a]',
    );
  });

  it('ends the fade at or before a cut that falls between milliseconds', () => {
    // 32 frames at 30 fps = 1.0667s: a start rounded up (1.059) would end the
    // fade after the cut; rounded down it ends at 1.066.
    const plan = compileTimeline(oneTrack(media('a', 0, 32 / 30), media('b', 32 / 30)), ctx());
    expect(audio(graph(plan, 'segment:a'))).toContain('afade=t=out:st=1.058:d=0.008');
  });

  it('leaves cuts with a transition to the crossfade', () => {
    const plan = compileTimeline(
      oneTrack(media('a', 0), media('b', 2), {
        op: 'addTransition',
        trackId: 'v0',
        transition: { afterClipId: 'a', kind: 'fade', durationSec: 0.5 },
      }),
      ctx(),
    );
    expect(graph(plan, 'segment:a')).not.toContain('afade');
    expect(graph(plan, 'segment:b')).not.toContain('afade');
  });

  it("keeps a clip's own fade instead of adding one on that edge", () => {
    const plan = compileTimeline(
      oneTrack(media('a', 0), media('b', 2), {
        op: 'addEffect',
        clipId: 'a',
        effect: { type: 'fadeOut', durationSec: 0.5 },
      }),
      ctx(),
    );
    const a = audio(graph(plan, 'segment:a'));
    expect(a).toContain('afade=t=out:st=1.5:d=0.5');
    expect(a).not.toContain('d=0.008');
    expect(audio(graph(plan, 'segment:b'))).toContain('afade=t=in:st=0:d=0.008');
  });

  it('times the fade in output time when the clip is sped up', () => {
    const plan = compileTimeline(
      oneTrack(media('a', 0), media('b', 2), {
        op: 'addEffect',
        clipId: 'a',
        effect: { type: 'speed', factor: 2 },
      }),
      ctx(),
    );
    expect(audio(graph(plan, 'segment:a'))).toMatch(
      /atempo=2\.0,afade=t=out:st=0\.992:d=0\.008\[a\]$/,
    );
  });

  it('skips generated silence: color cards and media without sound', () => {
    const silent = ctx({ media: new Map([[M1, { path: '/ws/a.mp4', hasAudio: false }]]) });
    const plan = compileTimeline(oneTrack(media('a', 0), media('b', 2)), silent);
    expect(graph(plan, 'segment:a')).not.toContain('afade');
    const card = compileTimeline(
      oneTrack(
        { op: 'addClip', trackId: 'v0', clip: colorClip({ id: 'k', durationSec: 1, startSec: 0 }) },
        media('b', 1),
      ),
      ctx(),
    );
    expect(graph(card, 'segment:k')).not.toContain('afade');
    expect(audio(graph(card, 'segment:b'))).toContain('afade=t=in:st=0:d=0.008');
  });

  it('never fades a frame preview', () => {
    const doc = oneTrack(media('a', 0), media('b', 2));
    const seg = buildFrameAtPlan(doc, ctx({ output: '/ws/f.jpg' }), 2.5).steps[0];
    expect(seg?.args.join(' ')).not.toContain('afade');
  });
});
