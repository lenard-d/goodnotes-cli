import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { announce, backupWarningCommand, checkFreshness, noteTime, warnAboutOldNotes } from '../lib/sync-freshness.mjs';
import { initSync, saveSync } from '../lib/sync-store.mjs';

const HOUR = 3_600_000, DAY = 24 * HOUR, start = Date.UTC(2026, 11, 1, 8);

// Repeats the check with a clock in hours. `notebook` changes what the Mac and the server show.
function watcher(count = 1) {
  const notebooks = Array.from({ length: count }, (_, index) => ({ id: `N${index}`, path: `Courses/Blatt ${index}.pdf`, isNew: false,
    location: `Courses/Blatt ${index}.pdf`, backup: { time: start, hash: 'a' }, writtenAt: start - HOUR, pages: 'p' }));
  let records = {}, notifiedAt = 0;
  const sent = [];
  return { sent, notebooks, notebook: notebooks[0], at(hours) {
    const now = start + hours * HOUR, result = checkFreshness(notebooks, records, now);
    records = result.records;
    notifiedAt = announce(result.late, notifiedAt, now, (title, message) => sent.push([title, message]));
    return result.late.map(entry => entry.kind);
  } };
}

test('warns once when handwriting has no new backup for three days', () => {
  const w = watcher();
  assert.deepEqual(w.at(0), []);
  w.notebook.writtenAt = start + 2 * HOUR;
  assert.deepEqual([w.at(2), w.at(73)], [[], []]);
  assert.deepEqual([w.at(74), w.at(75), w.at(100)], [['backup'], ['backup'], ['backup']]);
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0][1], /Blatt 0\. Öffne Goodnotes auf dem iPad/);
  w.notebook.backup = { time: start + 101 * HOUR, hash: 'b' };
  assert.deepEqual(w.at(101), []);
});

test('daily writing is silent while backups arrive and warns when they stop', () => {
  const w = watcher();
  for (let day = 0; day < 10; day++) {
    w.notebook.writtenAt = start + (day * 24 + 2) * HOUR;
    assert.deepEqual(w.at(day * 24 + 2), []);
    w.notebook.backup = { time: start + (day * 24 + 1) * HOUR, hash: `b${day}` }; // An upload during the lecture.
    assert.deepEqual(w.at(day * 24 + 3), []);
  }
  for (const hour of [242, 266, 290, 314]) { w.notebook.writtenAt = start + hour * HOUR; w.at(hour); }
  assert.equal(w.sent.length, 1, 'new writing every day must not postpone the warning');
});

test('a move, an untouched import and unreadable times stay silent, a new notebook without a backup does not', () => {
  const w = watcher(4);
  w.at(0);
  const [moved, imported, unreadable, created] = w.notebooks;
  Object.assign(moved, { location: 'Courses/Neu.pdf', backup: { time: null } });
  Object.assign(imported, { backup: { time: null } });
  Object.assign(unreadable, { backup: { time: null }, writtenAt: null });
  Object.assign(created, { isNew: true, backup: { time: null } });
  w.at(1); w.at(80);
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0][1], /Backup: Blatt 3\./);
});

test('records without a message when the Mac never receives the writing of a changed backup', () => {
  const w = watcher(2);
  w.at(0);
  for (const notebook of w.notebooks) notebook.backup = { time: start + 5 * HOUR, hash: 'b' };
  w.at(5);
  w.notebooks[1].writtenAt = start + 4 * HOUR; // iCloud delivered this one later.
  assert.deepEqual([w.at(30), w.at(76), w.at(77)], [[], [], ['mac']]);
  assert.equal(w.sent.length, 0);
  w.notebook.writtenAt = start + 4 * HOUR;
  assert.deepEqual(w.at(78), []);
});

test('an upload without a change stays silent when other writing still reaches the Mac', () => {
  const w = watcher(2);
  w.at(0);
  w.notebook.backup = { time: start + 5 * HOUR, hash: 'b' };
  w.at(5);
  Object.assign(w.notebooks[1], { writtenAt: start + 30 * HOUR, backup: { time: start + 31 * HOUR, hash: 'c' } });
  w.at(31); w.at(120);
  assert.equal(w.sent.length, 0);
});

test('ignores a rebuild that touches most notebooks and bundles the rest', () => {
  const all = watcher(30);
  all.at(0);
  for (const notebook of all.notebooks) notebook.writtenAt = start + HOUR;
  all.at(1); all.at(80);
  assert.equal(all.sent.length, 0);
  const some = watcher(30);
  some.at(0);
  for (const notebook of some.notebooks.slice(0, 5)) notebook.writtenAt = start + HOUR;
  some.at(1); some.at(80);
  assert.equal(some.sent.length, 1);
  assert.match(some.sent[0][1], /Blatt 0, Blatt 1, Blatt 2 und 2 weitere/);
});

test('recognizes the unit of a stored time and refuses values that fit none', () => {
  const cocoa = start - Date.UTC(2001, 0, 1);
  for (const value of [start, start / 1000, start * 1000, cocoa, cocoa / 1000, cocoa * 1000]) assert.equal(noteTime(value, start), start);
  for (const value of [null, undefined, 0, -1, 42, 1e9, start + 10 * DAY]) assert.equal(noteTime(value, start), null);
});

test('reads the library and the mirror, keeps its record while the server is away, and never throws', async context => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'goodnotes-freshness-')));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const vault = join(directory, 'vault'), inbox = join(directory, 'inbox'), store = join(directory, 'library');
  for (const path of [join(vault, 'Courses'), join(inbox, 'Courses'), join(store, 'Databases')]) mkdirSync(path, { recursive: true });
  const rootId = '22222222-2222-4222-8222-222222222222', parentId = '11111111-1111-4111-8111-111111111111', id = '33333333-3333-4333-8333-333333333333';
  const db = new DatabaseSync(join(store, 'Databases/projection.sqlite'));
  db.exec(`CREATE TABLE folder_to_folder_items (item_id TEXT, parent_folder_id TEXT, root_folder_id TEXT, item_name TEXT,
      item_type INTEGER, item_position TEXT, item_document_type INTEGER, deleted INTEGER);
    CREATE TABLE documents (id TEXT, passwordProtected INTEGER, deleted INTEGER);
    CREATE TABLE pages (id TEXT, document_id TEXT, template_id TEXT, deleted INTEGER, group_id TEXT, position TEXT, notes_updated_at INTEGER, lww_rotation BLOB);
    CREATE TABLE templates (id TEXT, attachment_id TEXT, page_number INTEGER, size_width INTEGER, size_height INTEGER);
    CREATE TABLE attachments (id TEXT, path TEXT, available INTEGER);
    INSERT INTO folder_to_folder_items VALUES ('${parentId}','${rootId}','${rootId}','Courses',0,'1',NULL,0), ('${id}','${parentId}','${rootId}','Blatt',1,'1',0,0);
    INSERT INTO documents VALUES ('${id}',0,0);
    INSERT INTO pages VALUES ('P1','${id}',NULL,0,'','001',${start + HOUR},NULL), ('P2','${id}',NULL,0,'','002',NULL,NULL);`);
  db.close();
  const mirror = join(inbox, 'Courses/Blatt.pdf');
  writeFileSync(mirror, '%PDF-');
  utimesSync(mirror, start / 1000, start / 1000);
  const { directory: profile, state } = initSync(join(directory, 'state'), { vault, inbox, scope: 'Courses' }, { kind: 'folder', id: parentId, rootId, path: '/Courses' });
  state.bindings = [{ path: 'Courses/Blatt.pdf', documentId: id, goodnotesPath: '/Courses/Blatt', backup: 'Courses/Blatt.pdf', hash: 'a'.repeat(64), status: 'active' }];
  saveSync(profile, state);
  const sent = [];
  const check = (hours, action) => warnAboutOldNotes(profile, { transfers: [{ action, path: 'Courses/Blatt.pdf' }] },
    { store, now: () => start + hours * HOUR, notify: title => sent.push(title) });
  assert.equal(await check(0, 'downloaded'), null, 'off by default');
  assert.equal(existsSync(join(profile, 'freshness.json')), false);
  const cli = (...args) => JSON.parse(execFileSync(join(import.meta.dirname, '..', 'goodnotes'), ['sync', 'backup-warning', profile, ...args], { encoding: 'utf8' }));
  assert.deepEqual([cli(), cli('--on')], [{ enabled: false }, { enabled: true, late: [] }]);
  assert.deepEqual(await check(1, 'downloaded'), { late: [] });
  await check(20, 'waiting-server');
  await check(80, 'waiting-server');
  assert.equal(sent.length, 0, 'no answer from the server is no proof');
  assert.equal((await check(81, 'downloaded')).late[0].kind, 'backup');
  await check(82, 'downloaded');
  assert.deepEqual(sent, ['Goodnotes-Backup fehlt'], 'the saved record survives between runs');
  assert.equal(JSON.parse(readFileSync(join(profile, 'freshness.json'), 'utf8')).late.length, 1);
  assert.equal(await warnAboutOldNotes(profile, {}, { store }), null);
  assert.equal((await backupWarningCommand(['backup-warning', profile], { on: true })).late.length, 1, 'a second --on keeps the record');
  rmSync(store, { recursive: true });
  assert.match((await check(83, 'downloaded')).error, /No Goodnotes database/);
  assert.deepEqual(cli('--off'), { enabled: false });
  assert.equal(await check(84, 'downloaded'), null);
});

test('a weekend with a closed iPad and days of only reading stay silent', () => {
  const w = watcher(2);
  w.at(0);
  w.notebook.writtenAt = start + 10 * HOUR;
  for (let hour = 10; hour < 73; hour++) w.at(hour);
  for (const notebook of w.notebooks) notebook.backup = { time: start + 73 * HOUR, hash: 'b' };
  for (let hour = 73; hour < 240; hour++) w.at(hour);
  assert.equal(w.sent.length, 0);
});
