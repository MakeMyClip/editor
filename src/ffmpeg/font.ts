import {
  closeSync,
  type Dirent,
  fstatSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, join } from 'node:path';

/**
 * Pick a font file for text FFmpeg's default font may not cover. drawtext
 * draws every character from one font and has no per-glyph fallback, so text
 * outside Latin (Cyrillic, CJK, …) needs a font that has all of its glyphs;
 * the wrong one draws empty boxes. Fonts come from the system or from
 * `MAKEMYCLIP_FALLBACK_FONT`; nothing is downloaded. Each candidate's
 * character map is read once per process and checked against the text.
 *
 * Captions ask for a file even for Latin text: each drawtext without one asks
 * fontconfig for the default font, about a quarter second per caption with a
 * Homebrew FFmpeg, while a file loads in milliseconds.
 */

/** Thrown when no available font has every glyph the text needs. */
export class MissingFontError extends Error {
  /** The characters no font has; empty when each has one but no one font has them all. */
  readonly missing: string;
  /** Each font's name, with up to 12 of the characters first found in it and
   *  how many more there are, when `missing` is empty. */
  constructor(missing: string, spread: [font: string, chars: string, more: number][] = []) {
    super(
      missing === '' && spread.length > 1
        ? `The characters need different fonts: ${listSpread(spread)}, but none of the fonts ` +
            'tried has all of the text, and drawtext draws a text from one font. Set ' +
            'MAKEMYCLIP_FALLBACK_FONT to a .ttf, .otf or .ttc file that has every character ' +
            'of the text (or style it with a family that does).'
        : `No font on this system has glyphs for "${missing}". Install one that does ` +
            '(for Chinese, Japanese or Korean, Noto Sans CJK: `sudo apt install fonts-noto-cjk` on ' +
            'Debian or Ubuntu), or set MAKEMYCLIP_FALLBACK_FONT to a .ttf, .otf or .ttc file that has them.',
    );
    this.name = 'MissingFontError';
    this.missing = missing;
  }
}

/** `Arial has "Привет" and KefaIII has "ሰላም"`. */
function listSpread(spread: [font: string, chars: string, more: number][]): string {
  const parts = spread.map(
    ([font, chars, more]) => `${font} has "${chars}"${more > 0 ? ` (and ${more} more)` : ''}`,
  );
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts.join('');
}

/** Latin, Latin-1 and general punctuation: what text rendered without a font
 *  file has always used, so that text keeps FFmpeg's default font. */
function usesDefaultFont(text: string): boolean {
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp > 0xff && (cp < 0x2000 || cp > 0x206f)) return false;
  }
  return true;
}

/** Broad-coverage fonts first, so mixed text lands in one font. */
function systemFonts(): string[] {
  switch (process.platform) {
    case 'darwin':
      return [
        '/System/Library/Fonts/Supplemental/Arial.ttf',
        '/System/Library/Fonts/Supplemental/Arial Unicode.ttf',
        '/Library/Fonts/Arial Unicode.ttf',
        '/System/Library/Fonts/Hiragino Sans GB.ttc',
        '/System/Library/Fonts/ヒラギノ角ゴシック W3.ttc',
        '/System/Library/Fonts/AppleSDGothicNeo.ttc',
        '/System/Library/Fonts/Supplemental/Songti.ttc',
      ];
    case 'win32': {
      const dir = join(process.env.WINDIR ?? 'C:\\Windows', 'Fonts');
      return [
        'arial.ttf',
        'segoeui.ttf',
        'msyh.ttc',
        'YuGothM.ttc',
        'malgun.ttf',
        'simsun.ttc',
      ].map((f) => join(dir, f));
    }
    default:
      return [
        '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
        '/usr/share/fonts/TTF/DejaVuSans.ttf',
        '/usr/share/fonts/dejavu-sans-fonts/DejaVuSans.ttf',
        '/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf',
        '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
        '/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc',
        '/usr/share/fonts/google-noto-cjk/NotoSansCJK-Regular.ttc',
        '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc',
        '/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf',
      ];
  }
}

/** The fonts tried in order: `MAKEMYCLIP_FALLBACK_FONT`, then the system's. */
export function fallbackFontCandidates(): string[] {
  const explicit = process.env.MAKEMYCLIP_FALLBACK_FONT;
  return explicit ? [explicit, ...systemFonts()] : systemFonts();
}

/** The family and weight a text style asks for. */
export interface FontChoice {
  /** An installed family to draw with, such as `Montserrat`, when it has the glyphs. */
  family?: string;
  /** 100 (thin) to 900 (black): picks the family's nearest weight, and from
   *  600 up falls back on the system's bold or black before its regular fonts. */
  weight?: number;
}

export interface FontOptions extends FontChoice {
  /** Return a file for Latin text too (when one is installed), not just
   *  for the text FFmpeg's default font may lack. */
  always?: boolean;
  /** The fonts to fall back on, in place of the system's (its heavy ones too). */
  candidates?: string[];
  /** Where `family` is looked for, in place of the system's font folders. */
  fontDirs?: string[];
}

/**
 * The font file to draw `text` with: `family` at the nearest weight when it is
 * installed and covers every character, else the first fallback that does.
 * Latin text gets undefined (FFmpeg's default font) unless `always`, a family
 * or a bold weight asks for a file, and falls back to it when no candidate is
 * readable. Throws `MissingFontError` when no font has the glyphs of other text.
 */
export function fontFileFor(text: string, opts: FontOptions = {}): string | undefined {
  const file = fontPicker(opts)(text);
  if (file !== null) return file;
  const needed = [...new Set(text)].map((ch) => ch.codePointAt(0) ?? 0).filter(isDrawn);
  throw missingFontError(needed, fontCandidates(opts));
}

/**
 * `fontFileFor` for many texts in one style, such as every line a caption
 * plan measures: the fonts to try are found once, each one's character map
 * is read at most once, on first need, and the first font with each
 * character is remembered. Null where `fontFileFor` throws `MissingFontError`.
 * A font installed or changed while the picker is in use isn't seen, so make
 * one per plan.
 */
export function fontPicker(opts: FontOptions = {}): (text: string) => string | undefined | null {
  const weight = opts.weight ?? REGULAR_WEIGHT;
  const isStyled = opts.family !== undefined || weight >= BOLD_WEIGHT;
  let candidates: string[] | undefined;
  const maps: (Coverage | null)[] = [];
  const mapOf = (paths: string[], i: number): Coverage | null => {
    while (maps.length <= i) maps.push(coverageOf(paths[maps.length] as string));
    return maps[i] ?? null;
  };
  // The index of the first font with each character (the count of fonts
  // when none has it), or -1 for a character no font needs.
  const firstFonts = new Map<number, number>();
  const firstFontOf = (paths: string[], cp: number): number => {
    let i = firstFonts.get(cp);
    if (i === undefined) {
      i = 0;
      if (!isDrawn(cp)) i = -1;
      else while (i < paths.length && !mapOf(paths, i)?.(cp)) i++;
      firstFonts.set(cp, i);
    }
    return i;
  };
  return (text) => {
    const latin = usesDefaultFont(text);
    if (latin && !opts.always && !isStyled) return undefined;
    candidates ??= fontCandidates(opts);
    const paths = candidates;
    // No font before the latest first font of any character has them all;
    // when every character first appears in that one, it is the answer.
    let from = -1;
    let isSplit = false;
    for (const ch of text) {
      const first = firstFontOf(paths, ch.codePointAt(0) ?? 0);
      if (first < 0 || first === from) continue;
      if (from >= 0) isSplit = true;
      from = Math.max(from, first);
    }
    let found = Math.max(from, 0);
    if (isSplit) {
      const needed = [...text].map((ch) => ch.codePointAt(0) ?? 0).filter(isDrawn);
      while (found < paths.length && !needed.every((cp) => mapOf(paths, found)?.(cp))) found++;
    } else if (from < 0) {
      while (found < paths.length && !mapOf(paths, found)) found++;
    }
    if (found < paths.length) return paths[found];
    return latin ? undefined : null;
  };
}

/** The fonts tried in order: the family's file, then the fallbacks. */
function fontCandidates(opts: FontOptions): string[] {
  const weight = opts.weight ?? REGULAR_WEIGHT;
  const requested = opts.family ? familyFontFile(opts.family, weight, opts.fontDirs) : undefined;
  return [
    ...(requested ? [requested] : []),
    ...(opts.candidates ?? [...heavyFallbacks(weight), ...fallbackFontCandidates()]),
  ];
}

/** Why no one candidate draws the `needed` characters: the ones no font has,
 *  or, when each has one, the fonts they're shared out between. */
function missingFontError(needed: number[], candidates: string[]): MissingFontError {
  const maps = candidates.map((p) => coverageOf(p));
  const owners = needed.map((cp) => maps.findIndex((covers) => covers?.(cp)));
  const missing = needed.filter((_, i) => owners[i] === -1);
  if (missing.length > 0) {
    return new MissingFontError(String.fromCodePoint(...missing.slice(0, 12)));
  }
  // Each character starts with the first font that has it, and the fonts
  // are narrowed until none drops out: a character every named font has
  // doesn't split the text, so it isn't named, and a font whose characters
  // other named fonts all have hands each to one of them, so the text splits
  // into fewer parts.
  const named = new Set(owners);
  for (;;) {
    const fonts = [...named];
    const groups = new Map<number, number[]>();
    needed.forEach((cp, i) => {
      if (fonts.every((f) => maps[f]?.(cp))) return;
      const owner = owners[i] as number;
      const group = groups.get(owner);
      if (group) group.push(cp);
      else groups.set(owner, [cp]);
    });
    const elsewhere = (f: number, cp: number): number | undefined =>
      fonts.find((g) => g !== f && maps[g]?.(cp));
    const giver = fonts.find((f) =>
      (groups.get(f) ?? []).every((cp) => elsewhere(f, cp) !== undefined),
    );
    if (giver !== undefined) {
      needed.forEach((cp, i) => {
        if (owners[i] === giver) owners[i] = elsewhere(giver, cp) as number;
      });
      named.delete(giver);
    } else {
      // Two files with one name are told apart by their paths.
      const names = fonts.map((f) => fontName(candidates[f] as string));
      return new MissingFontError(
        '',
        [...groups].map(([f, cps]) => {
          const name = fontName(candidates[f] as string);
          const label = names.indexOf(name) === names.lastIndexOf(name) ? name : candidates[f];
          // The characters no other named font has come first: they're why it's named.
          const own = cps.filter((cp) => elsewhere(f, cp) === undefined);
          const shared = cps.filter((cp) => elsewhere(f, cp) !== undefined);
          return [
            label as string,
            String.fromCodePoint(...[...own, ...shared].slice(0, 12)),
            Math.max(cps.length - 12, 0),
          ];
        }),
      );
    }
  }
}

/**
 * What drawing `texts` in `face` won't give as asked, each naming the font
 * used instead: a family that isn't installed (or only as a variable font), a
 * weight it has no file for, or text it has no glyphs for. Empty when the
 * family draws all of it, or none is asked for.
 */
export function fontFamilyNotes(
  face: FontChoice,
  texts: string[],
  opts: Pick<FontOptions, 'candidates' | 'fontDirs'> = {},
): string[] {
  const { family } = face;
  if (!family) return [];
  const weight = face.weight ?? REGULAR_WEIGHT;
  const familyFile = familyFontFile(family, weight, opts.fontDirs);
  const pick = fontPicker({ ...opts, always: true, family, weight });
  const others = new Set<string>();
  for (const text of new Set(texts)) {
    const file = pick(text);
    // Export refuses the text and names the missing glyphs itself.
    if (file === null) continue;
    if (file === undefined || file !== familyFile)
      others.add(file ? fontName(file) : "FFmpeg's default font");
  }
  const used = [...others].join(' or ') || 'a system font';
  if (!familyFile) {
    const isVariable = fontFamilyFaces(family, opts.fontDirs).some((f) => f.isVariable);
    return [
      isVariable
        ? `${family} is installed only as a variable font, which FFmpeg draws at its default weight, so the text uses ${used}. Install its static files, one per weight; \`clip fonts\` says where to get them.`
        : `${family} isn't installed, so the text uses ${used}. \`clip fonts\` lists recommended fonts and where to get them.`,
    ];
  }
  const notes: string[] = [];
  const drawn = fontFaceOf(familyFile)?.weight ?? weight;
  if (drawn !== weight) {
    notes.push(
      extname(familyFile).toLowerCase() === '.ttc'
        ? `FFmpeg draws only the first font of a collection (${basename(familyFile)}), so ${family} is drawn at weight ${drawn}, not ${weight}.`
        : `No ${family} file at weight ${weight} was found, so the text uses ${fontName(familyFile)} (weight ${drawn}).`,
    );
  }
  if (others.size > 0) {
    notes.push(`${family} has no glyphs for some of the text, so that text uses ${used}.`);
  }
  return notes;
}

function fontName(file: string): string {
  return basename(file, extname(file));
}

const REGULAR_WEIGHT = 400;
const BOLD_WEIGHT = 600;
const BLACK_WEIGHT = 800;

/** System fonts heavy enough to stand in for a bold or black family that
 *  isn't installed. */
function heavyFallbacks(weight: number): string[] {
  if (weight < BOLD_WEIGHT) return [];
  const isBlack = weight >= BLACK_WEIGHT;
  switch (process.platform) {
    case 'darwin': {
      const dir = '/System/Library/Fonts/Supplemental';
      return [...(isBlack ? [join(dir, 'Arial Black.ttf')] : []), join(dir, 'Arial Bold.ttf')];
    }
    case 'win32': {
      const dir = join(process.env.WINDIR ?? 'C:\\Windows', 'Fonts');
      return [...(isBlack ? [join(dir, 'ariblk.ttf')] : []), join(dir, 'arialbd.ttf')];
    }
    default:
      return [
        '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
        '/usr/share/fonts/TTF/DejaVuSans-Bold.ttf',
        '/usr/share/fonts/dejavu-sans-fonts/DejaVuSans-Bold.ttf',
      ];
  }
}

/** The folders fonts get installed in: the user's own first (no admin rights
 *  needed), then the system's. */
export function systemFontDirs(): string[] {
  const home = homedir();
  switch (process.platform) {
    case 'darwin':
      return [join(home, 'Library', 'Fonts'), '/Library/Fonts', '/System/Library/Fonts'];
    case 'win32': {
      const local = process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local');
      return [
        join(local, 'Microsoft', 'Windows', 'Fonts'),
        join(process.env.WINDIR ?? 'C:\\Windows', 'Fonts'),
      ];
    }
    default:
      return [
        join(home, '.local', 'share', 'fonts'),
        join(home, '.fonts'),
        '/usr/local/share/fonts',
        '/usr/share/fonts',
      ];
  }
}

/** One installed font file, as its `name`, `OS/2` and `fvar` tables describe it. */
export interface FontFace {
  path: string;
  /** The typographic family (`Montserrat`), without the weight a static
   *  file's older family name carries (`Montserrat Black`). */
  family: string;
  /** 100 (thin) to 900 (black). */
  weight: number;
  isItalic: boolean;
  /** One file holding a range of weights. drawtext opens its default
   *  instance and has no way to pick another, so it can't serve a weight. */
  isVariable: boolean;
}

/**
 * The installed files of `family`. Fonts are found by file name (the family
 * followed by weight and style words, as font downloads and OS packages name
 * them: `Montserrat-Black.ttf`, `NotoSans-Bold.ttf`, `Arial Black.ttf`) and
 * then kept only when the family inside the file matches, so a reading of
 * every font on the system is never needed.
 */
export function fontFamilyFaces(family: string, dirs: string[] = systemFontDirs()): FontFace[] {
  const key = familyKey(family);
  if (!key) return [];
  // Caption planning asks once per candidate line, so the answer is kept
  // until a folder the scan walked, or a file it found, changes: installing
  // or replacing a font updates the mtime of the folder or file. Checked at
  // most once a second, as a deep folder tree takes a while to stat.
  const cacheKey = `${key}\n${dirs.join('\n')}`;
  const cached = familyCache.get(cacheKey);
  const now = Date.now();
  if (cached && now - cached.checkedAt < FAMILY_RECHECK_MS) return cached.faces;
  if (cached && stampOf(cached.watched) === cached.stamp) {
    cached.checkedAt = now;
    return cached.faces;
  }
  const walked: string[] = [];
  const faces = scanFamily(key, dirs, walked);
  const watched = [...walked, ...faces.map((f) => f.path)];
  familyCache.set(cacheKey, { faces, watched, stamp: stampOf(watched), checkedAt: now });
  return faces;
}

const FAMILY_RECHECK_MS = 1000;

const familyCache = new Map<
  string,
  { faces: FontFace[]; watched: string[]; stamp: string; checkedAt: number }
>();

function stampOf(paths: string[]): string {
  return paths.map(mtimeOf).join(',');
}

function mtimeOf(dir: string): string {
  try {
    return String(statSync(dir).mtimeMs);
  } catch {
    return '-';
  }
}

function scanFamily(key: string, dirs: string[], walked: string[]): FontFace[] {
  const seen = new Set<string>();
  const faces: FontFace[] = [];
  for (const dir of dirs) {
    for (const path of fontFilesIn(dir, FONT_DIR_DEPTH, walked)) {
      if (seen.has(path) || !isNamedFor(basename(path), key)) continue;
      seen.add(path);
      const face = fontFaceOf(path);
      if (face && familyKey(face.family) === key) faces.push(face);
    }
  }
  return faces;
}

/** The upright static file of `family` nearest `weight`: on a tie the heavier
 *  one from 500 up and the lighter one below, as CSS matches weights. */
export function familyFontFile(
  family: string,
  weight: number = REGULAR_WEIGHT,
  dirs?: string[],
): string | undefined {
  let best: FontFace | undefined;
  for (const face of fontFamilyFaces(family, dirs)) {
    if (face.isItalic || face.isVariable) continue;
    if (!best) {
      best = face;
      continue;
    }
    const gap = Math.abs(face.weight - weight);
    const bestGap = Math.abs(best.weight - weight);
    const isTieWin =
      gap === bestGap && (weight >= 500 ? face.weight > best.weight : face.weight < best.weight);
    if (gap < bestGap || isTieWin) best = face;
  }
  return best?.path;
}

/** Folder levels walked below a font folder: Linux packages nest fonts in
 *  `/usr/share/fonts/truetype/<package>/`. */
const FONT_DIR_DEPTH = 3;

/** The font files under `dir`, adding each folder read to `walked`. */
function fontFilesIn(dir: string, depth: number, walked: string[]): string[] {
  // A missing folder is watched too, so creating it shows up.
  walked.push(dir);
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return depth > 0 ? fontFilesIn(path, depth - 1, walked) : [];
    return /\.(ttf|otf|ttc)$/i.test(entry.name) ? [path] : [];
  });
}

/** Lowercase letters and digits only, so `Noto Sans`, `NotoSans` and `noto-sans` match. */
function familyKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** Words a font file name adds after its family: weights, slants and the
 *  axis tags of a variable font (`Montserrat[wght].ttf`,
 *  `NotoSans-VariableFont_wdth,wght.ttf`). */
const STYLE_WORDS =
  /^(thin|hairline|extralight|ultralight|light|regular|normal|book|medium|semibold|demibold|bold|extrabold|ultrabold|black|heavy|italic|oblique|variablefont|wght|wdth|opsz|slnt|ital)*$/;

function isNamedFor(file: string, key: string): boolean {
  const stem = familyKey(file.slice(0, file.length - extname(file).length));
  return stem.startsWith(key) && STYLE_WORDS.test(stem.slice(key.length));
}

/** A cached face, with the file size and mtime it was read from. */
interface CachedFace {
  size: number;
  mtimeMs: number;
  face: FontFace | null;
}

const faceCache = new Map<string, CachedFace>();

function fontFaceOf(path: string): FontFace | null {
  let size: number;
  let mtimeMs: number;
  try {
    const stat = statSync(path);
    size = stat.size;
    mtimeMs = stat.mtimeMs;
  } catch {
    return null;
  }
  const cached = faceCache.get(path);
  if (cached && cached.size === size && cached.mtimeMs === mtimeMs) return cached.face;
  let face: FontFace | null;
  try {
    face = readFontFace(path);
  } catch {
    face = null;
  }
  faceCache.set(path, { size, mtimeMs, face });
  return face;
}

/**
 * Read a font's family, weight and style: the typographic family (name 16)
 * or else the family (name 1), from the Windows names in US English when
 * there are some; the weight class and italic bit from `OS/2` (else the
 * `head` style bits); variable when it has an `fvar` table. Null when the
 * font has no family name.
 */
export function readFontFace(path: string): FontFace | null {
  return withFontFile(path, (font) => {
    const name = font.table('name');
    if (!name) return null;
    const family = parseFamilyName(font.read(name, 0, name.length));
    if (!family) return null;
    const os2 = font.table('OS/2');
    const head = font.table('head');
    let weight = REGULAR_WEIGHT;
    let isItalic = false;
    if (os2 && os2.length >= 64) {
      weight = font.read(os2, 4, 2).readUInt16BE(0) || REGULAR_WEIGHT;
      isItalic = (font.read(os2, 62, 2).readUInt16BE(0) & 1) !== 0;
    } else if (head && head.length >= 46) {
      const macStyle = font.read(head, 44, 2).readUInt16BE(0);
      weight = macStyle & 1 ? 700 : REGULAR_WEIGHT;
      isItalic = (macStyle & 2) !== 0;
    }
    return { path, family, weight, isItalic, isVariable: font.table('fvar') !== undefined };
  });
}

/** The family from a `name` table: name 16 before name 1, Windows US English
 *  before other Windows names, and Windows before Mac Roman. */
export function parseFamilyName(table: Buffer): string | null {
  if (table.length < 6) return null;
  const count = table.readUInt16BE(2);
  const strings = table.readUInt16BE(4);
  let best: { rank: number; text: string } | null = null;
  for (let i = 0; i < count; i++) {
    const at = 6 + i * 12;
    if (at + 12 > table.length) break;
    const platform = table.readUInt16BE(at);
    const encoding = table.readUInt16BE(at + 2);
    const language = table.readUInt16BE(at + 4);
    const nameId = table.readUInt16BE(at + 6);
    const length = table.readUInt16BE(at + 8);
    const offset = strings + table.readUInt16BE(at + 10);
    if ((nameId !== 1 && nameId !== 16) || offset + length > table.length) continue;
    const bytes = table.subarray(offset, offset + length);
    let text: string;
    let rank = nameId === 16 ? 0 : 10;
    if (platform === 3 && (encoding === 1 || encoding === 10) && length % 2 === 0) {
      text = Buffer.from(bytes).swap16().toString('utf16le');
      rank += language === 0x409 ? 0 : 1;
    } else if (platform === 1 && encoding === 0) {
      text = bytes.toString('latin1');
      rank += 2;
    } else continue;
    if (text && (!best || rank < best.rank)) best = { rank, text };
  }
  return best?.text.trim() || null;
}

/** Spaces, format characters and variation selectors (the U+FE0F in ♥️) draw
 *  nothing of their own, so no font needs them. */
export function isInvisible(cp: number): boolean {
  return /[\p{White_Space}\p{Cf}\p{Variation_Selector}]/u.test(String.fromCodePoint(cp));
}

/** Whether a font must have a glyph for the character. */
function isDrawn(cp: number): boolean {
  return cp > 0x20 && !isInvisible(cp);
}

type Coverage = (codePoint: number) => boolean;

/** A cached character map, with the file size and mtime it was read from. */
interface CachedCoverage {
  size: number;
  mtimeMs: number;
  covers: Coverage | null;
}

const coverageCache = new Map<string, CachedCoverage>();

/**
 * The font's character map as a lookup, or null when it can't be read. One
 * entry per path: the size and mtime are recorded with it, and a font that
 * changed on disk is re-read instead of serving stale tables. A missing file
 * is looked for again next time, so a font installed while `clip ui` or
 * `clip mcp` runs is picked up.
 */
function coverageOf(path: string): Coverage | null {
  let size: number;
  let mtimeMs: number;
  try {
    const stat = statSync(path);
    size = stat.size;
    mtimeMs = stat.mtimeMs;
  } catch {
    return null;
  }
  const cached = coverageCache.get(path);
  if (cached && cached.size === size && cached.mtimeMs === mtimeMs) {
    return cached.covers;
  }
  let covers: Coverage | null;
  try {
    covers = readCoverage(path);
  } catch {
    covers = null;
  }
  coverageCache.set(path, { size, mtimeMs, covers });
  return covers;
}

/**
 * Read the `cmap` of a TrueType/OpenType font, or of the first font in a
 * collection (.ttc): drawtext opens face 0. Uses the full-Unicode subtable
 * (format 12) when there is one, else the BMP one (format 4).
 */
export function readCoverage(path: string): Coverage | null {
  return withFontFile(path, (font) => {
    const cmap = font.table('cmap');
    return cmap ? parseCmap(font.read(cmap, 0, cmap.length)) : null;
  });
}

interface FontTable {
  offset: number;
  length: number;
}

/** A font's table directory and a reader for the tables it lists. */
interface FontFile {
  /** Where the table sits in the file, or undefined when the font has none. */
  table(tag: string): FontTable | undefined;
  /** `length` bytes from `at` into a table. */
  read(table: FontTable, at: number, length: number): Buffer;
}

/**
 * Open a TrueType/OpenType font, or the first font in a collection (.ttc):
 * drawtext opens face 0. A damaged directory can claim any offset or length,
 * so before anything is allocated, a read checks that its table lies inside
 * the file and that it stays inside its table, and throws when either fails.
 */
function withFontFile<T>(path: string, use: (font: FontFile) => T): T {
  const damaged = (): Error => new Error(`Damaged or truncated font file: ${path}`);
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const read = (offset: number, length: number): Buffer => {
      if (offset + length > size) throw damaged();
      const buf = Buffer.alloc(length);
      const n = readSync(fd, buf, 0, length, offset);
      if (n < length) throw damaged();
      return buf;
    };
    const fontOffset = read(0, 4).toString('latin1') === 'ttcf' ? read(12, 4).readUInt32BE(0) : 0;
    const numTables = read(fontOffset + 4, 2).readUInt16BE(0);
    const dir = read(fontOffset + 12, numTables * 16);
    const tables = new Map<string, FontTable>();
    for (let i = 0; i < numTables; i++) {
      const tag = dir.toString('latin1', i * 16, i * 16 + 4);
      if (tables.has(tag)) continue;
      tables.set(tag, {
        offset: dir.readUInt32BE(i * 16 + 8),
        length: dir.readUInt32BE(i * 16 + 12),
      });
    }
    return use({
      table: (tag) => tables.get(tag),
      read: (table, at, length) => {
        if (table.offset + table.length > size || at + length > table.length) throw damaged();
        return read(table.offset + at, length);
      },
    });
  } finally {
    closeSync(fd);
  }
}

/** A glyph's advance width in em, or undefined when the font has no glyph
 *  for the code point. */
export type GlyphWidths = (codePoint: number) => number | undefined;

/** A cached advance-width lookup, with the file size and mtime it was read from. */
interface CachedGlyphWidths {
  size: number;
  mtimeMs: number;
  widths: GlyphWidths | null;
}

const glyphWidthsCache = new Map<string, CachedGlyphWidths>();

/**
 * The advance widths of a TrueType/OpenType font, or of the first font in a
 * collection (.ttc), as a lookup in em — or null when the file can't be read
 * or has no metrics tables. Advances come from `hmtx` via the `cmap` glyph
 * ids, divided by the `head` units per em; glyphs past the last `hhea`
 * metric reuse its advance, as the format specifies.
 */
export function glyphWidthsOf(path: string): GlyphWidths | null {
  let size: number;
  let mtimeMs: number;
  try {
    const stat = statSync(path);
    size = stat.size;
    mtimeMs = stat.mtimeMs;
  } catch {
    return null;
  }
  const cached = glyphWidthsCache.get(path);
  if (cached && cached.size === size && cached.mtimeMs === mtimeMs) {
    return cached.widths;
  }
  let widths: GlyphWidths | null;
  try {
    widths = readGlyphWidths(path);
  } catch {
    widths = null;
  }
  glyphWidthsCache.set(path, { size, mtimeMs, widths });
  return widths;
}

function readGlyphWidths(path: string): GlyphWidths | null {
  return withFontFile(path, (font) => {
    const cmap = font.table('cmap');
    const head = font.table('head');
    const hhea = font.table('hhea');
    const hmtx = font.table('hmtx');
    if (!cmap || !head || !hhea || !hmtx) return null;
    const unitsPerEm = font.read(head, 18, 2).readUInt16BE(0);
    const numMetrics = font.read(hhea, 34, 2).readUInt16BE(0);
    if (unitsPerEm === 0 || numMetrics === 0 || hmtx.length < numMetrics * 4) return null;
    const glyphId = parseCmapGlyphIds(font.read(cmap, 0, cmap.length));
    if (glyphId === null) return null;
    // The advances only: past them hmtx holds side bearings, which widths don't need.
    const advances = font.read(hmtx, 0, numMetrics * 4);
    const lastAdvance = advances.readUInt16BE((numMetrics - 1) * 4);
    // Caption planning re-measures each line as it grows, so the same code
    // points are looked up again and again; remember them instead of
    // walking the character map each time.
    const seen = new Map<number, number | undefined>();
    return (cp) => {
      if (seen.has(cp)) return seen.get(cp);
      const gid = glyphId(cp);
      if (gid === 0) {
        seen.set(cp, undefined);
        return undefined;
      }
      const advance = gid < numMetrics ? advances.readUInt16BE(gid * 4) : lastAdvance;
      const em = advance / unitsPerEm;
      seen.set(cp, em);
      return em;
    };
  });
}

export interface GlyphVerticalBounds {
  ascent: number;
  descent: number;
}

export type GlyphVerticalBoundsLookup = (codePoint: number) => GlyphVerticalBounds | undefined;

interface CachedGlyphBounds {
  size: number;
  mtimeMs: number;
  bounds: GlyphVerticalBoundsLookup | null;
}

const glyphBoundsCache = new Map<string, CachedGlyphBounds>();

/** Vertical ink bounds in em from the first face's TrueType outlines. */
export function glyphVerticalBoundsOf(path: string): GlyphVerticalBoundsLookup | null {
  let size: number;
  let mtimeMs: number;
  try {
    const stat = statSync(path);
    size = stat.size;
    mtimeMs = stat.mtimeMs;
  } catch {
    return null;
  }
  const cached = glyphBoundsCache.get(path);
  if (cached && cached.size === size && cached.mtimeMs === mtimeMs) return cached.bounds;

  let bounds: GlyphVerticalBoundsLookup | null;
  try {
    bounds = readGlyphVerticalBounds(path);
  } catch {
    bounds = null;
  }
  glyphBoundsCache.set(path, { size, mtimeMs, bounds });
  return bounds;
}

function readGlyphVerticalBounds(path: string): GlyphVerticalBoundsLookup | null {
  return withFontFile(path, (font) => {
    const cmap = font.table('cmap');
    const head = font.table('head');
    const glyf = font.table('glyf');
    const loca = font.table('loca');
    const maxp = font.table('maxp');
    if (!cmap || !head || !glyf || !loca || !maxp) return null;
    const unitsPerEm = font.read(head, 18, 2).readUInt16BE(0);
    const locationFormat = font.read(head, 50, 2).readInt16BE(0);
    if (unitsPerEm === 0 || (locationFormat !== 0 && locationFormat !== 1)) return null;
    const glyphId = parseCmapGlyphIds(font.read(cmap, 0, cmap.length));
    if (!glyphId) return null;

    const count = font.read(maxp, 4, 2).readUInt16BE(0);
    const locations = font.read(loca, 0, (count + 1) * (locationFormat === 0 ? 2 : 4));
    const offsetOf = (gid: number): number =>
      locationFormat === 0 ? 2 * locations.readUInt16BE(gid * 2) : locations.readUInt32BE(gid * 4);
    const outlines = font.read(glyf, 0, offsetOf(count));
    // Keep only the header bounds in the cache. They include composite accents.
    const vertical = new Int16Array(count * 2);
    for (let gid = 1; gid < count; gid++) {
      const start = offsetOf(gid);
      const end = offsetOf(gid + 1);
      if (start === end) continue;
      if (end - start < 10 || end > outlines.length) return null;
      const yMin = outlines.readInt16BE(start + 4);
      const yMax = outlines.readInt16BE(start + 8);
      if (yMin > yMax) return null;
      vertical[gid * 2] = yMin;
      vertical[gid * 2 + 1] = yMax;
    }
    return (cp) => {
      const gid = glyphId(cp);
      if (gid <= 0 || gid >= count) return undefined;
      const yMin = vertical[gid * 2] ?? 0;
      const yMax = vertical[gid * 2 + 1] ?? 0;
      return { ascent: Math.max(0, yMax) / unitsPerEm, descent: Math.max(0, -yMin) / unitsPerEm };
    };
  });
}

/** How far above and below the baseline a font's ascender and descender
 *  lines sit, in em, from its `hhea` table; null when the file can't be read. */
export function fontLineMetricsOf(path: string): { ascent: number; descent: number } | null {
  try {
    return withFontFile(path, (font) => {
      const head = font.table('head');
      const hhea = font.table('hhea');
      if (!head || !hhea) return null;
      const unitsPerEm = font.read(head, 18, 2).readUInt16BE(0);
      if (unitsPerEm === 0) return null;
      const lines = font.read(hhea, 4, 4);
      return {
        ascent: lines.readInt16BE(0) / unitsPerEm,
        descent: -lines.readInt16BE(2) / unitsPerEm,
      };
    });
  } catch {
    return null;
  }
}

/** A Unicode subtable of a `cmap` table as a lookup (formats 12 and 4). */
export function parseCmap(cmap: Buffer): Coverage | null {
  const sub = unicodeSubtable(cmap);
  if (sub === null) return null;
  return sub.format === 12 ? format12(cmap, sub.offset) : format4Lookup(cmap, sub.offset);
}

/** A code point's glyph id (0 when the font has no glyph for it), or null
 *  when the `cmap` has no Unicode subtable. */
export function parseCmapGlyphIds(cmap: Buffer): ((codePoint: number) => number) | null {
  const sub = unicodeSubtable(cmap);
  if (sub === null) return null;
  return sub.format === 12 ? format12Glyphs(cmap, sub.offset) : format4Glyphs(cmap, sub.offset);
}

/** The Unicode subtable to read: the full-Unicode one (format 12) when there
 *  is one, else the BMP one (format 4). One that FreeType (which drawtext
 *  draws with) would drop as too short counts as missing: format 4 is read at
 *  lookup time, so a damaged count would otherwise throw from the first
 *  lookup rather than here. */
function unicodeSubtable(cmap: Buffer): { format: 12 | 4; offset: number } | null {
  const count = cmap.readUInt16BE(2);
  let format4: number | null = null;
  for (let i = 0; i < count; i++) {
    const platform = cmap.readUInt16BE(4 + i * 8);
    const encoding = cmap.readUInt16BE(6 + i * 8);
    const offset = cmap.readUInt32BE(8 + i * 8);
    const isUnicode = platform === 0 || (platform === 3 && (encoding === 1 || encoding === 10));
    // Neither format is shorter than 16 bytes.
    if (!isUnicode || offset + 16 > cmap.length) continue;
    const format = cmap.readUInt16BE(offset);
    if (format === 12) {
      // A 16-byte header, then 12 bytes per group, all inside the subtable's own length.
      const length = cmap.readUInt32BE(offset + 4);
      const groups = cmap.readUInt32BE(offset + 12);
      if (length <= cmap.length - offset && 16 + groups * 12 <= length) {
        return { format: 12, offset };
      }
    } else if (format === 4 && format4 === null) {
      // 16 bytes of header and padding, then four arrays of 2 bytes per segment.
      // FreeType reads these to the end of the cmap whatever the length field
      // says, as some fonts' is too small, so they're checked against that.
      if (offset + 16 + (cmap.readUInt16BE(offset + 6) / 2) * 8 <= cmap.length) format4 = offset;
    }
  }
  return format4 === null ? null : { format: 4, offset: format4 };
}

function format12Glyphs(cmap: Buffer, offset: number): (cp: number) => number {
  const ranges = format12Ranges(cmap, offset);
  return (cp) => {
    const range = rangeAtOrAfter(ranges, cp);
    if (range === undefined || cp < range[0]) return 0;
    return range[2] + (cp - range[0]);
  };
}

function format12(cmap: Buffer, offset: number): Coverage {
  const ranges = format12Ranges(cmap, offset);
  return (cp) => {
    const range = rangeAtOrAfter(ranges, cp);
    return range !== undefined && cp >= range[0] && range[2] + (cp - range[0]) !== 0;
  };
}

/** The first range whose end is at least `cp`, or undefined when every range
 *  ends before it. Ranges are sorted by start code point, so a binary search
 *  replaces the scan — a CJK font's format 12 map holds thousands of groups. */
function rangeAtOrAfter(
  ranges: [number, number, number][],
  cp: number,
): [number, number, number] | undefined {
  let lo = 0;
  let hi = ranges.length - 1;
  let found: [number, number, number] | undefined;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const range = ranges[mid];
    if (range === undefined) return undefined;
    if (cp <= range[1]) {
      found = range;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return found;
}

/** The [start, end, first glyph] groups of a format 12 subtable. */
function format12Ranges(cmap: Buffer, offset: number): [number, number, number][] {
  const groups = cmap.readUInt32BE(offset + 12);
  const ranges: [number, number, number][] = [];
  for (let g = 0; g < groups; g++) {
    const at = offset + 16 + g * 12;
    ranges.push([cmap.readUInt32BE(at), cmap.readUInt32BE(at + 4), cmap.readUInt32BE(at + 8)]);
  }
  return ranges;
}

function format4Glyphs(cmap: Buffer, offset: number): (cp: number) => number {
  const segments = cmap.readUInt16BE(offset + 6) / 2;
  const ends = offset + 14;
  const starts = ends + segments * 2 + 2;
  const deltas = starts + segments * 2;
  const rangeOffsets = deltas + segments * 2;
  return (cp) => {
    if (cp > 0xffff) return 0;
    const s = segmentAtOrAfter(cmap, ends, segments, cp);
    if (s === -1) return 0;
    const start = cmap.readUInt16BE(starts + s * 2);
    if (cp < start) return 0;
    const delta = cmap.readInt16BE(deltas + s * 2);
    const rangeOffset = cmap.readUInt16BE(rangeOffsets + s * 2);
    if (rangeOffset === 0) return (cp + delta) & 0xffff;
    const at = rangeOffsets + s * 2 + rangeOffset + (cp - start) * 2;
    if (at + 2 > cmap.length) return 0;
    const glyph = cmap.readUInt16BE(at);
    return glyph === 0 ? 0 : (glyph + delta) & 0xffff;
  };
}

function format4Lookup(cmap: Buffer, offset: number): Coverage {
  const segments = cmap.readUInt16BE(offset + 6) / 2;
  const ends = offset + 14;
  const starts = ends + segments * 2 + 2;
  const deltas = starts + segments * 2;
  const rangeOffsets = deltas + segments * 2;
  return (cp) => {
    if (cp > 0xffff) return false;
    const s = segmentAtOrAfter(cmap, ends, segments, cp);
    if (s === -1) return false;
    const start = cmap.readUInt16BE(starts + s * 2);
    if (cp < start) return false;
    const delta = cmap.readInt16BE(deltas + s * 2);
    const rangeOffset = cmap.readUInt16BE(rangeOffsets + s * 2);
    if (rangeOffset === 0) return ((cp + delta) & 0xffff) !== 0;
    const at = rangeOffsets + s * 2 + rangeOffset + (cp - start) * 2;
    if (at + 2 > cmap.length) return false;
    const glyph = cmap.readUInt16BE(at);
    return glyph !== 0 && ((glyph + delta) & 0xffff) !== 0;
  };
}

/** The first segment whose end code is at least `cp`, or -1 when every
 *  segment ends before it. Segments are sorted by end code, so a binary
 *  search replaces the scan. */
function segmentAtOrAfter(cmap: Buffer, ends: number, segments: number, cp: number): number {
  let lo = 0;
  let hi = segments - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cp <= cmap.readUInt16BE(ends + mid * 2)) {
      found = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return found;
}
