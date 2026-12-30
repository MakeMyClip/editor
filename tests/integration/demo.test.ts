import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DemoInterruptedError, runDemo } from '../../src/demo/demo.js';
import { DEMO_STEPS } from '../../src/demo/steps.js';
import { probe } from '../../src/ffmpeg/probe.js';
import { findTextFfmpeg } from '../../src/ffmpeg/run.js';
import { readComposition, readDocOpLog, undoLastDocOp } from '../../src/timeline/document-store.js';
import { transcribeClip } from '../../src/timeline/transcript.js';
import { startUiServer } from '../../src/ui/server.js';
import { confinedMediaMap } from '../../src/ui/timeline-tools.js';

// `clip demo` with real FFmpeg. On Linux without an installed FFmpeg that draws
// text, this covers the demo with those steps left out.
const IS_CI = process.env.CI === 'true';

vi.mock('../../src/ui/server.js', () => ({ startUiServer: vi.fn() }));
vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn() }));

let tmp: string;
let userWorkspace: string;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'mmc-demo-'));
  userWorkspace = join(tmp, 'users-own');
  vi.stubEnv('TMPDIR', tmp);
  vi.stubEnv('MAKEMYCLIP_WORKSPACE', userWorkspace);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(tmp, { recursive: true, force: true });
});

describe.skipIf(!IS_CI)('clip demo', () => {
  it('makes and renders the sample edit, and leaves the user workspace alone', async () => {
    const canDrawText = (await findTextFfmpeg()) !== null;
    const printed: string[] = [];

    const result = await runDemo({ hasUi: false, print: (line) => printed.push(line) });

    const textSteps = DEMO_STEPS.filter((step) => step.isText).map((step) => step.title);
    expect(result.skipped).toEqual(canDrawText ? [] : textSteps);
    expect(result.server).toBeUndefined();
    expect(existsSync(userWorkspace)).toBe(false);
    expect((await readDocOpLog()).entries).toHaveLength(DEMO_STEPS.length - result.skipped.length);
    expect(printed.join('\n')).toContain('clip timeline target shorts');

    const { video, audio, durationSec } = await probe(result.output);
    expect(video).toMatchObject({ width: 1080, height: 1920 });
    expect(audio).not.toBeNull();
    expect(durationSec).toBeCloseTo(result.durationSec, 0);

    // The clips' words come from their script, with or without whisper.cpp set up.
    vi.stubEnv('MAKEMYCLIP_WHISPER_MODEL', '');
    const comp = await readComposition();
    const clip = comp.tracks.flatMap((t) => t.clips).find((c) => c.kind === 'media');
    const { text } = await transcribeClip(comp, clip?.id ?? '', await confinedMediaMap(comp));
    expect(text).toContain('Nobody edited');
  }, 120_000);

  it('works when TMPDIR is a relative path', async () => {
    vi.stubEnv('TMPDIR', relative(process.cwd(), tmp));

    const result = await runDemo({ hasUi: false, print: () => undefined });

    expect(existsSync(result.output)).toBe(true);
  }, 120_000);

  it('stops cleanly when the timeline is changed before it is done', async () => {
    const stop = vi.fn(async () => undefined);
    vi.mocked(startUiServer).mockResolvedValue({ url: 'http://127.0.0.1:1', port: 1, stop });
    vi.mocked(sleep).mockImplementationOnce(async () => {
      await undoLastDocOp();
    });

    await expect(runDemo({ hasUi: true, print: () => undefined })).rejects.toThrow(
      DemoInterruptedError,
    );
    expect(stop).toHaveBeenCalledOnce();
    expect(await readdir(tmp)).toEqual([]);
  }, 60_000);

  it('stops when an edit is undone while the next step is being planned', async () => {
    let undone: Promise<unknown> | undefined;
    const print = (line: string): void => {
      // Step 3 listens for the pauses first, which takes FFmpeg longer than this.
      if (line.startsWith('2/'))
        undone = new Promise((r) => setTimeout(r, 40)).then(() => undoLastDocOp());
    };

    await expect(runDemo({ hasUi: false, print })).rejects.toThrow(DemoInterruptedError);
    await undone;
  }, 60_000);

  it('takes its files with it when stopped halfway', async () => {
    const demo = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'demo', '--no-ui'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    for await (const chunk of demo.stdout) {
      if (String(chunk).includes('1/')) break;
    }
    demo.kill('SIGINT');
    const [code] = await once(demo, 'exit');

    expect(code).toBe(130);
    expect((await readdir(tmp)).filter((name) => name.startsWith('makemyclip-demo-'))).toEqual([]);
  }, 60_000);
});
