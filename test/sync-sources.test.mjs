import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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

test('an unchanged linked notebook causes no attachment read', async context => {
  const { default: fs } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const { syncCommand } = await import('../lib/sync-commands.mjs');
  const { initSync, saveSync } = await import('../lib/sync-store.mjs');
  const id = digit => `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
  const [parent, root, linked, fresh] = ['1', '2', '3', '4'].map(id);
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'goodnotes-reads-')));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const vault = join(directory, 'vault'), inbox = join(directory, 'inbox'), store = join(directory, 'library');
  for (const path of [join(vault, 'Courses'), join(inbox, 'Courses'), join(store, 'Databases'), join(store, 'Attachments')]) mkdirSync(path, { recursive: true });
  for (const path of [join(vault, 'Courses/Linked.pdf'), join(inbox, 'Courses/Linked.pdf'), join(store, 'Attachments/linked.pdf')]) writeFileSync(path, 'linked');
  const db = new DatabaseSync(join(store, 'Databases/projection.sqlite'));
  db.exec(`
    CREATE TABLE folder_to_folder_items (item_id TEXT, parent_folder_id TEXT, root_folder_id TEXT, item_name TEXT,
      item_type INTEGER, item_position TEXT, item_document_type INTEGER, deleted INTEGER);
    CREATE TABLE documents (id TEXT, passwordProtected INTEGER, deleted INTEGER);
    CREATE TABLE pages (id TEXT, document_id TEXT, template_id TEXT, deleted INTEGER);
    CREATE TABLE templates (id TEXT, attachment_id TEXT, page_number INTEGER);
    CREATE TABLE attachments (id TEXT, path TEXT, available INTEGER);
    INSERT INTO folder_to_folder_items VALUES ('${parent}','${root}','${root}','Courses',0,'1',NULL,0), ('${linked}','${parent}','${root}','Linked',1,'1',0,0);
    INSERT INTO documents VALUES ('${linked}',0,0), ('${fresh}',0,0);
    INSERT INTO pages VALUES ('P1','${linked}','T1',0), ('P2','${fresh}','T2',0);
    INSERT INTO templates VALUES ('T1','A1',1), ('T2','A2',1);
    INSERT INTO attachments VALUES ('A1','linked.pdf',1), ('A2','fresh.pdf',1);
  `);
  const profile = initSync(join(directory, 'state'), { vault, inbox, scope: 'Courses', discover: true }, { kind: 'folder', id: parent, rootId: root, path: '/Courses' });
  profile.state.bindings.push({ path: 'Courses/Linked.pdf', documentId: linked, goodnotesPath: '/Courses/Linked', backup: 'Courses/Linked.pdf', hash: digest('linked'), status: 'active' });
  saveSync(profile.directory, profile.state);
  let reads = 0;
  const real = fs.readFileSync;
  context.mock.method(fs, 'readFileSync', (path, ...rest) => { if (String(path).startsWith(join(store, 'Attachments'))) reads++; return real(path, ...rest); });
  syncBuiltinESMExports();
  context.after(() => { context.mock.restoreAll(); syncBuiltinESMExports(); });
  const run = () => syncCommand(['run', profile.directory], {}, { store, app: '/nonexistent' });
  assert.deepEqual((await run()).entries.map(entry => entry.action), ['unchanged']);
  assert.equal(reads, 0);

  // A new notebook with an existing vault PDF still needs the byte comparison.
  db.exec(`INSERT INTO folder_to_folder_items VALUES ('${fresh}','${parent}','${root}','Fresh',1,'2',0,0)`);
  db.close();
  writeFileSync(join(vault, 'Courses/Fresh.pdf'), 'fresh'); writeFileSync(join(store, 'Attachments/fresh.pdf'), 'different');
  assert.match((await run()).discovery[0].reason, /different revision/);
  assert.equal(reads, 1);
});
