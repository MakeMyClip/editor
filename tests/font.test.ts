import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  fontFileFor,
  fontPicker,
  glyphVerticalBoundsOf,
  glyphWidthsOf,
  MissingFontError,
  parseCmap,
  parseCmapGlyphIds,
  readCoverage,
} from '../src/ffmpeg/font.js';

// Minimal fonts: just an sfnt header and a `cmap`, which is all the coverage
// check reads.

/** A format 12 subtable mapping each [start, end] range to glyphs from 1. */
function format12(ranges: [number, number][]): Buffer {
  const buf = Buffer.alloc(16 + ranges.length * 12);
  buf.writeUInt16BE(12, 0);
  buf.writeUInt32BE(buf.length, 4);
  buf.writeUInt32BE(ranges.length, 12);
  let glyph = 1;
  ranges.forEach(([start, end], i) => {
    buf.writeUInt32BE(start, 16 + i * 12);
    buf.writeUInt32BE(end, 20 + i * 12);
    buf.writeUInt32BE(glyph, 24 + i * 12);
    glyph += end - start + 1;
  });
  return buf;
}

/** A format 4 subtable: one delta-mapped segment, one through the glyph array
 *  (whose second entry is glyph 0, i.e. missing), and the 0xFFFF terminator. */
function format4(): Buffer {
  const segments = [
    { start: 0x41, end: 0x5a, delta: -0x40, rangeOffset: 0 }, // A–Z
    { start: 0x430, end: 0x431, delta: 0, rangeOffset: 1 }, // а (glyph 30), б (0)
    { start: 0xffff, end: 0xffff, delta: 1, rangeOffset: 0 },
  ];
  const n = segments.length;
  const glyphArray = [30, 0];
  const buf = Buffer.alloc(16 + n * 8 + glyphArray.length * 2);
  buf.writeUInt16BE(4, 0);
  buf.writeUInt16BE(buf.length, 2);
  buf.writeUInt16BE(n * 2, 6);
  const ends = 14;
  const starts = ends + n * 2 + 2;
  const deltas = starts + n * 2;
  const offsets = deltas + n * 2;
  segments.forEach((s, i) => {
    buf.writeUInt16BE(s.end, ends + i * 2);
    buf.writeUInt16BE(s.start, starts + i * 2);
    buf.writeInt16BE(s.delta, deltas + i * 2);
    // Bytes from this idRangeOffset entry to the glyph array.
    const toArray = (n - i) * 2;
    buf.writeUInt16BE(s.rangeOffset ? toArray : 0, offsets + i * 2);
  });
  for (const [i, g] of glyphArray.entries()) buf.writeUInt16BE(g, offsets + n * 2 + i * 2);
  return buf;
}

/** A format 4 subtable with `n` delta-mapped segments, plus the 0xFFFF
 *  terminator: segment i covers [0x100 + i * 16, +5] with glyph id cp + i + 1. */
function format4Many(n: number): Buffer {
  const segments = Array.from({ length: n }, (_, i) => ({
    start: 0x100 + i * 16,
    end: 0x100 + i * 16 + 5,
    delta: i + 1,
  }));
  segments.push({ start: 0xffff, end: 0xffff, delta: 1 });
  const m = segments.length;
  const buf = Buffer.alloc(16 + m * 8);
  buf.writeUInt16BE(4, 0);
  buf.writeUInt16BE(buf.length, 2);
  buf.writeUInt16BE(m * 2, 6);
  const ends = 14;
  const starts = ends + m * 2 + 2;
  const deltas = starts + m * 2;
  const offsets = deltas + m * 2;
  segments.forEach((s, i) => {
    buf.writeUInt16BE(s.end, ends + i * 2);
    buf.writeUInt16BE(s.start, starts + i * 2);
    buf.writeInt16BE(s.delta, deltas + i * 2);
    buf.writeUInt16BE(0, offsets + i * 2);
  });
  return buf;
}

function sfnt(platform: number, encoding: number, subtable: Buffer, base = 0): Buffer {
  const cmap = Buffer.concat([Buffer.alloc(12), subtable]);
  cmap.writeUInt16BE(1, 2);
  cmap.writeUInt16BE(platform, 4);
  cmap.writeUInt16BE(encoding, 6);
  cmap.writeUInt32BE(12, 8);
  const header = Buffer.alloc(28);
  header.writeUInt32BE(0x00010000, 0);
  header.writeUInt16BE(1, 4);
  header.write('cmap', 12, 'latin1');
  header.writeUInt32BE(base + 28, 20);
  header.writeUInt32BE(cmap.length, 24);
  return Buffer.concat([header, cmap]);
}

/** A `cmap` table holding one subtable. */
function cmapTable(subtable: Buffer, platform = 3, encoding = 10): Buffer {
  const cmap = Buffer.concat([Buffer.alloc(12), subtable]);
  cmap.writeUInt16BE(1, 2);
  cmap.writeUInt16BE(platform, 4);
  cmap.writeUInt16BE(encoding, 6);
  cmap.writeUInt32BE(12, 8);
  return cmap;
}

/** A font with several tables; offsets count from `base` (for collections). */
function sfntTables(tables: [string, Buffer][], base = 0): Buffer {
  const n = tables.length;
  const header = Buffer.alloc(12 + n * 16);
  header.writeUInt32BE(0x00010000, 0);
  header.writeUInt16BE(n, 4);
  let offset = header.length;
  const parts: Buffer[] = [header];
  tables.forEach(([tag, table], i) => {
    header.write(tag, 12 + i * 16, 'latin1');
    header.writeUInt32BE(offset + base, 12 + i * 16 + 8);
    header.writeUInt32BE(table.length, 12 + i * 16 + 12);
    parts.push(table);
    offset += table.length;
  });
  return Buffer.concat(parts);
}

/** `head`: units per em at offset 18. */
function headTable(unitsPerEm: number): Buffer {
  const buf = Buffer.alloc(54);
  buf.writeUInt16BE(unitsPerEm, 18);
  return buf;
}

/** `hhea`: glyph metric count at offset 34. */
function hheaTable(numMetrics: number): Buffer {
  const buf = Buffer.alloc(36);
  buf.writeUInt16BE(numMetrics, 34);
  return buf;
}

/** `hmtx`: one advance (and side bearing) per metric. */
function hmtxTable(advances: number[]): Buffer {
  const buf = Buffer.alloc(advances.length * 4);
  advances.forEach((a, i) => {
    buf.writeUInt16BE(a, i * 4);
  });
  return buf;
}

/** A–C map to glyphs 1–3; advances 400/600/800 at 1000 units per em. */
function metricsTables(): [string, Buffer][] {
  return [
    ['cmap', cmapTable(format12([[0x41, 0x43]]))],
    ['head', headTable(1000)],
    ['hhea', hheaTable(3)],
    ['hmtx', hmtxTable([400, 600, 800])],
  ];
}

function outlineTables(locationFormat: 0 | 1): [string, Buffer][] {
  const head = headTable(1000);
  head.writeInt16BE(locationFormat, 50);
  const maxp = Buffer.alloc(6);
  maxp.writeUInt16BE(4, 4);
  const glyf = Buffer.alloc(20);
  glyf.writeInt16BE(-240, 4);
  glyf.writeInt16BE(720, 8);
  glyf.writeInt16BE(-1, 10);
  glyf.writeInt16BE(1110, 18);
  const loca = Buffer.alloc(5 * (locationFormat === 0 ? 2 : 4));
  for (const [gid, offset] of [0, 0, 10, 20, 20].entries()) {
    if (locationFormat === 0) loca.writeUInt16BE(offset / 2, gid * 2);
    else loca.writeUInt32BE(offset, gid * 4);
  }
  return [
    ['cmap', cmapTable(format12([[0x41, 0x43]]))],
    ['head', head],
    ['maxp', maxp],
    ['loca', loca],
    ['glyf', glyf],
  ];
}

/** A collection whose first font is `font`; table offsets count from the file start. */
function ttc(fontAt12: (base: number) => Buffer): Buffer {
  const head = Buffer.alloc(16);
  head.write('ttcf', 0, 'latin1');
  head.writeUInt32BE(0x00010000, 4);
  head.writeUInt32BE(1, 8);
  head.writeUInt32BE(16, 12);
  return Buffer.concat([head, fontAt12(16)]);
}

let dir: string;
const paths: Record<string, string> = {};

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mmc-font-'));
  const fonts: Record<string, Buffer> = {
    latin: sfnt(3, 1, format4()),
    cyrillic: sfnt(
      3,
      10,
      format12([
        [0x20, 0x7e],
        [0x400, 0x4ff],
      ]),
    ),
    cjk: ttc((base) =>
      sfnt(
        0,
        4,
        format12([
          [0x20, 0x7e],
          [0x400, 0x4ff],
          [0x4e00, 0x9fff],
        ]),
        base,
      ),
    ),
    symbolOnly: sfnt(3, 0, format12([[0x4e00, 0x9fff]])),
    metrics: sfntTables(metricsTables()),
    metricsTtc: ttc((base) => sfntTables(metricsTables(), base)),
    noMetrics: sfntTables(metricsTables().slice(0, 3)),
  };
  for (const [name, buf] of Object.entries(fonts)) {
    paths[name] = join(dir, `${name}.ttf`);
    await writeFile(paths[name], buf);
  }
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('readCoverage', () => {
  it('reads format 4, including glyph-array segments and glyph 0 as missing', () => {
    const covers = readCoverage(paths.latin as string);
    expect(covers?.(0x41)).toBe(true);
    expect(covers?.(0x61)).toBe(false);
    expect(covers?.(0x430)).toBe(true);
    expect(covers?.(0x431)).toBe(false);
    expect(covers?.(0x1f600)).toBe(false);
  });

  it('reads format 12 and the first font of a collection', () => {
    expect(readCoverage(paths.cyrillic as string)?.(0x416)).toBe(true);
    const cjk = readCoverage(paths.cjk as string);
    expect(cjk?.(0x4f60)).toBe(true);
    expect(cjk?.(0x3042)).toBe(false);
  });

  it('ignores non-Unicode subtables', () => {
    expect(readCoverage(paths.symbolOnly as string)).toBeNull();
  });
});

describe('fontFileFor', () => {
  const candidates = () => [
    join(dir, 'missing.ttf'),
    paths.latin as string,
    paths.cyrillic as string,
    paths.cjk as string,
  ];

  it('leaves Latin text on the default font', () => {
    expect(fontFileFor('Café, “quoted” — fine', { candidates: candidates() })).toBeUndefined();
  });

  it('gives Latin text a file only when asked, and the default font when none is readable', () => {
    expect(fontFileFor('PLAIN CAPTION', { always: true, candidates: candidates() })).toBe(
      paths.latin,
    );
    expect(
      fontFileFor('PLAIN CAPTION', { always: true, candidates: [join(dir, 'missing.ttf')] }),
    ).toBeUndefined();
  });

  it('picks the first font that has every glyph, skipping unreadable ones', () => {
    expect(fontFileFor('Жизнь', { candidates: candidates() })).toBe(paths.cyrillic);
    expect(fontFileFor('Жизнь 你好', { candidates: candidates() })).toBe(paths.cjk);
  });

  it('needs no glyph for a variation selector', () => {
    expect(fontFileFor('Жизнь\uFE0F', { candidates: candidates() })).toBe(paths.cyrillic);
  });

  it('finds a font installed after a check came up empty', async () => {
    const later = join(dir, 'installed-later.ttf');
    expect(() => fontFileFor('あ', { candidates: [later] })).toThrow(MissingFontError);
    await writeFile(later, sfnt(3, 10, format12([[0x3040, 0x309f]])));
    expect(fontFileFor('あ', { candidates: [later] })).toBe(later);
  });

  it('re-reads a font file that changed in place', async () => {
    const changed = join(dir, 'changed.ttf');
    await writeFile(changed, sfnt(3, 10, format12([[0x20, 0x7e]])));
    expect(() => fontFileFor('Ж', { candidates: [changed] })).toThrow(MissingFontError);
    await writeFile(
      changed,
      sfnt(
        3,
        10,
        format12([
          [0x20, 0x7e],
          [0x400, 0x4ff],
        ]),
      ),
    );
    expect(fontFileFor('Ж', { candidates: [changed] })).toBe(changed);
  });

  it('names the characters no font has', () => {
    expect(() => fontFileFor('Жизнь あ', { candidates: candidates() })).toThrow(MissingFontError);
    try {
      fontFileFor('Жизнь あ', { candidates: candidates() });
    } catch (err) {
      expect((err as MissingFontError).missing).toBe('あ');
      expect((err as Error).message).toMatch(/MAKEMYCLIP_FALLBACK_FONT/);
    }
  });

  it('says which fonts the characters are spread over when no one font has them all', async () => {
    const kana = join(dir, 'kana.ttf');
    await writeFile(
      kana,
      sfnt(
        3,
        10,
        format12([
          [0x20, 0x7e],
          [0x3040, 0x309f],
        ]),
      ),
    );
    // Both fonts have "Hi", so only the Cyrillic and the kana split the text.
    const text = 'Hi Жизнь あ';
    const candidates = [paths.cyrillic as string, kana];
    expect(() => fontFileFor(text, { candidates })).toThrow(MissingFontError);
    try {
      fontFileFor(text, { candidates });
    } catch (err) {
      expect((err as MissingFontError).missing).toBe('');
      expect((err as Error).message).toMatch(
        /^The characters need different fonts: cyrillic has "Жизнь" and kana has "あ", but none of the fonts tried has all of the text/,
      );
      expect((err as Error).message).toMatch(
        /Set MAKEMYCLIP_FALLBACK_FONT to a \.ttf, \.otf or \.ttc file that has every character of the text \(or style it with a family that does\)\.$/,
      );
    }
  });

  /** A font of format 12 `ranges` written to `name`.ttf under the test folder. */
  async function font(name: string, ranges: [number, number][]): Promise<string> {
    const path = join(dir, `${name}.ttf`);
    await writeFile(path, sfnt(3, 10, format12(ranges)));
    return path;
  }
  const ascii: [number, number] = [0x20, 0x7e];

  it('names the characters that split the text, not ones a font left out of the message lacks', async () => {
    const marks: [number, number] = [0x300, 0x30f];
    const candidates = [
      await font('ascii', [ascii]),
      await font('cyrillic-marks', [ascii, marks, [0x400, 0x4ff]]),
      await font('kana-marks', [ascii, marks, [0x3040, 0x309f]]),
    ];
    // The ASCII font comes first for "Hi" and lacks the 12 marks, but both
    // fonts that split the text have them, so Ж is the one named.
    const text = `Hi ${String.fromCodePoint(...Array.from({ length: 12 }, (_, i) => 0x300 + i))} Ж あ`;
    expect(() => fontFileFor(text, { candidates })).toThrow(
      /^The characters need different fonts: cyrillic-marks has "Ж" and kana-marks has "あ", but none of the fonts tried has all of the text/,
    );
  });

  it('leaves out a font whose characters another named font has too', async () => {
    const candidates = [
      await font('only-cyrillic', [ascii, [0x400, 0x4ff]]),
      await font('cyrillic-cjk', [ascii, [0x400, 0x4ff], [0x4e00, 0x9fff]]),
      await font('only-kana', [ascii, [0x3040, 0x309f]]),
    ];
    // Ж is first found in the Cyrillic font, but the CJK font has it too, so
    // the text splits in two, not three.
    expect(() => fontFileFor('Ж 你 あ', { candidates })).toThrow(
      /^The characters need different fonts: cyrillic-cjk has "Ж你" and only-kana has "あ",/,
    );
  });

  it('shows first the characters that only the named font has', async () => {
    const latin1: [number, number] = [0xc0, 0xff];
    const candidates = [
      await font('latin-ext', [ascii, latin1, [0x1f6, 0x1f6]]),
      await font('latin-armenian', [ascii, latin1, [0x531, 0x58f]]),
      await font('arrows', [ascii, [0x21f0, 0x21ff]]),
    ];
    // Twelve accented letters the Armenian font has too come before Ƕ.
    expect(() => fontFileFor('ÀÁÂÃÇÈÉÊÌÍÎÑǶ Ա ⇰', { candidates })).toThrow(
      /^The characters need different fonts: latin-ext has "ǶÀÁÂÃÇÈÉÊÌÍÎ" \(and 1 more\), latin-armenian has "Ա" and arrows has "⇰",/,
    );
  });

  it('leaves out a font whose characters the other named fonts have between them', async () => {
    const latin1: [number, number] = [0xc0, 0xff];
    const extB: [number, number] = [0x180, 0x24f];
    const candidates = [
      await font('latin-both', [ascii, latin1, extB]),
      await font('latin1-armenian', [ascii, latin1, [0x531, 0x58f]]),
      await font('extb-arrows', [ascii, extB, [0x21f0, 0x21ff]]),
    ];
    expect(() => fontFileFor('ÀԱ Ǹ⇰', { candidates })).toThrow(
      /^The characters need different fonts: latin1-armenian has "ÀԱ" and extb-arrows has "Ǹ⇰",/,
    );
  });

  it('names two fonts that share a file name by their paths', async () => {
    await mkdir(join(dir, 'a'), { recursive: true });
    await mkdir(join(dir, 'b'), { recursive: true });
    const candidates = [
      await font(join('a', 'same'), [ascii, [0x400, 0x4ff]]),
      await font(join('b', 'same'), [ascii, [0x3040, 0x309f]]),
    ];
    expect(() => fontFileFor('Ж あ', { candidates })).toThrow(
      `The characters need different fonts: ${candidates[0]} has "Ж" and ${candidates[1]} has "あ",`,
    );
  });
});

describe('fontPicker', () => {
  const candidates = () => [
    join(dir, 'missing.ttf'),
    paths.latin as string,
    paths.cyrillic as string,
    paths.cjk as string,
  ];

  it('picks what fontFileFor picks, with null where it throws', () => {
    const texts = [
      'PLAIN CAPTION',
      'Café, “quoted” — fine',
      'Жизнь',
      'Жизнь A',
      'A Жизнь',
      'Жизнь 你好',
      '你好 A Ж',
      'Жизнь️',
      'Жизнь あ',
      'あ',
      '   ',
      '',
    ];
    const options = [{}, { always: true }, { weight: 700 }];
    for (const opts of options) {
      const pick = fontPicker({ ...opts, candidates: candidates() });
      for (const text of [...texts, ...texts]) {
        let expected: string | undefined | null;
        try {
          expected = fontFileFor(text, { ...opts, candidates: candidates() });
        } catch (err) {
          if (!(err instanceof MissingFontError)) throw err;
          expected = null;
        }
        expect([opts, text, pick(text)]).toEqual([opts, text, expected]);
      }
    }
  });

  it('gives a line whose characters first appear in different fonts the first font with them all', () => {
    const pick = fontPicker({ candidates: candidates() });
    // A is in the Latin font, Ж only from the Cyrillic one, 你 only in the CJK one.
    expect(pick('A Ж')).toBe(paths.cyrillic);
    expect(pick('Ж 你')).toBe(paths.cjk);
    expect(pick('A Ж あ')).toBeNull();
  });

  it('keeps its fonts for its lifetime, so a new picker sees a font installed since', async () => {
    const later = join(dir, 'installed-for-picker.ttf');
    const pick = fontPicker({ candidates: [later] });
    expect(pick('あ')).toBeNull();
    await writeFile(later, sfnt(3, 10, format12([[0x3040, 0x309f]])));
    expect(pick('あ')).toBeNull();
    expect(fontPicker({ candidates: [later] })('あ')).toBe(later);
  });

  it('skips a font whose format 4 map is damaged, whatever the characters', async () => {
    // segCountX2 claims 32,767 segments in a 32-byte subtable: a lookup of a
    // BMP character would read past it, one past the BMP wouldn't.
    const sub = Buffer.alloc(32);
    sub.writeUInt16BE(4, 0);
    sub.writeUInt16BE(sub.length, 2);
    sub.writeUInt16BE(0xfffe, 6);
    const damaged = join(dir, 'picker-damaged-format4.ttf');
    await writeFile(damaged, sfnt(3, 1, sub));
    const emoji = join(dir, 'picker-ascii-emoji.ttf');
    await writeFile(
      emoji,
      sfnt(
        3,
        10,
        format12([
          [0x20, 0x7e],
          [0x1f600, 0x1f64f],
        ]),
      ),
    );
    expect(fontPicker({ candidates: [damaged, emoji] })('😀 A')).toBe(emoji);
  });
});

describe('glyphVerticalBoundsOf', () => {
  it.each([0, 1] as const)('reads ink bounds using loca format %i', async (locationFormat) => {
    const path = join(dir, `outlines-${locationFormat}.ttc`);
    await writeFile(
      path,
      ttc((base) => sfntTables(outlineTables(locationFormat), base)),
    );
    const bounds = glyphVerticalBoundsOf(path);
    expect(bounds?.(0x41)).toEqual({ ascent: 0.72, descent: 0.24 });
    expect(bounds?.(0x42)).toEqual({ ascent: 1.11, descent: 0 });
    expect(bounds?.(0x43)).toEqual({ ascent: 0, descent: 0 });
    expect(bounds?.(0x44)).toBeUndefined();
    expect(glyphVerticalBoundsOf(path)).toBe(bounds);
  });

  it('falls back when outlines are absent or truncated', async () => {
    const path = join(dir, 'truncated-outlines.ttf');
    await writeFile(path, sfntTables(outlineTables(0)).subarray(0, -1));
    expect(glyphVerticalBoundsOf(path)).toBeNull();
    expect(glyphVerticalBoundsOf(paths.metrics as string)).toBeNull();
  });
});

describe('glyphWidthsOf', () => {
  it('reads advances in em from hmtx, reusing the last metric past its count', () => {
    const widths = glyphWidthsOf(paths.metrics as string);
    expect(widths?.(0x41)).toBeCloseTo(0.6, 6);
    expect(widths?.(0x42)).toBeCloseTo(0.8, 6);
    // Glyph 3 is past the 3 metrics, so it reuses the last advance.
    expect(widths?.(0x43)).toBeCloseTo(0.8, 6);
    expect(widths?.(0x44)).toBeUndefined();
  });

  it('re-reads a font file that changed in place', async () => {
    const changed = join(dir, 'changed-metrics.ttf');
    const original = sfntTables(metricsTables());
    const firstSeen = 1_700_000_000;
    await writeFile(changed, original);
    await utimes(changed, firstSeen, firstSeen);
    const first = glyphWidthsOf(changed);
    expect(first?.(0x41)).toBeCloseTo(0.6, 6);
    // Same path, a wider advance for A and a second cmap range (so the file
    // size changes too): the cached widths must be replaced, not reused.
    const tables: [string, Buffer][] = [
      [
        'cmap',
        cmapTable(
          format12([
            [0x41, 0x43],
            [0x44, 0x44],
          ]),
        ),
      ],
      ['head', headTable(1000)],
      ['hhea', hheaTable(3)],
      ['hmtx', hmtxTable([400, 1000, 800])],
    ];
    await writeFile(changed, sfntTables(tables));
    expect(glyphWidthsOf(changed)?.(0x41)).toBeCloseTo(1, 6);
    // The original bytes and mtime again: a cache that still held the first
    // read would hand it back, so getting a fresh lookup proves it was dropped.
    await writeFile(changed, original);
    await utimes(changed, firstSeen, firstSeen);
    expect(glyphWidthsOf(changed)).not.toBe(first);
  });

  it('reads the first font of a collection', () => {
    expect(glyphWidthsOf(paths.metricsTtc as string)?.(0x41)).toBeCloseTo(0.6, 6);
  });

  it('returns null without metrics tables, and for a missing file', () => {
    expect(glyphWidthsOf(paths.noMetrics as string)).toBeNull();
    expect(glyphWidthsOf(join(dir, 'missing.ttf'))).toBeNull();
  });
});

/** `font` with one directory field of `tag`'s entry changed: its offset (+8)
 *  or its length (+12). */
function withEntry(font: Buffer, tag: string, field: 'offset' | 'length', value: number): Buffer {
  const out = Buffer.from(font);
  for (let i = 0; i < out.readUInt16BE(4); i++) {
    if (out.toString('latin1', 12 + i * 16, 16 + i * 16) === tag) {
      out.writeUInt32BE(value, 12 + i * 16 + (field === 'offset' ? 8 : 12));
    }
  }
  return out;
}

describe('damaged fonts', () => {
  /** The sizes `Buffer.alloc` was asked for while `run` ran. */
  function allocations(run: () => void): number[] {
    const alloc = vi.spyOn(Buffer, 'alloc');
    try {
      run();
      return alloc.mock.calls.map(([size]) => size);
    } finally {
      alloc.mockRestore();
    }
  }

  /** Each damaged font gets a path of its own: the lookups are cached by path. */
  async function written(name: string, font: Buffer): Promise<string> {
    const path = join(dir, `damaged-${name}.ttf`);
    await writeFile(path, font);
    return path;
  }

  it('allocates no more than the file holds when the directory claims more', async () => {
    const huge = 64 * 1024 * 1024;
    const font = sfntTables(metricsTables());
    const manyTables = Buffer.from(font);
    // 65,535 directory entries claimed, a megabyte of them, in a 300-byte file.
    manyTables.writeUInt16BE(0xffff, 4);
    const farCollectionFont = ttc((base) => sfntTables(metricsTables(), base));
    farCollectionFont.writeUInt32BE(huge, 12);
    // Whether the damage reaches the cmap, which is all coverage reads.
    const damaged: [Buffer, boolean][] = [
      [withEntry(font, 'cmap', 'length', huge), true],
      [withEntry(font, 'cmap', 'offset', huge), true],
      [withEntry(font, 'hmtx', 'length', huge), false],
      [withEntry(font, 'head', 'offset', huge), false],
      [manyTables, true],
      [farCollectionFont, true],
    ];
    const fonts = await Promise.all(
      damaged.map(async ([buf, cmapDamaged], i) => ({
        path: await written(`claims-${i}`, buf),
        cmapDamaged,
      })),
    );
    const sizes = allocations(() => {
      for (const { path, cmapDamaged } of fonts) {
        expect(glyphWidthsOf(path)).toBeNull();
        if (cmapDamaged) expect(() => readCoverage(path)).toThrow(/damaged or truncated/i);
        else expect(readCoverage(path)?.(0x41)).toBe(true);
      }
    });
    const largestFile = Math.max(...damaged.map(([buf]) => buf.length));
    expect(Math.max(0, ...sizes)).toBeLessThanOrEqual(largestFile);
  });

  it('reads only the advances the metric count names', async () => {
    // 2,000 advances in hmtx, but hhea counts 3 metrics.
    const tables = metricsTables().map(([tag, table]): [string, Buffer] =>
      tag === 'hmtx' ? [tag, hmtxTable([400, 600, 800, ...Array(1997).fill(999)])] : [tag, table],
    );
    const path = await written('long-hmtx-table', sfntTables(tables));
    const sizes = allocations(() => {
      const widths = glyphWidthsOf(path);
      expect(widths?.(0x41)).toBeCloseTo(0.6, 6);
      expect(widths?.(0x43)).toBeCloseTo(0.8, 6);
    });
    expect(Math.max(0, ...sizes)).toBeLessThan(2000 * 4);
  });

  it('skips a damaged font for the next candidate', async () => {
    const latin = sfnt(3, 10, format12([[0x20, 0x7e]]));
    const damaged = await written('cmap-past-end', withEntry(latin, 'cmap', 'offset', 1 << 20));
    expect(glyphWidthsOf(damaged)).toBeNull();
    const candidates = [damaged, paths.cyrillic as string];
    expect(fontFileFor('Caption', { always: true, candidates })).toBe(paths.cyrillic);
    expect(fontFileFor('Жизнь', { candidates })).toBe(paths.cyrillic);
  });

  it('skips a font whose format 4 map claims more segments than it holds', async () => {
    // 32 bytes of subtable, with segCountX2 claiming 32,767 segments.
    const sub = Buffer.alloc(32);
    sub.writeUInt16BE(4, 0);
    sub.writeUInt16BE(sub.length, 2);
    sub.writeUInt16BE(0xfffe, 6);
    const coverageOnly = await written('format4-segments', sfnt(3, 1, sub));
    expect(readCoverage(coverageOnly)).toBeNull();
    expect(() => fontFileFor('Жизнь', { candidates: [coverageOnly] })).toThrow(MissingFontError);
    expect(fontFileFor('Жизнь', { candidates: [coverageOnly, paths.cyrillic as string] })).toBe(
      paths.cyrillic,
    );
    const tables = metricsTables().map(([tag, table]): [string, Buffer] =>
      tag === 'cmap' ? [tag, cmapTable(sub, 3, 1)] : [tag, table],
    );
    expect(glyphWidthsOf(await written('format4-segments-metrics', sfntTables(tables)))).toBeNull();
  });

  /** A Windows Unicode cmap holding `first` (as UCS-4) and then `second` (as BMP). */
  function twoSubtables(first: Buffer, second: Buffer): Buffer {
    const records = Buffer.alloc(4 + 2 * 8);
    records.writeUInt16BE(2, 2);
    records.writeUInt16BE(3, 4);
    records.writeUInt16BE(10, 6);
    records.writeUInt32BE(records.length, 8);
    records.writeUInt16BE(3, 12);
    records.writeUInt16BE(1, 14);
    records.writeUInt32BE(records.length + first.length, 16);
    return Buffer.concat([records, first, second]);
  }

  it('reads the format 4 map when the format 12 one claims more groups than its length holds', () => {
    // One group of Cyrillic, but a count of 2: the second "group" would be
    // read from the format 4 subtable that follows.
    const cyrillic = format12([[0x400, 0x4ff]]);
    cyrillic.writeUInt32BE(2, 12);
    const cmap = twoSubtables(cyrillic, format4());
    expect(parseCmap(cmap)?.(0x41)).toBe(true);
    expect(parseCmap(cmap)?.(0x416)).toBe(false);
    expect(parseCmapGlyphIds(cmap)?.(0x41)).toBe(1);
  });

  it('skips a subtable whose header runs past the end of the cmap', () => {
    const latin = format12([[0x20, 0x7e]]);
    const records = Buffer.alloc(4 + 2 * 8);
    records.writeUInt16BE(2, 2);
    // First a BMP record pointing at a format 4 tag in the cmap's last 4 bytes…
    records.writeUInt16BE(3, 4);
    records.writeUInt16BE(1, 6);
    records.writeUInt32BE(records.length + latin.length, 8);
    // …then a UCS-4 record pointing at a sound format 12 map.
    records.writeUInt16BE(3, 12);
    records.writeUInt16BE(10, 14);
    records.writeUInt32BE(records.length, 16);
    const cmap = Buffer.concat([records, latin, Buffer.from([0, 4, 0, 0])]);
    expect(parseCmap(cmap)?.(0x41)).toBe(true);
  });
});

describe('many-group lookups', () => {
  // 3,000 ranges of 5 code points: range i is [10i, 10i + 4] with glyphs
  // from 1 + 5i, like a CJK font's format 12 map at a smaller scale.
  const ranges: [number, number][] = Array.from({ length: 3000 }, (_, i) => [i * 10, i * 10 + 4]);
  const glyphIds = parseCmapGlyphIds(cmapTable(format12(ranges)));

  it('finds glyph ids at the first, middle and last range of format 12', () => {
    expect(glyphIds?.(0)).toBe(1);
    expect(glyphIds?.(4)).toBe(5);
    expect(glyphIds?.(15000)).toBe(7501);
    expect(glyphIds?.(15004)).toBe(7505);
    expect(glyphIds?.(29990)).toBe(14996);
    expect(glyphIds?.(29994)).toBe(15000);
  });

  it('returns 0 between ranges and past the last range of format 12', () => {
    expect(glyphIds?.(5)).toBe(0);
    expect(glyphIds?.(15005)).toBe(0);
    expect(glyphIds?.(29995)).toBe(0);
    expect(glyphIds?.(0x10ffff)).toBe(0);
  });

  it('reads coverage off the same many-range map', () => {
    const covers = parseCmap(cmapTable(format12(ranges)));
    expect(covers?.(0)).toBe(true);
    expect(covers?.(29994)).toBe(true);
    expect(covers?.(29995)).toBe(false);
    expect(covers?.(0x10ffff)).toBe(false);
  });

  it('finds glyph ids at the first, middle and last segment of format 4', () => {
    const ids = parseCmapGlyphIds(cmapTable(format4Many(500)));
    expect(ids?.(0x100)).toBe(0x101);
    expect(ids?.(0x105)).toBe(0x106);
    expect(ids?.(0x100 + 250 * 16)).toBe(0x100 + 250 * 16 + 251);
    expect(ids?.(0x100 + 499 * 16 + 5)).toBe(0x100 + 499 * 16 + 5 + 500);
  });

  it('returns 0 between segments and before the first segment of format 4', () => {
    const ids = parseCmapGlyphIds(cmapTable(format4Many(500)));
    expect(ids?.(0x61)).toBe(0);
    expect(ids?.(0x100 + 250 * 16 + 6)).toBe(0);
    expect(ids?.(0x10000)).toBe(0);
  });
});
