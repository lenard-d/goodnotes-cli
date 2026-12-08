import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { buildOutlinePlan } from '../lib/outlines.mjs';
import { readOutlines } from '../lib/outline-state.mjs';
import { fields } from '../lib/protobuf.mjs';

const document = 'E7F6147D-294B-4F86-80E9-05B9D0CDEAC5';
const first = 'A5DDF5C7-8056-497E-8A80-13923AF43806';
const second = 'E4A52B60-AF6F-44B0-8293-C5D10EF022AD';
const outline = '376CD296-3AA5-4BDC-9677-B9DFA02509E2';
const get = (bytes, number) => fields(bytes).find(field => field.number === number)?.value;

function fixture(context) {
  const db = new DatabaseSync(':memory:');
  context.after(() => db.close());
  db.exec(`
    CREATE TABLE pages(id TEXT, document_id TEXT, position TEXT, deleted INTEGER);
    CREATE TABLE outlines(
      id TEXT PRIMARY KEY, page_id TEXT, parent_outline_id TEXT, title TEXT,
      position TEXT, source INTEGER, deleted INTEGER, outline_type BLOB,
      lww_title BLOB, lww_position BLOB, lww_parent_outline_id BLOB, lww_deleted BLOB
    );
  `);
  const insert = db.prepare('INSERT INTO pages VALUES(?,?,?,0)');
  insert.run(first, document, 'K');
  insert.run(second, document, 'S');
  return db;
}

test('reads a native versioned title, page number, and hierarchy', context => {
  const db = fixture(context);
  db.prepare('INSERT INTO outlines VALUES(?,?,?,?,?,1,0,X\'0A00\',?,NULL,NULL,NULL)').run(
    outline, first, '', null, 'K', Buffer.from('0A105465726D696E616C2063686170746572120408011001', 'hex'),
  );
  db.prepare('INSERT INTO outlines VALUES(?,?,?,?,?,1,0,X\'0A00\',NULL,NULL,NULL,NULL)').run(
    second, second, outline, 'Legacy child', 'K',
  );
  assert.deepEqual(readOutlines(db, document).map(row => [row.title, row.page, row.depth, row.parentId]), [
    ['Terminal chapter', 1, 0, null], ['Legacy child', 2, 1, outline],
  ]);
});

test('resolves page numbers and @keys across a whole plan', context => {
  const db = fixture(context);
  const plan = buildOutlinePlan(db, document, [
    { action: 'create', page: 1, key: 'chapter', title: 'Chapter' },
    { action: 'create', page: 2, key: 'detail', title: 'Detail', parent: '@chapter' },
    { action: 'rename', id: '@detail', title: 'Changed detail' },
  ]);
  const [root, child] = plan.result.operations;
  assert.equal(plan.events[1].aggregate, second);
  assert.equal(get(get(plan.events[1].tail, 15), 1).toString('hex'), '0a00');
  const creation = new Map(plan.events[1].attributes.map(bytes => { const item = fields(bytes)[0]; return [item.number, item.value]; }));
  assert.equal(get(creation.get(6), 1).toString(), root.id);
  const rename = plan.events[2].attributes.find(bytes => fields(bytes)[0].number === 5);
  assert.equal(get(get(rename, 5), 1).toString(), 'Changed detail');
  assert.equal(get(get(get(rename, 5), 2), 1), 2n);
  assert.equal(plan.result.operations[2].id, child.id);
  assert.equal(db.prepare('SELECT count(*) AS count FROM outlines').get().count, 0);
});

test('rejects a late invalid operation without changing SQLite', context => {
  const db = fixture(context);
  assert.throws(() => buildOutlinePlan(db, document, [
    { action: 'create', page: 1, key: 'root', title: 'Root' },
    { action: 'create', page: 2, key: 'child', title: 'Child', parent: '@root' },
    { action: 'move', id: '@root', parent: '@child' },
  ]), /ancestor/);
  assert.equal(db.prepare('SELECT count(*) AS count FROM outlines').get().count, 0);
  assert.throws(() => buildOutlinePlan(db, document, [
    { action: 'create', page: 3, title: 'Missing page' },
  ]), /page number/);
});

test('prevents cross-document ID reuse and parent deletion with active children', context => {
  const db = fixture(context);
  db.prepare('INSERT INTO outlines VALUES(?,?,?,?,?,1,0,X\'0A00\',NULL,NULL,NULL,NULL)').run(
    outline, 'ANOTHER-PAGE', '', 'Other document', 'K',
  );
  assert.throws(() => buildOutlinePlan(db, document, [
    { action: 'create', id: outline, page: 1, title: 'Conflict' },
  ]), /already exists/);
  assert.throws(() => buildOutlinePlan(db, document, [
    { action: 'create', page: 1, key: 'root', title: 'Root' },
    { action: 'create', page: 2, title: 'Child', parent: '@root' },
    { action: 'delete', id: '@root' },
  ]), /child entries/);
});
