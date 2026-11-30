import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { execa } from 'execa';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runFfmpeg } from '../../src/ffmpeg/run.js';
import { buildMcpServer } from '../../src/mcp/server.js';
import { readComposition } from '../../src/timeline/document-store.js';
import { type Transcript, transcriptIdOf, transcriptPath } from '../../src/timeline/transcript.js';

// Runs the real whisper.cpp on synthetic speech. Transcription is optional, so
// this needs a model (MAKEMYCLIP_WHISPER_MODEL) and whisper-cli, and macOS
// `say` to make the speech without committing an audio fixture.
const CAN_RUN = Boolean(process.env.MAKEMYCLIP_WHISPER_MODEL) && process.platform === 'darwin';
const IS_CI = process.env.CI === 'true';

let workspace: string;
let saved: string | undefined;

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'mmc-whisper-'));
  saved = process.env.MAKEMYCLIP_WORKSPACE;
  process.env.MAKEMYCLIP_WORKSPACE = workspace;
});

afterEach(async () => {
  if (saved === undefined) delete process.env.MAKEMYCLIP_WORKSPACE;
  else process.env.MAKEMYCLIP_WORKSPACE = saved;
  await rm(workspace, { recursive: true, force: true });
});

interface ClipTranscript {
  text: string;
  words: { index: number; text: string; startSec: number; endSec: number }[];
}

/** Store `text` as the transcript of `source` (main's first clip), as the
 *  configured model would have made it, one word every 0.3 s from 0.2 s. */
async function storeTranscript(source: string, text: string): Promise<Transcript> {
  const clip = (await readComposition()).tracks[0]?.clips[0];
  if (clip?.kind !== 'media') throw new Error('Expected a media clip first on main.');
  const model = resolve(process.env.MAKEMYCLIP_WHISPER_MODEL ?? '');
  const [file, modelFile] = await Promise.all([stat(source), stat(model)]);
  const transcript: Transcript = {
    version: 1,
    mediaId: clip.mediaId,
    language: 'en',
    source: 'whisper-cpp',
    model: basename(model),
    modelKey: `${model}:${modelFile.size}:${modelFile.mtimeMs}`,
    requestedLanguage: 'auto',
    sourceSize: file.size,
    sourceMtimeMs: file.mtimeMs,
    words: text.split(' ').map((t, i) => ({
      text: t,
      startSec: 0.2 + i * 0.3,
      endSec: 0.45 + i * 0.3,
    })),
  };
  await mkdir(join(workspace, 'transcripts'), { recursive: true });
  await writeFile(transcriptPath(clip.mediaId), JSON.stringify(transcript));
  return transcript;
}

// whisper.cpp takes seconds per clip, well past vitest's 5 s default.
describe.skipIf(!CAN_RUN)(
  'timeline_transcript against real whisper.cpp',
  { timeout: 60_000 },
  () => {
    it("returns a trimmed clip's words on the timeline and reuses the transcript", async () => {
      const speech = join(workspace, 'speech.aiff');
      await execa('say', ['-o', speech, 'Hello there. This is a short test of the editor.']);
      const talk = join(workspace, 'talk.mp4');
      await runFfmpeg([
        ...[
          '-hide_banner',
          '-loglevel',
          'error',
          '-f',
          'lavfi',
          '-i',
          'color=c=black:s=160x120:r=30:d=6',
        ],
        ...[
          '-i',
          speech,
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-shortest',
          talk,
        ],
      ]);

      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const server = buildMcpServer();
      await server.connect(serverTransport);
      const client = new Client({ name: 'test', version: '1.0.0' });
      await client.connect(clientTransport);
      const transcribe = async (): Promise<ClipTranscript> => {
        const result = await client.callTool({
          name: 'timeline_transcript',
          arguments: { clipId: 'c' },
        });
        const content = result.content as { type: string; text?: string }[];
        return JSON.parse(content[0]?.text ?? '{}') as ClipTranscript;
      };
      try {
        // The clip starts 1 s into the source, at timeline 2 s after a 2 s card.
        await client.callTool({
          name: 'timeline_edit',
          arguments: {
            verbs: [
              { verb: 'add_color', durationSec: 2 },
              { verb: 'add_media', id: 'c', path: talk, sourceInSec: 1, sourceOutSec: 4 },
            ],
          },
        });

        const first = await transcribe();
        expect(first.text.toLowerCase()).toContain('test');
        for (const w of first.words) {
          expect(w.startSec).toBeGreaterThanOrEqual(2);
          expect(w.endSec).toBeLessThanOrEqual(5);
        }
        expect(await transcribe()).toEqual(first);
        expect((await readdir(workspace)).filter((f) => f.startsWith('.transcribe'))).toEqual([]);
      } finally {
        await client.close();
        await server.close();
      }
    });
  },
);

// Whether a model hears a repeat in synthetic speech depends on the model
// (base.en drops it), so this stores a transcript with a known repeat for the
// file, as the unit tests do, and checks the edit end to end over MCP. It needs
// FFmpeg but not whisper.cpp: a placeholder model keys the stored transcript,
// and whisper-cli points nowhere, so a transcription instead of reuse fails.
describe.skipIf(!IS_CI)('remove_retakes against a stored transcript', { timeout: 60_000 }, () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(async () => {
    for (const key of ['MAKEMYCLIP_WHISPER_MODEL', 'MAKEMYCLIP_WHISPER_PATH']) {
      savedEnv[key] = process.env[key];
    }
    const model = join(workspace, 'ggml-base.en.bin');
    await writeFile(model, 'placeholder model');
    process.env.MAKEMYCLIP_WHISPER_MODEL = model;
    process.env.MAKEMYCLIP_WHISPER_PATH = join(workspace, 'no-whisper');
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('removes a repeated take as one undoable edit', async () => {
    const talk = join(workspace, 'retake.mp4');
    await runFfmpeg([
      ...['-hide_banner', '-loglevel', 'error'],
      ...['-f', 'lavfi', '-i', 'color=c=black:s=160x120:r=30:d=6'],
      ...['-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000:duration=6'],
      ...['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', talk],
    ]);

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = buildMcpServer();
    await server.connect(serverTransport);
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(clientTransport);
    const call = async <T>(name: string, args: Record<string, unknown>): Promise<T> => {
      const result = await client.callTool({ name, arguments: args });
      const content = result.content as { type: string; text?: string }[];
      return JSON.parse(content[0]?.text ?? '{}') as T;
    };
    try {
      await call('timeline_edit', { verbs: [{ verb: 'add_media', id: 'c', path: talk }] });
      const stored = await storeTranscript(
        talk,
        'So today I want to show, I want to show you how the new editor works.',
      );
      const before = await call<ClipTranscript & { retakes: unknown[]; transcriptId: string }>(
        'timeline_transcript',
        { clipId: 'c' },
      );
      // The stored transcript was used, not a new whisper.cpp run over it.
      expect(before.transcriptId).toBe(transcriptIdOf(stored));
      expect(before.retakes).toHaveLength(1);

      const cut = await call<{
        applied: number;
        document: { tracks: { clips: { id: string }[] }[] };
      }>('timeline_edit', { verbs: [{ verb: 'remove_retakes', clipId: 'c' }] });
      expect(cut.applied).toBe(1);
      const ids = cut.document.tracks[0]?.clips.map((c) => c.id) ?? [];
      const spoken: string[] = [];
      for (const clipId of ids) {
        spoken.push((await call<ClipTranscript>('timeline_transcript', { clipId })).text);
      }
      const text = spoken.join(' ').toLowerCase();
      expect(text.match(/want to show/g)).toHaveLength(1);

      await call('timeline_undo', {});
      const restored = await call<{ tracks: { clips: unknown[] }[] }>('timeline_show', {});
      expect(restored.tracks[0]?.clips).toHaveLength(1);

      // Cut one word by index, sending back the id of the transcript it came from.
      const you = before.words.find((w) => w.text.toLowerCase().startsWith('you'));
      expect(you).toBeDefined();
      const byWord = await call<{ applied: number }>('timeline_edit', {
        verbs: [
          {
            verb: 'cut_words',
            clipId: 'c',
            fromIndex: you?.index,
            toIndex: you?.index,
            transcriptId: before.transcriptId,
          },
        ],
      });
      expect(byWord.applied).toBe(1);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
