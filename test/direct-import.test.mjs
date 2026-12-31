import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildImportEvents, eventRecords, pagePositions } from '../lib/direct-import.mjs';
import { fields } from '../lib/protobuf.mjs';
import { decodeSequence } from '../lib/sequence.mjs';
import { selectPendingImports } from '../lib/sync-commands.mjs';

const parentId = '11111111-1111-4111-8111-111111111111';
const rootId = '22222222-2222-4222-8222-222222222222';
const base = { name: 'Skript', parentId, rootId, actor: '_actor', replica: 42n, fileSize: 1234, now: 1_800_000_000_000 };
const text = (body, number) => body.find(entry => entry.number === number)?.value.toString();
const nested = (body, number) => fields(body.find(entry => entry.number === number).value);

test('builds document, attachment, a template and page per PDF page, and the current page', () => {
  const pages = [{ width: 595.28, height: 841.89 }, { width: 841.89, height: 595.28 }, { width: 612, height: 792 }];
  const { ids, events } = buildImportEvents({ ...base, pages });
  assert.deepEqual(events.map(event => event.type), [30, 6, 2, 2, 2, 54, 54, 54, 10]);
  const document = fields(events[0].body);
  assert.equal(text(nested(document, 2), 1), 'Skript');
  assert.equal(text(nested(document, 3), 1), parentId);
  assert.equal(text(nested(document, 7), 1), rootId);
  const attachment = fields(events[1].body);
  assert.equal(text(attachment, 2), ids.file);
  assert.equal(attachment.find(entry => entry.number === 5).value, 1234n);
  const size = nested(fields(events[3].body), 8);
  assert.ok(Math.abs(size[0].value.readFloatLE() - 841.89 * 11 / 6) < 0.01);
  assert.ok(Math.abs(size[1].value.readFloatLE() - 595.28 * 11 / 6) < 0.01);
  assert.deepEqual(events.slice(2, 5).map(event => fields(event.body).find(entry => entry.number === 5).value), [1n, 2n, 3n]);
  const pageTemplates = events.slice(5, 8).map(event => text(nested(fields(event.body), 3), 1));
  assert.deepEqual(pageTemplates, ids.templates);
  assert.equal(text(fields(events[8].body), 2), ids.pages[0]);
  for (const event of [events[0], events[5], events[8]]) {
    const body = fields(event.body);
    assert.equal(text(body, 12), '_actor');
    assert.equal(body.find(entry => entry.number === 13).value, 42n);
  }
});

test('page positions sort in page order', () => {
  const positions = pagePositions(120);
  assert.deepEqual(positions.slice(0, 2), ['U001', 'U002']);
  assert.deepEqual([...positions].sort(), positions);
});

test('stores the size of rotated pages as shown', () => {
  const pages = [0, 90, 180, 270].map(rotation => ({ width: 600, height: 800, rotation }));
  const { events } = buildImportEvents({ ...base, pages });
  const sizes = events.filter(event => event.type === 2).map(event => nested(fields(event.body), 8)
    .map(entry => Math.round(entry.value.readFloatLE() * 6 / 11)));
  assert.deepEqual(sizes, [[600, 800], [800, 600], [600, 800], [800, 600]]);
});

test('refuses unknown page rotations and empty PDFs', () => {
  assert.throws(() => buildImportEvents({ ...base, pages: [{ width: 1, height: 1, rotation: 45 }] }), /unsupported rotation/);
  assert.throws(() => buildImportEvents({ ...base, pages: [] }), /at least one page/);
});

test('records carry every index for local low-priority events and advance both versions', () => {
  const { events } = buildImportEvents({ ...base, pages: [{ width: 595, height: 842 }] });
  const records = eventRecords(events, 70639n);
  const keys = records.map(record => record.key);
  for (const prefix of ['agg!', 'all!', 'e!a!', 'eid!', 'event!', 'local!', 'p3!']) {
    assert.equal(keys.filter(key => key.startsWith(prefix)).length, events.length, prefix);
  }
  const version = key => decodeSequence(records.find(record => record.key === key).value);
  assert.equal(version('globalVersion'), 70639n + BigInt(events.length));
  assert.equal(version('lowPriorityVersion'), 70639n + BigInt(events.length));
});

test('selects pending PDFs by folder prefix and skips excluded words', () => {
  const paths = ['Courses/Semester 1/Math/Blatt 1.pdf', 'Courses/Semester 1/Math/Blatt 1 Abgabe.pdf',
    'Courses/General/Formular.pdf', 'Courses/Semester 1/BIO/Alt älterer Stand.pdf'];
  assert.deepEqual(selectPendingImports(paths, 'Courses', ['Semester 1/'], ['abgabe', 'Älterer Stand']),
    ['Courses/Semester 1/Math/Blatt 1.pdf']);
  assert.equal(selectPendingImports(paths, 'Courses').length, 4);
});

test('flags notebooks with the same first page text, or similar titles for PDFs without text', async () => {
  const { similarNotebook } = await import('../lib/pdf-sync.mjs');
  const notebooks = [{ name: 'MA.S Skript 01', text: ['Inserted page', 'Lineare Algebra  Department of Mathematics Example'] },
    { name: '10-sorted-trees-and-queues', text: 'Introduction to Programming Sorted Trees and Queues Lecture 10' }];
  const textOf = doc => doc.text;
  assert.equal(similarNotebook('MA.S01 Lineare Algebra Stand 05.11.2026', 'Lineare Algebra Department of Mathematics Example',
    notebooks, textOf)?.name, 'MA.S Skript 01');
  assert.equal(similarNotebook('CS.S11 Queues and Sorted Trees',
    'Introduction to Informatics Anonymous Classes and Functional Interfaces Lecture 11', notebooks, textOf), undefined);
  assert.equal(similarNotebook('Scan Sorted Trees Queues', '', notebooks, textOf)?.name, '10-sorted-trees-and-queues');
  assert.equal(similarNotebook('Scan Blatt 3', '', notebooks, textOf), undefined);
});

test('item planner events get this Mac\'s trailer and the current schema version', async () => {
  const { itemEvents } = await import('../lib/direct-import.mjs');
  const { bytesField } = await import('../lib/protobuf.mjs');
  const [event] = itemEvents([{ aggregate: parentId, tag: 21, attributes: [bytesField(1, parentId)] }], { actor: '_actor', replica: 42n });
  const body = fields(event.body);
  assert.equal(event.type, 21);
  assert.deepEqual(body.map(entry => entry.number), [1, 10, 11, 12, 13, 14, 15]);
  assert.equal(text(body, 12), '_actor');
  assert.equal(body.find(entry => entry.number === 15).value, 24n);
});

test('an import writes schema 24 in the fields that the compatibility check reads', async () => {
  const { buildImportEvents } = await import('../lib/direct-import.mjs');
  const { events } = buildImportEvents({ name: 'Script', parentId, rootId: parentId, actor: 'actor', replica: 1n,
    pages: [{ width: 200, height: 100 }], fileSize: 1 });
  const schemaFields = new Map([[2, 21], [6, 16], [10, 15], [30, 20], [54, 15]]);
  assert.deepEqual(new Set(events.map(event => event.type)), new Set(schemaFields.keys()));
  for (const event of events) assert.equal(fields(event.body).find(entry => entry.number === schemaFields.get(event.type)).value, 24n);
});
