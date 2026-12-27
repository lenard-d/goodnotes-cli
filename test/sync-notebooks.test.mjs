import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { syncDependencies } from '../lib/sync-commands.mjs';

test('lists every active PDF notebook of the sync root for the backup path check', context => {
  const store = mkdtempSync(join(tmpdir(), 'goodnotes-notebooks-'));
  context.after(() => rmSync(store, { recursive: true, force: true }));
  mkdirSync(join(store, 'Databases'));
  const db = new DatabaseSync(join(store, 'Databases/projection.sqlite'));
  db.exec(`
    CREATE TABLE folder_to_folder_items (item_id TEXT, parent_folder_id TEXT, root_folder_id TEXT, item_name TEXT,
      item_type INTEGER, item_position TEXT, item_document_type INTEGER, deleted INTEGER);
    INSERT INTO folder_to_folder_items VALUES
      ('COURSES','ROOT','ROOT','Courses',0,'1',NULL,0), ('BIO','COURSES','ROOT','BIO',0,'1',NULL,0),
      ('NESTED','BIO','ROOT','Script',1,'1',0,0), ('TOP','ROOT','ROOT','Top',1,'2',0,0),
      ('TEXT','BIO','ROOT','Text',1,'2',1,0), ('TRASHED','BIO','ROOT','Old',1,'3',0,1),
      ('FOREIGN','OTHER','OTHER','Script',1,'1',0,0);
  `);
  db.close();
  const { notebooks } = syncDependencies({ state: { rootId: 'root' } }, { store });
  assert.deepEqual(notebooks().map(item => [item.id, item.path]).sort(), [['NESTED', '/Courses/BIO/Script'], ['TOP', '/Top']]);
});
