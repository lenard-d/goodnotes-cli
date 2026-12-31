// Decodes Goodnotes text boxes for the PDF export. Two record formats exist:
// type 8 (older) stores RTF, type 21 (current) stores LZ4-compressed text runs.
// All positions are in page units with y pointing down.
import { fields, type Field, type FieldOf } from './protobuf.ts';

/** The font and color of a text run. */
export interface TextStyle { color?: number[]; font?: string; size?: number; strike?: boolean; underline?: boolean; italic?: boolean; bold?: boolean }
export type TextRun = TextStyle & { text: string };
export interface RTFBox { rect: number[]; rtf: string }
export interface RunBox {
  frame: Buffer | undefined; scale: number; defaults: TextStyle; box: number[]; textRect: number[]; fill: number[];
  border: { width: number; color: number[] }; sticky?: boolean; cornerRadius?: number; author?: string;
}

const find = <Wire extends 0 | 1 | 2 | 5 = 2>(entries: Field[], number: number, wire: Wire = 2 as Wire) =>
  entries.find((field): field is FieldOf<Wire> => field.number === number && field.wire === wire);
const float = <Fallback>(entries: Field[], number: number, fallback: Fallback): number | Fallback => {
  const field = find(entries, number, 5);
  return field ? field.value.readFloatLE() : fallback;
};
const finite = (values: number[]) => {
  if (!values.every(Number.isFinite)) throw new Error('Invalid text box geometry');
  return values;
};
const pair = (buffer: Buffer) => {
  const entries = fields(buffer);
  return finite([float(entries, 1, 0), float(entries, 2, 0)]);
};
// A color message { 1: red, 2: green, 3: blue, 4: alpha }. A missing value is 0, so no alpha means transparent.
const color = (buffer: Buffer) => {
  const entries = fields(buffer);
  const value = [1, 2, 3, 4].map(number => Math.min(1, Math.max(0, float(entries, number, 0))));
  return finite(value);
};

/** Type 8: field 3 is the text area (origin and size), field 6 the RTF document. */
export function decodeTextBox8(buffer: Buffer): RTFBox {
  const entries = fields(buffer);
  const area = find(entries, 3);
  const rtf = find(entries, 6);
  if (!area || !rtf) throw new Error('Unsupported text box');
  const parts = fields(area.value);
  const [x, y] = pair(find(parts, 1)!.value);
  const [width, height] = pair(find(parts, 2)!.value);
  return { rect: [x, y, width, height], rtf: rtf.value.toString('base64') };
}

/**
 * Type 21: field 20 holds origin and scale, 30 the fill color, 31 the border (width and color),
 * and 32 the content: 32.1.2 the compressed runs, 32.2 the text size, 32.5 the default style,
 * 32.10 the insets. Returns the layout and the compressed frame; decode it with textRuns.
 */
export function decodeTextBox21(buffer: Buffer): RunBox {
  const entries = fields(buffer);
  const placement = find(entries, 20);
  const content = find(entries, 32);
  if (!placement || !content) throw new Error('Unsupported text box');
  const place = fields(placement.value);
  const [x, y] = pair(find(place, 1)?.value ?? Buffer.alloc(0));
  const scale = float(place, 3, 1);
  const body = fields(content.value);
  const frame = find(fields(find(body, 1)?.value ?? Buffer.alloc(0)), 2)?.value;
  const [width, height] = pair(find(body, 2)?.value ?? Buffer.alloc(0));
  const insets = fields(find(body, 10)?.value ?? Buffer.alloc(0));
  const [top, left, bottom, right] = [1, 2, 3, 4].map(number => float(insets, number, 0));
  const fill = find(entries, 30) && find(fields(find(entries, 30)!.value), 1);
  const borderEntries = find(entries, 31) ? fields(find(entries, 31)!.value) : [];
  const borderColor = find(borderEntries, 3) && find(fields(find(borderEntries, 3)!.value), 1);
  const defaults = runStyle(find(fields(find(body, 5)?.value ?? Buffer.alloc(0)), 1)?.value);
  return {
    frame, scale: finite([scale])[0], defaults,
    box: finite([x, y, (width + left + right) * scale, (height + top + bottom) * scale]),
    textRect: finite([x + left * scale, y + top * scale, width * scale, height * scale]),
    fill: fill ? color(fill.value) : [0, 0, 0, 0],
    border: { width: float(borderEntries, 1, 0), color: borderColor ? color(borderColor.value) : [0, 0, 0, 0] },
  };
}

// Run style: 3 color, 30 font name, 40 size, 2 underline, 1 strikethrough, 50 italic.
function runStyle(buffer: Buffer | undefined, base: TextStyle = {}): TextStyle {
  if (!buffer) return { ...base };
  const entries = fields(buffer);
  const style = { ...base };
  const colorField = find(entries, 3);
  if (colorField) style.color = color(colorField.value);
  const font = find(entries, 30);
  if (font) style.font = font.value.toString('utf8');
  const size = float(entries, 40, undefined);
  if (size! > 0) style.size = size;
  for (const [number, name] of [[1, 'strike'], [2, 'underline'], [50, 'italic']] as const) {
    const flag = find(entries, number, 0) ?? find(fields(find(entries, number)?.value ?? Buffer.alloc(0)), 1, 0);
    if (flag) style[name] = flag.value === 1n;
  }
  if (style.font && /bold/iu.test(style.font)) style.bold = true;
  return style;
}

/** Turns a decompressed type 21 payload into text runs. Each run is { text, ...style }. */
export function textRuns(payload: Buffer, defaults: TextStyle = {}): TextRun[] {
  const runs: TextRun[] = [];
  for (const entry of fields(payload)) {
    if (entry.number !== 1 || entry.wire !== 2) continue;
    const parts = fields(entry.value);
    const text = find(parts, 1)?.value.toString('utf8') ?? '';
    if (!text) continue;
    runs.push({ text, ...runStyle(find(parts, 2)?.value, defaults) });
  }
  return runs;
}

/**
 * Sticky note (item type 20). Field 20 places it like a type 21 text box, 21.2 holds the
 * note size, 30 the paper color and 31 the content in the type 21 content layout
 * (31.1.2 compressed runs, 31.5 default style). Returns the same shape as decodeTextBox21.
 */
export function decodeStickyNote(buffer: Buffer): RunBox {
  const entries = fields(buffer);
  const placement = find(entries, 20);
  const size = find(fields(find(entries, 21)?.value ?? Buffer.alloc(0)), 2);
  const content = find(entries, 31);
  if (!placement || !size || !content) throw new Error('Unsupported sticky note');
  const place = fields(placement.value);
  const [x, y] = pair(find(place, 1)?.value ?? Buffer.alloc(0));
  const scale = float(place, 3, 1);
  const [width, height] = pair(size.value);
  const body = fields(content.value);
  const frame = find(fields(find(body, 1)?.value ?? Buffer.alloc(0)), 2)?.value;
  const defaults = runStyle(find(fields(find(body, 5)?.value ?? Buffer.alloc(0)), 1)?.value);
  const fill = find(entries, 30);
  const box = finite([x, y, width * scale, height * scale]);
  const inset = 8 * scale;
  return {
    frame, scale: finite([scale])[0], defaults, box,
    textRect: [box[0] + inset, box[1] + inset, Math.max(0, box[2] - 2 * inset), Math.max(0, box[3] - 2 * inset)],
    fill: fill ? color(fill.value) : [1, 0.95, 0.6, 1],
    border: { width: 0, color: [0, 0, 0, 0] },
    // Goodnotes draws the note with round corners and the author name (field 33) at the bottom.
    sticky: true, cornerRadius: 8 * scale, author: find(entries, 33)?.value.toString('utf8') ?? '',
  };
}
