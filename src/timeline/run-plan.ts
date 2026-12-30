import { randomBytes } from 'node:crypto';
import { constants, mkdtempSync, readdirSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import {
  access,
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  stat,
  unlink,
} from 'node:fs/promises';
import { basename, dirname, join, parse, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { onExit } from 'signal-exit';
import {
  buildExportSoundArgs,
  buildLoudnormApplyArgs,
  buildLoudnormMeasureArgs,
  parseLoudnormJson,
} from '../ffmpeg/args/loudnorm.js';
import { filterGraphFileOption, requireDrawtext, runFfmpeg } from '../ffmpeg/run.js';
import { ensureWorkspace, getWorkspace } from '../workspace.js';
import {
  type CompileContext,
  CompileError,
  compileTimeline,
  exportWarnings,
  type FfmpegPlan,
  type MediaInfo,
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
 * The export is written in a folder of its own and moved to its path once done,
 * so a render that fails or is stopped (Ctrl+C) leaves a file at the path as it
 * was, whatever another run puts there meanwhile. Cleanup runs then too.
 */
export async function runPlan(plan: FfmpegPlan): Promise<RunPlanResult> {
  const start = Date.now();
  // Only text segments carry text files; check before the first step renders.
  // The whole plan then runs on the FFmpeg that draws them, so one build
  // encodes all of an export.
  const ffmpeg = plan.steps.some((step) => step.textFiles.length > 0)
    ? await requireDrawtext()
    : undefined;
  const mix = plan.loudness?.input;
  // Check before a long render what only its last write would find out.
  if (mix) await assertWritable(plan.output);
  // FFmpeg checks that an output isn't one of its inputs, but only by the name
  // it writes to.
  assertNotRead(plan);
  await assertSegmentsNotRead(plan);
  const cleanup = new Set<string>();
  let place: Place | undefined;
  const removeLeftovers = (): void => {
    for (const path of cleanup) unlinkIfThere(path);
    if (place) removeFolder(place.dir);
  };
  // Last, so execa has told FFmpeg to stop first. It covers the folder from before it
  // is there until after it is gone.
  const forgetExit = onExit(removeLeftovers, { alwaysLast: true });
  try {
    place = await makePlace(plan.output);
    const written = place ? join(place.dir, basename(plan.output)) : plan.output;
    for (const step of plan.steps) {
      for (const textFile of step.textFiles) {
        await writeSideFile(textFile.path, textFile.content);
        cleanup.add(textFile.path);
      }
      // Register the intermediate BEFORE running so a step that fails after the
      // muxer opens its output (ffmpeg runs with -y) doesn't leak a partial file.
      const isExport = step.output === plan.output;
      if (!isExport) cleanup.add(step.output);
      let args = isExport ? [...step.args.slice(0, -1), written] : step.args;
      if (commandLength(args) > INLINE_COMMAND_MAX) {
        const graphPath = join(
          await ensureWorkspace(),
          `.graph-${randomBytes(4).toString('hex')}.txt`,
        );
        const spilled = spillLongGraph(args, graphPath, await filterGraphFileOption(ffmpeg));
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
      ? await normalizeLoudness(mix ?? written, written, plan.loudness.targetLufs, cleanup, ffmpeg)
      : undefined;
    await assertNotEmpty(place?.dir ?? plan.output, plan);
    if (place) await moveOut(place, basename(plan.output));
    return {
      output: plan.output,
      steps: plan.steps.length,
      durationMs: Date.now() - start,
      ...(loudness ? { loudness } : {}),
    };
  } finally {
    removeLeftovers();
    forgetExit();
  }
}

/** Where an export is written, and the file it takes the place of when done. */
interface Place {
  /** A new folder only this user can open. Removing it also stops an FFmpeg that
   *  hasn't opened its output yet from leaving one behind. */
  dir: string;
  /** The export path, or the file a link there leads to. */
  target: string;
  /** Permissions of the file already at `target`, for the new one to keep. */
  mode: number | undefined;
}

/**
 * A folder to write `output` in: beside the file it replaces, so the move stays
 * on one device, or in the workspace when that file's folder takes nothing new.
 * Undefined where only FFmpeg writing to the path itself will do, or will say
 * what is wrong: a device, a link to nothing, a read-only file, a missing folder.
 */
async function makePlace(output: string): Promise<Place | undefined> {
  try {
    const isThere = await lstat(output).then(
      () => true,
      () => false,
    );
    const target = isThere ? await realpath(output) : output;
    const file = isThere ? await stat(target) : undefined;
    if (file) {
      if (!file.isFile()) return undefined;
      await access(target, constants.W_OK);
    }
    // Made in one go, so no Ctrl+C is handled before the caller has it to remove.
    let dir: string;
    try {
      dir = mkdtempSync(join(dirname(target), '.export-'));
    } catch (err) {
      if (!file) throw err;
      dir = mkdtempSync(join(await ensureWorkspace(), '.export-'));
    }
    return { dir, target, mode: file?.mode };
  } catch {
    return undefined;
  }
}

/**
 * Move the finished export to its path, after any files that go with it, such as
 * the segments of an `.m3u8`.
 */
async function moveOut({ dir, target, mode }: Place, name: string): Promise<void> {
  const names = await readdir(dir);
  for (const other of names) {
    if (other !== name) await moveOver(join(dir, other), join(dirname(target), other));
  }
  if (names.includes(name)) await moveOver(join(dir, name), target, mode);
}

/**
 * Rename `from` to `to`, or copy its bytes where that's refused: over a file that
 * is mounted on its own, another user's in a shared folder, or on another device
 * than the workspace, or while a Windows virus scanner has `from` open. Only a
 * copy that is stopped or fails can leave a partial file. `mode` is for the renamed
 * file to have; one that is written over keeps its own.
 */
async function moveOver(from: string, to: string, mode?: number): Promise<void> {
  // Some file systems have no permissions to set.
  const allow = (bits: number) => chmod(from, bits).catch(() => undefined);
  try {
    if (mode !== undefined) await allow(mode);
    await rename(from, to);
  } catch (err) {
    const refuse = () => {
      throw err;
    };
    // `mode` may not let this process read its own file.
    if (mode !== undefined) await allow(0o600);
    // Opened first: once `to` is empty, its earlier content is gone.
    const source = await open(from).catch(refuse);
    try {
      // First without O_CREAT, which Linux refuses for another user's file in /tmp.
      const file = await open(to, constants.O_WRONLY)
        .catch(() => open(to, 'wx'))
        .catch(refuse);
      await file.truncate();
      await pipeline(source.createReadStream(), file.createWriteStream());
    } finally {
      await source.close();
    }
  }
}

/**
 * FFmpeg succeeds without writing a frame when a seek lands past the picture.
 * `path` is the file it was to write, or the folder it wrote in.
 */
async function assertNotEmpty(path: string, plan: FfmpegPlan): Promise<void> {
  const found = await stat(path).catch(() => undefined);
  const files = found?.isDirectory()
    ? await Promise.all((await readdir(path)).map((name) => stat(join(path, name))))
    : [found];
  if (files.some((file) => file && (file.size > 0 || !file.isFile()))) return;
  throw new CompileError(
    `FFmpeg wrote nothing for ${plan.steps.at(-1)?.label}: there is no picture to render there.`,
  );
}

/** Not `rmSync`: before Node 24.13.1 it misses a Windows path with an accent in it. */
function removeFolder(dir: string): void {
  try {
    for (const name of readdirSync(dir)) unlinkIfThere(join(dir, name));
    rmdirSync(dir);
  } catch {
    // Already gone, or Windows still has a file in it open.
  }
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

/** Beside an `.m3u8`, FFmpeg writes its segments: show0.ts, show1.ts and so on for
 *  show.m3u8. How many there will be isn't known yet, so any number counts. */
async function assertSegmentsNotRead(plan: FfmpegPlan): Promise<void> {
  const { name, ext } = parse(plan.output);
  if (ext.toLowerCase() !== '.m3u8') return;
  const inputs = plan.steps.flatMap(({ args }) => args.filter((_, i) => args[i - 1] === '-i'));
  // Through a link, they go where it leads.
  const target = await realpath(plan.output).catch(() => plan.output);
  for (const dir of new Set([dirname(plan.output), dirname(target)])) {
    for (const file of await readdir(dir).catch(() => [])) {
      const isSegment =
        file.toLowerCase().startsWith(name.toLowerCase()) &&
        /^\d+\.ts$/i.test(file.slice(name.length));
      if (isSegment && inputs.some((input) => isSameFile(input, join(dir, file)))) {
        throw new CompileError(
          `Exporting ${plan.output} can overwrite ${join(dir, file)}, which a clip on the timeline uses; export to another name or folder.`,
        );
      }
    }
  }
}

/** A different spelling, symlink or hard link can lead to the same file. */
function isSameFile(a: string, b: string): boolean {
  if (resolve(a) === resolve(b)) return true;
  const options = { bigint: true, throwIfNoEntry: false } as const;
  const [one, other] = [statSync(a, options), statSync(b, options)];
  return one !== undefined && one.dev === other?.dev && one.ino === other.ino;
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
 * with its sound encoded for delivery. A mix too quiet to normalize is written
 * as an export without loudness is. A plan with no mix has written the export at
 * its original levels (`input` is `output`): the normalized one goes to a file
 * beside it and replaces it.
 */
async function normalizeLoudness(
  input: string,
  output: string,
  targetLufs: number,
  cleanup: Set<string>,
  ffmpeg?: string,
): Promise<LoudnessResult> {
  const inPlace = input === output;
  const measure = await runFfmpeg(buildLoudnormMeasureArgs({ input, targetLufs }), ffmpeg);
  const measured = parseLoudnormJson(measure.stderr);
  if (!measured || measured.inputI < NEAR_SILENT_LUFS) {
    if (!inPlace) await runFfmpeg(buildExportSoundArgs({ input, output }), ffmpeg);
    return {
      targetLufs,
      inputLufs: measured?.inputI ?? null,
      outputLufs: null,
      truePeakDb: null,
      mode: 'skipped',
    };
  }
  // FFmpeg picks the container by the suffix, and takes a leading dot as one, as in `.mp4`.
  const suffix = basename(output).match(/\.[^.]*$/)?.[0] ?? '';
  const normalized = inPlace
    ? join(dirname(output), `.loudnorm-${randomBytes(4).toString('hex')}${suffix}`)
    : output;
  if (inPlace) cleanup.add(normalized);
  const applied = await runFfmpeg(
    buildLoudnormApplyArgs({
      input,
      output: normalized,
      targetLufs,
      measured,
      useExportBitrate: !inPlace,
    }),
    ffmpeg,
  );
  if (inPlace) await rename(normalized, output);
  const after = parseLoudnormJson(applied.stderr);
  return {
    targetLufs,
    inputLufs: measured.inputI,
    outputLufs: after?.outputI ?? null,
    truePeakDb: after?.outputTp ?? null,
    mode: after?.mode ?? measured.mode,
  };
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
 * `compileTimeline` for an export someone asked for. An export replaces its
 * path only once written, past FFmpeg's check that an output isn't its input, so
 * refuse a path one of the timeline's clips reads.
 */
function compileForExport(comp: Composition, ctx: CompileContext): FfmpegPlan {
  const seen = new Set<MediaId>();
  for (const { clipId, mediaId } of mediaInputs(comp)) {
    if (seen.has(mediaId)) continue;
    seen.add(mediaId);
    const info = ctx.media.get(mediaId);
    if (info && isSameFile(info.path, ctx.output)) {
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
      const warnings = exportWarnings(comp);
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
