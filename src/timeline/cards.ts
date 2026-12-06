import { fontFamilyNotes, type GlyphWidths } from '../ffmpeg/font.js';
import { captionFonts, safeArea, textWidthEm } from './captions.js';
import { BOX_PADDING_PX, POP_SCALE, TEXT_EDGE_PX, videoLayers } from './compile.js';
import {
  type Anchor,
  type Clip,
  type Composition,
  clipEndSec,
  drawnText,
  makeClipId,
  type TextClip,
  type TextStyle,
  TextStyleSchema,
} from './composition.js';
import { type CompositionOp, colorClip, textClip, videoTrack } from './ops.js';

/**
 * Text cards over a timeline range. Author cards say who is talking and where
 * to follow them: a name tag puts the speaker's name and role on dark boxes
 * over the picture, at the safe side just above the caption line; an end card
 * fills the frame after the picture with the name, a handle and a call to
 * action, centered. Hook titles put a short's opening line over its first
 * seconds: a hook title in outlined capitals at the top, below the feeds' top
 * bar, or a hook card in capitals on dark boxes a little above the middle.
 * Each line is a text clip placed by its baseline, so the lines sit where the
 * look has them whatever letters they hold. Sizes are for a canvas 1080 px on
 * its short side and scale with it, as the caption looks do.
 */

export type CardName = 'name-tag' | 'end-card';
export type HookName = 'hook-title' | 'hook-card';

/** The text track cards go on: not the caption track, which captions replace. */
export const CARD_TRACK = 'cards';
/** The text track hooks go on, apart from the cards, so a hook can show
 *  while a name tag does. */
export const HOOK_TRACK = 'hooks';

export interface CardRequest {
  card: CardName | HookName;
  /** Timeline second the card starts at; an end card's is where the picture ends. */
  fromSec: number;
  toSec: number;
  /** An author card's first line. */
  name?: string;
  /** A name tag's second line. */
  role?: string;
  /** An end card's second and third lines. */
  handle?: string;
  cta?: string;
  /** A hook's words; a line break among them ends a line. */
  text?: string;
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

/** A hook's plan: a clip per line on the hooks track. */
export interface HookPlan extends Omit<CardPlan, 'preset'> {
  preset: HookName;
}

/** Whether a preset is a hook title. */
export function isHook(name: string): name is HookName {
  return name === 'hook-title' || name === 'hook-card';
}

/** Whether a preset adds text from the user: an author card or a hook. */
export function isTextCard(name: string): name is CardName | HookName {
  return name === 'name-tag' || name === 'end-card' || isHook(name);
}

/** Thrown when a card can't go where it was asked. */
export class CardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CardError';
  }
}

/** "a name-tag" or "an end-card", for messages; `isStart` capitalizes it. */
export function aCard(card: CardName | HookName, isStart = false): string {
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
const OUTLINE_MAX =
  TextStyleSchema.shape.outline.unwrap().shape.width.maxValue ?? Number.POSITIVE_INFINITY;
const SHADOW_MAX =
  TextStyleSchema.shape.shadow.unwrap().shape.y.maxValue ?? Number.POSITIVE_INFINITY;
const LINE_BREAK = /[\n\r\v\f\u0085\u2028\u2029]/u;
/** What messages call each card. */
const SPOKEN: Record<CardName | HookName, string> = {
  'name-tag': 'name tag',
  'end-card': 'end card',
  'hook-title': 'hook title',
  'hook-card': 'hook card',
};
/** Share of a portrait canvas a hook keeps below the top edge, clear of the
 *  feeds' top bar (tabs, search, camera). Other shapes keep the usual 40 px. */
const PORTRAIT_TOP_SHARE = 0.125;
const HOOK_MAX_LINES = 3;
// Line widths summed from letter widths can differ by a rounding error.
const WIDTH_ROUNDOFF = 1e-9;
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
  uppercase?: boolean;
  outline?: TextStyle['outline'];
  shadow?: TextStyle['shadow'];
}

/** Plan an author card or a hook over a timeline range: one undoable batch. */
export function planCard(
  comp: Composition,
  request: CardRequest,
  mintId: () => string = makeClipId,
): CardPlan | HookPlan {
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
  const trackId = isHook(card) ? HOOK_TRACK : CARD_TRACK;
  const track = comp.tracks.find((t) => t.id === trackId);
  if (track && (track.kind !== 'video' || track.clips.some((c) => c.kind !== 'text'))) {
    throw new CardError(
      `Track "${trackId}" holds more than text; ${isHook(card) ? 'hooks' : 'cards'} need it for their text. Rename or empty that track.`,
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
  const isOverPicture = card !== 'end-card';
  if (isOverPicture && request.toSec > end + ABUT_EPSILON) {
    throw new CardError(
      `The picture ends at ${end.toFixed(3)} s, before the range does, and a ${SPOKEN[card]} shows over the picture. End the range there.`,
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
  if (isOverPicture) {
    let covered = startSec;
    for (const clip of [...picture.clips].sort((a, b) => a.startSec - b.startSec)) {
      if (clip.startSec > covered + ABUT_EPSILON) break;
      covered = Math.max(covered, clipEndSec(clip));
    }
    if (covered < toSec - TIME_ROUNDOFF || durationSec < MIN_CARD_SEC - TIME_ROUNDOFF) {
      throw new CardError(
        `There is no picture for the full ${SPOKEN[card]} range. Choose at least 0.5 s of continuous picture.`,
      );
    }
  }

  const taken = track?.clips.find((c) => overlapsRange(c, startSec, toSec));
  if (taken) {
    throw new CardError(
      `Track "${trackId}" already shows clip "${taken.id}" from ${taken.startSec.toFixed(2)} to ${clipEndSec(taken).toFixed(2)} s. Pick a range clear of it, or remove that ${isHook(card) ? 'hook' : 'card'} first.`,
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
  const warnings = new Set<string>();
  const placed = isHook(card)
    ? placeHook(comp, card, lines, family, warnings)
    : placeLines(comp, card, lines);
  const texts = placed.map((line) => {
    const shown = drawnText(line.text, line);
    const widths = captionFonts({ family, weight: line.weight })(shown);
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
    for (const note of fontFamilyNotes({ family, weight: line.weight }, [shown])) {
      warnings.add(note);
    }
    const style: Partial<TextStyle> = {
      fontFamily: family,
      fontWeight: line.weight,
      fontSize: size,
      color: line.color,
      background: line.padding === undefined ? null : CARD_BOX,
      ...(line.padding !== undefined && { padding: line.padding }),
      ...(line.uppercase && { uppercase: true }),
      ...(line.outline && { outline: line.outline }),
      ...(line.shadow && { shadow: line.shadow }),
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
  if (isOverPicture) {
    for (const warning of overlapWarnings(comp, card, trackId, texts, startSec, toSec)) {
      warnings.add(warning);
    }
  }

  const ops: CompositionOp[] = [];
  const pictureIndex = comp.tracks.indexOf(picture);
  if (!track) ops.push({ op: 'addTrack', track: videoTrack({ id: trackId }) });
  else if (comp.tracks.indexOf(track) < pictureIndex) {
    // The picture would hide text under it: lift the track to the top.
    ops.push({ op: 'removeTrack', trackId }, { op: 'addTrack', track });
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
  for (const clip of texts) ops.push({ op: 'addClip', trackId, clip });

  return {
    ops,
    preset: card,
    fromSec: startSec,
    toSec,
    track: trackId,
    clipIds: [...(background ? [background.id] : []), ...texts.map((c) => c.id)],
    warnings: [...warnings],
  };
}

type LineField = 'name' | 'role' | 'handle' | 'cta' | 'text';

/** Each card's lines: the request field and what messages call it. The first
 *  is required. */
const CARD_FIELDS: Record<CardName | HookName, [LineField, string][]> = {
  'name-tag': [
    ['name', 'name'],
    ['role', 'role'],
  ],
  'end-card': [
    ['name', 'name'],
    ['handle', 'handle'],
    ['cta', 'call to action'],
  ],
  'hook-title': [['text', 'text']],
  'hook-card': [['text', 'text']],
};
const TAKES: Record<CardName | HookName, string> = {
  'name-tag': 'a name and a role',
  'end-card': 'a name, a handle and a call to action (cta)',
  'hook-title': "the hook's text",
  'hook-card': "the hook's text",
};
const HOOK_BREAK = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/u;

/** A card's lines from the request, refused when one is blank, spans lines,
 *  or belongs to another card. A hook's text may span up to three lines,
 *  each a line here. */
function cardLines(request: CardRequest): { label: string; text: string }[] {
  const { card } = request;
  const fields = CARD_FIELDS[card];
  for (const field of ['name', 'role', 'handle', 'cta', 'text'] as const) {
    if (request[field] !== undefined && !fields.some(([own]) => own === field)) {
      throw new CardError(
        `${aCard(card, true)} takes ${TAKES[card]}, not ${field === 'text' ? 'text' : `a ${field}`}.`,
      );
    }
  }
  const lines: { label: string; text: string }[] = [];
  for (const [index, [field, label]] of fields.entries()) {
    const text = request[field];
    if (text === undefined && index > 0) continue;
    if (!text?.trim()) throw new CardError(`${aCard(card, true)}'s ${label} can't be blank.`);
    if (isHook(card)) {
      const parts = text.trim().split(HOOK_BREAK);
      if (parts.length > HOOK_MAX_LINES) {
        throw new CardError(
          `${aCard(card, true)} shows up to ${HOOK_MAX_LINES} lines, and its text has ${parts.length}. Take out a line break, or shorten it.`,
        );
      }
      for (const part of parts) {
        if (!part.trim()) {
          throw new CardError(
            `${aCard(card, true)}'s text has a blank line. Take out the extra line break.`,
          );
        }
        if (/\p{Cc}/u.test(part)) {
          throw new CardError(
            `${aCard(card, true)}'s text contains a control character. Use plain text, with line breaks only between lines.`,
          );
        }
        lines.push({ label, text: part.trim().split(/ +/u).join(' ') });
      }
      continue;
    }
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

/** Where a hook's lines go and how they look: the text's own lines, or its
 *  words wrapped into the fewest lines (up to three) that fit, balanced. All
 *  lines share the look's size, or the size that fits the widest of them. */
function placeHook(
  comp: Composition,
  card: HookName,
  given: { label: string; text: string }[],
  family: string,
  warnings: Set<string>,
): PlacedLine[] {
  const scale = Math.min(comp.width, comp.height) / 1080;
  const px = (size: number, max = Number.POSITIVE_INFINITY): number =>
    Math.min(max, Math.max(1, Math.round(size * scale)));
  const { side, bottom } = safeArea(comp);
  const top =
    comp.height > comp.width ? Math.round(PORTRAIT_TOP_SHARE * comp.height) : TEXT_EDGE_PX;
  const weight = 900;
  const isTitle = card === 'hook-title';
  // The title takes the word-highlight captions' outline and shadow; the card
  // sits on the name tag's dark box.
  const outline = isTitle ? { width: px(7, OUTLINE_MAX), color: 'black' } : undefined;
  const shadow = isTitle ? { x: 0, y: px(6, SHADOW_MAX), color: 'black@0.55' } : undefined;
  const padding = isTitle ? undefined : px(24, PADDING_MAX);
  const look = isTitle ? { size: px(84), color: 'white' } : { size: px(80), color: '#FFE600' };
  // How far the drawing reaches past the letters: the outline (and shadow,
  // below), or the box.
  const reach = padding ?? outline?.width ?? 0;
  const below = reach + Math.max(0, shadow?.y ?? 0);
  const room = comp.width - 2 * side - 2 * reach;

  const whole = given.map((l) => l.text).join(' ');
  const widths = captionFonts({ family, weight })(drawnText(whole, { uppercase: true }));
  if (widths === null) {
    throw new CardError(
      `No font tried has every character in the ${card}'s text "${whole}". ` +
        'Pass --font-family (fontFamily) with an installed font that covers the whole line.',
    );
  }
  const em = (text: string): number => textWidthEm(drawnText(text, { uppercase: true }), widths);
  const texts =
    given.length > 1
      ? given.map((l) => l.text)
      : wrapWords((given[0]?.text ?? '').split(' '), em, room / look.size);
  const widest = Math.max(...texts.map(em));
  const size = widest * look.size <= room ? look.size : Math.floor(room / widest);
  if (size < 1) {
    throw new CardError(
      `The ${card}'s text cannot fit in the safe area even at 1 px. Shorten it or use a wider canvas.`,
    );
  }
  if (size < look.size) {
    const count = `${texts.length} line${texts.length === 1 ? '' : 's'}`;
    warnings.add(
      `The ${card}'s text is too wide for the safe area in ${count} at ${look.size} px, so it is drawn at ${size} px. Shorten it${given.length > 1 ? ' or move its line breaks' : ''} to keep the size.`,
    );
  }

  let baselines: number[];
  if (isTitle) {
    // The first line hangs just below the top bar, the rest follow it down.
    const step = Math.round(size * 1.12);
    const first = top + px(36) + size;
    baselines = texts.map((_, i) => first + i * step);
  } else {
    // Boxes nearly touching, the block centered on the capitals' middle
    // (about 0.35 em above the baseline) a little above the frame's middle,
    // clear of the name tag.
    const step = Math.round(size * 1.22 + 2 * (padding ?? 0) - px(8));
    const middle = Math.round(comp.height / 2) - px(140);
    const first = Math.round(middle - ((texts.length - 1) * step) / 2 + 0.35 * size);
    baselines = texts.map((_, i) => first + i * step);
  }
  const blockTop = (baselines[0] ?? 0) - ASCENT_EM * size - reach;
  const blockBottom = (baselines.at(-1) ?? 0) + DESCENT_EM * size + below;
  if (blockTop < top || blockBottom > comp.height - bottom) {
    throw new CardError(
      `The canvas is too short for the ${card}'s ${texts.length} line${texts.length === 1 ? '' : 's'} inside the safe area. Use a taller canvas, or a shorter hook.`,
    );
  }
  return texts.map((text, i) => ({
    label: 'text',
    text,
    size,
    weight,
    color: look.color,
    baselineY: baselines[i] ?? 0,
    ...(padding !== undefined && { padding }),
    uppercase: true,
    ...(outline && { outline }),
    ...(shadow && { shadow }),
    anchor: 'top-center',
    margin: { x: side, y: top },
    room,
  }));
}

/** Words in the fewest lines, up to three, whose widest fits `room` em, or in
 *  three when none do. Of the ways to break them into that many lines, the
 *  one whose widest line is narrowest, then whose lines are the most even. */
function wrapWords(words: string[], em: (text: string) => number, room: number): string[] {
  const space = em(' ');
  const ends = [0];
  for (const word of words) ends.push((ends.at(-1) ?? 0) + em(word));
  const count = words.length;
  const width = (from: number, to: number): number =>
    (ends[to] ?? 0) - (ends[from] ?? 0) + (to - from - 1) * space;
  let best = { cuts: [] as number[], widest: width(0, count), spread: 0 };
  const consider = (cuts: number[]): void => {
    const bounds = [0, ...cuts, count];
    let widest = 0;
    let narrowest = Number.POSITIVE_INFINITY;
    for (let k = 1; k < bounds.length; k++) {
      const w = width(bounds[k - 1] ?? 0, bounds[k] ?? 0);
      widest = Math.max(widest, w);
      narrowest = Math.min(narrowest, w);
    }
    const spread = widest - narrowest;
    if (
      widest < best.widest - WIDTH_ROUNDOFF ||
      (widest <= best.widest + WIDTH_ROUNDOFF && spread < best.spread - WIDTH_ROUNDOFF)
    ) {
      best = { cuts, widest, spread };
    }
  };
  // A line more is taken only when it narrows the widest line: at the same
  // widest, its narrowest line is never wider, so it never evens them more.
  if (best.widest > room && count >= 2) {
    for (let i = 1; i < count; i++) consider([i]);
  }
  if (best.widest > room && count >= HOOK_MAX_LINES) {
    for (let i = 1; i < count - 1; i++) {
      for (let j = i + 1; j < count; j++) consider([i, j]);
    }
  }
  const bounds = [0, ...best.cuts, count];
  return bounds.slice(1).map((to, k) => words.slice(bounds[k], to).join(' '));
}

/** A line's font size: its look's, or smaller when the line is too wide for
 *  its room (drawtext doesn't wrap). */
function fitSize(line: PlacedLine, widths: GlyphWidths | undefined): number {
  const em = textWidthEm(drawnText(line.text, line), widths);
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

/** Warnings for text on other tracks shown during a name tag or a hook at
 *  about its height, such as one-word captions, which sit 40% of the way up. */
function overlapWarnings(
  comp: Composition,
  card: CardName | HookName,
  trackId: string,
  tag: TextClip[],
  fromSec: number,
  toSec: number,
): string[] {
  const bands = tag.map((c) => textBand(comp, c));
  const warnings: string[] = [];
  const advice =
    card === 'name-tag'
      ? ", as one-word captions do, so the two may overlap. Put the tag where that text doesn't show, or use another caption style."
      : ", so the two may overlap. Show the hook where that text doesn't, shorten it, or use another caption style.";
  for (const track of comp.tracks) {
    if (track.id === trackId || track.kind !== 'video') continue;
    const hit = track.clips.find((c): c is TextClip => {
      if (c.kind !== 'text' || !overlapsRange(c, fromSec, toSec)) return false;
      const [t, b] = textBand(comp, c);
      return bands.some(([top, bottom]) => t < bottom && b > top);
    });
    if (hit) {
      warnings.push(
        `The ${SPOKEN[card]} sits at the height of the text on track "${track.id}" (clip "${hit.id}", ${hit.startSec.toFixed(2)}–${clipEndSec(hit).toFixed(2)} s)${advice}`,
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
