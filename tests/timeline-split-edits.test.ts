import { describe, expect, it } from 'vitest';
import {
  buildFrameAtPlan,
  type CompileContext,
  CompileError,
  compileTimeline,
  pictureClips,
} from '../src/timeline/compile.js';
import { type Composition, emptyComposition } from '../src/timeline/composition.js';
import {
  applyOps,
  type CompositionOp,
  mediaClip,
  textClip,
  videoTrack,
} from '../src/timeline/ops.js';
import { CUT_EDGE_SEC, checkCuts } from '../src/timeline/review.js';
import type { MediaId } from '../src/timeline/schema.js';

const A = 'm_aaaaaaaaaaaa' as MediaId;
const B = 'm_bbbbbbbbbbbb' as MediaId;

function ctx(over: Partial<CompileContext> = {}): CompileContext {
  return {
    media: new Map([
      [A, { path: '/ws/a.mp4', hasAudio: true }],
      [B, { path: '/ws/b.mp4', hasAudio: true }],
    ]),
    dir: '/ws',
    output: '/ws/out.mp4',
    ...over,
  };
}

/** a (A 10–20 s) at 0–10, b (B 5–15 s) at 10–20, c (A 30–35 s) at 20–25. */
function threeClips(...ops: CompositionOp[]): Composition {
  return applyOps(emptyComposition(), [
    { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
    {
      op: 'addClip',
      trackId: 'v0',
      clip: mediaClip({ id: 'a', mediaId: A, sourceInSec: 10, sourceOutSec: 20, startSec: 0 }),
    },
    {
      op: 'addClip',
      trackId: 'v0',
      clip: mediaClip({ id: 'b', mediaId: B, sourceInSec: 5, sourceOutSec: 15, startSec: 10 }),
    },
    {
      op: 'addClip',
      trackId: 'v0',
      clip: mediaClip({ id: 'c', mediaId: A, sourceInSec: 30, sourceOutSec: 35, startSec: 20 }),
    },
    ...ops,
  ]);
}

const lCut: CompositionOp = { op: 'setSplitEdit', clipId: 'b', pictureOffsetSec: -1.5 };
const jCut: CompositionOp = { op: 'setSplitEdit', clipId: 'c', pictureOffsetSec: 0.5 };

function filterOf(args: string[]): string {
  return args[args.indexOf('-filter_complex') + 1] ?? '';
}

describe('pictureClips', () => {
  it('moves each picture to where the split edits put it; the sound windows stay', () => {
    const doc = threeClips(lCut, jCut);
    const pictures = pictureClips(doc.tracks[0]?.clips ?? []);
    expect(
      pictures.map((p) => p.kind === 'media' && [p.startSec, p.sourceInSec, p.sourceOutSec]),
    ).toEqual([
      [0, 10, 18.5],
      [8.5, 3.5, 15.5],
      [20.5, 30.5, 35],
    ]);
  });

  it('gives back a clip without split edits unchanged', () => {
    const doc = threeClips();
    const clips = doc.tracks[0]?.clips ?? [];
    expect(pictureClips(clips)).toEqual(clips);
  });
});

describe('compileTimeline — split edits', () => {
  it('cuts the picture of an L-cut early and keeps its sound cut where it was', () => {
    const plan = compileTimeline(threeClips(lCut), ctx());
    const [a, b, c] = plan.steps;

    // The outgoing clip: its picture stops 1.5 s early, its sound runs on.
    expect(a?.args.slice(0, 5)).toEqual(['-y', '-ss', '10', '-i', '/ws/a.mp4']);
    expect(filterOf(a?.args ?? [])).toContain(',trim=duration=8.5[v]');
    expect(filterOf(a?.args ?? [])).toMatch(
      /afade=t=out:st=9\.992:d=0\.008,atrim=duration=10\[a\]$/,
    );
    expect(a?.args[(a?.args.indexOf('-t') ?? 0) + 1]).toBe('10');

    // The incoming clip: picture read 1.5 s before its in-point, sound from it.
    expect(b?.args.slice(0, 9)).toEqual([
      '-y',
      '-ss',
      '3.5',
      '-i',
      '/ws/b.mp4',
      '-ss',
      '5',
      '-i',
      '/ws/b.mp4',
    ]);
    expect(filterOf(b?.args ?? [])).toContain(
      ',trim=duration=11.5[v];[1:a]aresample=async=1:min_hard_comp=0.001:first_pts=0,aformat=',
    );
    expect(filterOf(b?.args ?? [])).toContain('afade=t=in:st=0:d=0.008');
    expect(filterOf(b?.args ?? [])).toContain('atrim=duration=10[a]');

    // A clip away from the split renders as before.
    expect(filterOf(c?.args ?? [])).not.toContain('trim=duration');

    // Picture joins to picture and sound to sound, at every cut, each side cut
    // to where it ends on the timeline first (in frames at 30 fps and samples
    // at 48 kHz) so encoder padding can't add up.
    const folds = plan.steps.filter((s) => s.label.startsWith('fold:'));
    expect(folds.map((fold) => filterOf(fold.args))).toEqual([
      '[0:v]fps=30:start_time=0,tpad=stop_mode=clone:stop=255,trim=end_frame=255[v0];' +
        '[0:a]aresample=async=1:min_hard_comp=0.001:first_pts=0,apad=whole_len=480000,atrim=end_sample=480000[a0];' +
        '[1:v]fps=30:start_time=0,tpad=stop_mode=clone:stop=345,trim=end_frame=345[v1];' +
        '[1:a]aresample=async=1:min_hard_comp=0.001:first_pts=0,apad=whole_len=480000,atrim=end_sample=480000[a1];' +
        '[v0][v1]concat=n=2:v=1:a=0,setpts=round(N/(30*TB)),fps=30[v];[a0][a1]concat=n=2:v=0:a=1[a]',
      '[0:v]fps=30:start_time=0,tpad=stop_mode=clone:stop=600,trim=end_frame=600[v0];' +
        '[0:a]aresample=async=1:min_hard_comp=0.001:first_pts=0,apad=whole_len=960000,atrim=end_sample=960000[a0];' +
        '[1:v]fps=30:start_time=0,tpad=stop_mode=clone:stop=150,trim=end_frame=150[v1];' +
        '[1:a]aresample=async=1:min_hard_comp=0.001:first_pts=0,apad=whole_len=240000,atrim=end_sample=240000[a1];' +
        '[v0][v1]concat=n=2:v=1:a=0,setpts=round(N/(30*TB)),fps=30[v];[a0][a1]concat=n=2:v=0:a=1[a]',
    ]);
    expect(plan.durationSec).toBe(25);
  });

  it('holds the outgoing picture over a J-cut', () => {
    const plan = compileTimeline(threeClips(jCut), ctx());
    const [, b, c] = plan.steps;
    expect(b?.args.slice(0, 5)).toEqual(['-y', '-ss', '5', '-i', '/ws/b.mp4']);
    expect(filterOf(b?.args ?? [])).toContain(
      ',trim=duration=10.5[v];[0:a]aresample=async=1:min_hard_comp=0.001:first_pts=0,aformat=',
    );
    expect(c?.args.slice(0, 9)).toEqual([
      '-y',
      '-ss',
      '30.5',
      '-i',
      '/ws/a.mp4',
      '-ss',
      '30',
      '-i',
      '/ws/a.mp4',
    ]);
    expect(filterOf(c?.args ?? [])).toContain(',trim=duration=4.5[v]');
    expect(filterOf(c?.args ?? [])).toContain('atrim=duration=5[a]');
    // b's held picture runs 0.5 s past its sound when c is joined on.
    const lastFold = plan.steps.at(-1);
    expect(filterOf(lastFold?.args ?? [])).toMatch(
      /,trim=end_frame=615\[v0\];.*atrim=end_sample=960000\[a0\]/,
    );
  });

  it('generates silence for a split clip whose source has no sound', () => {
    const media = new Map([
      [A, { path: '/ws/a.mp4', hasAudio: true }],
      [B, { path: '/ws/b.mp4', hasAudio: false }],
    ]);
    const [, b] = compileTimeline(threeClips(lCut), ctx({ media })).steps;
    expect(b?.args.join(' ')).toContain('-ss 3.5 -i /ws/b.mp4 -f lavfi -i anullsrc');
    expect(filterOf(b?.args ?? [])).not.toContain('afade');
  });

  it('draws text over the picture where the picture plays', () => {
    const doc = applyOps(threeClips(lCut), [
      { op: 'addTrack', track: videoTrack({ id: 'v1' }) },
      {
        op: 'addClip',
        trackId: 'v1',
        clip: textClip({ id: 't', text: 'here', durationSec: 2, startSec: 9 }),
      },
    ]);
    const [a, b] = compileTimeline(doc, ctx({ fontFor: () => undefined })).steps;
    expect(filterOf(a?.args ?? [])).not.toContain('drawtext');
    expect(filterOf(b?.args ?? [])).toContain("enable='gte(t,0.5)*lt(t,2.5)'");
  });

  it('previews the incoming picture inside an L-cut', () => {
    const doc = threeClips(lCut);
    const inside = buildFrameAtPlan(doc, ctx({ output: '/ws/f.jpg' }), 9).steps[0];
    expect(inside?.label).toBe('frame:b@9');
    expect(inside?.args.slice(0, 6)).toEqual([
      '-y',
      '-noaccurate_seek',
      '-ss',
      '3.5',
      '-i',
      '/ws/b.mp4',
    ]);
    const before = buildFrameAtPlan(doc, ctx({ output: '/ws/f.jpg' }), 8).steps[0];
    expect(before?.label).toBe('frame:a@8');
  });

  it('seeks to a whole microsecond when the L-cut reaches the source start', () => {
    const doc = applyOps(emptyComposition(), [
      { op: 'addTrack', track: videoTrack({ id: 'v0' }) },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({ id: 'a', mediaId: A, sourceInSec: 10, sourceOutSec: 20, startSec: 0 }),
      },
      {
        op: 'addClip',
        trackId: 'v0',
        clip: mediaClip({
          id: 'b',
          mediaId: B,
          sourceInSec: 0.1 + 0.2,
          sourceOutSec: 5,
          startSec: 10,
        }),
      },
      { op: 'setSplitEdit', clipId: 'b', pictureOffsetSec: -0.3 },
    ]);
    const [, b] = compileTimeline(doc, ctx()).steps;
    expect(b?.args.slice(1, 4)).toEqual(['-ss', '0', '-i']);
  });

  it('refuses a split edit with no clip before it', () => {
    const doc = threeClips({ op: 'setSplitEdit', clipId: 'a', pictureOffsetSec: 0.5 });
    expect(() => compileTimeline(doc, ctx())).toThrow(/no clip comes before it/);
  });

  it('refuses a transition and a split edit on one cut', () => {
    const doc = threeClips(lCut, {
      op: 'addTransition',
      trackId: 'v0',
      transition: { afterClipId: 'a', kind: 'fade', durationSec: 1 },
    });
    expect(() => compileTimeline(doc, ctx())).toThrow(/both a transition and a split edit/);
  });

  it('refuses a speed change at a split edit', () => {
    const doc = threeClips(lCut, {
      op: 'addEffect',
      clipId: 'a',
      effect: { type: 'speed', factor: 2 },
    });
    expect(() => compileTimeline(doc, ctx())).toThrow(CompileError);
    expect(() => compileTimeline(doc, ctx())).toThrow(/"a" has a speed effect/);
  });

  it('refuses an L-cut that needs picture from before its source starts', () => {
    const doc = threeClips({ op: 'setSplitEdit', clipId: 'b', pictureOffsetSec: -6 });
    expect(() => compileTimeline(doc, ctx())).toThrow(/Shorten the L-cut to 5s/);
  });

  it('refuses a J-cut that holds the picture past its source end', () => {
    const media = new Map([
      [A, { path: '/ws/a.mp4', hasAudio: true, durationSec: 40 }],
      [B, { path: '/ws/b.mp4', hasAudio: true, durationSec: 15.2 }],
    ]);
    const doc = threeClips({ op: 'setSplitEdit', clipId: 'c', pictureOffsetSec: 0.5 });
    expect(() => compileTimeline(doc, ctx({ media }))).toThrow(/Shorten the J-cut to 0\.2s/);
  });

  it('refuses split edits that leave a clip no picture', () => {
    const doc = threeClips(
      { op: 'setSplitEdit', clipId: 'b', pictureOffsetSec: 2 },
      { op: 'setSplitEdit', clipId: 'c', pictureOffsetSec: -9 },
    );
    expect(() => compileTimeline(doc, ctx())).toThrow(/leave it less than a frame of picture/);
  });
});

describe('checkCuts at a split edit', () => {
  it('measures the sound cut, flags a clipped word there, and names the split', async () => {
    const measured: Array<[string, number]> = [];
    const report = await checkCuts(threeClips(lCut), ctx().media, async (input, startSec) => {
      measured.push([input, startSec]);
      return input === '/ws/a.mp4' && startSec > 19 ? -8 : -70;
    });
    expect(measured.slice(0, 2)).toEqual([
      ['/ws/a.mp4', 20 - CUT_EDGE_SEC],
      ['/ws/b.mp4', 5],
    ]);
    expect(report.cuts[0]).toMatchObject({
      atSec: 10,
      inClipId: 'b',
      pictureOffsetSec: -1.5,
      flagged: true,
    });
    expect(report.cuts[1]).not.toHaveProperty('pictureOffsetSec');
  });
});
