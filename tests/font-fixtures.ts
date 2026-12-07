import { fontFileFor, type GlyphWidths, glyphWidthsOf } from '../src/ffmpeg/font.js';

/**
 * A minimal font file holding only the tables caption fitting reads (`cmap`,
 * `head`, `hhea`, `hmtx`). Each [first, last, advance] range maps its code
 * points to consecutive glyphs, each `advance` em wide; `lines` are how far
 * above and below the baseline the font's ascender and descender lines sit, in em.
 */
export function metricFont(
  ranges: [number, number, number][],
  lines: { ascender?: number; descender?: number } = {},
): Buffer {
  const unitsPerEm = 1000;
  const sub = Buffer.alloc(16 + ranges.length * 12);
  sub.writeUInt16BE(12, 0);
  sub.writeUInt32BE(sub.length, 4);
  sub.writeUInt32BE(ranges.length, 12);
  // Glyph 0 is .notdef: the first range starts at glyph 1.
  const advances = [0];
  ranges.forEach(([first, last, advance], i) => {
    sub.writeUInt32BE(first, 16 + i * 12);
    sub.writeUInt32BE(last, 20 + i * 12);
    sub.writeUInt32BE(advances.length, 24 + i * 12);
    for (let cp = first; cp <= last; cp++) advances.push(Math.round(advance * unitsPerEm));
  });
  const cmap = Buffer.concat([Buffer.alloc(12), sub]);
  cmap.writeUInt16BE(1, 2);
  cmap.writeUInt16BE(3, 4);
  cmap.writeUInt16BE(10, 6);
  cmap.writeUInt32BE(12, 8);
  const head = Buffer.alloc(54);
  head.writeUInt16BE(unitsPerEm, 18);
  const hhea = Buffer.alloc(36);
  hhea.writeInt16BE(Math.round((lines.ascender ?? 0) * unitsPerEm), 4);
  hhea.writeInt16BE(-Math.round((lines.descender ?? 0) * unitsPerEm), 6);
  hhea.writeUInt16BE(advances.length, 34);
  const hmtx = Buffer.alloc(advances.length * 4);
  advances.forEach((a, g) => {
    hmtx.writeUInt16BE(a, g * 4);
  });
  const tables: [string, Buffer][] = [
    ['cmap', cmap],
    ['head', head],
    ['hhea', hhea],
    ['hmtx', hmtx],
  ];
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

/**
 * The widths of the font export draws `text` with: compile.ts asks
 * `fontFileFor` with `always` for text over the picture. Undefined when no
 * font has the glyphs (export then refuses the text) or none is readable.
 */
export function drawnWidths(text: string): GlyphWidths | undefined {
  let file: string | undefined;
  try {
    file = fontFileFor(text, { always: true });
  } catch {
    return undefined;
  }
  return file ? (glyphWidthsOf(file) ?? undefined) : undefined;
}
