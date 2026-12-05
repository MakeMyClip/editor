import { basename } from 'node:path';
import { z } from 'zod';
import { fontFamilyFaces, fontFileFor, systemFontDirs } from '../ffmpeg/font.js';

/**
 * The caption fonts the editor recommends, whether each is installed, and
 * where to get it. Reads the system's font folders only: the editor never
 * downloads a font; the user, or their agent with their OK, installs one.
 */

export const FontsInput = z.object({});

export type FontsInputType = z.infer<typeof FontsInput>;

export interface RecommendedFont {
  family: string;
  /** What it suits. */
  use: string;
  /** The official page to download it from. */
  page: string;
  /** The weights captions draw with; each is a static file of its own. */
  weights: number[];
}

/** Free fonts (SIL Open Font License) that make good captions. */
export const RECOMMENDED_FONTS: readonly RecommendedFont[] = [
  {
    family: 'Montserrat',
    use: 'Wide, geometric and heavy: the common short-form caption look. The first pick.',
    page: 'https://fonts.google.com/specimen/Montserrat',
    weights: [700, 800, 900],
  },
  {
    family: 'Noto Sans',
    use: 'Latin, Greek and Cyrillic in one family, for captions in many languages.',
    page: 'https://fonts.google.com/noto/specimen/Noto+Sans',
    weights: [700, 800, 900],
  },
  {
    family: 'Poppins',
    use: 'A rounder geometric sans, for a friendlier look.',
    page: 'https://fonts.google.com/specimen/Poppins',
    weights: [700, 800, 900],
  },
  {
    family: 'Anton',
    use: 'A tall, condensed display face with one weight, for big one-word captions.',
    page: 'https://fonts.google.com/specimen/Anton',
    weights: [400],
  },
];

/** `installed`: a static file for every weight above. `partial`: static
 *  files, but not for every weight. `variable-only`: only a variable file,
 *  which FFmpeg draws at its default weight. `missing`: none. */
export type FontInstallStatus = 'installed' | 'partial' | 'variable-only' | 'missing';

export interface FontStatus extends RecommendedFont {
  status: FontInstallStatus;
  /** The static files found for the weights above. */
  files: { weight: number; path: string }[];
  /** Weights with no static file yet. */
  missingWeights: number[];
}

export interface FontsResult {
  fonts: FontStatus[];
  /** The user's own font folder: the editor finds fonts there, and copying
   *  into it needs no admin rights. */
  installDir: string;
  howToInstall: string;
  /** What text asking for a family that isn't installed is drawn with. */
  fallback: { bold: string; black: string };
}

export async function fonts(
  _input: FontsInputType = {},
  dirs: string[] = systemFontDirs(),
): Promise<FontsResult> {
  const installDir = dirs[0] ?? '';
  const statuses = RECOMMENDED_FONTS.map((font): FontStatus => {
    const faces = fontFamilyFaces(font.family, dirs).filter((f) => !f.isItalic);
    const files = font.weights.flatMap((weight) => {
      const face = faces.find((f) => !f.isVariable && f.weight === weight);
      return face ? [{ weight, path: face.path }] : [];
    });
    const missingWeights = font.weights.filter((w) => !files.some((f) => f.weight === w));
    const status: FontInstallStatus =
      missingWeights.length === 0
        ? 'installed'
        : faces.some((f) => !f.isVariable)
          ? 'partial'
          : faces.some((f) => f.isVariable)
            ? 'variable-only'
            : 'missing';
    return { ...font, status, files, missingWeights };
  });
  const fallbackName = (weight: number): string => {
    const file = fontFileFor('Aa', { always: true, weight });
    return file ? basename(file) : "FFmpeg's default font";
  };
  return {
    fonts: statuses,
    installDir,
    howToInstall:
      `Download the family from its page and unzip it. Copy the static file of each weight ` +
      `(in its "static" folder when it has one, such as Montserrat-Black.ttf) into ${installDir}. ` +
      `A file with "[wght]" or "VariableFont" in its name holds every weight, and FFmpeg draws it at its default weight only.`,
    fallback: { bold: fallbackName(700), black: fallbackName(900) },
  };
}

/** The result as text for a terminal. */
export function formatFontsReport(result: FontsResult): string {
  const lines = result.fonts.map((font) => {
    const state =
      font.status === 'installed'
        ? 'installed'
        : font.status === 'partial'
          ? `partly installed, missing weight ${font.missingWeights.join(', ')}`
          : font.status === 'variable-only'
            ? 'installed as a variable font only: install the static files'
            : 'not installed';
    return `${font.family.padEnd(12)} ${state}\n${' '.repeat(13)}${font.use}\n${' '.repeat(13)}${font.page}`;
  });
  return (
    `${lines.join('\n')}\n\n${result.howToInstall}\n\n` +
    `Text in a family that isn't installed uses ${result.fallback.bold} (bold) or ${result.fallback.black} (black).\n`
  );
}
