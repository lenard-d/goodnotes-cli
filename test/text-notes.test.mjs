import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { syncCommand } from '../lib/sync-commands.mjs';
import { initSync, saveSync } from '../lib/sync-store.mjs';
import { refreshTextNotes, renderTextNote } from '../lib/text-notes.mjs';

const rootId = '22222222-2222-4222-8222-222222222222', parentId = '11111111-1111-4111-8111-111111111111';
const scriptId = '33333333-3333-4333-8333-333333333333', sheetId = '44444444-4444-4444-8444-444444444444';
const script = 'Courses/Handschrift/Math/Skript 01 (Handschrift).md', sheet = 'Courses/Handschrift/Math/Blatt 01 (Handschrift).md';

function fixture(context) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'goodnotes-text-notes-')));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const vault = join(directory, 'vault'), inbox = join(directory, 'inbox'), store = join(directory, 'library');
  for (const path of [join(vault, 'Courses/Math'), inbox, join(store, 'Databases')]) mkdirSync(path, { recursive: true });
  const sql = (name, statements) => {
    const db = new DatabaseSync(join(store, 'Databases', name));
    try { db.exec(statements); } finally { db.close(); }
  };
  sql('projection.sqlite', `
    CREATE TABLE folder_to_folder_items (item_id TEXT, parent_folder_id TEXT, root_folder_id TEXT, item_name TEXT,
      item_type INTEGER, item_position TEXT, item_document_type INTEGER, deleted INTEGER);
    CREATE TABLE documents (id TEXT, passwordProtected INTEGER, deleted INTEGER);
    CREATE TABLE pages (id TEXT, document_id TEXT, template_id TEXT, deleted INTEGER, group_id TEXT,
      position TEXT, notes_updated_at INTEGER, lww_rotation BLOB);
    CREATE TABLE templates (id TEXT, attachment_id TEXT, page_number INTEGER, size_width INTEGER, size_height INTEGER);
    CREATE TABLE attachments (id TEXT, path TEXT, available INTEGER);
    INSERT INTO folder_to_folder_items VALUES ('${parentId}','${rootId}','${rootId}','Courses',0,'1',NULL,0),
      ('${scriptId}','${parentId}','${rootId}','Skript 01',1,'1',0,0), ('${sheetId}','${parentId}','${rootId}','Blatt 01',1,'2',0,0);
    INSERT INTO documents VALUES ('${scriptId}',0,0), ('${sheetId}',0,0);
    INSERT INTO pages VALUES ('S2','${scriptId}',NULL,0,'','002',0,NULL), ('S1','${scriptId}',NULL,0,'','001',0,NULL),
      ('B1','${sheetId}',NULL,0,'','001',0,NULL);`);
  sql('fts.sqlite', `
    CREATE TABLE annotation_text_content (text_id INTEGER, page_id TEXT, text TEXT, priority TEXT);
    CREATE TABLE textbox_text_content (text_id INTEGER, page_id TEXT, text TEXT);
    INSERT INTO annotation_text_content VALUES (1,'S2','Induktion✢über✢n','primary'), (2,'B1','Graph✢Baum','primary');`);
  const { directory: profile, state } = initSync(join(directory, 'state'), { vault, inbox, scope: 'Courses' },
    { kind: 'folder', id: parentId, rootId, path: '/Courses' });
  state.bindings = [['Skript 01', scriptId], ['Blatt 01', sheetId]].map(([name, documentId]) => ({ path: `Courses/Math/${name}.pdf`, documentId,
    goodnotesPath: `/Courses/${name}`, backup: `Courses/${name}.pdf`, hash: 'a'.repeat(64), status: 'active' }));
  saveSync(profile, state);
  return { directory, vault, store, profile, state, text: statements => sql('fts.sqlite', statements), library: statements => sql('projection.sqlite', statements),
    read: path => readFileSync(join(vault, path), 'utf8'), exists: path => existsSync(join(vault, path)),
    notes: options => syncCommand(['notes', profile], options ?? { folder: 'Courses/Handschrift' }, { store, app: '/nonexistent' }) };
}

test('writes searchable notes whose headings open the PDF page, and rewrites only changed ones', async context => {
  const f = fixture(context);
  const first = await f.notes();
  assert.deepEqual(first.written, [script, sheet]);
  assert.match(f.read(script), /\n## \[\[Courses\/Math\/Skript 01\.pdf#page=2\|Seite 2\]\]\n\nInduktion über n\n$/u);
  assert.doesNotMatch(f.read(script), /Seite 1/, 'pages without handwriting are left out');
  f.text(`UPDATE annotation_text_content SET text = 'Graph✢Wald' WHERE page_id = 'B1'`);
  const second = await f.notes();
  assert.deepEqual([second.written, second.unchanged, second.held], [[sheet], 1, []]);
  assert.match(f.read(sheet), /Graph Wald/);
  assert.equal((await f.notes({})).unchanged, 1, 'without options the last result is shown');
});

test('never touches an edited note or a file that was there before', async context => {
  const f = fixture(context);
  mkdirSync(dirname(join(f.vault, sheet)), { recursive: true });
  writeFileSync(join(f.vault, sheet), 'My own note');
  await f.notes();
  const edited = f.read(script) + 'My addition\n';
  writeFileSync(join(f.vault, script), edited);
  f.text(`UPDATE annotation_text_content SET text = 'Neu'`);
  assert.deepEqual((await f.notes()).held.map(entry => entry.path), [script, sheet]);
  assert.deepEqual((await f.notes({ off: true })).removed, []);
  assert.deepEqual([f.read(script), f.read(sheet)], [edited, 'My own note']);
});

test('follows a PDF renamed in Obsidian, which also rewrites the links in the note', async context => {
  const f = fixture(context);
  await f.notes();
  writeFileSync(join(f.vault, script), f.read(script).replaceAll('Courses/Math/Skript 01.pdf', 'Courses/Neu/Skript 1.pdf'));
  f.state.bindings[0].path = 'Courses/Neu/Skript 1.pdf';
  saveSync(f.profile, f.state);
  const result = await f.notes();
  assert.deepEqual([result.written, result.removed, result.held], [['Courses/Handschrift/Neu/Skript 1 (Handschrift).md'], [script], []]);
});

test('removes notes of deleted, erased and protected notebooks but not of unavailable ones', async context => {
  const f = fixture(context);
  await f.notes();
  f.library(`DELETE FROM documents WHERE id = '${scriptId}'`);
  f.library(`UPDATE documents SET passwordProtected = 1 WHERE id = '${sheetId}'`);
  assert.deepEqual((await f.notes()).removed, [sheet]);
  assert.equal(f.exists(script), true);
  f.library(`INSERT INTO documents VALUES ('${scriptId}',0,1)`);
  assert.deepEqual((await f.notes()).removed, [script]);
  assert.equal(f.exists('Courses/Handschrift'), false);
});

test('keeps all notes when the text index is empty or missing', async context => {
  const f = fixture(context);
  await f.notes();
  f.text('DELETE FROM annotation_text_content');
  assert.match((await f.notes()).reason, /no recognized text/);
  renameSync(join(f.store, 'Databases/fts.sqlite'), join(f.directory, 'fts.sqlite'));
  await assert.rejects(async () => f.notes(), /No Goodnotes database/);
  await refreshTextNotes(f.profile, { store: f.store });
  assert.match((await f.notes({})).error, /No Goodnotes database/, 'the last result shows the error of a cycle');
  assert.equal(f.exists(script) && f.exists(sheet), true);
});

test('changing the folder moves the notes, also into a subfolder, and off removes them', async context => {
  const f = fixture(context);
  await f.notes({ folder: 'Courses' });
  assert.equal(f.exists('Courses/Math/Skript 01 (Handschrift).md'), true);
  await f.notes();
  assert.deepEqual([f.exists('Courses/Math/Skript 01 (Handschrift).md'), f.exists(script)], [false, true]);
  assert.deepEqual(await f.notes({ off: true }), { folder: null, removed: [sheet, script] });
  assert.deepEqual(await f.notes({}), { folder: null });
  await assert.rejects(async () => f.notes({ folder: '.obsidian/x' }), /visible vault folder/);
  await assert.rejects(async () => f.notes({ folder: '../x' }), /visible vault folder/);
});

test('watch refreshes the notes, and a problem with them does not fail the PDF sync', async context => {
  const f = fixture(context);
  f.state.bindings = [];
  saveSync(f.profile, f.state);
  await f.notes();
  const watch = async () => {
    const lines = context.mock.method(console, 'log', () => {});
    const timer = globalThis.setTimeout;
    const wait = context.mock.method(globalThis, 'setTimeout', (callback, delay, ...rest) => {
      if (delay > 5000) process.emit('SIGTERM');
      return timer(callback, delay > 5000 ? 0 : delay, ...rest);
    });
    try { await syncCommand(['watch', f.profile], {}, { store: f.store, app: '/nonexistent', alert() {} }); }
    finally { lines.mock.restore(); wait.mock.restore(); }
    return lines.mock.calls.map(call => JSON.parse(call.arguments[0]));
  };
  let [report, { textNotes }] = await watch();
  assert.deepEqual([report.ok, textNotes.folder, textNotes.error], [true, 'Courses/Handschrift', undefined]);
  writeFileSync(join(f.profile, 'text-notes.json'), 'broken');
  [report, { textNotes }] = await watch();
  assert.deepEqual([report.ok, typeof textNotes.error], [true, 'string']);
});

test('recognized symbols stay plain text in Markdown', () => {
  const note = renderTextNote('Courses/A.pdf', [{ handwriting: ['#1 [[x]] $a_b$\n- c == d\n3. e'], textboxes: [] }]);
  assert.ok(note.endsWith('\\#1 \\[\\[x\\]\\] \\$a\\_b\\$\n\\- c \\=\\= d\n3\\. e\n'));
  assert.match(renderTextNote('Courses/A #2.pdf', [{ handwriting: ['x'], textboxes: [] }]), /\n## Seite 1\n/u);
});

test('the CLI turns the notes on', context => {
  const f = fixture(context);
  const output = execFileSync(join(import.meta.dirname, '..', 'goodnotes'),
    ['sync', 'notes', f.profile, '--folder', 'Courses/Handschrift', '--library', f.store], { encoding: 'utf8' });
  assert.equal(JSON.parse(output).written.length, 2);
});

test('keeps notes when only a part of the text index or no linked PDF is there', async context => {
  const f = fixture(context);
  await f.notes();
  f.text(`DELETE FROM annotation_text_content WHERE page_id = 'S2'`);
  assert.deepEqual((await f.notes()).removed, []);
  f.state.bindings = [];
  saveSync(f.profile, f.state);
  assert.deepEqual((await f.notes()).removed, []);
  assert.equal(f.exists(script) && f.exists(sheet), true);
});

test('two profiles with the same folder leave the notes of the other one alone', async context => {
  const f = fixture(context);
  await f.notes();
  const before = f.read(script);
  mkdirSync(join(f.vault, 'Other/Math'), { recursive: true });
  mkdirSync(join(f.directory, 'inbox2'));
  const other = initSync(join(f.directory, 'state2'), { vault: f.vault, inbox: join(f.directory, 'inbox2'), scope: 'Other' },
    { kind: 'folder', id: parentId, rootId, path: '/Courses' });
  other.state.bindings = [{ ...f.state.bindings[0], path: 'Other/Math/Skript 01.pdf' }];
  saveSync(other.directory, other.state);
  const result = await syncCommand(['notes', other.directory], { folder: 'Courses/Handschrift' }, { store: f.store });
  assert.deepEqual([result.removed, result.held.map(entry => entry.path)], [[], [script]]);
  assert.equal(f.read(script), before);
  assert.equal(f.exists(sheet), true);
});

test('an edit saved while the new text is written to disk is kept', async context => {
  const f = fixture(context);
  await f.notes();
  f.text(`UPDATE annotation_text_content SET text = 'Neu' WHERE page_id = 'S2'`);
  const edited = f.read(script) + 'My addition\n', flush = fs.fsyncSync;
  context.after(() => { context.mock.restoreAll(); syncBuiltinESMExports(); });
  context.mock.method(fs, 'fsyncSync', fd => { writeFileSync(join(f.vault, script), edited); return flush(fd); });
  syncBuiltinESMExports();
  assert.deepEqual((await f.notes()).held.map(entry => entry.path), [script]);
  assert.equal(f.read(script), edited);
});

test('removes only old temporary files of this tool from the notes folder', async context => {
  const f = fixture(context);
  await f.notes();
  const id = '55555555-5555-4555-8555-555555555555', old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const leftover = `Courses/Handschrift/Math/.goodnotes-${id}.tmp`;
  const kept = [`Courses/Handschrift/Math/.goodnotes-${id.replace('5', '6')}.tmp`, `Courses/Handschrift/Math/.goodnotes-${id}.previous`,
    'Courses/Handschrift/Math/.goodnotes-mine.tmp', `Courses/Math/.goodnotes-${id}.tmp`];
  for (const path of [leftover, ...kept]) {
    writeFileSync(join(f.vault, path), 'x');
    if (path !== kept[0]) utimesSync(join(f.vault, path), old, old); // The first one is still being written.
  }
  await f.notes();
  assert.equal(f.exists(leftover), false);
  assert.ok(kept.every(path => f.exists(path)));
});
