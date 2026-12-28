import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { handleMessage } from '../lib/mcp.mjs';

const documentId = '33333333-3333-4333-8333-333333333333', lockedId = '44444444-4444-4444-8444-444444444444', sketchId = '55555555-5555-4555-8555-555555555555';
const page = number => `AAAAAAAA-0000-4000-8000-00000000000${number}`;
const varint = value => { const out = []; do { out.push(value & 127 | (value > 127 ? 128 : 0)); value >>>= 7; } while (value); return Buffer.from(out); };
const bytes = (number, value) => Buffer.concat([varint(number << 3 | 2), varint(value.length), value]);
const float = (number, value) => { const data = Buffer.alloc(5); data[0] = number << 3 | 5; data.writeFloatLE(value, 1); return data; };
const u32 = value => { const data = Buffer.alloc(4); data.writeUInt32LE(value); return data; };
const f32 = (...values) => Buffer.concat(values.map(value => { const data = Buffer.alloc(4); data.writeFloatLE(value); return data; }));

// A red horizontal line in the classic pen format.
function stroke(y) {
  const data = Buffer.concat([Buffer.from([0, 0]), f32(20), u32(2), Buffer.from([0, 0, 1, 0]), u32(1), f32(20, y), u32(1), f32(100, y, 180, y)]);
  const plain = Buffer.concat([Buffer.from('tpl\0'), u32(0), Buffer.from('vuA(v)A(S(uu))A(S(uuuu))vA(f)\0'), data, Buffer.alloc(200)]);
  plain.writeUInt32LE(plain.length, 4);
  const frame = execFileSync('/usr/bin/compression_tool', ['-encode', '-a', 'lz4'], { input: plain });
  return bytes(7, Buffer.concat([bytes(2, frame), bytes(4, Buffer.concat([float(1, 1), float(4, 1)]))]));
}

const end = (number, x, y) => bytes(number, bytes(1, Buffer.concat([float(1, x), float(2, y)])));
const line = bytes(22, bytes(20, Buffer.concat([end(1, 20, 50), end(3, 180, 50)])));

// A PDF with empty pages of 200 x 400 points. The third one is filled with noise.
function pdf() {
  const noise = Buffer.alloc(900 * 1800 * 3);
  for (let i = 0, seed = 1; i < noise.length; i++) { seed = Math.imul(seed, 1103515245) + 12345 >>> 0; noise[i] = seed >>> 16; }
  const head = '/Type /Page /Parent 2 0 R /MediaBox [0 0 200 400]', draw = 'q 200 0 0 400 0 0 cm /I Do Q';
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R 3 0 R 4 0 R] /Count 3 >>', `<< ${head} >>`,
    `<< ${head} /Resources << /XObject << /I 5 0 R >> >> /Contents 6 0 R >>`,
    Buffer.concat([Buffer.from(`<< /Type /XObject /Subtype /Image /Width 900 /Height 1800 /BitsPerComponent 8 /ColorSpace /DeviceRGB /Length ${noise.length} >>\nstream\n`), noise, Buffer.from('\nendstream')]),
    `<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`];
  let body = Buffer.from('%PDF-1.4\n');
  const offsets = objects.map((object, index) => {
    const offset = body.length;
    body = Buffer.concat([body, Buffer.from(`${index + 1} 0 obj\n`), Buffer.from(object), Buffer.from('\nendobj\n')]);
    return String(offset).padStart(10, '0') + ' 00000 n \n';
  });
  return Buffer.concat([body, Buffer.from(`xref\n0 7\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n${body.length}\n%%EOF\n`)]);
}

function fixture(context) {
  const directory = mkdtempSync(join(tmpdir(), 'goodnotes-page-image-test-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'Attachments'));
  writeFileSync(join(directory, 'Attachments/BG'), pdf());
  const projection = join(directory, 'projection.sqlite'), db = new DatabaseSync(projection);
  db.exec(`CREATE TABLE folder_to_folder_items (item_id TEXT, parent_folder_id TEXT, root_folder_id TEXT, item_name TEXT,
      item_type INTEGER, item_position TEXT, item_document_type INTEGER, deleted INTEGER);
    CREATE TABLE documents (id TEXT, passwordProtected INTEGER, deleted INTEGER);
    CREATE TABLE pages (id TEXT, document_id TEXT, template_id TEXT, deleted INTEGER, group_id TEXT, position TEXT, notes_updated_at INTEGER, lww_rotation BLOB);
    CREATE TABLE templates (id TEXT, attachment_id TEXT, page_number INTEGER, size_width INTEGER, size_height INTEGER);
    CREATE TABLE attachments (id TEXT, path TEXT, available INTEGER);
    INSERT INTO attachments VALUES ('BG','BG',1);
    INSERT INTO templates VALUES ('T1','BG',1,200,400), ('T2','BG',2,200,400), ('T3','BG',3,200,400);
    INSERT INTO folder_to_folder_items VALUES ('${documentId}','ROOT','ROOT','Skript',1,'1',0,0), ('${lockedId}','ROOT','ROOT','Geheim',1,'2',0,0),
      ('${sketchId}','ROOT','ROOT','Skizze',1,'3',0,0);
    INSERT INTO documents VALUES ('${documentId}',0,0), ('${lockedId}',1,0), ('${sketchId}',0,0);
    INSERT INTO pages VALUES ('${page(1)}','${documentId}','T1',0,'','001',0,NULL), ('${page(3)}','${documentId}','T2',0,'','002',0,NULL),
      ('${page(5)}','${documentId}','T3',0,'','003',0,NULL), ('${page(7)}','${lockedId}','T1',0,'','001',0,NULL),
      ('${page('A')}','${sketchId}','T1',0,'','001',0,NULL), ('${page('C')}','${sketchId}','T2',0,'','002',0,NULL);`);
  db.close();
  // The note group of a page has the next higher ID. Page 1 has a line at the top and page 2 one at the bottom.
  const group = number => page(number + 1), item = number => `BBBBBBBB-0000-4000-8000-00000000000${number}`;
  const records = [...[1, 3].map(number => [`d.${documentId}.${group(number)}`, Buffer.alloc(0)]),
    ...[[1, 100], [3, 300]].flatMap(([number, y]) => [[`${group(number)}.normal.${item(number)}.descriptor`, Buffer.from([9 << 3, 1])],
      [`${group(number)}.normal.${item(number)}.item`, stroke(y)]]),
    // The sketch has a page with only a straight line and a page with only an item that cannot be drawn.
    ...[['B', line], ['D', bytes(12, Buffer.from('?'))]].flatMap(([id, value]) => [[`d.${sketchId}.${page(id)}`, Buffer.alloc(0)],
      [`${page(id)}.normal.${item(id)}.descriptor`, Buffer.from([9 << 3, 1])], [`${page(id)}.normal.${item(id)}.item`, value]]),
    [`${group(3)}.normal.${item(9)}.descriptor`, Buffer.from([9 << 3, 2])], [`${group(3)}.normal.${item(9)}.item`, bytes(12, Buffer.from('?'))],
  ].sort(([a], [b]) => a < b ? -1 : 1);
  const notes = join(directory, 'notes.db');
  writeFileSync(notes, Buffer.concat(records.flatMap(([key, value]) => [u32(key.length), u32(value.length), Buffer.from(key), value])));
  const rocks = join(directory, 'fake-notes.dylib');
  const sdk = execFileSync('/usr/bin/xcrun', ['--sdk', 'macosx', '--show-sdk-path'], { encoding: 'utf8' }).trim();
  execFileSync('/usr/bin/xcrun', ['clang', '-dynamiclib', '-target', `${process.arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-ios15.0-macabi`, '-isysroot', sdk,
    join(import.meta.dirname, 'fake-notes.c'), '-o', rocks]);
  const paths = { projection, ink: { rocks, notes, attachments: join(directory, 'Attachments') } };
  return { directory, call: (document, number) => handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'page_image', arguments: { document, page: number } } }, paths, 'test').result };
}

// Decodes an image with macOS and returns whether the pixel at a relative position is red.
function redAt(directory, image, x, y) {
  const file = join(directory, 'result.png'), bitmap = join(directory, 'result.bmp');
  writeFileSync(file, Buffer.from(image.data, 'base64'));
  execFileSync('/usr/bin/sips', ['-s', 'format', 'bmp', file, '--out', bitmap], { stdio: 'ignore' });
  const data = readFileSync(bitmap);
  const start = data.readUInt32LE(10), width = data.readInt32LE(18), height = data.readInt32LE(22), size = data.readUInt16LE(28) / 8;
  const row = Math.floor(Math.abs(height) * y), line = height > 0 ? height - 1 - row : row;
  const at = start + line * Math.ceil(width * size / 4) * 4 + Math.floor(width * x) * size;
  return data[at + 2] > 200 && data[at + 1] < 80 && data[at] < 80;
}

test('page_image returns only the requested page, complete with its handwriting', context => {
  const f = fixture(context);
  const scratch = join(f.directory, 'scratch'), usual = process.env.TMPDIR;
  mkdirSync(scratch);
  process.env.TMPDIR = scratch;
  context.after(() => { if (usual === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = usual; });
  mkdirSync(join(scratch, 'goodnotes-page-Ab12Cd'));
  utimesSync(join(scratch, 'goodnotes-page-Ab12Cd'), 1, 1); // Left by a server that was stopped during a call.
  const [image, text] = f.call('/Skript', 1).content;
  assert.deepEqual([image.type, image.mimeType], ['image', 'image/png']);
  assert.deepEqual(JSON.parse(text.text), { name: 'Skript', path: '/Skript', page: 1, pageCount: 3, width: 784, height: 1568 });
  assert.deepEqual([redAt(f.directory, image, 0.5, 0.25), redAt(f.directory, image, 0.5, 0.75)], [true, false]);
  const [second, details] = f.call('/Skript', 2).content;
  assert.deepEqual([redAt(f.directory, second, 0.5, 0.25), redAt(f.directory, second, 0.5, 0.75)], [false, true]);
  assert.deepEqual(JSON.parse(details.text).missing, { skippedItems: 1 }, 'the assistant learns that a part is missing');
  assert.deepEqual(readdirSync(scratch).filter(name => name.startsWith('goodnotes-')), [], 'no image stays on the disk');
});

test('page_image keeps the size limit for a page full of detail', context => {
  const [image, text] = fixture(context).call('/Skript', 3).content;
  assert.equal(image.mimeType, 'image/jpeg');
  assert.match(JSON.parse(text.text).note, /no handwriting/);
  assert.ok(Buffer.from(image.data, 'base64').length <= 700_000);
});

test('page_image calls a page empty only when nothing was written on it', context => {
  const f = fixture(context), details = number => JSON.parse(f.call('/Skizze', number).content[1].text);
  assert.equal(details(1).note, undefined, 'a straight line counts');
  assert.deepEqual([details(2).note, details(2).missing], [undefined, { skippedItems: 1 }]);
});

test('page_image refuses unknown pages and protected notebooks', context => {
  const f = fixture(context);
  for (const number of [0, 4, 1.5, undefined]) {
    const result = f.call('/Skript', number);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /one page from 1 to 3/);
  }
  assert.match(f.call('/Geheim', 1).content[0].text, /unprotected/);
  const db = new DatabaseSync(join(f.directory, 'projection.sqlite'));
  db.exec(`DELETE FROM documents WHERE id = '${lockedId}'`);
  db.close();
  assert.match(f.call('/Geheim', 1).content[0].text, /no reliable state/);
});
