// Decodes Goodnotes text boxes for the PDF export. Two record formats exist:
// type 8 (older) stores RTF, type 21 (current) stores LZ4-compressed text runs.
// All positions are in page units with y pointing down.
import { fields } from './protobuf.mjs';

const find = (entries, number, wire = 2) => entries.find(field => field.number === number && field.wire === wire);
const float = (entries, number, fallback) => {
  const field = find(entries, number, 5);
  return field ? field.value.readFloatLE() : fallback;
};
const finite = values => {
  if (!values.every(Number.isFinite)) throw new Error('Invalid text box geometry');
  return values;
};
const pair = buffer => {
  const entries = fields(buffer);
  return finite([float(entries, 1, 0), float(entries, 2, 0)]);
};
// A color message { 1: red, 2: green, 3: blue, 4: alpha }. A missing value is 0, so no alpha means transparent.
const color = buffer => {
  const entries = fields(buffer);
  const value = [1, 2, 3, 4].map(number => Math.min(1, Math.max(0, float(entries, number, 0))));
  return finite(value);
};

/** Type 8: field 3 is the text area (origin and size), field 6 the RTF document. */
export function decodeTextBox8(buffer) {
  const entries = fields(buffer);
  const area = find(entries, 3);
  const rtf = find(entries, 6);
  if (!area || !rtf) throw new Error('Unsupported text box');
  const parts = fields(area.value);
  const [x, y] = pair(find(parts, 1).value);
  const [width, height] = pair(find(parts, 2).value);
  return { rect: [x, y, width, height], rtf: rtf.value.toString('base64') };
}

/**
 * Type 21: field 20 holds origin and scale, 30 the fill color, 31 the border (width and color),
 * and 32 the content: 32.1.2 the compressed runs, 32.2 the text size, 32.5 the default style,
 * 32.10 the insets. Returns the layout and the compressed frame; decode it with textRuns.
 */
export function decodeTextBox21(buffer) {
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
  const fill = find(entries, 30) && find(fields(find(entries, 30).value), 1);
  const borderEntries = find(entries, 31) ? fields(find(entries, 31).value) : [];
  const borderColor = find(borderEntries, 3) && find(fields(find(borderEntries, 3).value), 1);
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
function runStyle(buffer, base = {}) {
  if (!buffer) return { ...base };
  const entries = fields(buffer);
  const style = { ...base };
  const colorField = find(entries, 3);
  if (colorField) style.color = color(colorField.value);
  const font = find(entries, 30);
  if (font) style.font = font.value.toString('utf8');
  const size = float(entries, 40, undefined);
  if (size > 0) style.size = size;
  for (const [number, name] of [[1, 'strike'], [2, 'underline'], [50, 'italic']]) {
    const flag = find(entries, number, 0) ?? find(fields(find(entries, number)?.value ?? Buffer.alloc(0)), 1, 0);
    if (flag) style[name] = flag.value === 1n;
  }
  if (style.font && /bold/iu.test(style.font)) style.bold = true;
  return style;
}

/** Turns a decompressed type 21 payload into text runs. Each run is { text, ...style }. */
export function textRuns(payload, defaults = {}) {
  const runs = [];
  for (const entry of fields(payload)) {
    if (entry.number !== 1 || entry.wire !== 2) continue;
    const parts = fields(entry.value);
    const text = find(parts, 1)?.value.toString('utf8') ?? '';
    if (!text) continue;
    runs.push({ text, ...runStyle(find(parts, 2)?.value, defaults) });
  }
  return runs;
}
