import { fontFamilyNotes, type GlyphWidths } from '../ffmpeg/font.js';
import { captionFonts, safeArea, textWidthEm } from './captions.js';
import { BOX_PADDING_PX, POP_SCALE, TEXT_EDGE_PX, videoLayers } from './compile.js';
import {
  type Anchor,
  type Clip,
  type Composition,
  clipEndSec,
  makeClipId,
  type TextClip,
  type TextStyle,
  TextStyleSchema,
} from './composition.js';
import { type CompositionOp, colorClip, textClip, videoTrack } from './ops.js';

/**
 * Author cards: who is talking, and where to follow them. A name tag puts the
 * speaker's name and role on dark boxes over the picture, at the safe side
 * just above the caption line; an end card fills the frame after the picture
 * with the name, a handle and a call to action, centered. Each line is a text
 * clip on the `cards` track placed by its baseline, so the lines sit where the
 * look has them whatever letters they hold. Sizes are for a canvas 1080 px on
 * its short side and scale with it, as the caption looks do.
 */

export type CardName = 'name-tag' | 'end-card';

/** The text track cards go on: not the caption track, which captions replace. */
export const CARD_TRACK = 'cards';

export interface CardRequest {
  card: CardName;
  /** Timeline second the card starts at; an end card's is where the picture ends. */
  fromSec: number;
  toSec: number;
  name: string;
  /** A name tag's second line. */
  role?: string;
  /** An end card's second and third lines. */
  handle?: string;
  cta?: string;
  /** Overrides Montserrat for every line. */
  fontFamily?: string;
}

export interface CardPlan {
  ops: CompositionOp[];
  preset: CardName;
  fromSec: number;
  toSec: number;
  track: string;
  /** The clips it adds: an end card's background first, then a clip per line. */
  clipIds: string[];
  warnings: string[];
}

/** Thrown when a card can't go where it was asked. */
export class CardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CardError';
  }
}

/** "a name-tag" or "an end-card", for messages; `isStart` capitalizes it. */
export function aCard(card: CardName, isStart = false): string {
  const article = card === 'end-card' ? 'an' : 'a';
  return `${isStart ? article.replace('a', 'A') : article} ${card}`;
}

const MIN_CARD_SEC = 0.5;
const ABUT_EPSILON = 1e-3;
// Decimal clip boundaries can differ by a floating-point rounding error.
const TIME_ROUNDOFF = 1e-9;
const CARD_BOX = 'black@0.65';
const END_CARD_COLOR = '#111318';
const FAMILY = 'Montserrat';
const PADDING_MAX = TextStyleSchema.shape.padding.unwrap().maxValue ?? Number.POSITIVE_INFINITY;
const LINE_BREAK = /[\n\r\v\f\u0085\u2028\u2029]/u;
/** About how far a line's letters reach above and below its baseline, in em,
 *  for telling when other text sits at the same height. */
const ASCENT_EM = 0.8;
const DESCENT_EM = 0.25;

interface Line {
  label: string;
  text: string;
  size: number;
  weight: number;
  color: string;
  baselineY: number;
  /** The box's reach past the text, for a line on a box. */
  padding?: number;
}

/** Plan an author card over a timeline range: one undoable batch. */
export function planCard(
  comp: Composition,
  request: CardRequest,
  mintId: () => string = makeClipId,
): CardPlan {
  const { card, fromSec } = request;
  const requestedDuration = request.toSec - fromSec;
  const lines = cardLines(request);
  if (
    fromSec < 0 ||
    !Number.isFinite(requestedDuration) ||
    requestedDuration < MIN_CARD_SEC - TIME_ROUNDOFF
  ) {
    throw new CardError(
      `${aCard(card, true)} needs a range of at least ${MIN_CARD_SEC} s that starts at 0 or later, got ${fromSec}–${request.toSec} s.`,
    );
  }
  const track = comp.tracks.find((t) => t.id === CARD_TRACK);
  if (track && (track.kind !== 'video' || track.clips.some((c) => c.kind !== 'text'))) {
    throw new CardError(
      `Track "${CARD_TRACK}" holds more than text; cards need it for their text. Rename or empty that track.`,
    );
  }
  const { picture } = videoLayers(comp);
  if (!picture && comp.tracks.some((t) => t.kind === 'video' && t.clips.length > 0)) {
    throw new CardError(
      `There is more than one picture track. Put the picture on a single track before adding ${aCard(card)}.`,
    );
  }
  if (!picture || picture.clips.every((c) => c.kind === 'text')) {
    throw new CardError(
      `The timeline has no picture track to put ${aCard(card)} on. Add the video first.`,
    );
  }
  const end = picture.clips.reduce((max, c) => Math.max(max, clipEndSec(c)), 0);
  if (card === 'name-tag' && request.toSec > end + ABUT_EPSILON) {
    throw new CardError(
      `The picture ends at ${end.toFixed(3)} s, before the range does, and a name tag shows over the picture. End the range there.`,
    );
  }
  if (card === 'end-card' && Math.abs(fromSec - end) > ABUT_EPSILON) {
    throw new CardError(
      `An end card goes right after the picture, which ends at ${end.toFixed(3)} s. Start it there (fromSec ${end.toFixed(3)}).`,
    );
  }
  const startSec = card === 'end-card' ? end : fromSec;
  const toSec = card === 'end-card' ? startSec + requestedDuration : Math.min(request.toSec, end);
  const durationSec = toSec - startSec;
  if (card === 'name-tag') {
    let covered = startSec;
    for (const clip of [...picture.clips].sort((a, b) => a.startSec - b.startSec)) {
      if (clip.startSec > covered + ABUT_EPSILON) break;
      covered = Math.max(covered, clipEndSec(clip));
    }
    if (covered < toSec - TIME_ROUNDOFF || durationSec < MIN_CARD_SEC - TIME_ROUNDOFF) {
      throw new CardError(
        'There is no picture for the full name tag range. Choose at least 0.5 s of continuous picture.',
      );
    }
  }

  const taken = track?.clips.find((c) => overlapsRange(c, startSec, toSec));
  if (taken) {
    throw new CardError(
      `Track "${CARD_TRACK}" already shows clip "${taken.id}" from ${taken.startSec.toFixed(2)} to ${clipEndSec(taken).toFixed(2)} s. Pick a range clear of it, or remove that card first.`,
    );
  }

  // An end card's background goes on the picture track, behind its lines.
  const background =
    card === 'end-card'
      ? colorClip({
          id: mintId(),
          color: END_CARD_COLOR,
          startSec,
          durationSec,
        })
      : undefined;
  const family = request.fontFamily ?? FAMILY;
  const placed = placeLines(comp, card, lines);
  const warnings = new Set<string>();
  const texts = placed.map((line) => {
    const widths = captionFonts({ family, weight: line.weight })(line.text);
    if (widths === null) {
      throw new CardError(
        `No font tried has every character in the ${card}'s ${line.label} "${line.text}". ` +
          'Pass --font-family (fontFamily) with an installed font that covers the whole line.',
      );
    }
    const size = fitSize(line, widths);
    const padding = line.padding ?? 0;
    if (
      line.baselineY - size * ASCENT_EM - padding < 0 ||
      line.baselineY + size * DESCENT_EM + padding > comp.height
    ) {
      throw new CardError(
        `The canvas is too short for the ${card}'s ${line.label}. Use a taller canvas.`,
      );
    }
    if (size < line.size) {
      warnings.add(
        `The ${line.label} is too wide for the safe area at ${line.size} px, so it is drawn at ${size} px. Shorten it to keep the size.`,
      );
    }
    for (const note of fontFamilyNotes({ family, weight: line.weight }, [line.text])) {
      warnings.add(note);
    }
    const style: Partial<TextStyle> = {
      fontFamily: family,
      fontWeight: line.weight,
      fontSize: size,
      color: line.color,
      background: line.padding === undefined ? null : CARD_BOX,
      ...(line.padding !== undefined && { padding: line.padding }),
      anchor: line.anchor,
      margin: line.margin,
      baselineY: line.baselineY,
    };
    return textClip({
      id: mintId(),
      text: line.text,
      startSec,
      durationSec,
      style,
    });
  });
  if (card === 'name-tag') {
    for (const warning of overlapWarnings(comp, texts, startSec, toSec)) warnings.add(warning);
  }

  const ops: CompositionOp[] = [];
  const pictureIndex = comp.tracks.indexOf(picture);
  if (!track) ops.push({ op: 'addTrack', track: videoTrack({ id: CARD_TRACK }) });
  else if (comp.tracks.indexOf(track) < pictureIndex) {
    // The picture would hide text under it: lift the track to the top.
    ops.push({ op: 'removeTrack', trackId: CARD_TRACK }, { op: 'addTrack', track });
  }
  if (background) {
    // Appending a clip would activate a transition left on the last picture.
    const last = picture.clips.find((c) => clipEndSec(c) === end);
    if (last && picture.transitions.some((t) => t.afterClipId === last.id)) {
      ops.push({ op: 'removeTransition', trackId: picture.id, afterClipId: last.id });
      warnings.add(
        `Removed the unused transition after "${last.id}" so the end card starts after the picture.`,
      );
    }
    ops.push({ op: 'addClip', trackId: picture.id, clip: background });
  }
  for (const clip of texts) ops.push({ op: 'addClip', trackId: CARD_TRACK, clip });

  return {
    ops,
    preset: card,
    fromSec: startSec,
    toSec,
    track: CARD_TRACK,
    clipIds: [...(background ? [background.id] : []), ...texts.map((c) => c.id)],
    warnings: [...warnings],
  };
}

/** A card's lines from the request, refused when one is blank, spans lines,
 *  or belongs to the other card. */
function cardLines(request: CardRequest): { label: string; text: string }[] {
  const { card } = request;
  const own = card === 'name-tag' ? ['role'] : ['handle', 'cta'];
  for (const field of ['role', 'handle', 'cta'] as const) {
    if (request[field] !== undefined && !own.includes(field)) {
      throw new CardError(
        `${aCard(card, true)} takes a name${card === 'name-tag' ? ' and a role' : ', a handle and a call to action (cta)'}, not a ${field}.`,
      );
    }
  }
  const fields: [string, string, string | undefined][] =
    card === 'name-tag'
      ? [
          ['name', 'name', request.name],
          ['role', 'role', request.role],
        ]
      : [
          ['name', 'name', request.name],
          ['handle', 'handle', request.handle],
          ['cta', 'call to action', request.cta],
        ];
  const lines: { label: string; text: string }[] = [];
  for (const [field, label, text] of fields) {
    if (text === undefined && field !== 'name') continue;
    if (!text?.trim()) throw new CardError(`${aCard(card, true)}'s ${label} can't be blank.`);
    if (LINE_BREAK.test(text)) {
      throw new CardError(`${aCard(card, true)}'s ${label} is one line; take out its line break.`);
    }
    if (/\p{Cc}/u.test(text))
      throw new CardError(
        `${aCard(card, true)}'s ${label} contains a control character. Use plain single-line text.`,
      );
    lines.push({ label, text });
  }
  return lines;
}

interface PlacedLine extends Line {
  anchor: Anchor;
  margin: { x: number; y: number };
  /** Pixels the line may take across. */
  room: number;
}

/** Where each line goes and how it looks, on this canvas. */
function placeLines(
  comp: Composition,
  card: CardName,
  lines: { label: string; text: string }[],
): PlacedLine[] {
  const scale = Math.min(comp.width, comp.height) / 1080;
  const px = (size: number, max = Number.POSITIVE_INFINITY): number =>
    Math.min(max, Math.max(1, Math.round(size * scale)));
  const { side, bottom } = safeArea(comp);
  const text = (label: string): string | undefined => lines.find((l) => l.label === label)?.text;
  const looks: Line[] = [];
  if (card === 'name-tag') {
    // Left-aligned at the safe side, the role just above the caption line.
    const x = side + px(12);
    const roleBaseline = comp.height - bottom - px(178);
    const name = text('name') ?? '';
    looks.push({
      label: 'name',
      text: name,
      size: px(62),
      weight: 800,
      color: 'white',
      baselineY: roleBaseline - px(82),
      padding: px(16, PADDING_MAX),
    });
    const role = text('role');
    if (role !== undefined) {
      looks.push({
        label: 'role',
        text: role,
        size: px(38),
        weight: 700,
        color: '#FFE600',
        baselineY: roleBaseline,
        padding: px(14, PADDING_MAX),
      });
    }
    // Each box ends inside the safe side on the right too.
    return looks.map((line) => ({
      ...line,
      anchor: 'top-left',
      margin: { x, y: bottom },
      room: comp.width - side - x - (line.padding ?? 0),
    }));
  }
  const middle = Math.round(comp.height / 2);
  const rows: Record<string, Omit<Line, 'label' | 'text'>> = {
    name: { size: px(104), weight: 900, color: 'white', baselineY: middle - px(60) },
    handle: { size: px(60), weight: 800, color: '#FFE600', baselineY: middle + px(50) },
    'call to action': { size: px(46), weight: 700, color: '#B8BCC6', baselineY: middle + px(150) },
  };
  return lines.map((line) => ({
    ...line,
    ...(rows[line.label] as Omit<Line, 'label' | 'text'>),
    anchor: 'top-center',
    margin: { x: side, y: bottom },
    room: comp.width - 2 * side,
  }));
}

/** A line's font size: its look's, or smaller when the line is too wide for
 *  its room (drawtext doesn't wrap). */
function fitSize(line: PlacedLine, widths: GlyphWidths | undefined): number {
  const em = textWidthEm(line.text, widths);
  if (em > line.room) {
    throw new CardError(
      `The ${line.label} cannot fit in the safe area even at 1 px. Shorten it or use a wider canvas.`,
    );
  }
  if (em * line.size <= line.room) return line.size;
  return Math.floor(line.room / em);
}

function overlapsRange(clip: Clip, fromSec: number, toSec: number): boolean {
  return clip.startSec < toSec - TIME_ROUNDOFF && clipEndSec(clip) > fromSec + TIME_ROUNDOFF;
}

/** Warnings for text on other tracks shown during the name tag at about its
 *  height, such as one-word captions, which sit 40% of the way up. */
function overlapWarnings(
  comp: Composition,
  tag: TextClip[],
  fromSec: number,
  toSec: number,
): string[] {
  const bands = tag.map((c) => textBand(comp, c));
  const warnings: string[] = [];
  for (const track of comp.tracks) {
    if (track.id === CARD_TRACK || track.kind !== 'video') continue;
    const hit = track.clips.find((c): c is TextClip => {
      if (c.kind !== 'text' || !overlapsRange(c, fromSec, toSec)) return false;
      const [t, b] = textBand(comp, c);
      return bands.some(([top, bottom]) => t < bottom && b > top);
    });
    if (hit) {
      warnings.push(
        `The name tag sits at the height of the text on track "${track.id}" (clip "${hit.id}", ${hit.startSec.toFixed(2)}–${clipEndSec(hit).toFixed(2)} s), as one-word captions do, so the two may overlap. Put the tag where that text doesn't show, or use another caption style.`,
      );
    }
  }
  return warnings;
}

/** About where a text clip's drawing reaches up and down the frame: its
 *  letters at their largest, and its box or outline. */
function textBand(comp: Composition, clip: TextClip): [number, number] {
  const { style } = clip;
  const size = style.fontSize * (style.pop ? 1 + POP_SCALE : 1);
  const box = Math.max(
    style.background ? (style.padding ?? BOX_PADDING_PX) : 0,
    style.highlight?.background ? (style.highlight.padding ?? BOX_PADDING_PX) : 0,
  );
  const outline = style.outline?.width ?? 0;
  const shadowY = style.shadow?.y ?? 0;
  const lineCount = clip.text.split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/u).length;
  const height = lineCount * (ASCENT_EM + DESCENT_EM) * size;
  let top: number;
  if (style.baselineY !== undefined) top = style.baselineY - ASCENT_EM * size;
  else {
    const margin = style.margin?.y ?? TEXT_EDGE_PX;
    top = style.anchor.startsWith('top')
      ? margin
      : style.anchor.startsWith('bottom')
        ? comp.height - margin - height
        : (comp.height - height) / 2;
  }
  return [
    top - Math.max(box, outline - Math.min(0, shadowY)),
    top + height + Math.max(box, outline + Math.max(0, shadowY)),
  ];
}
