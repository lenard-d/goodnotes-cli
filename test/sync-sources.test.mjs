import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { syncDependencies } from '../lib/sync-commands.mjs';
import { digest } from '../lib/sync-files.mjs';

test('reports source PDFs that cannot be compared', context => {
  const store = mkdtempSync(join(tmpdir(), 'goodnotes-sources-'));
  context.after(() => rmSync(store, { recursive: true, force: true }));
  mkdirSync(join(store, 'Databases')); mkdirSync(join(store, 'Attachments'));
  writeFileSync(join(store, 'Attachments/local.pdf'), 'local');
  const db = new DatabaseSync(join(store, 'Databases/projection.sqlite'));
  db.exec(`
    CREATE TABLE folder_to_folder_items (item_id TEXT, parent_folder_id TEXT, root_folder_id TEXT, item_name TEXT,
      item_type INTEGER, item_position TEXT, item_document_type INTEGER, deleted INTEGER);
    CREATE TABLE documents (id TEXT, passwordProtected INTEGER, deleted INTEGER);
    CREATE TABLE pages (id TEXT, document_id TEXT, template_id TEXT, deleted INTEGER);
    CREATE TABLE templates (id TEXT, attachment_id TEXT, page_number INTEGER);
    CREATE TABLE attachments (id TEXT, path TEXT, available INTEGER);
    INSERT INTO folder_to_folder_items VALUES ('COURSES','ROOT','ROOT','Courses',0,'1',NULL,0), ('DOC','COURSES','ROOT','Script',1,'1',0,0);
    INSERT INTO documents VALUES ('DOC',0,0);
    INSERT INTO pages VALUES ('P1','DOC','T1',0), ('P2','DOC','T2',0), ('P3','DOC','T3',0);
    INSERT INTO templates VALUES ('T1','LOCAL',1), ('T2','CLOUD',4), ('T3','LOST',1);
    INSERT INTO attachments VALUES ('LOCAL','local.pdf',1), ('CLOUD','cloud.pdf',0), ('LOST','lost.pdf',1);
  `);
  db.close();
  const [document] = syncDependencies({ state: {} }, { store }).documents('COURSES');
  assert.deepEqual(document.backgroundHashes, [digest('local')]);
  assert.equal(document.backgroundHash, null);
  assert.deepEqual(document.uncheckedBackgrounds.map(item => [item.id, item.lastSourcePage]).sort(), [['CLOUD', 4], ['LOST', 1]]);
});
