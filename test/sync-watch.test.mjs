import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { syncCommand } from '../lib/sync-commands.mjs';
import { initSync } from '../lib/sync-store.mjs';

const rootId = '22222222-2222-4222-8222-222222222222', parentId = '11111111-1111-4111-8111-111111111111';

// An empty profile with a synthetic library. `cycles(n)` runs one watcher for n cycles.
async function fixture(context) {
  const { default: fs } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'goodnotes-watch-')));
  const vault = join(directory, 'vault'), inbox = join(directory, 'inbox'), store = join(directory, 'library');
  for (const path of [join(vault, 'Courses'), inbox, join(store, 'Databases')]) mkdirSync(path, { recursive: true });
  const db = new DatabaseSync(join(store, 'Databases/projection.sqlite'));
  db.exec(`CREATE TABLE folder_to_folder_items (item_id TEXT, parent_folder_id TEXT, root_folder_id TEXT, item_name TEXT,
    item_type INTEGER, item_position TEXT, item_document_type INTEGER, deleted INTEGER);
    INSERT INTO folder_to_folder_items VALUES ('${parentId}','${rootId}','${rootId}','Courses',0,'1',NULL,0);`);
  db.close();
  const { directory: profile } = initSync(join(directory, 'state'), { vault, inbox, scope: 'Courses' }, { kind: 'folder', id: parentId, rootId, path: '/Courses' });
  context.mock.method(console, 'log', () => {});
  context.after(() => { chmodSync(profile, 0o700); context.mock.restoreAll(); syncBuiltinESMExports(); rmSync(directory, { recursive: true, force: true }); });
  const timer = globalThis.setTimeout;
  context.mock.method(globalThis, 'setTimeout', (callback, delay, ...rest) => timer(callback, delay > 5000 ? 0 : delay, ...rest));
  const cycles = async count => {
    const reports = [];
    await syncCommand(['watch', profile], {}, { store, app: '/nonexistent',
      alert: report => { reports.push(report); if (reports.length === count) process.emit('SIGTERM'); } });
    return reports;
  };
  const fail = (method, matches, code) => {
    const real = fs[method];
    context.mock.method(fs, method, (...args) => {
      if (matches(...args)) throw Object.assign(new Error(`${code}: simulated`), { code });
      return real(...args);
    });
    syncBuiltinESMExports();
  };
  return { profile, report: join(profile, 'last-run.json'), cycles, fail };
}

test('a full disk does not stop the watcher or leave an old success', async context => {
  const f = await fixture(context);
  assert.deepEqual((await f.cycles(1)).map(report => report.ok), [true]);
  assert.equal(JSON.parse(readFileSync(f.report, 'utf8')).ok, true);
  f.fail('renameSync', (_from, to) => to === f.report, 'ENOSPC');
  const reports = await f.cycles(3); // The alert needs three reports from one process.
  assert.deepEqual(reports.map(report => report.ok), [false, false, false]);
  assert.match(reports[0].error, /Cannot save last-run\.json: ENOSPC/);
  assert.equal(existsSync(f.report), false);
});

test('an old success is emptied when it cannot be removed', async context => {
  const f = await fixture(context);
  await f.cycles(1);
  chmodSync(f.profile, 0o500); // Nothing in the folder can be created, replaced or removed.
  const [report] = await f.cycles(1);
  assert.equal(report.ok, false);
  assert.equal(readFileSync(f.report, 'utf8'), '');
  chmodSync(f.profile, 0o700);
  assert.equal((await f.cycles(1))[0].ok, true);
  assert.equal(JSON.parse(readFileSync(f.report, 'utf8')).ok, true);
});

test('the error of the cycle stays in the report when saving also fails', async context => {
  const f = await fixture(context);
  await f.cycles(1);
  writeFileSync(join(f.profile, 'state.json'), 'broken');
  f.fail('renameSync', (_from, to) => to === f.report, 'ENOSPC');
  const [report] = await f.cycles(1);
  assert.match(report.error, /JSON.*Cannot save last-run/);
  assert.equal(existsSync(f.report), false);
});
