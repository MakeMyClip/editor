/**
 * Two-pass EBU R128 loudness normalization with FFmpeg's `loudnorm`: a measure
 * pass reads the file's integrated loudness, true peak and loudness range, and
 * an apply pass feeds those back so the gain is one linear change where it can
 * be (loudnorm falls back to dynamic when the range is 0 or too wide, or the
 * gain would break the true-peak ceiling).
 */

/** The sound of a finished export: AAC at a bitrate that holds speech and
 *  music, 48 kHz. Timeline export and the loudness pass both end with it. */
export const EXPORT_AUDIO_ENCODE = ['-c:a', 'aac', '-b:a', '192k', '-ar', '48000'] as const;

/** True-peak ceiling, dBTP: below 0 so lossy encoding doesn't clip. */
export const TRUE_PEAK_DB = -1.5;
/** Loudness range target, LU. Both passes use it: the measured `target_offset`
 *  is only valid for the targets it was measured with. A wider measured range
 *  makes loudnorm go dynamic, which still lands near the target. */
const LRA_TARGET = 11;

export interface LoudnormMeasurement {
  inputI: number;
  inputTp: number;
  inputLra: number;
  inputThresh: number;
  targetOffset: number;
  outputI: number;
  outputTp: number;
  mode: 'linear' | 'dynamic';
}

/** Measure the first audio stream; the JSON lands on stderr. */
export function buildLoudnormMeasureArgs(a: { input: string; targetLufs: number }): string[] {
  return [
    '-hide_banner',
    '-nostats',
    '-i',
    a.input,
    '-map',
    '0:a:0',
    '-af',
    `loudnorm=I=${a.targetLufs}:TP=${TRUE_PEAK_DB}:LRA=${LRA_TARGET}:print_format=json`,
    '-f',
    'null',
    '-',
  ];
}

/**
 * Normalize with the measured values. The video stream is copied, not
 * re-encoded; audio is encoded at 48 kHz (loudnorm works at 192 kHz inside).
 */
export function buildLoudnormApplyArgs(a: {
  input: string;
  output: string;
  targetLufs: number;
  measured: LoudnormMeasurement;
  /** Use the delivery bitrate when encoding the timeline mix for the first time. */
  useExportBitrate?: boolean;
}): string[] {
  const m = a.measured;
  // Float PCM can preserve boosted samples above full scale. FFmpeg bounds
  // the measured values accepted as options, even when running dynamically.
  const isAboveRange = m.inputI > 0 || m.inputThresh > 0 || m.inputTp > 99;
  const filter = [
    `loudnorm=I=${a.targetLufs}`,
    `TP=${TRUE_PEAK_DB}`,
    `LRA=${LRA_TARGET}`,
    `measured_I=${Math.min(m.inputI, 0)}`,
    `measured_TP=${Math.min(m.inputTp, 99)}`,
    `measured_LRA=${m.inputLra}`,
    `measured_thresh=${Math.min(m.inputThresh, 0)}`,
    `offset=${m.targetOffset}`,
    `linear=${!isAboveRange}`,
    'print_format=json',
  ].join(':');
  return [
    '-hide_banner',
    '-nostats',
    '-y',
    '-i',
    a.input,
    '-map',
    '0:v:0',
    '-map',
    '0:a:0',
    '-c:v',
    'copy',
    '-af',
    filter,
    ...(a.useExportBitrate ? EXPORT_AUDIO_ENCODE : ['-c:a', 'aac', '-ar', '48000']),
    a.output,
  ];
}

/** The loudness pass when there is nothing to normalize: the video copied and
 *  the sound encoded as `EXPORT_AUDIO_ENCODE`, unchanged. */
export function buildExportSoundArgs(a: { input: string; output: string }): string[] {
  return [
    ...['-hide_banner', '-nostats', '-y', '-i', a.input],
    ...['-map', '0:v:0', '-map', '0:a:0', '-c:v', 'copy'],
    ...EXPORT_AUDIO_ENCODE,
    a.output,
  ];
}

const FIELDS = {
  inputI: 'input_i',
  inputTp: 'input_tp',
  inputLra: 'input_lra',
  inputThresh: 'input_thresh',
  targetOffset: 'target_offset',
  outputI: 'output_i',
  outputTp: 'output_tp',
} as const;

/**
 * Read loudnorm's JSON block from FFmpeg's stderr. FFmpeg 6 prints it at the
 * very end and 7 before its final status lines, so find the block that holds
 * `input_i` rather than taking the last one. Values are strings; `-inf` (silent
 * or too short to measure) parses to null, as does stderr with no block.
 */
export function parseLoudnormJson(stderr: string): LoudnormMeasurement | null {
  // Scan each flat block once, even when stderr contains repeated field names.
  let measurement: string | undefined;
  for (const [block] of stderr.matchAll(/\{[^{}]*\}/g)) {
    if (/"input_i"\s*:/.test(block)) {
      measurement = block;
      break;
    }
  }
  if (!measurement) return null;
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(measurement) as Record<string, unknown>;
  } catch {
    return null;
  }
  const out: Partial<LoudnormMeasurement> = {};
  for (const [key, field] of Object.entries(FIELDS) as [keyof typeof FIELDS, string][]) {
    const value = Number(raw[field]);
    if (!Number.isFinite(value)) return null;
    out[key] = value;
  }
  out.mode = raw.normalization_type === 'linear' ? 'linear' : 'dynamic';
  return out as LoudnormMeasurement;
}
