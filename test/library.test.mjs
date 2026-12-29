import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ITEM_NOT_FOUND, Library, explainOpenError } from '../lib/library.mjs';

function fixture(context) {
  const dir = mkdtempSync(join(tmpdir(), 'goodnotes-library-test-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const database = join(dir, 'projection.sqlite');
  const db = new DatabaseSync(database);
  db.exec(`
    CREATE TABLE folder_to_folder_items (
      item_id TEXT, parent_folder_id TEXT, root_folder_id TEXT, item_name TEXT,
      item_type INTEGER, item_position TEXT, item_document_type INTEGER, deleted INTEGER
    );
    CREATE TABLE documents (id TEXT, passwordProtected INTEGER, deleted INTEGER);
    CREATE TABLE pages (
      id TEXT, document_id TEXT, template_id TEXT, deleted INTEGER, group_id TEXT,
      position TEXT, notes_updated_at INTEGER, lww_rotation BLOB
    );
    CREATE TABLE templates (id TEXT, attachment_id TEXT, page_number INTEGER, size_width INTEGER, size_height INTEGER);
    CREATE TABLE attachments (id TEXT, path TEXT, available INTEGER);
    CREATE TABLE user_identity (identity TEXT, isMe INTEGER, isGlobal INTEGER);
    INSERT INTO user_identity VALUES
      ('local-b',1,1), ('local-a',1,1), ('local-a',1,1),
      ('other-person',0,1), ('device-only',1,0), ('',1,1), (NULL,1,1);
    INSERT INTO folder_to_folder_items VALUES
      ('FOLDER-A', 'ROOT-A', 'ROOT-A', 'Courses', 0, '1', NULL, 0),
      ('FOLDER-B', 'ROOT-B', 'ROOT-B', 'Courses', 0, '1', NULL, 0),
      ('FOLDER-C', 'ROOT-A', 'ROOT-A', 'Übungen', 0, '2', NULL, 0),
      ('DOC-A', 'FOLDER-A', 'ROOT-A', 'Übung/~1', 1, '1', 0, 0),
      ('DOC-B', 'FOLDER-A', 'ROOT-A', 'Deleted', 1, '2', 0, 1),
      ('DOC-C', 'FOLDER-A', 'ROOT-A', 'Protected', 1, '3', 0, 0);
    INSERT INTO folder_to_folder_items VALUES
      ('TRASHED-FOLDER','ROOT-A','ROOT-A','Trashed parent',0,'4',NULL,1),
      ('HIDDEN-DOC','TRASHED-FOLDER','ROOT-A','Hidden child',1,'1',0,0);
    INSERT INTO documents VALUES ('DOC-A', 0, 0), ('DOC-B', 0, 1), ('DOC-C', 1, 0), ('HIDDEN-DOC', 0, 0);
    INSERT INTO pages VALUES
      ('PAGE-A','DOC-A','TEMPLATE-A',0,'','001',0,X'0802'),
      ('PAGE-B','DOC-A','TEMPLATE-A',1,'','002',0,NULL),
      ('PAGE-C','DOC-C','TEMPLATE-A',0,'','001',0,NULL);
    CREATE TABLE outlines (id TEXT, page_id TEXT, parent_outline_id TEXT, title TEXT, position TEXT, source INTEGER, deleted INTEGER,
      outline_type BLOB, lww_title BLOB, lww_position BLOB, lww_parent_outline_id BLOB, lww_deleted BLOB, lww_outline_type BLOB);
    INSERT INTO outlines (id, page_id, title, position, deleted) VALUES ('OUTLINE-A','PAGE-A','Open','1',0), ('OUTLINE-C','PAGE-C','Secret','1',0);
    INSERT INTO templates VALUES ('TEMPLATE-A','ATTACHMENT-A',5,600,400);
    INSERT INTO attachments VALUES ('ATTACHMENT-A','pdf.bin',1);
  `);
  db.close();
  const library = new Library(database);
  context.after(() => library.close());
  const attachments = join(dir, 'Attachments');
  mkdirSync(attachments);
  const pdf = Buffer.from('%PDF-1.7\nexample');
  writeFileSync(join(attachments, 'pdf.bin'), pdf);
  return { library, dir, attachments, pdf };
}

test('separates library roots and accepts a UUID for ambiguous folder names', context => {
  const { library } = fixture(context);
  assert.throws(() => library.list('/Courses'), error => /Ambiguous Goodnotes path/.test(error.message) && error.code === undefined);
  assert.throws(() => library.info('/Missing'), { code: ITEM_NOT_FOUND });
  assert.deepEqual(library.list('/', 'root-b').map(item => item.id), ['FOLDER-B']);
  assert.deepEqual(library.list('folder-a').map(item => item.id).sort(), ['DOC-A', 'DOC-C']);
  assert.deepEqual(library.find('üBung/').map(item => item.path), ['/Courses/Übung~1~01']);
});

test('a folder lookup ignores a notebook with the same name', context => {
  const { library, dir } = fixture(context);
  assert.throws(() => library.folder('/Übungen/Blatt 1'), { code: ITEM_NOT_FOUND });
  const copy = join(dir, 'copy.sqlite');
  copyFileSync(join(dir, 'projection.sqlite'), copy);
  const db = new DatabaseSync(copy);
  db.exec("INSERT INTO folder_to_folder_items VALUES ('NOTEBOOK','FOLDER-C','ROOT-A','Blatt 1',1,'1',0,0)");
  const find = () => { const current = new Library(copy); try { return current.folder('/Übungen/Blatt 1').id; } finally { current.close(); } };
  assert.throws(find, { code: ITEM_NOT_FOUND });
  db.exec("INSERT INTO folder_to_folder_items VALUES ('FOLDER-D','FOLDER-C','ROOT-A','Blatt 1',0,'2',NULL,0)");
  assert.equal(find(), 'FOLDER-D');
  db.exec("INSERT INTO folder_to_folder_items VALUES ('FOLDER-E','FOLDER-C','ROOT-A','Blatt 1',0,'3',NULL,0)");
  assert.throws(find, /Ambiguous/);
  db.close();
});

test('lists distinct local global identities without selecting one', context => {
  const { library } = fixture(context);
  assert.deepEqual(library.identities().map(row => row.identity), ['local-a', 'local-b']);
});

test('keeps the outline of a protected notebook closed', context => {
  const { library } = fixture(context);
  assert.deepEqual(library.outlines('doc-a').map(row => row.title), ['Open']);
  assert.throws(() => library.outlines('doc-c'), /password protected/);
});

test('matches a Unicode path and skips deleted pages', context => {
  const { library } = fixture(context);
  assert.equal(library.info('doc-a').pageCount, 1);
  assert.deepEqual(library.pages('doc-a').map(page => [page.id, page.sourcePage, page.rotation]), [
    ['PAGE-A', 5, 2],
  ]);
  assert.equal(library.info('/U\u0308bungen').id, 'FOLDER-C');
});

test('copies the original PDF without replacing files or exporting a protected document', context => {
  const { library, dir, attachments, pdf } = fixture(context);
  const output = join(dir, 'output.pdf');
  assert.equal(library.extractOriginal('DOC-A', output, attachments).linkedPages, 1);
  assert.deepEqual(readFileSync(output), pdf);
  assert.throws(() => library.extractOriginal('DOC-A', output, attachments), { code: 'EEXIST' });
  assert.throws(() => library.extractOriginal('DOC-C', join(dir, 'protected.pdf'), attachments), /password protected/);
});

test('does not expose children of a trashed folder as root items', context => {
  const { library } = fixture(context);
  assert.deepEqual(library.find('Hidden child'), []);
  assert(!library.list('/').some(item => item.id === 'HIDDEN-DOC'));
  assert.throws(() => library.info('HIDDEN-DOC'), /item not found/);
});

test('distinguishes explicit document deletion from missing state and a trashed ancestor', context => {
  const { library } = fixture(context);
  assert.equal(library.documentState('DOC-A').state, 'active');
  assert.equal(library.documentState('DOC-B').state, 'deleted');
  assert.equal(library.documentState('MISSING').state, 'unavailable');
  assert.equal(library.documentState('HIDDEN-DOC').state, 'unavailable');
});

test('explains a missing library instead of a generic SQLite error', () => {
  const missing = join(tmpdir(), 'goodnotes-missing-library', 'projection.sqlite');
  assert.throws(() => new Library(missing), /No Goodnotes database at/);
  const original = new Error('other');
  assert.equal(explainOpenError(import.meta.filename, original), original);
});

test('reports each page background and copies one chosen background of a document', context => {
  const { library, dir, attachments, pdf } = fixture(context);
  assert.equal(library.pages('DOC-A')[0].backgroundId, 'ATTACHMENT-A');
  const output = join(dir, 'background.pdf');
  library.extractBackground('DOC-A', 'ATTACHMENT-A', output, attachments);
  assert.deepEqual(readFileSync(output), pdf);
  assert.throws(() => library.extractBackground('DOC-A', 'OTHER', join(dir, 'other.pdf'), attachments), /does not belong/);
});
