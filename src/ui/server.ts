import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import getPort from 'get-port';
import { type Context, Hono } from 'hono';
import { csrf } from 'hono/csrf';
import open from 'open';
import { ZodError, z } from 'zod';
import { buildThumbnailArgs } from '../ffmpeg/args/preview.js';
import { probe } from '../ffmpeg/probe.js';
import { runFfmpeg } from '../ffmpeg/run.js';
import { appendOp, readSession, SessionCorruptError, snapshotsDir } from '../session/store.js';
import type { SessionEntry } from '../session/types.js';
import {
  buildFrameAtPlan,
  CompileError,
  checkExportable,
  exportWarnings,
} from '../timeline/compile.js';
import { canRedo, canUndo } from '../timeline/doc-op-log.js';
import {
  applyVerbs,
  CompositionConflictError,
  deleteTimeline,
  listTimelines,
  NoTimelineError,
  readComposition,
  readDocOpLog,
  redoDocOp,
  TimelineIdError,
  undoLastDocOp,
} from '../timeline/document-store.js';
import {
  exportInterchange,
  InterchangeError,
  InterchangeFormatSchema,
  interchangeExtension,
} from '../timeline/interchange.js';
import { buildMediaMap } from '../timeline/media-registry.js';
import { CompositionOpError } from '../timeline/ops.js';
import { ReframeError } from '../timeline/reframe.js';
import { compileExport, exportTimelines, runPlan } from '../timeline/run-plan.js';
import { MAIN_TIMELINE, type MediaId, TimelineIdSchema } from '../timeline/schema.js';
import { ShortError } from '../timeline/shorts.js';
import { SilenceAnalysisError } from '../timeline/silence.js';
import { TranscriptError, transcribeClip } from '../timeline/transcript.js';
import { CompositionVerbSchema } from '../timeline/verbs.js';
import { ingest } from '../tools/ingest.js';
import { preview } from '../tools/preview.js';
import { snapshot } from '../tools/snapshot.js';
import { undo } from '../tools/undo.js';
import { TranscriptionUnavailableError } from '../transcribe/whisper.js';
import {
  ensureWorkspace,
  getWorkspace,
  newOutputPath,
  resolveInWorkspace,
  WorkspaceBoundaryError,
} from '../workspace.js';
import {
  clipConfinedMedia,
  confinedMediaMap,
  confinedMediaRefs,
  makeVerbContext,
} from './timeline-tools.js';

/** Errors about the clip or its setup, not the server: silence removal or
 *  transcription can't work on this clip, whisper.cpp isn't set up, a reframe
 *  asks for a size or position that can't be, or a short can't be made. */
function isClipConditionError(err: unknown): boolean {
  return (
    err instanceof ReframeError ||
    err instanceof ShortError ||
    err instanceof SilenceAnalysisError ||
    err instanceof TranscriptError ||
    err instanceof TranscriptionUnavailableError
  );
}

import { isRegisteredTool, TOOL_REGISTRY } from './tool-registry.js';

/** The timeline a `/api/timeline*` request names with `?timeline=` (default
 *  `main`); the middleware has already refused a malformed id. */
function timelineOf(c: Context): string {
  return c.req.query('timeline') ?? MAIN_TIMELINE;
}

/** A timeline that doesn't exist, or a malformed id: `onError` answers 404 or 400. */
function isTimelineError(err: unknown): boolean {
  return err instanceof NoTimelineError || err instanceof TimelineIdError;
}

const HERE = dirname(fileURLToPath(import.meta.url));
// `HERE` resolves to different paths depending on whether we're running
// the bundled `dist/cli.js` (everything is flattened so `HERE === dist/`)
// or the un-bundled `src/ui/server.ts` via tsx (HERE === src/ui/). The
// static UI is built by Vite into `dist/web/` in both cases.
const STATIC_DIR_CANDIDATES = [
  resolve(HERE, 'web'), // bundled cli.js — dist/web/ is alongside cli.js
  resolve(HERE, '../../dist/web'), // tsx src/ui/server.ts — two levels up
];

function findStaticDir(): string | null {
  for (const candidate of STATIC_DIR_CANDIDATES) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost']);

/** Any port is fine: the Vite dev proxy forwards the browser's own Host
 *  (`localhost:5173`). Only the name matters for DNS rebinding. */
function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  try {
    return LOOPBACK_HOSTNAMES.has(new URL(`http://${host}`).hostname);
  } catch {
    return false;
  }
}

/**
 * Parse a single-range `Range: bytes=a-b` header. Returns null for no (or a
 * multi-range) header and for an empty file, which are answered with the whole
 * file, and 'invalid' for a range outside the file.
 */
export function parseRange(
  header: string | undefined,
  size: number,
): [number, number] | null | 'invalid' {
  const m = header?.match(/^bytes=(\d*)-(\d*)$/i);
  // An empty file has no bytes to range over; it is sent whole (and empty).
  if (!m || size === 0) return null;
  const [, a = '', b = ''] = m;
  if (a === '' && b === '') return 'invalid';
  let start: number;
  let end: number;
  if (a === '') {
    start = Math.max(0, size - Number(b));
    end = size - 1;
  } else {
    start = Number(a);
    end = b === '' ? size - 1 : Math.min(Number(b), size - 1);
  }
  if (start >= size || start > end) return 'invalid';
  return [start, end];
}

export interface UiServerOptions {
  /** Preferred port. Auto-picks a free port if this one is taken. */
  port?: number;
  /** If true, open the system browser after the server starts. */
  openBrowser?: boolean;
}

export interface UiServer {
  url: string;
  port: number;
  /** Stop the server (releases the port). */
  stop: () => Promise<void>;
}

/**
 * Resolve an op entry by id for the per-op routes, folding a corrupt session log
 * into a typed result instead of letting `readSession` throw a raw 500.
 */
async function resolveOpEntry(
  opId: string,
): Promise<
  | { kind: 'ok'; entry: SessionEntry }
  | { kind: 'corrupt'; error: SessionCorruptError }
  | { kind: 'notfound' }
> {
  try {
    const session = await readSession();
    const entry = session.entries.find((e) => e.id === opId);
    return entry ? { kind: 'ok', entry } : { kind: 'notfound' };
  } catch (err) {
    if (err instanceof SessionCorruptError) return { kind: 'corrupt', error: err };
    throw err;
  }
}

export async function startUiServer(options: UiServerOptions = {}): Promise<UiServer> {
  const preferredPort = options.port ?? 5573;
  const port = await getPort({ port: [preferredPort, preferredPort + 1, preferredPort + 2] });

  const app = new Hono();

  // ─── API ────────────────────────────────────────────────────────────

  // Keep web pages the user visits from driving the API. A DNS-rebinding page
  // is same-origin to the browser, so only the Host name gives it away;
  // `csrf()` rejects cross-site writes that skip the CORS preflight
  // (text/plain, form, or no Content-Type), which the JSON-parsing handlers
  // would otherwise accept.
  app.use('/api/*', async (c, next) => {
    if (!isLoopbackHost(c.req.header('host'))) {
      return c.json({ error: 'Forbidden: clip ui only answers to 127.0.0.1 or localhost.' }, 403);
    }
    await next();
  });
  app.use('/api/*', csrf());

  app.onError((err, c) => {
    if (err instanceof NoTimelineError) return c.json({ error: err.message }, 404);
    if (err instanceof TimelineIdError) return c.json({ error: err.message }, 400);
    // Otherwise answer as Hono does by default.
    if ('getResponse' in err && typeof err.getResponse === 'function') {
      const res = (err.getResponse as () => Response)();
      return c.newResponse(res.body, res);
    }
    console.error(err);
    return c.text('Internal Server Error', 500);
  });

  app.get('/api/workspace', async (c) => {
    return c.json({ path: getWorkspace() });
  });

  app.get('/api/session', async (c) => {
    try {
      const session = await readSession();
      return c.json(session);
    } catch (err) {
      // A corrupt session.json now surfaces (instead of silently resetting).
      // Translate it into an actionable 409 so the pane shows the path + how to
      // recover rather than a raw 500.
      if (err instanceof SessionCorruptError) {
        return c.json({ error: err.message, path: err.path, corrupt: true }, 409);
      }
      throw err;
    }
  });

  /**
   * List the tools the UI can dispatch via POST. Lets the frontend build
   * a picker without hardcoding the registry on its side.
   */
  app.get('/api/tools', (c) => {
    return c.json({ tools: Object.keys(TOOL_REGISTRY).sort() });
  });

  /**
   * Run a tool. Body is JSON matching the tool's Zod input schema.
   * Validates → calls → appends to session log → returns the result.
   * Zod errors become 400s with structured details; everything else 500.
   */
  app.post('/api/tools/:name', async (c) => {
    const name = c.req.param('name');
    if (!isRegisteredTool(name)) {
      return c.json({ error: `Unknown tool: ${name}` }, 404);
    }
    const entry = TOOL_REGISTRY[name];
    if (!entry) return c.json({ error: `Unknown tool: ${name}` }, 404);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Body must be JSON' }, 400);
    }

    try {
      const validated = entry.schema.parse(body);
      const result = await entry.fn(validated);
      await appendOp({
        tool: name,
        args: body as Record<string, unknown>,
        result: result as Record<string, unknown>,
      });
      return c.json(result);
    } catch (err) {
      if (err instanceof ZodError) {
        return c.json({ error: 'Validation failed', issues: err.issues }, 400);
      }
      if (err instanceof WorkspaceBoundaryError) return c.json({ error: err.message }, 403);
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, 500);
    }
  });

  // ─── Timeline document (op-aware, undoable) ───────────────────────

  // Every /api/timeline route works on the timeline `?timeline=` names: `main`
  // when it names none, or a short.
  app.use('/api/timeline/*', async (c, next) => {
    const id = c.req.query('timeline') ?? MAIN_TIMELINE;
    if (!TimelineIdSchema.safeParse(id).success) {
      return c.json({ error: `Invalid timeline id "${id}".` }, 400);
    }
    await next();
  });

  /** GET /api/timeline — the timeline's composition document. */
  app.get('/api/timeline', async (c) => {
    return c.json({ document: await readComposition(timelineOf(c)) });
  });

  /**
   * POST /api/timeline/verbs — apply editing verbs to the document as ONE
   * undoable change (the same op-aware path the agent and CLI use). Body:
   * `{ verbs: CompositionVerb[] }`.
   */
  app.post('/api/timeline/verbs', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Body must be JSON' }, 400);
    }
    try {
      const verbs = z
        .array(CompositionVerbSchema)
        .min(1)
        .parse((body as { verbs?: unknown }).verbs);
      const { doc, ops, warnings } = await applyVerbs(verbs, makeVerbContext(), timelineOf(c));
      return c.json({ applied: ops.length, document: doc, warnings });
    } catch (err) {
      if (isTimelineError(err)) throw err;
      if (err instanceof ZodError) {
        return c.json({ error: 'Validation failed', issues: err.issues }, 400);
      }
      // A lost write race is retriable (409); a stale/bad clip reference, or a clip
      // silence removal or transcription can't work on, is a client condition
      // (422) — neither is a server fault.
      if (err instanceof WorkspaceBoundaryError) return c.json({ error: err.message }, 403);
      if (err instanceof CompositionConflictError) return c.json({ error: err.message }, 409);
      if (err instanceof CompositionOpError) return c.json({ error: err.message }, 422);
      if (isClipConditionError(err)) return c.json({ error: (err as Error).message }, 422);
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, 500);
    }
  });

  /**
   * GET /api/timeline/transcript/:clipId — the clip's words on the timeline and
   * any repeated takes, transcribing its source with the local whisper.cpp on
   * first use (optional; 422 with the setup steps when it isn't set up).
   */
  app.get('/api/timeline/transcript/:clipId', async (c) => {
    try {
      const comp = await readComposition(timelineOf(c));
      const clipId = c.req.param('clipId');
      return c.json(await transcribeClip(comp, clipId, await clipConfinedMedia(comp, clipId)));
    } catch (err) {
      if (isTimelineError(err)) throw err;
      if (err instanceof WorkspaceBoundaryError) return c.json({ error: err.message }, 403);
      if (isClipConditionError(err)) return c.json({ error: (err as Error).message }, 422);
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, 500);
    }
  });

  /**
   * GET /api/timeline/exportable — dry-run the export compiler (pure, no FFmpeg)
   * to report whether the document can render and, if not, the blocking reasons.
   * The viewer surfaces this so a not-yet-renderable doc reads as such, not broken.
   */
  app.get('/api/timeline/exportable', async (c) => {
    const comp = await readComposition(timelineOf(c));
    const media = await buildMediaMap();
    return c.json(checkExportable(comp, media, getWorkspace()));
  });

  /**
   * GET /api/timeline/frame?at=<sec> — the composited frame at <sec>, rendered
   * through the REAL export compiler (buildFrameAtPlan) so the preview can't
   * diverge from the export. Returns image/jpeg; 422 with the reason when the doc
   * can't render a frame there (gap, past the end, an unsupported clip).
   */
  app.get('/api/timeline/frame', async (c) => {
    const atSec = Number(c.req.query('at') ?? '0');
    if (Number.isNaN(atSec)) return c.json({ error: 'at must be a number' }, 400);
    const output = newOutputPath('timeline-frame', 'jpg');
    // Per-request tag so this preview's intermediate segments can't collide with
    // a concurrent export's — both run unsynchronized `ffmpeg -y` in the workspace.
    const tag = `frame-${randomBytes(4).toString('hex')}`;
    try {
      const comp = await readComposition(timelineOf(c));
      const media = await confinedMediaMap(comp);
      const plan = buildFrameAtPlan(comp, { media, dir: getWorkspace(), output, tag }, atSec);
      const result = await runPlan(plan);
      const jpeg = await readFile(result.output);
      await unlink(result.output).catch(() => {}); // transient preview frame
      return c.body(jpeg, 200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
    } catch (err) {
      await unlink(output).catch(() => {});
      if (isTimelineError(err)) throw err;
      if (err instanceof WorkspaceBoundaryError) return c.json({ error: err.message }, 403);
      if (err instanceof CompileError) return c.json({ error: err.message }, 422);
      // Not a document problem — a transient render failure (e.g. an FFmpeg
      // hiccup). Surface it as retryable instead of leaking a raw 500.
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, 503);
    }
  });

  /**
   * GET /api/media/thumb?mediaId=&t=&h= — a single small still from a SOURCE media
   * file (not the composited timeline), for the timeline filmstrip. Each thumb is
   * keyed by (mediaId, t, h) and cached under the workspace, so the row of frames a
   * clip shows is generated once and then served from disk. Cheap: one fast
   * input-seek frame extract per cache miss.
   */
  app.get('/api/media/thumb', async (c) => {
    const mediaId = c.req.query('mediaId') ?? '';
    const t = Number(c.req.query('t') ?? '0');
    const h = Math.min(Math.max(Math.round(Number(c.req.query('h') ?? '48')), 16), 240);
    if (!mediaId || Number.isNaN(t) || t < 0)
      return c.json({ error: 'mediaId and t≥0 required' }, 400);

    const thumbsDir = resolve(getWorkspace(), '.thumbs');
    const safeKey = `${mediaId}-${t.toFixed(2)}-${h}`.replace(/[^\w.-]/g, '_');
    const out = resolve(thumbsDir, `${safeKey}.jpg`);

    const serve = async () =>
      c.body(await readFile(out), 200, {
        'Content-Type': 'image/jpeg',
        'Cache-Control': 'public, max-age=31536000, immutable',
      });

    // Cache hit — the file's existence means this mediaId was already validated.
    if (existsSync(out)) return serve();

    const info = (await buildMediaMap()).get(mediaId as MediaId);
    if (!info) return c.json({ error: `Unknown media: ${mediaId}` }, 404);
    try {
      await mkdir(thumbsDir, { recursive: true });
      // Generate to a unique temp path then atomically rename, so concurrent
      // requests for the same thumb never serve a half-written file.
      const tmp = resolve(thumbsDir, `${safeKey}.${randomBytes(4).toString('hex')}.tmp.jpg`);
      await runFfmpeg(buildThumbnailArgs({ input: info.path, output: tmp, atSec: t, height: h }));
      await rename(tmp, out);
      return serve();
    } catch (err) {
      // A non-thumbnailable source (e.g. audio-only) or a transient FFmpeg failure
      // — the clip just falls back to its gradient block. Clean error, not a 500.
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, 422);
    }
  });

  /**
   * POST /api/timeline/export — compile the whole document to a rendered file and
   * log it to the session so it appears under Media and is playable. Returns the
   * op id + output path. With `{ format: 'fcpxml' | 'xmeml' }` it writes an editor
   * project instead (optionally to `output`, confined to the workspace) and
   * returns its files and notes; a project isn't playable, so it isn't logged.
   */
  app.post('/api/timeline/export', async (c) => {
    const parsed = z
      .object({
        format: z.union([z.literal('mp4'), InterchangeFormatSchema]).default('mp4'),
        output: z.string().min(1).optional(),
      })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: 'Validation failed', issues: parsed.error.issues }, 400);
    }
    const { format, output } = parsed.data;
    const timeline = timelineOf(c);
    if (format !== 'mp4') {
      try {
        const target = output
          ? resolveInWorkspace(output)
          : newOutputPath('timeline-export', interchangeExtension(format));
        const comp = await readComposition(timeline);
        const result = await exportInterchange(comp, await confinedMediaRefs(comp), {
          format,
          output: target,
          confine: resolveInWorkspace,
        });
        return c.json({
          format,
          output: target,
          files: result.files.map((f) => f.path),
          durationSec: result.durationSec,
          notes: result.notes,
        });
      } catch (err) {
        if (isTimelineError(err)) throw err;
        if (err instanceof WorkspaceBoundaryError) return c.json({ error: err.message }, 403);
        if (err instanceof InterchangeError) return c.json({ error: err.message }, 422);
        const message = err instanceof Error ? err.message : String(err);
        return c.json({ error: message }, 500);
      }
    }
    const comp = await readComposition(timeline);
    try {
      const media = await confinedMediaMap(comp);
      const target = output ? resolveInWorkspace(output) : newOutputPath('timeline-export', 'mp4');
      const plan = compileExport(comp, media, target);
      const result = await runPlan(plan);
      const loudness = result.loudness ? { loudness: result.loudness } : {};
      const entry = await appendOp({
        tool: 'timeline_export',
        args: { timeline, rev: comp.rev },
        result: { path: result.output, durationSec: plan.durationSec, ...loudness },
      });
      const warnings = exportWarnings(comp);
      return c.json({
        id: entry.id,
        output: result.output,
        durationSec: plan.durationSec,
        ...loudness,
        ...(warnings.length > 0 ? { warnings } : {}),
      });
    } catch (err) {
      if (err instanceof WorkspaceBoundaryError) return c.json({ error: err.message }, 403);
      if (err instanceof CompileError) return c.json({ error: err.message }, 422);
      // A render failure (not a bad document) — clean retryable error, not a raw 500.
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, 503);
    }
  });

  /**
   * POST /api/timeline/undo — undo the most recent document edit (op-log). With
   * `?rev=`, 409 when the timeline is no longer at that revision, so an edit the
   * caller hasn't seen stays.
   */
  app.post('/api/timeline/undo', async (c) => {
    const rev = z.coerce.number().int().min(0).optional().safeParse(c.req.query('rev'));
    if (!rev.success) return c.json({ error: 'rev must be a whole number.' }, 400);
    try {
      const { undone, label, doc } = await undoLastDocOp(timelineOf(c), { expectedRev: rev.data });
      return c.json({ undone, label: label ?? null, document: doc });
    } catch (err) {
      if (err instanceof CompositionConflictError) return c.json({ error: err.message }, 409);
      throw err;
    }
  });

  /** POST /api/timeline/redo — redo the most recently undone document edit. */
  app.post('/api/timeline/redo', async (c) => {
    const { redone, label, doc } = await redoDocOp(timelineOf(c));
    return c.json({ redone, label: label ?? null, document: doc });
  });

  /** GET /api/timeline/history — undo/redo availability for the doc op-log. */
  app.get('/api/timeline/history', async (c) => {
    const log = await readDocOpLog(timelineOf(c));
    return c.json({
      canUndo: canUndo(log),
      canRedo: canRedo(log),
    });
  });

  // ─── The workspace's timelines: main and every short ──────────────

  /** GET /api/timelines — main first, then every short, with its shape. */
  app.get('/api/timelines', async (c) => {
    try {
      return c.json({ timelines: await listTimelines() });
    } catch (err) {
      if (err instanceof WorkspaceBoundaryError) return c.json({ error: err.message }, 403);
      throw err;
    }
  });

  /** DELETE /api/timelines/:id — remove a short and its undo history. Main can't go. */
  app.delete('/api/timelines/:id', async (c) => {
    const id = c.req.param('id');
    try {
      await deleteTimeline(id);
      return c.json({ deleted: id });
    } catch (err) {
      if (err instanceof WorkspaceBoundaryError) return c.json({ error: err.message }, 403);
      throw err;
    }
  });

  /**
   * POST /api/timelines/export — render every short, one at a time, to
   * `shorts-<hex>/<id>.mp4` in the workspace, and log each to the session so it
   * shows under Media. A short that can't render is reported with its error.
   */
  app.post('/api/timelines/export', async (c) => {
    try {
      const shorts = (await listTimelines()).map((t) => t.id).filter((id) => id !== MAIN_TIMELINE);
      if (shorts.length === 0) {
        return c.json({ error: 'No shorts to export yet. Make one from the transcript.' }, 422);
      }
      const dir = resolve(getWorkspace(), `shorts-${randomBytes(4).toString('hex')}`);
      const exported = [];
      for (const result of await exportTimelines(shorts, dir, confinedMediaMap)) {
        if ('error' in result) {
          exported.push(result);
          continue;
        }
        const { timeline, rev, output, durationSec, loudness } = result;
        const entry = await appendOp({
          tool: 'timeline_export',
          args: { timeline, rev },
          result: { path: output, durationSec, ...(loudness ? { loudness } : {}) },
        });
        exported.push({ ...result, id: entry.id });
      }
      return c.json({ dir, exported });
    } catch (err) {
      if (err instanceof WorkspaceBoundaryError) return c.json({ error: err.message }, 403);
      throw err;
    }
  });

  /**
   * Session safety endpoints. These intentionally live outside the
   * /api/tools/:name registry because snapshot/undo are meta-operations on
   * the session log itself — they shouldn't appear as ops *in* the log.
   */

  /** POST /api/session/snapshot — body: { label?: string }. */
  app.post('/api/session/snapshot', async (c) => {
    let body: { label?: unknown };
    try {
      body = (await c.req.json()) as { label?: unknown };
    } catch {
      body = {};
    }
    const label = typeof body.label === 'string' && body.label.length > 0 ? body.label : undefined;
    try {
      const result = await snapshot({ label });
      return c.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, 400);
    }
  });

  /**
   * POST /api/session/undo — body: { snapshotLabel?: string }. Pops the
   * last op when label is absent, or restores the named snapshot otherwise.
   */
  app.post('/api/session/undo', async (c) => {
    let body: { snapshotLabel?: unknown };
    try {
      body = (await c.req.json()) as { snapshotLabel?: unknown };
    } catch {
      body = {};
    }
    const snapshotLabel =
      typeof body.snapshotLabel === 'string' && body.snapshotLabel.length > 0
        ? body.snapshotLabel
        : undefined;
    try {
      const result = await undo({ snapshotLabel });
      return c.json(result);
    } catch (err) {
      // A corrupt snapshot is a recoverable bad-input condition, not a server
      // fault — surface it as a 409 with the path, like the other read paths.
      if (err instanceof SessionCorruptError) {
        return c.json({ error: err.message, path: err.path, corrupt: true }, 409);
      }
      const message = err instanceof Error ? err.message : String(err);
      // "nothing to undo" / "snapshot not found" → 400, server faults → 500.
      const status = /empty|nothing|not found/i.test(message) ? 400 : 500;
      return c.json({ error: message }, status);
    }
  });

  /**
   * GET /api/session/snapshots — list of available labels. We just read the
   * filenames; reading each file to count entries would be wasted I/O for
   * the header dropdown's purposes.
   */
  app.get('/api/session/snapshots', async (c) => {
    const dir = snapshotsDir();
    if (!existsSync(dir)) return c.json({ snapshots: [] });
    const files = await readdir(dir);
    const labels = files
      .filter((f) => f.endsWith('.json'))
      .map((f) => f.replace(/\.json$/, ''))
      .sort();
    return c.json({ snapshots: labels });
  });

  // ─── Duration probe (Timeline scrub slider) ───────────────────────

  // In-memory cache: session entries are append-only and clip files don't
  // change, so a duration we measured once stays valid for the lifetime
  // of the server.
  const durationCache = new Map<string, number>();

  /**
   * GET /api/duration/:opId — { durationSec } for the op's playable file.
   * Used by the Timeline scrub slider so each card knows its range.
   */
  app.get('/api/duration/:opId', async (c) => {
    const opId = c.req.param('opId');
    const resolved = await resolveOpEntry(opId);
    if (resolved.kind === 'corrupt') {
      return c.json(
        { error: resolved.error.message, path: resolved.error.path, corrupt: true },
        409,
      );
    }
    if (resolved.kind === 'notfound') return c.json({ error: `No op ${opId}` }, 404);
    const entry = resolved.entry;

    let path: string | null;
    try {
      path = confinedPlayablePathOf(entry, c.req.query('part'));
    } catch (err) {
      if (err instanceof WorkspaceBoundaryError) return c.json({ error: err.message }, 403);
      throw err;
    }
    // Answered from the cache only after the check, so a file swapped for a
    // link out of the workspace after its first probe is refused too.
    const cacheKey = `${opId}#${c.req.query('part') ?? ''}`;
    const cached = durationCache.get(cacheKey);
    if (cached !== undefined) return c.json({ durationSec: cached });
    if (!path || !existsSync(path)) {
      return c.json({ error: `No playable path for op ${opId}` }, 404);
    }
    try {
      const probed = await probe(path);
      durationCache.set(cacheKey, probed.durationSec);
      return c.json({ durationSec: probed.durationSec });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, 500);
    }
  });

  /**
   * Drag-drop / Browse upload. Streams each file into `<workspace>/imports/`
   * under a uniquified name, runs `ingest` to probe + register it, and
   * appends one session entry per file — mirroring exactly what
   * `clip ingest <path>` does. Returns the new entries so the UI can refresh
   * without waiting for the next poll.
   *
   * Filename safety: we take only `basename(file.name)` (no traversal),
   * replace any remaining separators with underscores, and prefix with 4
   * random hex bytes so concurrent uploads of the same name don't collide.
   */
  app.post('/api/import', async (c) => {
    let body: Record<string, unknown>;
    try {
      body = await c.req.parseBody({ all: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: `Could not parse upload: ${message}` }, 400);
    }

    // Accept either repeated `files` (preferred) or a single `file` key.
    const raw = body.files ?? body.file;
    const files: File[] = (Array.isArray(raw) ? raw : [raw]).filter(
      (f): f is File => f instanceof File,
    );
    if (files.length === 0) {
      return c.json(
        { error: 'No files in upload — expected multipart field "files" or "file".' },
        400,
      );
    }

    const workspace = await ensureWorkspace();
    const importsDir = resolve(workspace, 'imports');
    await mkdir(importsDir, { recursive: true });

    const imported: Array<{ entry: unknown; originalName: string; path: string }> = [];
    try {
      for (const file of files) {
        const safeBase = basename(file.name).replace(/[/\\]/g, '_') || 'upload';
        const id = randomBytes(4).toString('hex');
        const destPath = resolve(importsDir, `${id}-${safeBase}`);

        // Stream the upload to disk so multi-GB screen recordings don't sit
        // in memory. `Readable.fromWeb` adapts the web ReadableStream that
        // File.stream() returns into a Node stream `pipeline` can drive.
        const nodeStream = Readable.fromWeb(
          file.stream() as Parameters<typeof Readable.fromWeb>[0],
        );
        await pipeline(nodeStream, createWriteStream(destPath));

        const result = await ingest({ path: destPath });
        const entry = await appendOp({
          tool: 'ingest',
          args: { path: destPath },
          result: result as unknown as Record<string, unknown>,
        });
        imported.push({ entry, originalName: file.name, path: destPath });
      }
      return c.json({ imported });
    } catch (err) {
      // Partial-success is possible — earlier files are already on disk and
      // logged. Surface the failing filename so the user knows where it broke.
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message, imported }, 500);
    }
  });

  /**
   * Pull the on-disk path out of an op result, accounting for the different
   * shapes each tool produces. Ingest hides its file under `result.ref.path`;
   * split has two halves (we play the first); most others use `result.path`.
   */
  function playablePathOf(
    entry: { tool: string; result: Record<string, unknown> },
    part: string | undefined,
  ): string | null {
    if (entry.tool === 'ingest') {
      const ref = entry.result.ref as { path?: unknown } | undefined;
      return typeof ref?.path === 'string' ? ref.path : null;
    }
    if (typeof entry.result.path === 'string') return entry.result.path;
    const half = part === 'after' ? entry.result.after : entry.result.before;
    return typeof half === 'string' ? half : null;
  }

  /**
   * The op's playable file, confined to the workspace; `part` picks a split's
   * second half with `after` (default the first). A CLI run can record a
   * path outside it, and a recorded file can later be swapped for a link out of
   * it. Checked before the file is stat'ed, so a refusal doesn't reveal whether
   * an outside file exists. Throws `WorkspaceBoundaryError`.
   */
  function confinedPlayablePathOf(
    entry: { tool: string; result: Record<string, unknown> },
    part: string | undefined,
  ): string | null {
    const path = playablePathOf(entry, part);
    return path === null ? null : resolveInWorkspace(path);
  }

  /**
   * Stream the output file recorded under an op. The path comes from
   * `session.json`, never from the client, and is re-checked against the
   * workspace, so the server serves no file outside it, even though it's
   * localhost-only.
   */
  app.get('/api/output/:opId', async (c) => {
    const opId = c.req.param('opId');
    const resolved = await resolveOpEntry(opId);
    if (resolved.kind === 'corrupt') return c.text(resolved.error.message, 409);
    if (resolved.kind === 'notfound') return c.text(`No op ${opId}`, 404);
    const entry = resolved.entry;

    let path: string | null;
    try {
      path = confinedPlayablePathOf(entry, c.req.query('part'));
    } catch (err) {
      if (err instanceof WorkspaceBoundaryError) {
        // The op player says which reason, so it goes out as data.
        return c.json({ error: err.message, reason: err.reason, detail: err.detail }, 403);
      }
      throw err;
    }
    if (!path) return c.text(`Op ${opId} has no playable output`, 404);
    if (!existsSync(path)) return c.text(`Output file missing: ${path}`, 410);

    const { size } = await stat(path);
    const ext = path.split('.').pop()?.toLowerCase() ?? 'bin';
    const mime =
      ext === 'mp4' || ext === 'mov'
        ? 'video/mp4'
        : ext === 'webm'
          ? 'video/webm'
          : ext === 'jpg' || ext === 'jpeg'
            ? 'image/jpeg'
            : ext === 'png'
              ? 'image/png'
              : 'application/octet-stream';

    // Our exports keep the mp4 index at the end, so a player without ranges
    // downloads the whole file before the first frame. Ranges apply to GET
    // only. `If-Range` asks for the range only if the file is unchanged, which
    // this route can't check, so such a request gets the whole file.
    const isHead = c.req.method === 'HEAD';
    const range =
      isHead || c.req.header('if-range') ? null : parseRange(c.req.header('range'), size);
    if (range === 'invalid') {
      return c.body(null, 416, { 'Content-Range': `bytes */${size}` });
    }
    const [start, end] = range ?? [0, size - 1];
    const headers: Record<string, string> = {
      'Content-Type': mime,
      'Accept-Ranges': 'bytes',
      'Content-Length': String(end - start + 1),
    };
    if (range) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    const status = range ? 206 : 200;
    // A HEAD reply has no body; opening the file for it would leave it open.
    if (isHead) return c.body(null, status, headers);
    // No range means the whole file, which also covers an empty one (end -1).
    // The signal closes the file when the player drops the request.
    const body = Readable.toWeb(
      createReadStream(path, {
        ...(range ? { start, end } : {}),
        signal: c.req.raw.signal,
      }),
    ) as ReadableStream;
    return c.body(body, status, headers);
  });

  /**
   * Generate a preview thumbnail for an op's output and return the JPEG.
   * We re-call our `preview` tool — it's already idempotent for the same
   * input + timecode, and the JPEG lives in the workspace afterward.
   */
  app.get('/api/preview/:opId', async (c) => {
    const opId = c.req.param('opId');
    const atSec = Number(c.req.query('atSec') ?? '0');

    const resolved = await resolveOpEntry(opId);
    if (resolved.kind === 'corrupt') return c.text(resolved.error.message, 409);
    if (resolved.kind === 'notfound') return c.text(`No op ${opId}`, 404);
    const entry = resolved.entry;

    let path: string | null;
    try {
      path = confinedPlayablePathOf(entry, c.req.query('part'));
    } catch (err) {
      if (err instanceof WorkspaceBoundaryError) return c.text(err.message, 403);
      throw err;
    }
    if (!path || !existsSync(path)) return c.text(`No preview-able output for op ${opId}`, 404);

    const { path: jpegPath } = await preview({ input: path, atSec });
    const { createReadStream } = await import('node:fs');
    const { size } = await stat(jpegPath);
    const nodeStream = createReadStream(jpegPath);
    const webStream = new ReadableStream({
      start(controller) {
        nodeStream.on('data', (chunk) => controller.enqueue(chunk as Uint8Array));
        nodeStream.on('end', () => controller.close());
        nodeStream.on('error', (err) => controller.error(err));
      },
      cancel() {
        nodeStream.destroy();
      },
    });
    return new Response(webStream, {
      headers: { 'Content-Type': 'image/jpeg', 'Content-Length': String(size) },
    });
  });

  // ─── Static (built React app) ──────────────────────────────────────

  const staticDir = findStaticDir();
  if (staticDir) {
    app.use(
      '*',
      serveStatic({
        root: staticDir,
        // Hono's serveStatic expects a relative root; we pass absolute via path resolver.
        rewriteRequestPath: (path) => path,
      }),
    );
    // SPA fallback: any non-asset path should serve index.html so React Router (if added later) works.
    app.get('*', async (c) => {
      const { readFile } = await import('node:fs/promises');
      try {
        const html = await readFile(resolve(staticDir, 'index.html'), 'utf-8');
        return c.html(html);
      } catch {
        return c.text('UI assets not built. Run `pnpm build` first.', 500);
      }
    });
  } else {
    app.get('*', (c) =>
      c.text(
        'UI assets not found. Run `pnpm build` in the editor package (or `pnpm dev:ui` for dev).',
        500,
      ),
    );
  }

  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port });
  const url = `http://127.0.0.1:${port}`;

  if (options.openBrowser !== false) {
    // Don't block server startup on browser-open failures (e.g. headless env).
    open(url).catch(() => undefined);
  }

  return {
    url,
    port,
    stop: () =>
      new Promise<void>((resolveStop) => {
        server.close(() => resolveStop());
        // An open page polls on its connection, which would keep close() waiting.
        if ('closeAllConnections' in server) server.closeAllConnections();
      }),
  };
}
