import { chmodSync, existsSync, linkSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRocks, run, withRocksTool } from './native.ts';
import type { DocumentInfo, Library, Page } from './library.ts';
import { fields, type Field, type FieldOf } from './protobuf.ts';
import { decodeLine, decodeShape, type Shape, type Stroke, type StrokePath } from './shapes.ts';
import { decodeStickyNote, decodeTextBox21, decodeTextBox8, textRuns, type RTFBox, type RunBox, type TextRun } from './textbox.ts';

/** The files that an export reads: the RocksDB framework, the notes database and the attachment folder. */
export interface InkLocation { rocks: string; notes: string; attachments: string }
export interface InkOptions { skipUnsupported?: boolean; page?: number }
interface PlacedImage { attachment: string; rect: number[]; crop: number[]; file?: string }
/** A text box in one of the two record formats. The runs are filled in after decompression. */
type TextElement = Partial<RTFBox> & Partial<RunBox> & { packet?: Buffer; runs?: TextRun[] };
interface Offset { x: number; y: number; scale: number }
/** One item on a page. Exactly one of packet, image, text, shape and line is set when it can be drawn. */
interface NoteItem {
  id: string; order?: bigint; parent?: string; hidden?: boolean; skipped?: boolean; offset?: Offset;
  image?: PlacedImage | null; text?: TextElement; shape?: Shape; line?: Stroke; stroke?: Field[]; packet?: Buffer;
}
type PlannedPage = Page & { background: number };
interface Slide { number: number; background: number; width: number; height: number; rotation: number; items: NoteItem[] }

const classicFormat = 'vuA(v)A(S(uu))A(S(uuuu))vA(f)';
const pressureFormat = 'vA(v)A(u)A(u)A(v)A(v)A(u)A(u)A(u)A(u)A(v)';
// Pressure format with one more 32-bit header value before the arrays.
const pressureFormatWide = 'vuA(v)A(u)A(u)A(v)A(v)A(u)A(u)A(u)A(u)A(v)';
const source = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function groupToPageId(group: string): string {
  if (!uuid.test(group)) throw new Error('Invalid note group');
  const hex = (BigInt(`0x${group.replaceAll('-', '')}`) - 1n).toString(16).padStart(32, '0').toUpperCase();
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function nextId(id: string): string {
  if (!uuid.test(id)) throw new Error('Invalid page UUID');
  const value = BigInt(`0x${id.replaceAll('-', '')}`) + 1n;
  const hex = value.toString(16).padStart(32, '0').toUpperCase();
  if (hex.length !== 32) throw new Error('Page UUID exceeds the supported range');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function floats(entries: Field[], number: number, defaults: number[]): number[] {
  const field = entries.find((field): field is FieldOf<2> => field.number === number && field.wire === 2);
  if (field) {
    for (const { number: index, wire, value } of fields(field.value)) {
      if (wire === 5 && index <= defaults.length) defaults[index - 1] = value.readFloatLE();
    }
  }
  return defaults;
}

function framePacket(frame: Buffer): Buffer {
  let cursor = 0;
  let size = 0;
  while (frame.toString('ascii', cursor, cursor + 4) === 'bv41') {
    size += frame.readUInt32LE(cursor + 4);
    cursor += 12 + frame.readUInt32LE(cursor + 8);
  }
  if (cursor + 4 !== frame.length || frame.toString('ascii', cursor) !== 'bv4$' || size > 16 * 1024 * 1024) {
    throw new Error('Unsupported stroke compression frame');
  }
  const header = Buffer.alloc(8);
  header.writeUInt32LE(frame.length);
  header.writeUInt32LE(size, 4);
  return Buffer.concat([header, frame]);
}

/**
 * Decodes the newer pressure-sensitive pen format. Layout after the format string:
 * v (or v, u in the wide variant), A(v) path commands (0 start, 1 quadratic curve), A(u) start points as x, y, width,
 * A(u) curves as control x, y, width and end x, y, width. Later arrays hold outline data
 * that Goodnotes uses for its own rendering; this export draws from the center line instead.
 */
function decodePressureStroke(data: Buffer, stroke: Field[], headerSize = 2): Stroke {
  let offset = headerSize;
  const array = (size: number) => {
    const count = data.readUInt32LE(offset);
    const start = offset + 4;
    offset = start + count * size;
    if (offset > data.length) throw new Error('Truncated stroke');
    return { count, start };
  };
  const commands = array(2);
  const starts = array(4);
  const curves = array(4);
  const [dx, dy] = floats(stroke, 6, [0, 0]);
  const point = (at: number) => {
    const value = [data.readFloatLE(at) + dx, data.readFloatLE(at + 4) + dy, data.readFloatLE(at + 8)];
    if (!value.every(Number.isFinite)) throw new Error('Invalid stroke point');
    // Some stored points have a slightly negative width. Draw them as zero width.
    value[2] = Math.max(0, value[2]);
    return value;
  };
  // Wide variant: commands 0 and 1 hold x, y points drawn at the fixed header width,
  // commands 2 and 3 hold x, y, width points. The older variant uses 0 and 1 for the latter.
  const wide = headerSize === 6;
  const fixedHalfWidth = wide ? data.readFloatLE(2) / 2 : 0;
  const plain = (at: number) => [data.readFloatLE(at) + dx, data.readFloatLE(at + 4) + dy, fixedHalfWidth];
  const paths: StrokePath[] = [];
  let startIndex = 0;
  let curveIndex = 0;
  for (let index = 0; index < commands.count; index++) {
    const command = data.readUInt16LE(commands.start + index * 2);
    const pressure = wide ? command - 2 : command;
    if (wide && command === 0 && startIndex + 2 <= starts.count) {
      const [x, y, width] = plain(starts.start + startIndex * 4);
      startIndex += 2;
      paths.push({ start: [x, y], width, curves: [] });
    } else if (wide && command === 1 && paths.length && curveIndex + 4 <= curves.count) {
      const base = curves.start + curveIndex * 4;
      curveIndex += 4;
      const [cx, cy] = plain(base);
      const [ex, ey, width] = plain(base + 8);
      paths.at(-1)!.curves.push({ control: [cx, cy], end: [ex, ey], width });
    } else if (pressure === 0 && startIndex + 3 <= starts.count) {
      const [x, y, width] = point(starts.start + startIndex * 4);
      startIndex += 3;
      paths.push({ start: [x, y], width, curves: [] });
    } else if (pressure === 1 && paths.length && curveIndex + 6 <= curves.count) {
      const base = curves.start + curveIndex * 4;
      curveIndex += 6;
      const [cx, cy] = point(base);
      const [ex, ey, width] = point(base + 12);
      paths.at(-1)!.curves.push({ control: [cx, cy], end: [ex, ey], width });
    } else throw new Error('Unsupported stroke path command');
  }
  const color = floats(stroke, 4, [0, 0, 0, 1]);
  if (startIndex !== starts.count || curveIndex !== curves.count ||
      color.some(value => !Number.isFinite(value) || value < 0 || value > 1)) {
    throw new Error('Invalid stroke geometry or style');
  }
  // The stored value is the half width at that point. The renderer varies the width per curve.
  const scale = (path: StrokePath) => ({ ...path, width: path.width! * 2, curves: path.curves.map(curve => ({ ...curve, width: curve.width! * 2 })) });
  const scaled = paths.map(scale);
  const widths = scaled.flatMap(path => [path.width, ...path.curves.map(curve => curve.width)]);
  return { paths: scaled, width: Math.max(...widths, 0.1), color };
}

export function decodeStroke(bytes: Buffer, stroke: Field[]): Stroke {
  const formatEnd = bytes.indexOf(0, 8);
  if (bytes.toString('ascii', 0, 4) !== 'tpl\0' || bytes.readUInt32LE(4) !== bytes.length || formatEnd < 0) {
    throw new Error('Unsupported stroke shape');
  }
  const format = bytes.toString('ascii', 8, formatEnd);
  if (format === pressureFormat) return decodePressureStroke(bytes.subarray(formatEnd + 1), stroke);
  if (format === pressureFormatWide) return decodePressureStroke(bytes.subarray(formatEnd + 1), stroke, 6);
  if (format !== classicFormat) throw new Error(`Unsupported stroke format ${format}`);
  const data = bytes.subarray(formatEnd + 1);
  const flags = data.readUInt32LE(6);
  const startOffset = 10 + flags * 2;
  const startCount = data.readUInt32LE(startOffset);
  const segmentOffset = startOffset + 4 + startCount * 8;
  const segmentCount = data.readUInt32LE(segmentOffset);
  if (segmentOffset + 4 + segmentCount * 16 > data.length) throw new Error('Truncated stroke');
  const [dx, dy] = floats(stroke, 6, [0, 0]);
  const point = (offset: number) => {
    const xy = [data.readFloatLE(offset) + dx, data.readFloatLE(offset + 4) + dy];
    if (!xy.every(Number.isFinite)) throw new Error('Invalid stroke point');
    return xy;
  };
  const paths: StrokePath[] = [];
  let starts = 0;
  let segments = 0;
  for (let index = 0; index < flags; index++) {
    const flag = data.readUInt16LE(10 + index * 2);
    if (flag === 0 && starts < startCount) {
      paths.push({ start: point(startOffset + 4 + starts++ * 8), curves: [] });
    } else if (flag === 1 && paths.length && segments < segmentCount) {
      const offset = segmentOffset + 4 + segments++ * 16;
      paths.at(-1)!.curves.push({ control: point(offset), end: point(offset + 8) });
    } else throw new Error('Unsupported stroke path command');
  }
  const width = data.readFloatLE(2);
  const color = floats(stroke, 4, [0, 0, 0, 1]);
  if (starts !== startCount || segments !== segmentCount || !Number.isFinite(width) || width <= 0 ||
      color.some(value => !Number.isFinite(value) || value < 0 || value > 1)) {
    throw new Error('Invalid stroke geometry or style');
  }
  return { paths, width, color };
}

const float = (field?: Field) => {
  if (field?.wire !== 5) throw new Error('Invalid image geometry');
  return field.value.readFloatLE();
};
// A pair message such as { 1: x, 2: y } or { 1: width, 2: height }.
const pair = (buffer: Buffer) => {
  const entries = fields(buffer);
  return [float(entries.find(field => field.number === 1)), float(entries.find(field => field.number === 2))];
};
const rectangle = (buffer: Buffer) => {
  const entries = fields(buffer);
  const part = (number: number) => {
    const field = entries.find((entry): entry is FieldOf<2> => entry.number === number && entry.wire === 2);
    if (!field) throw new Error('Invalid image geometry');
    return pair(field.value);
  };
  return [part(1), part(2)];
};

/**
 * Decodes an image item: field 4 is the attachment ID, field 2 the placed rectangle
 * (origin and size), and field 3 the visible crop (center and size), all in page units.
 * Returns null for an image with an empty size, which Goodnotes does not show.
 */
export function decodeImage(buffer: Buffer): PlacedImage | null {
  const entries = fields(buffer);
  const get = (number: number) => entries.find((field): field is FieldOf<2> => field.number === number && field.wire === 2)?.value;
  const attachment = get(4)?.toString('utf8');
  if (!attachment || !uuid.test(attachment) || !get(2) || !get(3)) throw new Error('Unsupported image item');
  // Goodnotes keeps some images with an empty size off the page. They are not visible.
  const size = fields(get(2)!).find((field): field is FieldOf<2> => field.number === 2 && field.wire === 2);
  if (size && !size.value.length) return null;
  const [[x, y], [width, height]] = rectangle(get(2)!);
  const [[centerX, centerY], [cropWidth, cropHeight]] = rectangle(get(3)!);
  const values = [x, y, width, height, centerX, centerY, cropWidth, cropHeight];
  if (!values.every(Number.isFinite) || width <= 0 || height <= 0 || cropWidth <= 0 || cropHeight <= 0) {
    throw new Error('Invalid image geometry');
  }
  return { attachment: attachment.toUpperCase(), rect: [x, y, width, height],
    crop: [centerX - cropWidth / 2, centerY - cropHeight / 2, cropWidth, cropHeight] };
}

function readStrokes(rocks: string, database: string, documentId: string, pages: PlannedPage[], skipped: (number | undefined)[] | undefined,
  isVisiblePage: (id: string) => boolean = () => true): Slide[] {
  return withRocksTool('./rocks-reader.c', binary => {
    const documentPrefix = `d.${documentId}.`;
    const groups = new Map(pages.map(page => [nextId(page.id), new Map<string, NoteItem>()]));
    const linked = new Set<string>();
    for (const { key, value } of readRocks(binary, rocks, database, documentPrefix, ...[...groups.keys()].map(id => `${id}.normal.`))) {
      if (key.startsWith(documentPrefix)) {
        linked.add(key.slice(documentPrefix.length));
        continue;
      }
      const [group, , itemId, kind] = key.split('.');
      const items = groups.get(group)!;
      if (!items.has(itemId)) items.set(itemId, { id: itemId.toUpperCase() });
      const item = items.get(itemId)!;
      const entries = fields(value);
      if (kind === 'descriptor') {
        item.order = entries.find((field): field is FieldOf<0> => field.number === 9 && field.wire === 0)?.value;
        // Field 20 names the container (for example a sticky note) that holds this item.
        item.parent = entries.find((field): field is FieldOf<2> => field.number === 20 && field.wire === 2)?.value.toString('utf8').toUpperCase();
      } else if (kind === 'item') {
        if (entries.length === 1 && entries[0].number === 1 && entries[0].wire === 2) {
          item.image = decodeImage(entries[0].value);
          if (!item.image) item.hidden = true;
          continue;
        }
        if (entries.length === 1 && entries[0].number === 8 && entries[0].wire === 2) {
          item.text = decodeTextBox8(entries[0].value);
          continue;
        }
        if (entries.length === 1 && [20, 21].includes(entries[0].number) && entries[0].wire === 2) {
          item.text = (entries[0].number === 20 ? decodeStickyNote : decodeTextBox21)(entries[0].value);
          if (item.text.frame) item.text.packet = framePacket(item.text.frame);
          continue;
        }
        if (entries.length === 1 && entries[0].number === 22 && entries[0].wire === 2) {
          item.line = decodeLine(entries[0].value);
          continue;
        }
        if (entries.length === 1 && entries[0].number === 9 && entries[0].wire === 2) {
          item.shape = decodeShape(entries[0].value);
          continue;
        }
        if (entries.length !== 1 || entries[0].number !== 7 || entries[0].wire !== 2) {
          if (skipped) {
            item.skipped = true;
            skipped.push(entries[0]?.number);
            continue;
          }
          throw new Error(`The document contains an unsupported item (type ${entries[0]?.number}). Use --skip-unsupported to leave such items out.`);
        }
        item.stroke = fields(entries[0].value);
        const frame = item.stroke.find((field): field is FieldOf<2> => field.number === 2 && field.wire === 2)?.value;
        if (!frame) throw new Error('Stroke data is missing');
        item.packet = framePacket(frame);
      } else throw new Error('Unsupported note record');
    }
    if ([...groups].some(([id, items]) => items.size && !linked.has(id))) {
      throw new Error('A note group does not match the document index');
    }
    // The index can still link groups of deleted or removed pages. Goodnotes does not show
    // them. A group of a page that is visible elsewhere means an unknown layout.
    if ([...linked].some(id => !groups.has(id) && isVisiblePage(groupToPageId(id)))) {
      throw new Error('The document uses note groups outside the supported page layout');
    }
    return pages.map(page => {
      const items = [...groups.get(nextId(page.id))!.values()].filter(item => !item.skipped && !item.hidden);
      if (items.some(item => !(item.packet || item.image || item.text || item.shape || item.line) || item.order === undefined)) throw new Error('Incomplete note item');
      items.sort((a, b) => a.order! < b.order! ? -1 : a.order! > b.order! ? 1 : 0);
      // Goodnotes shows a shape fill below its outline and below earlier items inside it,
      // so fills go first. The stable sort keeps the order among fills and among the rest.
      items.sort((a, b) => Number(!a.shape) - Number(!b.shape));
      return { number: page.sourcePage, background: page.background, width: page.width, height: page.height, rotation: page.rotation,
        items: nestChildren(items) };
    });
  });
}

// Items inside a container (field 20 of the descriptor, for example the handwriting on a
// sticky note) use coordinates relative to it. They are drawn right after their container,
// moved by its origin and scale. Items whose container is missing stay in page order.
function nestChildren(items: NoteItem[]): NoteItem[] {
  const containers = new Map(items.filter(item => item.text?.sticky).map(item => [item.id, item]));
  const children = new Map<NoteItem, NoteItem[]>();
  for (const item of items) {
    const container = item.parent && containers.get(item.parent);
    if (!container) continue;
    item.offset = { x: container.text!.box![0], y: container.text!.box![1], scale: container.text!.scale! };
    if (!children.has(container)) children.set(container, []);
    children.get(container)!.push(item);
  }
  return items.filter(item => !item.offset).flatMap(item => [item, ...(children.get(item) ?? [])]);
}

// Moves a stroke from container coordinates to page coordinates.
function moveStroke(stroke: Stroke, { x, y, scale }: Offset): Stroke {
  const point = ([px, py]: number[]) => [x + px * scale, y + py * scale];
  const width = (value?: number) => value === undefined ? undefined : value * scale;
  return {
    ...stroke, width: stroke.width * scale,
    paths: stroke.paths.map(path => ({
      ...path, start: point(path.start), width: width(path.width),
      curves: path.curves.map(curve => ({ ...curve, control: point(curve.control), end: point(curve.end), width: width(curve.width) })),
    })),
  };
}

// Manifest entry for the renderer: RTF (type 8) or runs with box, fill and border (type 21).
function textElement(text: TextElement) {
  if (text.rtf) return { rect: text.rect, rtf: text.rtf };
  return { rect: text.textRect, box: text.box, fill: text.fill, border: text.border, scale: text.scale, runs: text.runs ?? [],
    ...(text.sticky && { cornerRadius: text.cornerRadius, author: text.author }) };
}

/**
 * Rebuilds a notebook as PDF: stored backgrounds, pen strokes, images and text boxes.
 * With skipUnsupported, unknown item types are left out and counted instead of failing.
 */
/**
 * Decompresses strokes and text runs of a plan. Returns the renderer slides and the
 * number of strokes left out because their format is unknown.
 * decoder is a compiled decode-frames binary.
 */
export function buildManifest({ slides, packets, texts }: { slides: Slide[]; packets: Buffer[]; texts: TextElement[] }, decoder: string) {
  let unreadableStrokes = 0;
  let bytes: Buffer = Buffer.alloc(0);
  if (packets.length) {
    bytes = run(decoder, [], { input: Buffer.concat(packets), stdio: ['pipe', 'pipe', 'pipe'] });
  }
  // Text boxes of type 21 hold compressed runs; decode them in one batch like strokes.
  const textPackets = texts.filter(text => text.packet);
  if (textPackets.length) {
    const decoded = run(decoder, [], { input: Buffer.concat(textPackets.map(text => text.packet!)), stdio: ['pipe', 'pipe', 'pipe'] });
    let at = 0;
    for (const text of textPackets) {
      const length = decoded.readUInt32LE(at);
      text.runs = textRuns(decoded.subarray(at + 4, at + 4 + length), text.defaults);
      at += 4 + length;
    }
    if (at !== decoded.length) throw new Error('Unexpected trailing text box data');
  }
  let offset = 0;
  const manifestSlides = slides.map(({ number, background, width, height, rotation, items }) => ({
    number, background, width, height, rotation,
    // Elements keep the stored order, so an image can sit above or below handwriting.
    elements: items.map(item => {
      if (item.image) return { image: { file: item.image.file, rect: item.image.rect, crop: item.image.crop } };
      if (item.text) return { text: textElement(item.text) };
      if (item.shape) return { shape: item.shape };
      if (item.line) return { stroke: item.line };
      const length = bytes.readUInt32LE(offset);
      offset += 4;
      const end = offset + length;
      if (end > bytes.length) throw new Error('Incomplete decompressed stroke');
      const data = bytes.subarray(offset, end);
      offset = end;
      try {
        const stroke = decodeStroke(data, item.stroke!);
        return { stroke: item.offset ? moveStroke(stroke, item.offset) : stroke };
      } catch (error) {
        // A rare stroke in an unknown format or with unknown path commands is left out.
        if (!/^Unsupported stroke (format|shape|path command)/u.test(error.message)) throw error;
        unreadableStrokes++;
        return null;
      }
    }).filter(Boolean),
  }));
  if (offset !== bytes.length) throw new Error('Unexpected trailing stroke data');
  return { slides: manifestSlides, unreadableStrokes };
}

/**
 * Reads and checks everything the ink export needs without rendering.
 * Throws the same errors as exportInk, so it can test many notebooks quickly.
 * `page` limits everything to one page number.
 */
export function planInk(library: Library, location: InkLocation, selector: string, { skipUnsupported = false, page: only }: InkOptions = {}) {
  const item = library.info(selector);
  if (item.kind !== 'document' || item.passwordProtected || !item.backgrounds.length) {
    throw new Error('Ink export requires an unprotected document with PDF backgrounds.');
  }
  // A notebook can mix several PDFs, for example a sheet plus inserted Goodnotes paper pages.
  // Each page keeps its own background; the renderer gets one PDF per background.
  const allPages = library.pages(item.id);
  const selected = only === undefined ? allPages : allPages.slice(only - 1, only);
  const backgrounds = item.backgrounds.map(background => background.id).filter(id => selected.some(page => page.backgroundId === id));
  const pages = selected.map(page => ({ ...page, background: backgrounds.indexOf(page.backgroundId!) }));
  if (pages.some(page => page.background < 0)) {
    throw new Error('A page has no stored PDF background, so the export would be incomplete.');
  }
  if (!pages.length || pages.some(page => !Number.isInteger(page.sourcePage) || page.sourcePage < 1 ||
      ![0, 1, 2, 3].includes(page.rotation) ||
      !Number.isFinite(page.width) || page.width <= 0 || !Number.isFinite(page.height) || page.height <= 0)) {
    throw new Error('The document has rotated pages or pages without a supported PDF background.');
  }
  const skipped: (number | undefined)[] | undefined = skipUnsupported ? [] : undefined;
  const own = new Set(allPages.map(page => page.id.toUpperCase()));
  const slides = readStrokes(location.rocks, location.notes, item.id, pages, skipped, id => !own.has(id) && library.isVisiblePage(id));
  const packets = slides.flatMap(slide => slide.items.filter(item => item.packet).map(item => item.packet!));
  // An image that is not downloaded to this Mac is left out and counted, so the rest of the
  // notebook can still be exported.
  let missingImages = 0;
  for (const slide of slides) {
    slide.items = slide.items.filter(item => {
      if (!item.image) return true;
      // The attachment ID is a checked UUID, so the path stays inside the attachment folder.
      item.image.file = join(location.attachments, item.image.attachment);
      if (existsSync(item.image.file)) return true;
      missingImages++;
      return false;
    });
  }
  const images = slides.flatMap(slide => slide.items.filter(item => item.image));
  const texts = slides.flatMap(slide => slide.items.filter(item => item.text).map(item => item.text!));
  return { item, backgrounds, pages, slides, skipped, packets, images, texts, missingImages };
}

export function exportInk(library: Library, location: InkLocation, selector: string, output: string, options: InkOptions = {}) {
  const { item, backgrounds, pages, slides, skipped, packets, images, texts, missingImages } = planInk(library, location, selector, options);
  const destination = resolve(output);
  const scratch = mkdtempSync(join(dirname(destination), '.goodnotes-ink-'));
  try {
    const pdfs = backgrounds.map((id, index) => {
      const pdf = join(scratch, `background-${index}.pdf`);
      library.extractBackground(item.id, id, pdf, location.attachments);
      return pdf;
    });
    const candidate = join(scratch, 'annotated.pdf');
    const manifest = join(scratch, 'ink.json');
    const decoder = join(scratch, 'decode-frames');
    run('/usr/bin/xcrun', ['clang', '-Wall', '-Wextra', '-Werror', '-lcompression', source('./decode-frames.c'), '-o', decoder]);
    const { slides: manifestSlides, unreadableStrokes } = buildManifest({ slides, packets, texts }, decoder);
    writeFileSync(manifest, JSON.stringify(manifestSlides), { mode: 0o600 });
    run('/usr/bin/xcrun', ['swift', source('./render-ink.swift'), manifest, candidate, ...pdfs]);
    chmodSync(candidate, 0o600);
    linkSync(candidate, destination);
    return { output: destination, pages: pages.length, strokes: packets.length, images: images.length, ...(missingImages && { missingImages }), textBoxes: texts.length,
      shapes: slides.reduce((sum, slide) => sum + slide.items.filter(item => item.shape).length, 0),
      lines: slides.reduce((sum, slide) => sum + slide.items.filter(item => item.line).length, 0),
      ...(skipped && { skippedItems: skipped.length }),
      ...(unreadableStrokes && { unreadableStrokes }),
      backgrounds: pdfs.length, method: 'reconstructed-pdf' };
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
}
