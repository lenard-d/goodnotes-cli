import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { failureAlert, syncFailure } from '../lib/sync-alerts.mjs';
import { syncCommand } from '../lib/sync-commands.mjs';
import { digest } from '../lib/sync-files.mjs';
import { initSync, saveSync } from '../lib/sync-store.mjs';

const rootId = '22222222-2222-4222-8222-222222222222';
const parentId = '11111111-1111-4111-8111-111111111111';
const documentId = '33333333-3333-4333-8333-333333333333';

// One linked notebook in a synthetic library. The mocked server decides what each request returns.
function fixture(context) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'goodnotes-outcome-')));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const vault = join(directory, 'vault'), inbox = join(directory, 'inbox'), store = join(directory, 'library');
  for (const path of [join(vault, 'Courses'), inbox, join(store, 'Databases'), join(store, 'Attachments')]) mkdirSync(path, { recursive: true });
  writeFileSync(join(vault, 'Courses/Script.pdf'), 'published');
  const db = new DatabaseSync(join(store, 'Databases/projection.sqlite'));
  db.exec(`
    CREATE TABLE folder_to_folder_items (item_id TEXT, parent_folder_id TEXT, root_folder_id TEXT, item_name TEXT,
      item_type INTEGER, item_position TEXT, item_document_type INTEGER, deleted INTEGER);
    CREATE TABLE documents (id TEXT, passwordProtected INTEGER, deleted INTEGER);
    CREATE TABLE pages (id TEXT, document_id TEXT, template_id TEXT, deleted INTEGER);
    CREATE TABLE templates (id TEXT, attachment_id TEXT, page_number INTEGER);
    CREATE TABLE attachments (id TEXT, path TEXT, available INTEGER);
    INSERT INTO folder_to_folder_items VALUES ('${parentId}','${rootId}','${rootId}','Courses',0,'1',NULL,0),
      ('${documentId}','${parentId}','${rootId}','Script',1,'1',0,0);
    INSERT INTO documents VALUES ('${documentId}',0,0);
  `);
  db.close();
  const profile = initSync(join(directory, 'state'), { vault, inbox, scope: 'Courses' }, { kind: 'folder', id: parentId, rootId, path: '/Courses' });
  profile.state.bindings.push({ path: 'Courses/Script.pdf', documentId, goodnotesPath: '/Courses/Script', backup: 'Courses/Script.pdf',
    hash: digest('published'), status: 'active' });
  saveSync(profile.directory, profile.state);
  const connection = join(directory, 'connection.json');
  writeFileSync(connection, JSON.stringify({ server: 'https://example.invalid/', username: 'user', password: 'private-test-secret', destination: 'Backup' }), { mode: 0o600 });
  return { directory, profile, connection, store };
}

test('three refused cycles notify once and only a verified cycle reports recovery', async context => {
  const f = fixture(context), sent = [];
  let status = 401;
  context.mock.method(globalThis, 'fetch', async () => new Response(null, { status }));
  context.mock.method(console, 'log', () => {});
  const alert = failureAlert({ notify: (title, message) => sent.push({ title, message }) });
  const reports = [];
  // The watch loop runs once per call and stops through the same signal as the real job.
  const cycle = () => syncCommand(['watch', f.profile.directory], { connection: f.connection }, { store: f.store, app: '/nonexistent',
    alert: report => { reports.push(report); alert(report); process.emit('SIGTERM'); } });
  for (let run = 0; run < 3; run++) await cycle();
  assert.deepEqual(reports.map(report => report.ok), [false, false, false]);
  assert.equal(sent.length, 1);
  assert.match(sent[0].message, /1 of 1 PDF transfers failed \(webdav-error 401\)/);
  assert(!JSON.stringify([reports, sent]).includes('private-test-secret'));
  assert.equal(JSON.parse(readFileSync(join(f.profile.directory, 'last-run.json'), 'utf8')).ok, false);
  status = 404; // The server works, and this backup does not exist yet.
  await cycle();
  assert.equal(reports.at(-1).ok, true);
  assert.equal(sent.length, 2);
  assert.match(sent[1].title, /läuft wieder/);
});

test('a one-shot run with a refused transfer prints its report and exits with code 1', context => {
  const f = fixture(context);
  const preload = join(f.directory, 'offline.mjs');
  writeFileSync(preload, 'globalThis.fetch = async () => new Response(null, { status: Number(process.env.TEST_STATUS) });');
  const run = status => {
    try {
      return { code: 0, report: JSON.parse(execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', preload, 'cli.mjs', 'sync', 'fetch',
        f.profile.directory, '--connection', f.connection, '--library', f.store, '--json'], { env: { ...process.env, TEST_STATUS: String(status) }, stdio: ['ignore', 'pipe', 'pipe'] })) };
    } catch (error) { return { code: error.status, report: JSON.parse(error.stdout) }; }
  };
  const failed = run(401);
  assert.equal(failed.code, 1);
  assert.equal(failed.report.transfers[0].status, 401);
  assert.match(failed.report.failure, /transfers failed/);
  assert.deepEqual([run(404).code, run(404).report.failure], [0, undefined]);
});

test('separates operational failures from normal waits', () => {
  assert.equal(syncFailure({ transfers: [{ action: 'downloaded' }, { action: 'waiting-backup', status: 404 }],
    imports: [{ action: 'import-hold', path: 'a.pdf' }], autoImports: [{ action: 'auto-import-deferred' }] }), null);
  assert.match(syncFailure({ transfers: [{ action: 'downloaded' }, { action: 'waiting-server' }, { action: 'invalid-backup' }] }),
    /^2 of 3 PDF transfers failed \(waiting-server, invalid-backup\)/);
  assert.match(syncFailure({ autoImports: [{ action: 'import-hold', reason: 'lost reply' }] }), /writer failed/);
  assert.match(syncFailure({ uncertainImports: 1 }), /unconfirmed/);
});
