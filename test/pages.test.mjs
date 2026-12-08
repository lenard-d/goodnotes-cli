import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { buildPagePlan } from '../lib/pages.mjs';
import { PageState } from '../lib/page-state.mjs';
import { lwwCounter, versioned } from '../lib/lww.mjs';
import { fields } from '../lib/protobuf.mjs';

const document = '11111111-1111-4111-8111-111111111111';
const first = '22222222-2222-4222-8222-222222222222';
const second = '33333333-3333-4333-8333-333333333333';
const other = '44444444-4444-4444-8444-444444444444';
const template = '55555555-5555-4555-8555-555555555555';
const actor = 'LOCAL-USER';
const wrapped = (value, counter) => versioned({ counters: { test: BigInt(counter) - 1n } }, 'test', value);
const attribute = (event, number) => event.attributes.flatMap(fields).find(field => field.number === number)?.value;
const get = (bytes, number) => fields(bytes).find(field => field.number === number)?.value;

function fixture(context) {
  const db = new DatabaseSync(':memory:');
  context.after(() => db.close());
  db.exec(`
    CREATE TABLE user_identity(identity TEXT, isMe INTEGER, isGlobal INTEGER);
    CREATE TABLE pages(id TEXT PRIMARY KEY, document_id TEXT, template_id TEXT, position TEXT,
      deleted INTEGER DEFAULT 0, template_type INTEGER DEFAULT 0, lww_template_id BLOB,
      lww_position BLOB, lww_deleted BLOB, lww_rotation BLOB, lww_labels BLOB,
      lww_favourited BLOB);
    CREATE TABLE templates(id TEXT PRIMARY KEY, document_id TEXT, attachment_id TEXT, page_number INTEGER);
    CREATE TABLE useridentity_to_page_favourited(pageId TEXT, userIdentity TEXT, favourited INTEGER, lwwFavourited BLOB);
  `);
  db.prepare('INSERT INTO user_identity VALUES (?,1,1)').run(actor);
  db.prepare('INSERT INTO templates VALUES (?,?,?,1)').run(template, document, 'PDF-ATTACHMENT');
  const insert = db.prepare('INSERT INTO pages(id,document_id,template_id,position,lww_rotation,lww_favourited) VALUES (?,?,?,?,?,?)');
  insert.run(first, document, template, 'K', wrapped(1, 4), wrapped(true, 999));
  insert.run(second, document, template, 'S', wrapped(0, 0), null);
  insert.run(other, 'OTHER-DOCUMENT', template, 'K', null, null);
  db.prepare('INSERT INTO useridentity_to_page_favourited VALUES (?,?,1,?)').run(first, actor, wrapped(true, 7));
  return db;
}

test('creates a page with an existing background and resolves its key later in the plan', context => {
  const db = fixture(context);
  const plan = buildPagePlan(db, document, [
    { action: 'create', background: 2, key: 'new' },
    { action: 'label', page: '@new', value: 'Zentralübung' },
    { action: 'move', page: '@new', position: 'A' },
    { action: 'rotate', page: 1, degrees: 180 },
  ]);
  const created = plan.result.operations[0];
  assert.equal(plan.actor, actor);
  assert.equal(created.position, 'SV');
  assert.equal(get(attribute(plan.events[0], 3), 1).toString(), template);
  assert.equal(attribute(plan.events[0], 1).toString(), document);
  assert.equal(plan.events[3].aggregate, created.id);
  assert.deepEqual(plan.events.map(event => event.tag), [54, 64, 55, 63]);
  assert.equal(get(plan.events[3].tail, 16), 26n);
  assert.equal(get(attribute(plan.events[3], 3), 1), 2n);
  assert.equal(db.prepare('SELECT count(*) AS count FROM pages WHERE document_id = ?').get(document).count, 2);
});

test('uses local favorite and rotation counters and encodes zero and false defaults', context => {
  const db = fixture(context);
  const plan = buildPagePlan(db, document, [
    { action: 'favorite', page: first.toLowerCase(), value: false },
    { action: 'rotate', page: first, degrees: 0 },
    { action: 'label', page: first, value: '' },
    { action: 'favorite', page: first, value: true },
  ]);
  assert.equal(lwwCounter(attribute(plan.events[0], 3)), 8n);
  assert.equal(get(attribute(plan.events[0], 3), 1), undefined);
  assert.equal(lwwCounter(attribute(plan.events[1], 3)), 5n);
  assert.equal(get(attribute(plan.events[1], 3), 1), undefined);
  assert.equal(get(attribute(plan.events[2], 3), 1), undefined);
  assert.equal(lwwCounter(attribute(plan.events[3], 3)), 9n);
  assert.equal(get(attribute(plan.events[3], 3), 1), 1n);
});

test('restores by UUID and advances page numbers after trash and move', context => {
  const db = fixture(context);
  const plan = buildPagePlan(db, document, [
    { action: 'trash', page: first },
    { action: 'label', page: 1, value: 'Remaining page' },
    { action: 'restore', page: first },
    { action: 'move', page: first },
  ]);
  assert.deepEqual(plan.events.map(event => event.tag), [56, 64, 59, 55]);
  assert.equal(plan.events[1].aggregate, second);
  assert.equal(lwwCounter(attribute(plan.events[2], 3)), 2n);
  assert.equal(plan.result.operations.at(-1).position, 'SV');
});

test('rejects a late invalid operation and refuses to trash the final active page', context => {
  const db = fixture(context);
  const before = db.prepare('SELECT * FROM pages').all();
  assert.throws(() => buildPagePlan(db, document, [
    { action: 'create', background: 1, key: 'new' },
    { action: 'rotate', page: '@new', degrees: 45 },
  ]), /0, 90, 180, or 270/);
  assert.deepEqual(db.prepare('SELECT * FROM pages').all(), before);
  assert.throws(() => buildPagePlan(db, document, [
    { action: 'trash', page: 1 }, { action: 'trash', page: 1 },
  ]), /at least one/);
  assert.throws(() => buildPagePlan(db, document, [
    { action: 'trash', page: first }, { action: 'label', page: first, value: 'Hidden' },
  ]), /Restore this page/);
});

test('rejects foreign pages, unsupported backgrounds, duplicate keys, and wrong properties', context => {
  const db = fixture(context);
  assert.throws(() => buildPagePlan(db, document, [{ action: 'label', page: other, value: 'Foreign' }]), /page UUID in this notebook/);
  assert.throws(() => buildPagePlan(db, document, [{ action: 'favorite', page: 1, value: 1 }]), /true or false/);
  assert.throws(() => buildPagePlan(db, document, [{ action: 'move', page: 1, before: 2 }]), /Unknown plan property/);
  assert.throws(() => buildPagePlan(db, document, [
    { action: 'create', background: 1, key: 'same' }, { action: 'create', background: 1, key: 'same' },
  ]), /unique page key/);
  db.prepare('UPDATE templates SET attachment_id = NULL').run();
  assert.throws(() => buildPagePlan(db, document, [{ action: 'create', background: 1 }]), /existing PDF background/);
});

test('reads page state and refuses ambiguous favorite records and invalid versioned numbers', context => {
  const db = fixture(context);
  const state = new PageState(db, document, actor);
  assert.deepEqual(state.ordered().map(row => [row.id, row.rotation, row.favorite]), [[first, 1, true], [second, 0, false]]);
  db.prepare('INSERT INTO useridentity_to_page_favourited VALUES (?,?,0,NULL)').run(first, actor);
  assert.throws(() => new PageState(db, document, actor), /Duplicate local page favorite/);
  assert.throws(() => wrapped(1.5, 1), /safe integer/);
  assert.throws(() => wrapped(-1, 1), /safe integer/);
});
