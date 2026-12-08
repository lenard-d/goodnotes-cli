import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { buildItemPlan } from '../lib/items.mjs';
import { lwwCounter, versioned } from '../lib/lww.mjs';
import { fields } from '../lib/protobuf.mjs';

const root = '11111111-1111-4111-8111-111111111111';
const otherRoot = '22222222-2222-4222-8222-222222222222';
const folder = '33333333-3333-4333-8333-333333333333';
const document = '44444444-4444-4444-8444-444444444444';
const otherFolder = '55555555-5555-4555-8555-555555555555';
const actor = 'LOCAL-USER';
const wrapped = (value, counter) => versioned({ counters: { test: BigInt(counter) - 1n } }, 'test', value);
const attribute = (event, number) => event.attributes.flatMap(fields).find(field => field.number === number)?.value;

function fixture(context) {
  const db = new DatabaseSync(':memory:');
  context.after(() => db.close());
  db.exec(`
    CREATE TABLE user_identity(identity TEXT, isMe INTEGER, isGlobal INTEGER);
    CREATE TABLE folders(id TEXT PRIMARY KEY, name TEXT, position TEXT, deleted INTEGER DEFAULT 0,
      favourited INTEGER DEFAULT 0, color TEXT DEFAULT 'blue', symbol TEXT DEFAULT 'none', folder_type INTEGER DEFAULT 0,
      lww_name BLOB, lww_position BLOB, lww_deleted BLOB, lww_favourited BLOB, lww_color BLOB, lww_symbol BLOB);
    CREATE TABLE documents(id TEXT PRIMARY KEY, name TEXT, position TEXT, deleted INTEGER DEFAULT 0,
      favourited INTEGER DEFAULT 0, document_type INTEGER DEFAULT 0, lww_name BLOB, lww_position BLOB, lww_deleted BLOB, lww_favourited BLOB);
    CREATE TABLE folder_to_folder_items(item_id TEXT, item_type INTEGER, parent_folder_id TEXT, root_folder_id TEXT,
      item_position TEXT, deleted INTEGER DEFAULT 0, lww_parent_folder_id BLOB, lww_root_folder_id BLOB);
    CREATE TABLE user_to_document_favourited(userIdentity TEXT, documentId TEXT, favourited INTEGER, lwwFavourited BLOB);
  `);
  db.prepare('INSERT INTO user_identity VALUES (?,1,1)').run(actor);
  db.prepare('INSERT INTO user_identity VALUES (NULL,1,1)').run();
  db.prepare('INSERT INTO folders(id,name,position) VALUES (?,?,?)').run(folder, 'Parent', 'K');
  db.prepare('INSERT INTO folders(id,name,position) VALUES (?,?,?)').run(otherFolder, 'Other', 'K');
  db.prepare('INSERT INTO documents(id,name,position,lww_name,lww_favourited) VALUES (?,?,?,?,?)')
    .run(document, 'Notebook', 'K', wrapped('Notebook', 14), wrapped(true, 999));
  const insert = db.prepare('INSERT INTO folder_to_folder_items(item_id,item_type,parent_folder_id,root_folder_id) VALUES (?,?,?,?)');
  insert.run(folder, 0, root, root); insert.run(otherFolder, 0, otherRoot, otherRoot); insert.run(document, 1, folder, root);
  db.prepare('INSERT INTO user_to_document_favourited VALUES (?,?,?,?)').run(actor, document, 1, wrapped(true, 7));
  return db;
}

test('builds a folder tree and resolves paths after virtual rename and move operations', context => {
  const db = fixture(context);
  const plan = buildItemPlan(db, { root, operations: [
    { action: 'create-folder', key: 'parent', name: 'U/Kurs~', position: 'J' },
    { action: 'create-folder', key: 'child', name: 'Zentralübungen', parent: '@parent' },
    { action: 'move', item: '/Parent/Notebook', parent: '@child' },
    { action: 'rename', item: '@child', name: 'BIO.E Übersicht' },
    { action: 'rename', item: '/U~1Kurs~0/BIO.E Übersicht/Notebook', name: 'Lecture' },
  ] });
  assert.equal(plan.actor, actor);
  const [parent, child] = plan.result.operations;
  assert.equal(child.parentId, parent.id);
  assert.equal(plan.result.operations[2].parentId, child.id);
  assert.equal(fields(attribute(plan.events[0], 4))[0].value.toString(), 'J');
  assert.equal(lwwCounter(attribute(plan.events[4], 2)), 15n);
  assert.equal(db.prepare('SELECT name FROM documents WHERE id = ?').get(document).name, 'Notebook');
});

test('uses the local user favorite counter and advances trash and restore counters', context => {
  const db = fixture(context);
  const plan = buildItemPlan(db, { operations: [
    { action: 'favorite', item: document, value: false },
    { action: 'trash', item: document },
    { action: 'restore', item: document },
    { action: 'favorite', item: document, value: true },
    { action: 'style', item: folder, color: 'orange' },
  ] });
  assert.deepEqual(plan.events.map(event => event.tag), [34, 32, 35, 34, 28]);
  assert.equal(lwwCounter(attribute(plan.events[0], 2)), 8n);
  assert.equal(lwwCounter(attribute(plan.events[3], 2)), 9n);
  assert.equal(lwwCounter(attribute(plan.events[1], 2)), 1n);
  assert.equal(lwwCounter(attribute(plan.events[2], 2)), 2n);
  assert.equal(attribute(plan.events[4], 3), undefined);
});

test('refuses a late folder cycle without changing the database', context => {
  const db = fixture(context);
  const before = db.prepare('SELECT * FROM folder_to_folder_items').all();
  assert.throws(() => buildItemPlan(db, { operations: [
    { action: 'create-folder', key: 'child', name: 'Child', parent: folder },
    { action: 'move', item: folder, parent: '@child' },
  ] }), /own ancestor/);
  assert.deepEqual(db.prepare('SELECT * FROM folder_to_folder_items').all(), before);
});

test('requires an explicit root and keeps items below trashed parents inaccessible', context => {
  const db = fixture(context);
  assert.throws(() => buildItemPlan(db, { operations: [{ action: 'create-folder', name: 'New' }] }), /multiple roots/);
  assert.throws(() => buildItemPlan(db, { operations: [
    { action: 'trash', item: folder }, { action: 'rename', item: document, name: 'Hidden' },
  ] }), /Restore this item/);
  assert.throws(() => buildItemPlan(db, { operations: [
    { action: 'trash', item: document }, { action: 'trash', item: folder }, { action: 'restore', item: document },
  ] }), /Restore the parent/);
  const plan = buildItemPlan(db, { operations: [
    { action: 'trash', item: folder }, { action: 'restore', item: folder }, { action: 'rename', item: document, name: 'Visible' },
  ] });
  assert.equal(plan.result.operations.at(-1).name, 'Visible');
});

test('adds root updates for every descendant when moving a folder across roots', context => {
  const db = fixture(context);
  const plan = buildItemPlan(db, { operations: [
    { action: 'trash', item: document },
    { action: 'move', item: folder, parent: otherFolder },
  ] });
  assert.deepEqual(plan.events.map(event => event.tag), [32, 24, 33]);
  assert.equal(plan.events[2].aggregate, document);
  assert.equal(fields(attribute(plan.events[2], 4))[0].value.toString(), otherRoot);
  assert.equal(plan.result.operations[1].descendantsMoved, 1);
});

test('refuses ambiguous identities, wrong destinations, unknown properties, and non-boolean favorites', context => {
  const db = fixture(context);
  assert.throws(() => buildItemPlan(db, { operations: [{ action: 'move', item: folder, parent: document }] }), /active folder/);
  assert.throws(() => buildItemPlan(db, { operations: [{ action: 'favorite', item: document, value: 'true' }] }), /true or false/);
  assert.throws(() => buildItemPlan(db, { operations: [{ action: 'trash', item: document, recursive: true }] }), /Unknown plan property/);
  db.prepare('INSERT INTO user_identity VALUES (?,1,1)').run('ANOTHER-LOCAL-USER');
  assert.throws(() => buildItemPlan(db, { operations: [{ action: 'trash', item: document }] }), /one nonempty local/);
  const selected = buildItemPlan(db, { identity: actor, operations: [{ action: 'rename', item: document, name: 'Selected user' }] });
  assert.equal(selected.actor, actor);
  assert.throws(() => buildItemPlan(db, { identity: 'UNKNOWN', operations: [{ action: 'trash', item: document }] }), /not a local global/);
});

test('refuses metadata writes to document kinds outside the native notebook proof', context => {
  const db = fixture(context);
  db.prepare('UPDATE documents SET document_type = 5 WHERE id = ?').run(document);
  assert.throws(() => buildItemPlan(db, { operations: [{ action: 'rename', item: document, name: 'Text document' }] }), /Only notebook documents/);
});
