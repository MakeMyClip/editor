import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { quoteFilterArg } from '../ffmpeg/escape.js';
import { runFfmpeg } from '../ffmpeg/run.js';
import type { Transcript } from '../timeline/transcript.js';

/**
 * Synthetic talking videos: a drawn figure, a tone while each line is said, and
 * words timed evenly over it. They stand in for a real recording and its
 * whisper.cpp transcript, so nothing here needs footage, a model or the network.
 */

/** The figure is drawn at fixed pixels, so every recording has this size. */
export const FOOTAGE = { width: 1080, height: 1920, fps: 30 } as const;

export interface SpokenLine {
  text: string;
  fromSec: number;
  toSec: number;
}

type Rgb = [number, number, number];

export interface SyntheticSpeaker {
  file: string;
  lengthSec: number;
  lines: readonly SpokenLine[];
  /** Background top and bottom colors and the figure's x, so two speakers tell apart. */
  look: { top: Rgb; bottom: Rgb; faceX: number };
  /** Tone pitch in Hz. */
  pitch: number;
}

export function spokenWords(line: SpokenLine): Transcript['words'] {
  const list = line.text.split(' ');
  const step = (line.toSec - line.fromSec) / list.length;
  return list.map((text, i) => ({
    text,
    startSec: Math.round((line.fromSec + i * step) * 100) / 100,
    endSec: Math.round((line.fromSec + (i + 1) * step - 0.04) * 100) / 100,
  }));
}

/** A figure on a gradient: a face with eyes over a body, on a faint grid. */
function figureFilter({ top, bottom, faceX }: SyntheticSpeaker['look']): string {
  const channel = (i: 0 | 1 | 2, skin: number, eye: number, body: number): string => {
    const eyes = `lte(hypot(X-${faceX - 42},Y-610),13)+lte(hypot(X-${faceX + 42},Y-610),13)`;
    const face = `lte(hypot(X-${faceX},Y-640),150)`;
    const torso = `lte(pow((X-${faceX})/390,2)+pow((Y-1520)/640,2),1)`;
    const sky = `${top[i]}+${bottom[i] - top[i]}*Y/H`;
    return quoteFilterArg(`if(${eyes},${eye},if(${face},${skin},if(${torso},${body},${sky})))`);
  };
  return [
    `geq=r=${channel(0, 232, 28, 38)}:g=${channel(1, 186, 28, 48)}:b=${channel(2, 142, 32, 66)}`,
    'drawgrid=w=90:h=90:t=2:c=white@0.06',
  ].join(',');
}

/** Record `speaker` into `dir` and return the video's path. */
export async function recordSpeaker(speaker: SyntheticSpeaker, dir: string): Promise<string> {
  const { width, height, fps } = FOOTAGE;
  const still = join(dir, `${speaker.file}.png`);
  await runFfmpeg([
    ...['-hide_banner', '-loglevel', 'error', '-y'],
    ...['-f', 'lavfi', '-i', `color=c=black:s=${width}x${height}:d=1`],
    ...['-vf', figureFilter(speaker.look), '-frames:v', '1', still],
  ]);
  const spoken = speaker.lines
    .map(({ fromSec, toSec }) => `between(t\\,${fromSec}\\,${toSec})`)
    .join('+');
  const path = join(dir, speaker.file);
  await runFfmpeg([
    ...['-hide_banner', '-loglevel', 'error', '-y'],
    ...['-loop', '1', '-framerate', String(fps), '-t', String(speaker.lengthSec), '-i', still],
    ...[
      '-f',
      'lavfi',
      '-i',
      `aevalsrc=0.3*sin(2*PI*${speaker.pitch}*t)*(${spoken}):s=48000:c=stereo:d=${speaker.lengthSec}`,
    ],
    ...['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', path],
  ]);
  await rm(still, { force: true });
  return path;
}
