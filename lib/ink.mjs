import { chmodSync, linkSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRocks, run, withRocksTool } from './native.mjs';
import { fields } from './protobuf.mjs';

const classicFormat = 'vuA(v)A(S(uu))A(S(uuuu))vA(f)';
const source = name => fileURLToPath(new URL(name, import.meta.url));
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function nextId(id) {
  if (!uuid.test(id)) throw new Error('Invalid page UUID');
  const value = BigInt(`0x${id.replaceAll('-', '')}`) + 1n;
  const hex = value.toString(16).padStart(32, '0').toUpperCase();
  if (hex.length !== 32) throw new Error('Page UUID exceeds the supported range');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function floats(entries, number, defaults) {
  const field = entries.find(field => field.number === number && field.wire === 2);
  if (field) {
    for (const { number: index, wire, value } of fields(field.value)) {
      if (wire === 5 && index <= defaults.length) defaults[index - 1] = value.readFloatLE();
    }
  }
  return defaults;
}

function framePacket(frame) {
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

function decodeStroke(bytes, stroke) {
  const formatEnd = bytes.indexOf(0, 8);
  if (bytes.toString('ascii', 0, 4) !== 'tpl\0' || bytes.readUInt32LE(4) !== bytes.length ||
      formatEnd < 0 || bytes.toString('ascii', 8, formatEnd) !== classicFormat) {
    throw new Error('Unsupported stroke shape');
  }
  const data = bytes.subarray(formatEnd + 1);
  const flags = data.readUInt32LE(6);
  const startOffset = 10 + flags * 2;
  const startCount = data.readUInt32LE(startOffset);
  const segmentOffset = startOffset + 4 + startCount * 8;
  const segmentCount = data.readUInt32LE(segmentOffset);
  if (segmentOffset + 4 + segmentCount * 16 > data.length) throw new Error('Truncated stroke');
  const [dx, dy] = floats(stroke, 6, [0, 0]);
  const point = offset => {
    const xy = [data.readFloatLE(offset) + dx, data.readFloatLE(offset + 4) + dy];
    if (!xy.every(Number.isFinite)) throw new Error('Invalid stroke point');
    return xy;
  };
  const paths = [];
  let starts = 0;
  let segments = 0;
  for (let index = 0; index < flags; index++) {
    const flag = data.readUInt16LE(10 + index * 2);
    if (flag === 0 && starts < startCount) {
      paths.push({ start: point(startOffset + 4 + starts++ * 8), curves: [] });
    } else if (flag === 1 && paths.length && segments < segmentCount) {
      const offset = segmentOffset + 4 + segments++ * 16;
      paths.at(-1).curves.push({ control: point(offset), end: point(offset + 8) });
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

function readStrokes(rocks, database, documentId, pages) {
  return withRocksTool('./rocks-reader.c', binary => {
    const documentPrefix = `d.${documentId}.`;
    const groups = new Map(pages.map(page => [nextId(page.id), new Map()]));
    const linked = new Set();
    for (const { key, value } of readRocks(binary, rocks, database, documentPrefix, ...[...groups.keys()].map(id => `${id}.normal.`))) {
      if (key.startsWith(documentPrefix)) {
        linked.add(key.slice(documentPrefix.length));
        continue;
      }
      const [group, , itemId, kind] = key.split('.');
      const items = groups.get(group);
      if (!items.has(itemId)) items.set(itemId, {});
      const item = items.get(itemId);
      const entries = fields(value);
      if (kind === 'descriptor') {
        item.order = entries.find(field => field.number === 9 && field.wire === 0)?.value;
      } else if (kind === 'item') {
        if (entries.length !== 1 || entries[0].number !== 7 || entries[0].wire !== 2) {
          throw new Error('The document contains an unsupported item such as text, a shape, or an image.');
        }
        item.stroke = fields(entries[0].value);
        const frame = item.stroke.find(field => field.number === 2 && field.wire === 2)?.value;
        if (!frame) throw new Error('Stroke data is missing');
        item.packet = framePacket(frame);
      } else throw new Error('Unsupported note record');
    }
    if ([...groups].some(([id, items]) => items.size && !linked.has(id))) {
      throw new Error('A note group does not match the document index');
    }
    if ([...linked].some(id => !groups.has(id))) {
      throw new Error('The document uses note groups outside the supported page layout');
    }
    return pages.map(page => {
      const items = [...groups.get(nextId(page.id)).values()];
      if (items.some(item => !item.packet || item.order === undefined)) throw new Error('Incomplete note item');
      items.sort((a, b) => a.order < b.order ? -1 : a.order > b.order ? 1 : 0);
      return { number: page.sourcePage, width: page.width, height: page.height, items };
    });
  });
}

export function exportInk(library, location, selector, output) {
  const item = library.info(selector);
  if (item.kind !== 'document' || item.passwordProtected ||
      item.backgrounds.length !== 1 || item.backgrounds[0].linkedPages !== item.pageCount) {
    throw new Error('Ink export requires an unprotected document with one shared PDF background.');
  }
  const pages = library.pages(item.id);
  if (!pages.length || pages.some(page => !Number.isInteger(page.sourcePage) || page.sourcePage < 1 ||
      page.rotation !== 0 ||
      !Number.isFinite(page.width) || page.width <= 0 || !Number.isFinite(page.height) || page.height <= 0)) {
    throw new Error('The document has rotated pages or pages without a supported PDF background.');
  }
  const slides = readStrokes(location.rocks, location.notes, item.id, pages);
  const packets = slides.flatMap(slide => slide.items.map(item => item.packet));
  const destination = resolve(output);
  const scratch = mkdtempSync(join(dirname(destination), '.goodnotes-ink-'));
  try {
    const pdf = join(scratch, 'original.pdf');
    library.extractOriginal(item.id, pdf, location.attachments);
    const candidate = join(scratch, 'annotated.pdf');
    const manifest = join(scratch, 'ink.json');
    const decoder = join(scratch, 'decode-frames');
    let bytes = Buffer.alloc(0);
    if (packets.length) {
      run('/usr/bin/xcrun', ['clang', '-Wall', '-Wextra', '-Werror', '-lcompression', source('./decode-frames.c'), '-o', decoder]);
      bytes = run(decoder, [], { input: Buffer.concat(packets), stdio: ['pipe', 'pipe', 'pipe'] });
    }
    let offset = 0;
    const shapes = slides.map(({ number, width, height, items }) => ({
      number, width, height,
      strokes: items.map(item => {
        const length = bytes.readUInt32LE(offset);
        offset += 4;
        const end = offset + length;
        if (end > bytes.length) throw new Error('Incomplete decompressed stroke');
        const stroke = decodeStroke(bytes.subarray(offset, end), item.stroke);
        offset = end;
        return stroke;
      }),
    }));
    if (offset !== bytes.length) throw new Error('Unexpected trailing stroke data');
    writeFileSync(manifest, JSON.stringify(shapes), { mode: 0o600 });
    run('/usr/bin/xcrun', ['swift', source('./render-ink.swift'), pdf, manifest, candidate]);
    chmodSync(candidate, 0o600);
    linkSync(candidate, destination);
    return { output: destination, pages: pages.length, strokes: packets.length, method: 'reconstructed-pdf' };
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
}
