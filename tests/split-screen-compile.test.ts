import { describe, expect, it } from 'vitest';
import {
  buildFrameAtPlan,
  type CompileContext,
  CompileError,
  compileTimeline,
  type MediaInfo,
} from '../src/timeline/compile.js';
import { type Composition, emptyComposition } from '../src/timeline/composition.js';
import { applyOps, mediaClip, textClip, videoTrack } from '../src/timeline/ops.js';
import type { MediaId } from '../src/timeline/schema.js';

const top = 'm_aaaaaaaaaaaa' as MediaId;
const bottom = 'm_bbbbbbbbbbbb' as MediaId;

function ctx(): CompileContext {
  return {
    media: new Map<MediaId, MediaInfo>([
      [top, { path: '/ws/top.mp4', durationSec: 10, hasAudio: true }],
      [bottom, { path: '/ws/bottom.mp4', durationSec: 12, hasAudio: true }],
    ]),
    dir: '/ws',
    output: '/ws/out.mp4',
    fontFor: () => undefined,
  };
}

function stacked(offsetSec = 2): Composition {
  const clip = {
    ...mediaClip({ id: 'a', mediaId: top, startSec: 0, sourceInSec: 3, sourceOutSec: 8 }),
    bottom: { mediaId: bottom, offsetSec },
  };
  return {
    ...emptyComposition({ width: 1080, height: 1920, fit: 'cover' }),
    tracks: [{ ...videoTrack({ id: 'video' }), clips: [clip] }],
  };
}

function graphOf(args: string[]): string {
  return args[args.indexOf('-filter_complex') + 1] ?? '';
}

describe('split screen', () => {
  it('seeks both videos and keeps the primary soundtrack', () => {
    const plan = compileTimeline(stacked(), ctx());
    expect(plan.durationSec).toBe(5);
    const args = plan.steps[0]?.args ?? [];
    expect(args.join(' ')).toContain('-ss 5 -i /ws/bottom.mp4');
    const graph = graphOf(args);
    expect(graph.match(/scale=1080:960/g)).toHaveLength(2);
    expect(graph).toContain('vstack');
    expect(graph).toContain('[0:a]');
    expect(graph).not.toContain('[1:a]');
  });

  it('uses even panel sizes and keeps silence when only the bottom video has audio', () => {
    const context = ctx();
    context.media.set(top, { path: '/ws/top.mp4', hasAudio: false });
    const doc = { ...stacked(-3), height: 606 };
    const args = compileTimeline(doc, context).steps[0]?.args ?? [];
    expect(args.join(' ')).toContain('-ss 0 -i /ws/bottom.mp4 -f lavfi -i anullsrc');
    expect(graphOf(args)).toMatch(/scale=1080:302.*scale=1080:304.*vstack.*\[2:a\]aformat/);
    expect(graphOf(args)).not.toContain('[1:a]');
  });

  it('previews both windows on the source clock and retimes the stack and captions together', () => {
    const doc = applyOps(stacked(), [
      { op: 'addEffect', clipId: 'a', effect: { type: 'speed', factor: 2 } },
      { op: 'addTrack', track: videoTrack({ id: 'captions' }) },
      {
        op: 'addClip',
        trackId: 'captions',
        clip: textClip({ text: 'words', startSec: 2, durationSec: 2 }),
      },
    ]);
    const frame = buildFrameAtPlan(doc, ctx(), 3).steps[0]?.args ?? [];
    expect(frame.join(' ')).toContain(
      '-noaccurate_seek -ss 5 -i /ws/top.mp4 -noaccurate_seek -ss 7 -i /ws/bottom.mp4',
    );
    expect(graphOf(frame)).toContain('[1:v]setpts=PTS+round(7/TB)-round(5/TB)');
    expect(graphOf(frame)).toContain('trim=start=1.5[v]');
    const plan = compileTimeline(doc, ctx());
    expect(plan.durationSec).toBe(2.5);
    for (const args of [frame, plan.steps[0]?.args ?? []]) {
      expect(graphOf(args)).toContain('vstack,setpts=PTS/2,fps=30,drawtext=');
      expect(graphOf(args)).toContain("enable='gte(t,1)*lt(t,2)'");
    }
  });

  it('moves both pictures at a J-cut, keeps the audio cut and checks the extended window', () => {
    const doc = applyOps(stacked(), [
      {
        op: 'addClip',
        trackId: 'video',
        clip: {
          ...mediaClip({ id: 'b', mediaId: top, sourceInSec: 1, sourceOutSec: 3, startSec: 5 }),
          pictureOffsetSec: 0.5,
          bottom: { mediaId: bottom, offsetSec: 2 },
        },
      },
    ]);
    const context = ctx();
    const args = compileTimeline(doc, context).steps[1]?.args ?? [];
    expect(args.join(' ')).toContain(
      '-ss 1.5 -i /ws/top.mp4 -ss 3.5 -i /ws/bottom.mp4 -ss 1 -i /ws/top.mp4',
    );
    expect(graphOf(args)).toContain('vstack,trim=duration=1.5[v];[2:a]aresample');
    context.media.set(bottom, { path: '/ws/bottom.mp4', hasAudio: true, durationSec: 10 });
    expect(() => compileTimeline(doc, context)).toThrow(/bottom video.*10.5s/);
  });

  it.each([-3.1, 4.1])('checks the entire lower window at offset %s', (offset) => {
    expect(() => compileTimeline(stacked(offset), ctx())).toThrow(CompileError);
    expect(() => buildFrameAtPlan(stacked(offset), ctx(), 1)).toThrow(/bottom video.*0s to 12s/);
  });

  it('rejects missing media, audio, stills and unknown lengths', () => {
    const context = ctx();
    context.media.delete(bottom);
    expect(() => compileTimeline(stacked(), context)).toThrow(/No media registered.*bottom video/);
    for (const invalid of [{ hasVideo: false }, { isStill: true }, { durationSec: undefined }]) {
      context.media.set(bottom, { path: '/ws/b.mp4', hasAudio: true, durationSec: 12, ...invalid });
      expect(() => compileTimeline(stacked(), context)).toThrow(/bottom video/);
    }
  });

  it('refuses trims that would freeze either video after its end', () => {
    const context = ctx();
    const doc = applyOps(stacked(0), [{ op: 'setTrim', clipId: 'a', sourceOutSec: 11 }]);
    expect(() => compileTimeline(doc, context)).toThrow(/top video.*10s/);
    context.media.set(top, { path: '/ws/top.mp4', hasAudio: true, durationSec: 11 });
    const longer = applyOps(stacked(2), [{ op: 'setTrim', clipId: 'a', sourceOutSec: 11 }]);
    expect(() => compileTimeline(longer, context)).toThrow(/bottom video.*12s/);
  });
});
