import { rmSync } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { constants, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  FFMPEG_PATH_ENV,
  type FfmpegResolution,
  findTextFfmpeg,
  resolveFfmpeg,
} from '../ffmpeg/run.js';
import { appendOp, atomicWriteFile } from '../session/store.js';
import { applyVerbs, readComposition } from '../timeline/document-store.js';
import { compileExport, runPlan } from '../timeline/run-plan.js';
import { MAIN_TIMELINE, type MediaId, makeMediaId } from '../timeline/schema.js';
import { SCRIPT_MODEL_KEY, type Transcript, transcriptPath } from '../timeline/transcript.js';
import { startUiServer, type UiServer } from '../ui/server.js';
import { confinedMediaMap, makeVerbContext } from '../ui/timeline-tools.js';
import { WORKSPACE_ENV } from '../workspace.js';
import { recordSpeaker, type SyntheticSpeaker, spokenWords } from './footage.js';
import { DEMO_STEPS, type DemoFootage, GUEST, HOST } from './steps.js';

/** The browser editor asks for the timeline every 2 s, so a step needs longer to be seen landing. */
const STEP_PAUSE_MS = 2500;

export interface DemoOptions {
  /** Show the edit in the browser editor as it is made, and leave that running. */
  hasUi: boolean;
  print: (line: string) => void;
}

export interface DemoResult {
  workspace: string;
  output: string;
  durationSec: number;
  /** Titles of the steps left out because FFmpeg can't draw text. */
  skipped: string[];
  /** The FFmpeg asked to draw text. Only when it is `bundled` were others tried too. */
  ffmpeg: FfmpegResolution;
  /** The browser editor, still running; the caller stops it. */
  server?: UiServer;
}

/** Thrown when someone edits the demo's timeline, such as with undo, before it is finished. */
export class DemoInterruptedError extends Error {
  constructor() {
    super(
      "The timeline was changed while the demo was still editing it. Run the demo again and leave the browser editor alone until it's done.",
    );
    this.name = 'DemoInterruptedError';
  }
}

/**
 * Make two synthetic clips in a new scratch workspace and edit them with the
 * same verbs the browser editor and MCP use, one undoable step at a time, then
 * render the result.
 */
export async function runDemo({ hasUi, print }: DemoOptions): Promise<DemoResult> {
  // Asked first, so a missing FFmpeg stops the demo before a browser opens.
  const canDrawText = (await findTextFfmpeg()) !== null;
  const ffmpeg = resolveFfmpeg();
  const workspace = await mkdtemp(resolve(tmpdir(), 'makemyclip-demo-'));
  // Everything below, the browser editor included, asks the environment for its workspace.
  process.env[WORKSPACE_ENV] = workspace;
  const stopListening = removeOnStop(workspace);
  print(`Making a sample edit in ${workspace} (your own files aren't touched).`);

  const server = hasUi ? await startUiServer() : undefined;
  if (server) {
    print(`Watch the timeline fill in: ${server.url}`);
    print("You can edit it yourself once it's done.");
  }
  print('');

  try {
    print('Recording two short sample clips…');
    const footage = await recordFootage(workspace);
    print('Under each step is the command that makes the same edit on your own timeline.');
    print('');

    const steps = DEMO_STEPS.filter((step) => canDrawText || !step.isText);
    const context = makeVerbContext();
    let rev = (await readComposition()).rev;
    for (const [i, step] of steps.entries()) {
      if (server && i > 0) await sleep(STEP_PAUSE_MS);
      const doc = await readComposition();
      if (doc.rev !== rev) throw new DemoInterruptedError();
      const { commands, verbs } = step.plan(doc, footage);
      const edited = (await applyVerbs(verbs, context)).doc.rev;
      // applyVerbs plans an edit again when another lands first, such as an undo.
      if (edited !== rev + 1) throw new DemoInterruptedError();
      rev = edited;
      print(`${i + 1}/${steps.length}  ${step.title}`);
      for (const command of commands) print(`     ${command}`);
    }

    print('');
    print('Rendering the mp4…');
    const { output, durationSec } = await render(join(workspace, 'demo.mp4'));
    const skipped = DEMO_STEPS.filter((step) => !steps.includes(step)).map((step) => step.title);
    return { workspace, output, durationSec, skipped, ffmpeg, ...(server ? { server } : {}) };
  } catch (err) {
    await server?.stop();
    await rm(workspace, { recursive: true, force: true });
    throw err;
  } finally {
    stopListening();
  }
}

/** Until the returned function is called, a stop (Ctrl+C) takes the unfinished demo's files with it. */
function removeOnStop(workspace: string): () => void {
  const onStop = (signal: 'SIGINT' | 'SIGTERM'): void => {
    try {
      rmSync(workspace, { recursive: true, force: true, maxRetries: 5 });
    } catch {
      // Windows keeps a file while FFmpeg, stopped by the same Ctrl+C, still has it open.
    }
    process.exit(128 + constants.signals[signal]);
  };
  process.on('SIGINT', onStop);
  process.on('SIGTERM', onStop);
  return () => {
    process.off('SIGINT', onStop);
    process.off('SIGTERM', onStop);
  };
}

/** The clips, each with its script stored as the transcript whisper.cpp would have made. */
async function recordFootage(workspace: string): Promise<DemoFootage> {
  const [hostPath, guestPath] = await Promise.all([
    recordSpeaker(HOST, workspace),
    recordSpeaker(GUEST, workspace),
  ]);
  const host = await storeTranscript(HOST, hostPath);
  await storeTranscript(GUEST, guestPath);
  return { hostPath, guestPath, hostId: host.mediaId, host };
}

async function storeTranscript(speaker: SyntheticSpeaker, path: string): Promise<Transcript> {
  const source = await stat(path);
  const mediaId: MediaId = makeMediaId(path);
  const transcript: Transcript = {
    version: 1,
    mediaId,
    language: 'en',
    source: 'whisper-cpp',
    model: 'demo',
    modelKey: SCRIPT_MODEL_KEY,
    requestedLanguage: 'en',
    sourceSize: source.size,
    sourceMtimeMs: source.mtimeMs,
    words: speaker.lines.flatMap(spokenWords),
  };
  await atomicWriteFile(transcriptPath(mediaId), `${JSON.stringify(transcript, null, 2)}\n`);
  return transcript;
}

/** Export the timeline and log it, so the browser editor lists it. */
async function render(output: string): Promise<{ output: string; durationSec: number }> {
  const comp = await readComposition();
  const plan = compileExport(comp, await confinedMediaMap(comp), output);
  await runPlan(plan);
  await appendOp({
    tool: 'timeline_export',
    args: { timeline: MAIN_TIMELINE, rev: comp.rev },
    result: { path: output, durationSec: plan.durationSec },
  });
  return { output, durationSec: plan.durationSec };
}

/** The README's demo command up to `demo`, so npx reuses the install that ran
 *  it, FFmpeg included: each spelling of the package gets its own. */
const NPX = 'npx -y --allow-scripts=ffmpeg-static @makemyclip/editor@latest';
const DOCTOR = `${NPX} doctor`;
const TRY_IT = `Now try it on your own video. Ask your AI assistant:
  "Cut the pauses out of talk.mp4, add captions and make it a vertical short."
Or import a clip in the browser editor: ${NPX} ui
Captions on your own video need whisper.cpp. To check your setup: ${DOCTOR}`;

function noTextReason({ path, source }: FfmpegResolution): string {
  if (source === 'env') return `the FFmpeg that ${FFMPEG_PATH_ENV} points at can't draw text`;
  if (source === 'system') return `the installed FFmpeg at ${path} can't draw text`;
  return 'no FFmpeg here can draw text';
}

/** What to say once the demo is done. */
export function formatDemoReport({ output, durationSec, skipped, ffmpeg }: DemoResult): string {
  const lines = [`Done: ${output} (${durationSec.toFixed(1)} s)`];
  if (skipped.length > 0) {
    lines.push(
      `Left out, because ${noTextReason(ffmpeg)}: ${skipped.map((s) => s.toLowerCase()).join(', ')}.`,
      `For the fix, run ${DOCTOR}, then run the demo again.`,
    );
  }
  return `${lines.join('\n')}\n\n${TRY_IT}\n`;
}
