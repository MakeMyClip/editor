import { execa } from 'execa';
import { isFfmpegMissing, MissingFfmpegError, resolveFfmpeg } from './run.js';

export interface VideoStream {
  codec: string;
  width: number;
  height: number;
  fps: number;
}

export interface AudioStream {
  codec: string;
  sampleRate: number;
  channels: string;
}

export interface MediaProbe {
  durationSec: number;
  video: VideoStream | null;
  audio: AudioStream | null;
  /** Read by an image demuxer (a PNG, a JPEG), which `-loop` repeats; any other
   *  demuxer rejects that option. */
  isImage: boolean;
}

/**
 * Decode one video frame and the first half second of audio, from the streams
 * ffmpeg picks itself, as the full decode did. `-frames:v 1` also ends cover
 * art, whose single frame would never reach `-t` and keep the audio decoding.
 */
const QUICK_DECODE_ARGS = ['-frames:v', '1', '-t', '0.5'];

/**
 * Probe a media file by invoking ffmpeg with `-f null -` and parsing the
 * structured stderr output. We use ffmpeg rather than ffprobe because
 * ffmpeg-static doesn't bundle ffprobe and the maintained ffprobe wrappers
 * ship stale binaries that drift from our ffmpeg version.
 *
 * Everything parsed here comes from the container header. The decode is cut
 * short: enough for ffmpeg to reject a file with no audio or video stream or
 * one it can't decode, while the cost stays flat however long the file is.
 *
 * LC_ALL=C forces English output so the regexes are stable across user locales.
 */
export async function probe(inputPath: string): Promise<MediaProbe> {
  let { stderr, exitCode } = await decodeForProbe(inputPath, QUICK_DECODE_ARGS);

  // ffmpeg's decode-error limit is a share of the frames read, so damage in
  // the opening frames can fail the short decode of a file that plays. Before
  // rejecting a file ffmpeg could open, decode all of it, as probe always did.
  if (hasFailed(exitCode) && /^Input #0/m.test(stderr)) {
    ({ stderr, exitCode } = await decodeForProbe(inputPath, []));
  }

  // ffmpeg exits non-zero when the input is missing, unreadable, has nothing
  // to decode, or fails to decode. It exits 0 on a valid input even though no
  // output is written.
  if (hasFailed(exitCode)) {
    throw new Error(`ffmpeg probe failed for ${inputPath} (exit ${exitCode}):\n${stderr}`);
  }

  return parseProbeOutput(stderr);
}

async function decodeForProbe(
  inputPath: string,
  limits: string[],
): Promise<{ stderr: string; exitCode?: number | null }> {
  const resolution = resolveFfmpeg();
  const result = await execa(
    resolution.path,
    ['-hide_banner', '-i', inputPath, ...limits, '-f', 'null', '-'],
    {
      reject: false,
      env: { ...process.env, LC_ALL: 'C' },
    },
  );
  if (result.failed && isFfmpegMissing(resolution, result))
    throw new MissingFfmpegError(resolution);
  return result;
}

function hasFailed(exitCode: number | null | undefined): boolean {
  return exitCode !== 0 && exitCode !== null;
}

export function parseProbeOutput(stderr: string): MediaProbe {
  const durationSec = parseDuration(stderr);
  const video = parseVideoStream(stderr);
  return {
    durationSec,
    video,
    audio: parseAudioStream(stderr),
    isImage: isSingleImage(stderr, durationSec, video),
  };
}

/** An image demuxer also reads a numbered sequence, which runs longer than the
 *  one frame (FFmpeg prints hundredths of a second) a single picture lasts. */
function isSingleImage(stderr: string, durationSec: number, video: VideoStream | null): boolean {
  if (!video || !/^Input #0, (?:image2|\w+_pipe),/m.test(stderr)) return false;
  return durationSec === 0 || (video.fps > 0 && durationSec <= 1 / video.fps + 0.005 + 1e-6);
}

function parseDuration(stderr: string): number {
  const m = stderr.match(/Duration:\s*(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/);
  if (!m?.[1] || !m[2] || !m[3]) return 0;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

function parseVideoStream(stderr: string): VideoStream | null {
  for (const line of stderr.split('\n')) {
    if (!/Stream\s+#\d+:\d+/.test(line) || !/\bVideo:/.test(line)) continue;

    const codec = line.match(/Video:\s+([a-z0-9_]+)/i)?.[1];
    // Whole tokens after `Video:`, without a leading zero: the stream id
    // (`[0x1]`) and a codec tag (`0x31637661`, `0x0002`) must not read as a size.
    const dims = line
      .slice(line.search(/\bVideo:/))
      .match(/(?<!\w)([1-9]\d{0,4})x([1-9]\d{0,4})(?!\w)/);
    // fps appears as "30 fps" or "29.97 fps" — take the first match since
    // ffmpeg may also print "tbr" with a similar shape but a different keyword.
    const fps = line.match(/(?:^|[\s,])(\d+(?:\.\d+)?)\s+fps\b/)?.[1];

    if (!codec || !dims?.[1] || !dims[2]) continue;

    return {
      codec,
      width: Number(dims[1]),
      height: Number(dims[2]),
      fps: fps ? Number(fps) : 0,
    };
  }
  return null;
}

function parseAudioStream(stderr: string): AudioStream | null {
  for (const line of stderr.split('\n')) {
    if (!/Stream\s+#\d+:\d+/.test(line) || !/\bAudio:/.test(line)) continue;

    const codec = line.match(/Audio:\s+([a-z0-9_]+)/i)?.[1];
    // Read the layout after the same complete rate token, never a numeric suffix.
    const rate = line.match(
      /(?:^|[\s,])(\d{1,10})\s*Hz\b(?:,\s*((?:mono|stereo|[\d.]+)(?:\([^)]+\))?))?/,
    );

    if (!codec) continue;

    return {
      codec,
      sampleRate: rate ? Number(rate[1]) : 0,
      channels: rate?.[2] ?? 'unknown',
    };
  }
  return null;
}

/**
 * The start timecode a camera wrote into a file (`01:00:00:00`, `;` before the
 * frames for drop-frame), or null when it has none. Reads only the header —
 * ffmpeg exits 1 for want of an output, which is expected here — so it costs
 * no decode, unlike `probe`.
 */
export async function probeTimecode(inputPath: string): Promise<string | null> {
  const resolution = resolveFfmpeg();
  const result = await execa(resolution.path, ['-hide_banner', '-i', inputPath], {
    reject: false,
    env: { ...process.env, LC_ALL: 'C' },
  });
  if (result.failed && isFfmpegMissing(resolution, result))
    throw new MissingFfmpegError(resolution);
  return parseTimecode(result.stderr);
}

export function parseTimecode(stderr: string): string | null {
  return stderr.match(/\btimecode\s*:\s*(\d{2}:\d{2}:\d{2}[:;.]\d{2})/)?.[1] ?? null;
}
