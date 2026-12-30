import { randomBytes } from 'node:crypto';
import { closeSync, constants, lstatSync, openSync, statSync, unlinkSync } from 'node:fs';
import { access, mkdir, open, rename, stat, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { onExit } from 'signal-exit';
import {
  buildExportSoundArgs,
  buildLoudnormApplyArgs,
  buildLoudnormMeasureArgs,
  parseLoudnormJson,
} from '../ffmpeg/args/loudnorm.js';
import { filterGraphFileOption, requireDrawtext, runFfmpeg } from '../ffmpeg/run.js';
import { getWorkspace } from '../workspace.js';
import {
  type CompileContext,
  CompileError,
  compileTimeline,
  type FfmpegPlan,
  type MediaInfo,
  picturesPastHighlightBudget,
} from './compile.js';
import { type Composition, mediaInputs } from './composition.js';
import { readComposition } from './document-store.js';
import { buildMediaMap } from './media-registry.js';
import type { MediaId } from './schema.js';

export interface LoudnessResult {
  targetLufs: number;
  /** Integrated loudness before normalizing; null when silent or too short to measure. */
  inputLufs: number | null;
  /** Integrated loudness after, as loudnorm reports it; null when skipped. */
  outputLufs: number | null;
  /** True peak after, dBTP; null when skipped. */
  truePeakDb: number | null;
  /** `dynamic` when loudnorm couldn't apply one gain (see ffmpeg/args/loudnorm.ts);
   *  `skipped` when the audio was silent, near-silent or too short to measure. */
  mode: 'linear' | 'dynamic' | 'skipped';
}

export interface RunPlanResult {
  output: string;
  steps: number;
  durationMs: number;
  loudness?: LoudnessResult;
}

/** Quieter than this, an export is room tone at most: boosting it raises only noise. */
const NEAR_SILENT_LUFS = -50;

/** Longest command with its filtergraph inline. Many captions make one long
 *  graph, and Windows caps a whole command line at 32 KiB (Linux one argument
 *  at 128 KiB). */
export const INLINE_COMMAND_MAX = 30_000;

/** The command's length, with the space and quotes around each argument. */
const commandLength = (args: string[]): number => args.reduce((sum, a) => sum + a.length + 3, 0);

/**
 * The step's args with the `-filter_complex` graph of an over-long command moved
 * to a file read by `fileOption`, and the graph to write there; unchanged otherwise.
 */
export function spillLongGraph(
  args: string[],
  graphPath: string,
  fileOption: string,
): { args: string[]; graph: string | null } {
  const at = args.indexOf('-filter_complex');
  const graph = at === -1 ? undefined : args[at + 1];
  if (graph === undefined || commandLength(args) <= INLINE_COMMAND_MAX) {
    return { args, graph: null };
  }
  const spilled = [...args];
  spilled.splice(at, 2, fileOption, graphPath);
  return { args: spilled, graph };
}

/**
 * Write a side file under a fresh short name beside it, then move it over
 * `path`, so a link already at `path` is replaced rather than followed, and a
 * name that fits the file system's limit still fits while it's written.
 */
export async function writeSideFile(path: string, content: string): Promise<void> {
  const fresh = join(dirname(path), `.side-${randomBytes(6).toString('hex')}.tmp`);
  const file = await open(fresh, 'wx');
  try {
    try {
      await file.writeFile(content, 'utf-8');
    } finally {
      await file.close();
    }
    await rename(fresh, path);
  } catch (err) {
    await unlink(fresh).catch(() => undefined);
    throw err;
  }
}

/**
 * Execute a compiled plan: write each step's text side-files, run the FFmpeg
 * steps in order, then clean up every intermediate segment and text file —
 * keeping only the final output. An intermediate goes as soon as the last step
 * that reads it has run: they are lossless, and a clip can be in a segment and
 * several folds, so kept to the end they would add up to several copies of the
 * export.
 * Cleanup also runs when a step fails or the process is stopped (Ctrl+C), and
 * takes the half-written export with it: it would look done.
 */
export async function runPlan(plan: FfmpegPlan): Promise<RunPlanResult> {
  const start = Date.now();
  // Only text segments carry text files; check before the first step renders.
  // The whole plan then runs on the FFmpeg that draws them, so one build
  // encodes all of an export.
  const ffmpeg = plan.steps.some((step) => step.textFiles.length > 0)
    ? await requireDrawtext()
    : undefined;
  // The pass moves a mix's export over its path. A read-only file there
  // wouldn't stop that, and no step writes the path, so FFmpeg's check that an
  // output isn't one of its inputs never runs: check both first.
  const mix = plan.loudness?.input;
  if (mix) {
    await assertWritable(plan.output);
    assertNotRead(plan);
  }
  const cleanup = new Set<string>();
  // Set while FFmpeg writes the export at its path.
  let isHalfWritten: (() => boolean) | undefined;
  const writingExport = (): void => {
    isHalfWritten = watchWrites(plan.output);
  };
  const removeLeftovers = (): void => {
    for (const path of cleanup) unlinkIfThere(path);
    if (isHalfWritten?.()) unlinkIfThere(plan.output);
  };
  // Last, so execa has told FFmpeg to stop first.
  const forgetExit = onExit(removeLeftovers, { alwaysLast: true });
  try {
    for (const step of plan.steps) {
      for (const textFile of step.textFiles) {
        await writeSideFile(textFile.path, textFile.content);
        cleanup.add(textFile.path);
      }
      // Register the intermediate BEFORE running so a step that fails after the
      // muxer opens its output (ffmpeg runs with -y) doesn't leak a partial file.
      if (step.output === plan.output) writingExport();
      else cleanup.add(step.output);
      let { args } = step;
      if (commandLength(step.args) > INLINE_COMMAND_MAX) {
        // Beside the step's output: a folder the plan already writes to.
        const graphPath = join(
          dirname(step.output),
          `.graph-${randomBytes(4).toString('hex')}.txt`,
        );
        const spilled = spillLongGraph(step.args, graphPath, await filterGraphFileOption(ffmpeg));
        if (spilled.graph !== null) {
          await writeSideFile(graphPath, spilled.graph);
          cleanup.add(graphPath);
          args = spilled.args;
        }
      }
      await runFfmpeg(args, ffmpeg);
      for (const path of step.releases ?? []) {
        if (path === mix || path === plan.output || !cleanup.has(path)) continue;
        try {
          await unlink(path);
          cleanup.delete(path);
        } catch {
          // Retry in the final cleanup if the file couldn't be removed here.
        }
      }
    }
    const loudness = plan.loudness
      ? await normalizeLoudness(
          mix ?? plan.output,
          plan.output,
          plan.loudness.targetLufs,
          cleanup,
          writingExport,
          ffmpeg,
        )
      : undefined;
    isHalfWritten = undefined;
    return {
      output: plan.output,
      steps: plan.steps.length,
      durationMs: Date.now() - start,
      ...(loudness ? { loudness } : {}),
    };
  } finally {
    forgetExit();
    removeLeftovers();
  }
}

/**
 * Returns whether the file at `path` is one FFmpeg, about to write there, has
 * written to by then. It can fail before it opens an earlier export, and
 * another run can finish its own export there meanwhile: both are to keep.
 * FFmpeg writes a file in place, so its inode tells whose it is; for that, a
 * path with nothing there gets an empty file first. A link never counts.
 */
function watchWrites(path: string): () => boolean {
  const fileAt = () => {
    const found = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    return found?.isFile() ? found : undefined;
  };
  let isNew = false;
  try {
    closeSync(openSync(path, 'wx'));
    isNew = true;
  } catch {
    // Something is there, or FFmpeg can't write there either and says why.
  }
  const before = fileAt();
  return () => {
    const now = fileAt();
    if (!before || now?.ino !== before.ino) return false;
    return isNew || now.size !== before.size || now.mtimeNs !== before.mtimeNs;
  };
}

function unlinkIfThere(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already gone, or Windows still has it open.
  }
}

function assertNotRead(plan: FfmpegPlan): void {
  const output = resolve(plan.output);
  for (const step of plan.steps) {
    for (const [i, arg] of step.args.entries()) {
      if (step.args[i - 1] === '-i' && resolve(arg) === output) {
        throw new CompileError(
          `The output ${plan.output} is an input of step ${step.label}; export to another path so it isn't overwritten.`,
        );
      }
    }
  }
}

async function assertWritable(path: string): Promise<void> {
  try {
    if (!(await stat(path)).isFile()) {
      throw new CompileError(`The export path ${path} is not a regular file; choose another path.`);
    }
    await access(path, constants.W_OK);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

/**
 * Measure the mix (`input`), then write it to `output` at the target loudness,
 * with its sound encoded for delivery. The normalized result goes to a temp file
 * beside the export (same folder and extension, so the rename stays on one
 * device and the container doesn't change) and replaces it only once written,
 * so a failed normalize leaves the export path as it was. A mix too quiet to
 * normalize is written to `output` directly, as an export without loudness is.
 * A plan with no mix has already written the export at its original levels, so
 * a failed pass removes it, and such a file is never left looking done.
 */
async function normalizeLoudness(
  input: string,
  output: string,
  targetLufs: number,
  cleanup: Set<string>,
  writingExport: () => void,
  ffmpeg?: string,
): Promise<LoudnessResult> {
  const inPlace = input === output;
  // FFmpeg also treats a leading dot as a container suffix, as in `.mp4`.
  const suffix = basename(output).match(/\.[^.]*$/)?.[0] ?? '';
  const temp = join(dirname(output), `.loudnorm-${randomBytes(4).toString('hex')}${suffix}`);
  try {
    const measure = await runFfmpeg(buildLoudnormMeasureArgs({ input, targetLufs }), ffmpeg);
    const measured = parseLoudnormJson(measure.stderr);
    if (!measured || measured.inputI < NEAR_SILENT_LUFS) {
      // Written as any export without loudness: FFmpeg opens the path itself.
      if (!inPlace) {
        writingExport();
        await runFfmpeg(buildExportSoundArgs({ input, output }), ffmpeg);
      }
      return {
        targetLufs,
        inputLufs: measured?.inputI ?? null,
        outputLufs: null,
        truePeakDb: null,
        mode: 'skipped',
      };
    }
    cleanup.add(temp);
    const applied = await runFfmpeg(
      buildLoudnormApplyArgs({
        input,
        output: temp,
        targetLufs,
        measured,
        useExportBitrate: !inPlace,
      }),
      ffmpeg,
    );
    await rename(temp, output);
    const after = parseLoudnormJson(applied.stderr);
    return {
      targetLufs,
      inputLufs: measured.inputI,
      outputLufs: after?.outputI ?? null,
      truePeakDb: after?.outputTp ?? null,
      mode: after?.mode ?? measured.mode,
    };
  } catch (err) {
    if (inPlace) await unlink(output).catch(() => undefined);
    throw err;
  }
}

/**
 * The plan for one export of `comp` to `output`, with intermediates in the
 * workspace named for this run alone, so an overlapping export or preview
 * never writes, reads or deletes them (each goes as soon as its last reader
 * has run).
 */
export function compileExport(
  comp: Composition,
  media: Map<MediaId, MediaInfo>,
  output: string,
): FfmpegPlan {
  const tag = `export-${randomBytes(4).toString('hex')}`;
  return compileForExport(comp, { media, dir: getWorkspace(), output, tag });
}

/**
 * `compileTimeline` for an export someone asked for. An export with loudness
 * replaces its path only once written, past FFmpeg's check that an output isn't
 * its input, so refuse a path one of the timeline's clips reads.
 */
function compileForExport(comp: Composition, ctx: CompileContext): FfmpegPlan {
  const output = resolve(ctx.output);
  const statOptions = { bigint: true, throwIfNoEntry: false } as const;
  const target = statSync(ctx.output, statOptions);
  const seen = new Set<MediaId>();
  for (const { clipId, mediaId } of mediaInputs(comp)) {
    if (seen.has(mediaId)) continue;
    seen.add(mediaId);
    const info = ctx.media.get(mediaId);
    if (!info) continue;
    const source = target && statSync(info.path, statOptions);
    // A different spelling, symlink, or hard link can refer to the same file.
    if (
      resolve(info.path) === output ||
      (source && source.dev === target.dev && source.ino === target.ino)
    ) {
      throw new CompileError(
        `The output ${ctx.output} is a source of clip ${clipId}; export to another path so it isn't overwritten.`,
      );
    }
  }
  return compileTimeline(comp, ctx);
}

/** A timeline `exportTimelines` rendered, or why it couldn't. */
export type TimelineExport =
  | {
      timeline: string;
      rev: number;
      output: string;
      durationSec: number;
      durationMs: number;
      loudness?: LoudnessResult;
      /** Why part of it renders differently than the document asks, such as
       *  captions drawn without their word highlight. */
      warnings?: string[];
    }
  | { timeline: string; error: string };

/**
 * Render each timeline to `<dir>/<id>.mp4`, one at a time. A timeline that
 * can't render is reported with its error, and the rest still render. `media`
 * resolves each document's files (default: the registry as ingested); callers
 * acting for the UI pass one that re-checks them against the workspace.
 */
export async function exportTimelines(
  timelines: readonly string[],
  dir: string,
  media: (comp: Composition) => Promise<Map<MediaId, MediaInfo>> = () => buildMediaMap(),
): Promise<TimelineExport[]> {
  await mkdir(dir, { recursive: true });
  // Intermediates are named per run, so a concurrent export or frame preview
  // in the same workspace can't overwrite them.
  const run = randomBytes(4).toString('hex');
  const results: TimelineExport[] = [];
  for (const timeline of timelines) {
    try {
      const comp = await readComposition(timeline);
      const plan = compileForExport(comp, {
        media: await media(comp),
        dir: getWorkspace(),
        output: join(dir, `${timeline}.mp4`),
        tag: `${run}-${timeline}`,
      });
      const result = await runPlan(plan);
      const warnings = picturesPastHighlightBudget(comp).map(({ warning }) => warning);
      results.push({
        timeline,
        rev: comp.rev,
        output: result.output,
        durationSec: plan.durationSec,
        durationMs: result.durationMs,
        ...(result.loudness ? { loudness: result.loudness } : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
      });
    } catch (err) {
      results.push({ timeline, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return results;
}
