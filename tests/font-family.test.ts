import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  familyFontFile,
  fontFamilyFaces,
  fontFamilyNote,
  fontFileFor,
  parseFamilyName,
  readFontFace,
} from '../src/ffmpeg/font.js';
import { fonts } from '../src/tools/fonts.js';

// Minimal fonts: an sfnt header with `cmap`, `name`, `OS/2` and, for a
// variable font, an empty `fvar` — what the family lookup reads.

interface NameRecord {
  platform: number;
  encoding: number;
  language: number;
  nameId: number;
  text: string;
}

function nameTable(records: NameRecord[]): Buffer {
  const strings = records.map((r) =>
    r.platform === 3 ? Buffer.from(r.text, 'utf16le').swap16() : Buffer.from(r.text, 'latin1'),
  );
  const head = Buffer.alloc(6 + records.length * 12);
  head.writeUInt16BE(records.length, 2);
  head.writeUInt16BE(head.length, 4);
  let offset = 0;
  records.forEach((r, i) => {
    const at = 6 + i * 12;
    head.writeUInt16BE(r.platform, at);
    head.writeUInt16BE(r.encoding, at + 2);
    head.writeUInt16BE(r.language, at + 4);
    head.writeUInt16BE(r.nameId, at + 6);
    head.writeUInt16BE(strings[i]?.length ?? 0, at + 8);
    head.writeUInt16BE(offset, at + 10);
    offset += strings[i]?.length ?? 0;
  });
  return Buffer.concat([head, ...strings]);
}

const win = (nameId: number, text: string): NameRecord => ({
  platform: 3,
  encoding: 1,
  language: 0x409,
  nameId,
  text,
});

function os2Table(weight: number, isItalic: boolean): Buffer {
  const buf = Buffer.alloc(96);
  buf.writeUInt16BE(weight, 4);
  buf.writeUInt16BE(isItalic ? 1 : 64, 62);
  return buf;
}

/** A format 12 `cmap` mapping each [first, last] range to glyphs from 1. */
function cmapTable(ranges: [number, number][]): Buffer {
  const sub = Buffer.alloc(16 + ranges.length * 12);
  sub.writeUInt16BE(12, 0);
  sub.writeUInt32BE(sub.length, 4);
  sub.writeUInt32BE(ranges.length, 12);
  let glyph = 1;
  ranges.forEach(([first, last], i) => {
    sub.writeUInt32BE(first, 16 + i * 12);
    sub.writeUInt32BE(last, 20 + i * 12);
    sub.writeUInt32BE(glyph, 24 + i * 12);
    glyph += last - first + 1;
  });
  const head = Buffer.alloc(12);
  head.writeUInt16BE(1, 2);
  head.writeUInt16BE(3, 4);
  head.writeUInt16BE(10, 6);
  head.writeUInt32BE(12, 8);
  return Buffer.concat([head, sub]);
}

function sfnt(tables: [string, Buffer][]): Buffer {
  const header = Buffer.alloc(12 + tables.length * 16);
  header.writeUInt32BE(0x00010000, 0);
  header.writeUInt16BE(tables.length, 4);
  let offset = header.length;
  const parts: Buffer[] = [header];
  tables.forEach(([tag, table], i) => {
    header.write(tag, 12 + i * 16, 'latin1');
    header.writeUInt32BE(offset, 12 + i * 16 + 8);
    header.writeUInt32BE(table.length, 12 + i * 16 + 12);
    parts.push(table);
    offset += table.length;
  });
  return Buffer.concat(parts);
}

const LATIN: [number, number][] = [[0x20, 0x7e]];

function font(opts: {
  family: string;
  /** The older family name static files carry, with the weight in it. */
  legacy?: string;
  weight: number;
  isItalic?: boolean;
  isVariable?: boolean;
  ranges?: [number, number][];
}): Buffer {
  const names = [
    win(1, opts.legacy ?? opts.family),
    ...(opts.legacy ? [win(16, opts.family)] : []),
  ];
  return sfnt([
    ['OS/2', os2Table(opts.weight, opts.isItalic ?? false)],
    ['cmap', cmapTable(opts.ranges ?? LATIN)],
    ...(opts.isVariable ? ([['fvar', Buffer.alloc(16)]] as [string, Buffer][]) : []),
    ['name', nameTable(names)],
  ]);
}

let dir: string;
let user: string;
let system: string;
let variableOnly: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mmc-font-family-'));
  user = join(dir, 'user');
  system = join(dir, 'system', 'truetype', 'pkg');
  variableOnly = join(dir, 'variable');
  const { mkdir } = await import('node:fs/promises');
  await Promise.all([user, system, variableOnly].map((d) => mkdir(d, { recursive: true })));
  const files: [string, Buffer][] = [
    [
      join(user, 'Montserrat-Black.ttf'),
      font({ family: 'Montserrat', legacy: 'Montserrat Black', weight: 900 }),
    ],
    [
      join(user, 'Montserrat-BlackItalic.ttf'),
      font({ family: 'Montserrat', weight: 900, isItalic: true }),
    ],
    [join(system, 'Montserrat-Bold.ttf'), font({ family: 'Montserrat', weight: 700 })],
    [
      join(user, 'Montserrat[wght].ttf'),
      font({ family: 'Montserrat', weight: 400, isVariable: true }),
    ],
    // Named like the family, but another family inside: never picked.
    [
      join(user, 'MontserratAlternates-Black.ttf'),
      font({ family: 'Montserrat Alternates', weight: 900 }),
    ],
    [join(user, 'Montserrat-Regular.ttf'), font({ family: 'Montserrat Subset', weight: 400 })],
    [join(user, 'Anton-Regular.ttf'), font({ family: 'Anton', weight: 400 })],
    [
      join(variableOnly, 'Poppins-VariableFont_wght.ttf'),
      font({ family: 'Poppins', weight: 400, isVariable: true }),
    ],
    [
      join(user, 'Fallback-Black.ttf'),
      font({
        family: 'Fallback',
        weight: 900,
        ranges: [
          [0x20, 0x7e],
          [0x400, 0x4ff],
        ],
      }),
    ],
  ];
  await Promise.all(files.map(([path, data]) => writeFile(path, data)));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('parseFamilyName', () => {
  it('prefers the typographic family to the one with the weight in it', () => {
    expect(parseFamilyName(nameTable([win(1, 'Noto Sans Black'), win(16, 'Noto Sans')]))).toBe(
      'Noto Sans',
    );
  });

  it('prefers US English Windows names, then other Windows names, then Mac Roman', () => {
    const mac: NameRecord = { platform: 1, encoding: 0, language: 0, nameId: 1, text: 'Mac Name' };
    const french: NameRecord = { ...win(1, 'Nom'), language: 0x40c };
    expect(parseFamilyName(nameTable([mac, french, win(1, 'Name')]))).toBe('Name');
    expect(parseFamilyName(nameTable([mac, french]))).toBe('Nom');
    expect(parseFamilyName(nameTable([mac]))).toBe('Mac Name');
  });

  it('skips a record whose text runs past the table, and reads none from a stub', () => {
    const table = nameTable([win(1, 'Cut')]);
    expect(parseFamilyName(table.subarray(0, table.length - 2))).toBeNull();
    expect(parseFamilyName(Buffer.alloc(4))).toBeNull();
  });
});

describe('readFontFace', () => {
  it('reads the family, weight, slant and whether it is variable', () => {
    expect(readFontFace(join(user, 'Montserrat-Black.ttf'))).toMatchObject({
      family: 'Montserrat',
      weight: 900,
      isItalic: false,
      isVariable: false,
    });
    expect(readFontFace(join(user, 'Montserrat-BlackItalic.ttf'))?.isItalic).toBe(true);
    expect(readFontFace(join(user, 'Montserrat[wght].ttf'))?.isVariable).toBe(true);
  });
});

describe('fontFamilyFaces and familyFontFile', () => {
  it('finds a family by file name in every folder, nested ones too, and checks the name inside', () => {
    const faces = fontFamilyFaces('montserrat', [user, join(dir, 'system')]);
    expect(faces.map((f) => [f.path.split('/').pop(), f.weight]).sort()).toEqual([
      ['Montserrat-Black.ttf', 900],
      ['Montserrat-BlackItalic.ttf', 900],
      ['Montserrat-Bold.ttf', 700],
      ['Montserrat[wght].ttf', 400],
    ]);
  });

  it('picks the upright static file nearest the weight, heavier on a tie from 500 up', () => {
    const dirs = [user, join(dir, 'system')];
    expect(familyFontFile('Montserrat', 900, dirs)).toBe(join(user, 'Montserrat-Black.ttf'));
    expect(familyFontFile('Montserrat', 800, dirs)).toBe(join(user, 'Montserrat-Black.ttf'));
    expect(familyFontFile('Montserrat', 400, dirs)).toBe(join(system, 'Montserrat-Bold.ttf'));
    expect(familyFontFile('Anton', 900, dirs)).toBe(join(user, 'Anton-Regular.ttf'));
    expect(familyFontFile('Poppins', 900, [variableOnly])).toBeUndefined();
    expect(familyFontFile('Nope', 900, dirs)).toBeUndefined();
  });
});

describe('fontFileFor with a family', () => {
  const fallback = () => [join(user, 'Fallback-Black.ttf')];

  it('draws Latin text in the family, even unasked', () => {
    expect(
      fontFileFor('Hello', {
        family: 'Montserrat',
        weight: 900,
        fontDirs: [user],
        candidates: fallback(),
      }),
    ).toBe(join(user, 'Montserrat-Black.ttf'));
  });

  it('falls back when the family lacks a glyph or is not installed', () => {
    const opts = { family: 'Montserrat', weight: 900, fontDirs: [user], candidates: fallback() };
    expect(fontFileFor('Привет', opts)).toBe(join(user, 'Fallback-Black.ttf'));
    expect(fontFileFor('Hello', { ...opts, family: 'Poppins' })).toBe(
      join(user, 'Fallback-Black.ttf'),
    );
  });

  it('gives a bold weight a file without a family', () => {
    expect(fontFileFor('Hello', { weight: 700, candidates: fallback() })).toBe(
      join(user, 'Fallback-Black.ttf'),
    );
    expect(fontFileFor('Hello', { weight: 400, candidates: fallback() })).toBeUndefined();
  });
});

describe('fontFamilyNote', () => {
  it('says nothing when the family is installed or none is asked for', () => {
    expect(fontFamilyNote({ family: 'Montserrat', weight: 900 }, [user])).toBeUndefined();
    expect(fontFamilyNote({ weight: 900 }, [user])).toBeUndefined();
  });

  it('names the fallback for a missing family, and the fix for a variable-only one', () => {
    expect(fontFamilyNote({ family: 'Nope', weight: 900 }, [user])).toMatch(
      /^Nope isn't installed, so the text uses .+\. `clip fonts` lists/,
    );
    expect(fontFamilyNote({ family: 'Poppins', weight: 900 }, [variableOnly])).toMatch(
      /^Poppins is installed only as a variable font.*Install its static files/,
    );
  });
});

describe('fonts', () => {
  it('reports each recommended font as installed, partial, variable-only or missing', async () => {
    const result = await fonts({}, [user, join(dir, 'system'), variableOnly]);
    const byFamily = Object.fromEntries(result.fonts.map((f) => [f.family, f]));
    expect(byFamily.Montserrat).toMatchObject({ status: 'partial', missingWeights: [800] });
    expect(byFamily.Montserrat?.files.map((f) => f.weight)).toEqual([700, 900]);
    expect(byFamily.Anton?.status).toBe('installed');
    expect(byFamily.Poppins?.status).toBe('variable-only');
    expect(byFamily['Noto Sans']?.status).toBe('missing');
    expect(result.installDir).toBe(user);
    expect(result.howToInstall).toContain(user);
  });
});
