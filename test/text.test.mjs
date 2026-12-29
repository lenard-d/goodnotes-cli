import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Library } from '../lib/library.mjs';
import { documentText, parseRecognized, searchText, textMarkdown } from '../lib/text.mjs';

function fixture(context, change = '') {
  const dir = mkdtempSync(join(tmpdir(), 'goodnotes-text-test-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const projection = new DatabaseSync(join(dir, 'projection.sqlite'));
  projection.exec(`
    CREATE TABLE folder_to_folder_items (item_id TEXT, parent_folder_id TEXT, root_folder_id TEXT, item_name TEXT,
      item_type INTEGER, item_position TEXT, item_document_type INTEGER, deleted INTEGER);
    CREATE TABLE documents (id TEXT, passwordProtected INTEGER, deleted INTEGER);
    CREATE TABLE pages (id TEXT, document_id TEXT, template_id TEXT, deleted INTEGER, group_id TEXT,
      position TEXT, notes_updated_at INTEGER, lww_rotation BLOB);
    CREATE TABLE templates (id TEXT, attachment_id TEXT, page_number INTEGER, size_width INTEGER, size_height INTEGER);
    CREATE TABLE attachments (id TEXT, path TEXT, available INTEGER);
    INSERT INTO folder_to_folder_items VALUES
      ('FOLDER', 'ROOT', 'ROOT', 'Math', 0, '1', NULL, 0),
      ('DOC', 'FOLDER', 'ROOT', 'Blatt08', 1, '1', 0, 0);
    INSERT INTO documents VALUES ('DOC', 0, 0);
    INSERT INTO pages VALUES
      ('P2','DOC',NULL,0,'','002',0,NULL), ('P1','DOC',NULL,0,'','001',0,NULL), ('PX','DOC',NULL,1,'','003',0,NULL);
  `);
  projection.exec(change);
  projection.close();
  const fts = new DatabaseSync(join(dir, 'fts.sqlite'));
  fts.exec(`
    CREATE TABLE annotation_text_content (text_id INTEGER, page_id TEXT, text TEXT, priority TEXT);
    CREATE TABLE textbox_text_content (text_id INTEGER, page_id TEXT, text TEXT);
    INSERT INTO annotation_text_content VALUES
      (1, 'P1', 'Induktion┋Indukton✢über┋uber✢n', 'primary'),
      (2, 'P1', 'ignored┋secondary', 'secondary'),
      (3, 'P2', 'Graph✢→✢Baum', 'primary'),
      (4, 'PX', 'Induktion', 'primary');
    INSERT INTO textbox_text_content VALUES (1, 'P2', ' Lösung a) ');
  `);
  fts.close();
  const library = new Library(join(dir, 'projection.sqlite'));
  context.after(() => library.close());
  return { library, fts: join(dir, 'fts.sqlite') };
}

test('keeps the best guess, optional alternatives and line breaks, and drops noise', () => {
  assert.equal(parseRecognized('Temple┋Tomple┋temple✢Voice┋Voica'), 'Temple Voice');
  assert.equal(parseRecognized('Temple┋Tomple┋temple✢Voice', 2), 'Temple|Tomple Voice');
  assert.equal(parseRecognized('a✢→✢b\nc✢①'), 'a b\nc');
  assert.equal(parseRecognized(null), '');
});

test('keeps the text of protected notebooks and of notebooks without a known state closed', context => {
  for (const change of ['UPDATE documents SET passwordProtected = 1', 'DELETE FROM documents']) {
    const { library, fts } = fixture(context, change);
    assert.throws(() => documentText(library, fts, '/Math/Blatt08'), /password protected/);
    assert.deepEqual(searchText(library, fts, 'graph'), []);
    assert.throws(() => documentText(library, fts, '/Math'), /requires a document/);
  }
});

test('reads recognized text per page in page order and skips deleted pages', context => {
  const { library, fts } = fixture(context);
  const document = documentText(library, fts, '/Math/Blatt08');
  assert.deepEqual(document.pages.map(page => [page.number, page.handwriting, page.textboxes]), [
    [1, ['Induktion über n'], []],
    [2, ['Graph Baum'], ['Lösung a)']],
  ]);
  assert.match(textMarkdown(document), /^# Blatt08\n\n## Seite 1\n\nInduktion über n\n\n## Seite 2\n\nGraph Baum\n\nLösung a\)\n$/u);
});

test('finds text in handwriting and text boxes with document path and page number', context => {
  const { library, fts } = fixture(context);
  const hits = searchText(library, fts, 'induktion');
  assert.deepEqual(hits.map(hit => [hit.document.path, hit.page, hit.source]), [['/Math/Blatt08', 1, 'handwriting']]);
  assert.equal(searchText(library, fts, 'lösung')[0].source, 'textbox');
  assert.deepEqual(searchText(library, fts, 'uber'), [], 'an alternative alone is no hit');
  assert.throws(() => searchText(library, fts, '  '), /search text is required/);
});

test('finds pages with all words in any order, umlauts and quoted phrases', context => {
  const { library, fts } = fixture(context);
  const pages = (query, options) => searchText(library, fts, query, 50, options).map(hit => hit.page);
  assert.deepEqual(pages('ÜBER induktion'), [1], 'words in another order and an upper-case umlaut');
  assert.deepEqual(pages('baum lösung'), [2], 'handwriting and text box of one page');
  assert.deepEqual(pages('induktion baum'), [], 'words on different pages');
  assert.deepEqual(pages('"induktion über"'), [1]);
  assert.deepEqual(pages('"über induktion"'), []);
});

test('can include other readings, marked and after the certain pages', context => {
  const { library, fts } = fixture(context);
  const db = new DatabaseSync(fts);
  db.exec(`INSERT INTO annotation_text_content VALUES (5, 'P1', 'Baun┋Baum', 'primary')`);
  db.close();
  const hits = searchText(library, fts, 'baum', 50, { candidates: 2 });
  assert.deepEqual(hits.map(hit => [hit.page, hit.uncertain]), [[2, undefined], [1, true]]);
});

test('limits the search to a folder or notebook', context => {
  const { library, fts } = fixture(context);
  assert.equal(searchText(library, fts, 'graph', 50, { folder: '/Math' }).length, 1);
  assert.equal(searchText(library, fts, 'graph', 50, { folder: '/Math/Blatt08' }).length, 1);
  assert.throws(() => searchText(library, fts, 'graph', 50, { folder: '/Fehlt' }), /not found/);
});

test('a phrase also matches other readings of its words', context => {
  const { library, fts } = fixture(context);
  const db = new DatabaseSync(fts);
  db.exec(`INSERT INTO annotation_text_content VALUES (6, 'P1', 'vollständige┋vollständiger✢Indikation┋Induktion', 'primary')`);
  db.close();
  const pages = query => searchText(library, fts, query, 50, { candidates: 2 }).map(hit => hit.page);
  assert.deepEqual(pages('"vollständige induktion"'), [1]);
  assert.deepEqual(pages('"induktion vollständige"'), []);
});
