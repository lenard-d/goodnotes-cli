import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { bindPDF, planPDFSync, reconcilePDFImports, releaseImport, relinkPDF, runPDFSync, startDirectImports, startPDFImport } from '../lib/pdf-sync.mjs';
import { digest, fileHash, pdfValidator } from '../lib/sync-files.mjs';
import { initSync, loadSync, saveSync, withSync } from '../lib/sync-store.mjs';
import { fetchPDFBackups, readConnection, webdavRequest } from '../lib/sync-webdav.mjs';
import { ITEM_NOT_FOUND } from '../lib/library.mjs';
import { discoverPDFs } from '../lib/sync-discovery.mjs';
import { followGoodnotesMoves, followVaultRenames } from '../lib/sync-renames.mjs';

const parentId = '11111111-1111-4111-8111-111111111111';
const rootId = '22222222-2222-4222-8222-222222222222';
const documentId = '33333333-3333-4333-8333-333333333333';
const otherId = '44444444-4444-4444-8444-444444444444';
const toolDirectory = mkdtempSync(join(tmpdir(), 'goodnotes-sync-pdf-tool-'));
after(() => rmSync(toolDirectory, { recursive: true, force: true }));
const validate = pdfValidator(toolDirectory);

function pdf(text) {
  const stream = `BT /F1 14 Tf 30 60 Td (${text}) Tj ET\n`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`,
  ];
  let body = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = Buffer.byteLength(body);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = Buffer.byteLength(body);
  body += `xref\n0 6\n0000000000 65535 f \n${offsets.map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body);
}

const original = pdf('Lecture original');
const annotated = pdf('Lecture with handwritten notes flattened');
const erased = pdf('Lecture after erasing handwriting');

function fixture(context) {
  const directory = mkdtempSync(join(tmpdir(), 'goodnotes-pdf-sync-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const vault = join(directory, 'vault'), inbox = join(directory, 'inbox');
  mkdirSync(join(vault, 'BIO'), { recursive: true }); mkdirSync(inbox);
  const path = 'BIO/Script.pdf', target = join(vault, path), backup = 'Courses/BIO/Script.pdf';
  writeFileSync(target, original);
  const git = (...args) => execFileSync('git', ['-C', vault, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '--quiet'); git('config', 'user.name', 'Sync test'); git('config', 'user.email', 'sync@example.invalid');
  const commit = () => { git('add', '--', path); git('commit', '--quiet', '-m', 'Save PDF'); };
  commit();
  const parent = { kind: 'folder', id: parentId, rootId, path: '/Courses/BIO' };
  const profile = initSync(join(directory, 'state'), { vault, inbox, scope: 'BIO' }, parent);
  let now = 1000;
  let documents = [{ id: documentId, rootId, parentId, state: 'active', kind: 'document', documentType: 0,
    passwordProtected: false, pageCount: 1, path: '/Courses/BIO/Script', name: 'Script', backgroundHash: digest(original) }];
  let openCount = 0;
  const dependencies = { validate, now: () => now, checkParent() {},
    document: id => documents.find(document => document.id === id) ?? { id, state: 'unavailable' },
    folder: () => parent, documents: () => documents, descendants: () => documents,
    notebooks: () => documents.filter(document => document.state === 'active' && document.documentType === 0),
    requestImport: () => { openCount++; },
  };
  const link = () => bindPDF(profile, { path, documentId, backup }, dependencies);
  const upload = bytes => { mkdirSync(join(inbox, 'Courses/BIO'), { recursive: true }); writeFileSync(join(inbox, backup), bytes); };
  return { profile, dependencies, link, upload, path, target, backup, git, commit,
    advance: () => { now += 10001; },
    documents: value => { if (value) documents = value; return documents; },
    openCount: () => openCount,
  };
}

test('discovery links exact sources by folder path and does not duplicate bindings', context => {
  const f = fixture(context);
  assert.equal(discoverPDFs(f.profile, f.dependencies)[0].action, 'linked');
  assert.deepEqual(discoverPDFs(f.profile, f.dependencies), []);
  assert.equal(loadSync(f.profile.directory).state.bindings[0].documentId, documentId);
});

test('discovery keeps different revisions and ambiguous paths', context => {
  const f = fixture(context);
  writeFileSync(f.target, annotated);
  assert.match(discoverPDFs(f.profile, f.dependencies)[0].reason, /different revision/);
  writeFileSync(f.target, original);
  f.documents().push({ ...f.documents()[0], id: otherId });
  assert.deepEqual(discoverPDFs(f.profile, f.dependencies).map(entry => entry.action), ['discovery-hold', 'discovery-hold']);
  assert.equal(f.profile.state.bindings.length, 0);
});

test('discovery accepts identical backup bytes and keeps existing deletion records', context => {
  const f = fixture(context); writeFileSync(f.target, annotated); f.upload(annotated);
  assert.equal(discoverPDFs(f.profile, f.dependencies)[0].action, 'linked');
  f.profile.state.bindings[0].status = 'deleted';
  assert.deepEqual(discoverPDFs(f.profile, f.dependencies), []);
});

test('discovery does not recreate a missing tracked PDF', context => {
  const f = fixture(context); rmSync(f.target);
  assert.match(discoverPDFs(f.profile, f.dependencies)[0].reason, /tracked by Git/);
  assert.equal(f.profile.state.bindings.length, 0);
});

function newDocument(f) {
  Object.assign(f.documents()[0], { name: 'New', path: '/Courses/BIO/Notes/New' });
  const path = 'BIO/Notes/New.pdf', backup = 'Courses/BIO/Notes/New.pdf';
  const target = join(f.profile.state.vault, path);
  mkdirSync(join(f.profile.state.inbox, 'Courses/BIO/Notes'), { recursive: true });
  writeFileSync(join(f.profile.state.inbox, backup), annotated);
  return { path, backup, target };
}

test('creates a Goodnotes-only PDF after two stable observations and then requires Git recovery', context => {
  const f = fixture(context), n = newDocument(f);
  assert.equal(discoverPDFs(f.profile, f.dependencies)[0].action, 'registered-new');
  assert.equal(loadSync(f.profile.directory).state.bindings[0].status, 'new');
  assert.equal(runPDFSync(f.profile, f.dependencies).entries[0].action, 'waiting-stable');
  assert(!existsSync(n.target));
  f.advance();
  assert.equal(runPDFSync(f.profile, f.dependencies).entries[0].action, 'created');
  assert.equal(fileHash(n.target), digest(annotated));
  assert.equal(loadSync(f.profile.directory).state.bindings[0].status, 'active');
  writeFileSync(join(f.profile.state.inbox, n.backup), erased);
  runPDFSync(f.profile, f.dependencies); f.advance();
  assert.match(runPDFSync(f.profile, f.dependencies).entries[0].reason, /Git to commit/);
});

test('never replaces a local PDF that appears after new-document registration', context => {
  const f = fixture(context), n = newDocument(f);
  discoverPDFs(f.profile, f.dependencies);
  runPDFSync(f.profile, f.dependencies); f.advance();
  mkdirSync(join(f.profile.state.vault, 'BIO/Notes')); writeFileSync(n.target, original);
  assert.match(runPDFSync(f.profile, f.dependencies).entries[0].reason, /changed outside/);
  assert.equal(fileHash(n.target), digest(original));
});

test('recovers a new publication after interruption without creating a second file', context => {
  const f = fixture(context), n = newDocument(f);
  discoverPDFs(f.profile, f.dependencies); runPDFSync(f.profile, f.dependencies); f.advance();
  f.profile.state.pending = { operation: 'create', documentId, before: null, after: digest(annotated), recovery: null };
  saveSync(f.profile.directory, f.profile.state);
  const reloaded = loadSync(f.profile.directory);
  assert.equal(runPDFSync(reloaded, f.dependencies).entries[0].action, 'created');
  reloaded.state.pending = { operation: 'create', documentId, before: null, after: digest(annotated), recovery: null };
  saveSync(reloaded.directory, reloaded.state);
  assert.equal(runPDFSync(loadSync(reloaded.directory), f.dependencies).entries[0].action, 'created');
  assert.deepEqual(readdirSync(join(f.profile.state.vault, 'BIO/Notes')), ['New.pdf']);
});

test('new Goodnotes PDFs wait for a valid current backup and matching page count', context => {
  const f = fixture(context), n = newDocument(f);
  discoverPDFs(f.profile, f.dependencies);
  f.dependencies.availableBackups = new Set();
  assert.equal(runPDFSync(f.profile, f.dependencies).entries[0].action, 'waiting-backup');
  f.dependencies.availableBackups.add(n.path);
  f.documents()[0].pageCount = 2;
  assert.match(runPDFSync(f.profile, f.dependencies).entries[0].reason, /page count differs/);
  assert(!existsSync(n.target));
});

test('fetch downloads new-document backups with at most four requests at once', async context => {
  const f = fixture(context);
  f.documents(Array.from({ length: 6 }, (_, index) => ({ ...f.documents()[0],
    id: `33333333-3333-4333-8333-${String(index).padStart(12, '0')}`, name: `New${index}`, path: `/Courses/BIO/New${index}` })));
  discoverPDFs(f.profile, f.dependencies);
  let active = 0, peak = 0;
  const connection = { server: new URL('https://example.invalid/'), username: 'user', password: 'secret', destination: 'Goodnotes' };
  const results = await fetchPDFBackups(f.profile, connection, { validate, request: async () => {
    active++; peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 5)); active--;
    return new Response(annotated);
  } });
  assert.equal(peak, 4);
  assert.equal(results.length, 6);
  assert(results.every(entry => entry.action === 'downloaded'));
  assert.deepEqual(results.map(entry => entry.path), f.profile.state.bindings.map(binding => binding.path));
});

test('links an exact source after Goodnotes adds a note page', context => {
  const f = fixture(context);
  f.documents()[0].pageCount = 2;
  assert.equal(f.link().hash, digest(original));
});

test('links an exact source among several Goodnotes backgrounds', context => {
  const f = fixture(context);
  Object.assign(f.documents()[0], { pageCount: 2, backgroundHash: null, backgroundHashes: [digest(annotated), digest(original)] });
  assert.equal(f.link().hash, digest(original));
});

test('holds a different local revision when page counts differ', context => {
  const f = fixture(context);
  Object.assign(f.documents()[0], { pageCount: 2, backgroundHash: digest(annotated), backgroundHashes: [digest(annotated)] });
  assert.throws(f.link, /not an exact Goodnotes source/);
  assert.equal(f.profile.state.bindings.length, 0);
});

test('explicit Goodnotes ownership accepts a reviewed revision with exact Git recovery', context => {
  const f = fixture(context); f.documents()[0].pageCount = 2;
  f.documents()[0].backgroundHash = digest(annotated);
  const binding = bindPDF(f.profile, { path: f.path, documentId, backup: f.backup, acceptGoodnotes: true }, f.dependencies);
  assert.equal(binding.initialRecovery.sha256, digest(original));
  assert.deepEqual(f.git('show', `${binding.initialRecovery.head}:${f.path}`), original);
});

test('explicit Goodnotes ownership cannot accept an uncommitted local revision', context => {
  const f = fixture(context); writeFileSync(f.target, annotated);
  assert.throws(() => bindPDF(f.profile, { path: f.path, documentId, backup: f.backup, acceptGoodnotes: true }, f.dependencies), /Git to commit/);
  assert.equal(f.profile.state.bindings.length, 0);
});

test('a reviewed invalid local PDF can be repaired only after Git saves its exact bytes', context => {
  const f = fixture(context); writeFileSync(f.target, 'Old HTML download saved as PDF'); f.commit();
  bindPDF(f.profile, { path: f.path, documentId, backup: f.backup, acceptGoodnotes: true }, f.dependencies);
  f.upload(annotated); runPDFSync(f.profile, f.dependencies); f.advance(); runPDFSync(f.profile, f.dependencies);
  assert.equal(fileHash(f.target), digest(annotated));
  assert.equal(f.git('show', `HEAD:${f.path}`).toString(), 'Old HTML download saved as PDF');
});

test('publishes stable PDFs to the same file and recovers the previous bytes from Git', context => {
  const f = fixture(context); f.link(); f.upload(annotated);
  assert.equal(runPDFSync(f.profile, f.dependencies).entries[0].action, 'waiting-stable');
  assert.equal(fileHash(f.target), digest(original));
  f.advance();
  assert.equal(runPDFSync(f.profile, f.dependencies).entries[0].action, 'published');
  assert.equal(fileHash(f.target), digest(annotated));
  assert.deepEqual(f.git('show', `HEAD:${f.path}`), original);
  assert.deepEqual(readdirSync(join(f.profile.state.vault, 'BIO')), ['Script.pdf']);
  assert.equal(runPDFSync(f.profile, f.dependencies).entries[0].action, 'unchanged');
  assert.equal(f.openCount(), 0);
  f.commit(); f.upload(erased);
  runPDFSync(f.profile, f.dependencies); f.advance(); runPDFSync(f.profile, f.dependencies);
  assert.equal(fileHash(f.target), digest(erased));
  assert.deepEqual(f.git('show', `HEAD:${f.path}`), annotated);
});

test('a changed system clock does not shorten the ten-second wait', async context => {
  const { syncDependencies } = await import('../lib/sync-commands.mjs');
  const f = fixture(context); f.link(); f.upload(annotated);
  // Each command creates its own dependencies.
  const now = () => syncDependencies(f.profile, {}).now();
  let elapsed = 0;
  f.dependencies.now = () => now() + elapsed;
  const run = () => runPDFSync(loadSync(f.profile.directory), f.dependencies).entries[0].action;
  assert.equal(run(), 'waiting-stable');
  context.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60000 });
  assert.equal(run(), 'waiting-stable');
  assert.equal(fileHash(f.target), digest(original));
  elapsed = 10001;
  assert.equal(run(), 'published');
  // A second process, such as a manual run next to the watcher, reads the same clock.
  const before = now();
  const other = Number(execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.hrtime.bigint() / 1000000n))'], { encoding: 'utf8' }));
  assert(before <= other && other <= now());
});

test('a wait saved with the older wall clock starts again', context => {
  const f = fixture(context); f.link(); f.upload(annotated);
  runPDFSync(f.profile, f.dependencies);
  f.profile.state.bindings[0].observed.since = Date.now();
  f.advance();
  assert.equal(runPDFSync(f.profile, f.dependencies).entries[0].action, 'waiting-stable');
  assert(f.profile.state.bindings[0].observed.since < Date.now());
});

test('holds an external Mac edit and an uncommitted managed PDF', context => {
  const f = fixture(context); f.link(); f.upload(annotated);
  writeFileSync(f.target, erased);
  assert.match(runPDFSync(f.profile, f.dependencies).entries[0].reason, /changed outside/);
  assert.equal(fileHash(f.target), digest(erased));
  writeFileSync(f.target, original);
  runPDFSync(f.profile, f.dependencies); f.advance(); runPDFSync(f.profile, f.dependencies);
  f.upload(erased); runPDFSync(f.profile, f.dependencies); f.advance();
  assert.match(runPDFSync(f.profile, f.dependencies).entries[0].reason, /Git to commit/);
  assert.equal(fileHash(f.target), digest(annotated));
});

test('follows a vault rename by exact bytes and publishes to the new path', context => {
  const f = fixture(context); f.link();
  const renamed = 'BIO/Skript/BIO.S01 Script.pdf', target = join(f.profile.state.vault, renamed);
  mkdirSync(join(f.profile.state.vault, 'BIO/Skript'));
  f.git('mv', f.path, renamed); f.git('commit', '--quiet', '-m', 'Rename PDF');
  assert.deepEqual(followVaultRenames(f.profile), [{ action: 'renamed', from: f.path, path: renamed }]);
  assert.equal(loadSync(f.profile.directory).state.bindings[0].path, renamed);
  assert.deepEqual(followVaultRenames(f.profile), []);
  f.upload(annotated);
  runPDFSync(f.profile, f.dependencies); f.advance();
  assert.equal(runPDFSync(f.profile, f.dependencies).entries[0].action, 'published');
  assert.equal(fileHash(target), digest(annotated));
  assert.equal(existsSync(f.target), false);
});

test('keeps a missing PDF on hold when no single exact copy exists', context => {
  const f = fixture(context); f.link();
  rmSync(f.target);
  writeFileSync(join(f.profile.state.vault, 'BIO/Edited.pdf'), annotated);
  assert.deepEqual(followVaultRenames(f.profile), []);
  writeFileSync(join(f.profile.state.vault, 'BIO/Copy A.pdf'), original);
  writeFileSync(join(f.profile.state.vault, 'BIO/Copy B.pdf'), original);
  assert.deepEqual(followVaultRenames(f.profile), []);
  assert.equal(loadSync(f.profile.directory).state.bindings[0].path, f.path);
  assert.match(runPDFSync(f.profile, f.dependencies).entries[0].reason, /vault PDF is missing/);
});

test('does not move a binding while its file is present or onto a managed PDF', context => {
  const f = fixture(context); f.link();
  writeFileSync(join(f.profile.state.vault, 'BIO/Duplicate.pdf'), original);
  assert.deepEqual(followVaultRenames(f.profile), []);
  f.profile.state.imports.push({ path: 'BIO/Duplicate.pdf' });
  rmSync(f.target);
  assert.deepEqual(followVaultRenames(f.profile), []);
  assert.equal(f.profile.state.bindings[0].path, f.path);
});

test('requires an exact committed version before deletion and keeps a tombstone', context => {
  const f = fixture(context); f.link(); f.upload(annotated);
  f.documents()[0].state = 'deleted';
  assert.equal(runPDFSync(f.profile, f.dependencies).entries[0].action, 'waiting-stable');
  f.advance();
  assert.equal(runPDFSync(f.profile, f.dependencies).entries[0].action, 'deleted');
  assert(!existsSync(f.target));
  assert.deepEqual(f.git('show', `HEAD:${f.path}`), original);
  assert.equal(runPDFSync(f.profile, f.dependencies).entries[0].action, 'deleted');
  assert(!existsSync(f.target));
  f.documents()[0].state = 'active'; writeFileSync(f.target, original);
  assert.equal(planPDFSync(f.profile, f.dependencies).entries[0].action, 'deleted');
  relinkPDF(f.profile, { path: f.path, documentId, backup: f.backup }, f.dependencies);
  assert.equal(f.profile.state.bindings[0].status, 'active');
});

test('missing documents, changed roots, unavailable parents, and moved documents cannot delete PDFs', context => {
  const f = fixture(context); f.link();
  f.documents([]);
  assert.equal(runPDFSync(f.profile, f.dependencies).entries[0].action, 'hold');
  f.documents([{ id: documentId, rootId: otherId, state: 'deleted' }]);
  assert.equal(runPDFSync(f.profile, f.dependencies).entries[0].action, 'hold');
  f.dependencies.checkParent = () => { throw new Error('Parent unavailable'); };
  assert.throws(() => runPDFSync(f.profile, f.dependencies), /Parent unavailable/);
  assert.equal(fileHash(f.target), digest(original));
});

test('rejects invalid or wrong-page-count backups and holds renamed documents', context => {
  const f = fixture(context); f.link(); f.upload(Buffer.from('partial upload'));
  assert.equal(runPDFSync(f.profile, f.dependencies).entries[0].action, 'hold');
  f.upload(annotated); f.documents()[0].pageCount = 2;
  assert.match(runPDFSync(f.profile, f.dependencies).entries[0].reason, /page count/);
  f.documents()[0].path = '/Courses/BIO/Renamed';
  assert.match(runPDFSync(f.profile, f.dependencies).entries[0].reason, /renamed or moved/);
  assert.equal(fileHash(f.target), digest(original));
});

test('does not publish an old mirror when the current server download fails', context => {
  const f = fixture(context); f.link(); f.upload(annotated);
  runPDFSync(f.profile, f.dependencies); f.advance();
  f.dependencies.availableBackups = new Set();
  assert.equal(runPDFSync(f.profile, f.dependencies).entries[0].action, 'waiting-backup');
  assert.equal(fileHash(f.target), digest(original));
});

test('recovers publication interrupted before or after the file replacement', context => {
  const f = fixture(context); f.link(); f.upload(annotated);
  runPDFSync(f.profile, f.dependencies); f.advance();
  let calls = 0;
  const check = f.dependencies.checkParent;
  f.dependencies.checkParent = () => { if (++calls === 3) throw new Error('Simulated interruption'); };
  assert.equal(runPDFSync(f.profile, f.dependencies).entries[0].action, 'hold');
  assert.equal(f.profile.state.pending, undefined);
  f.dependencies.checkParent = check;
  const { reason, ...pending } = structuredClone(f.profile.state.bindings[0].interrupted);
  assert.match(reason, /Simulated interruption/);
  assert.equal(runPDFSync(loadSync(f.profile.directory), f.dependencies).entries[0].action, 'published');
  assert.equal(fileHash(f.target), digest(annotated));
  f.profile.state.pending = pending; saveSync(f.profile.directory, f.profile.state);
  const recovered = loadSync(f.profile.directory);
  assert.equal(runPDFSync(recovered, f.dependencies).entries[0].action, 'published');
  assert.equal(recovered.state.pending, undefined);
});

// The profile uses real paths. The fixture target can go through a symbolic link such as /tmp.
const vaultFile = f => join(f.profile.state.vault, f.path);

// Runs `inject` once, directly before (or after) the first `method` call that touches `path`.
async function interrupt(t, method, path, inject, { afterCall = false } = {}) {
  const { default: fs } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const real = fs[method];
  const seen = { count: 0 };
  t.mock.method(fs, method, (...args) => {
    if (seen.count || !args.includes(path)) return real(...args);
    seen.count++;
    if (!afterCall) inject();
    const result = real(...args);
    if (afterCall) inject();
    return result;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return seen;
}

for (const operation of ['publish', 'delete']) test(`keeps an editor save at the ${operation} boundary`, async t => {
  const f = fixture(t); f.link(); f.upload(annotated);
  if (operation === 'delete') f.documents()[0].state = 'deleted';
  runPDFSync(f.profile, f.dependencies); f.advance();
  // The old code deletes with unlinkSync and replaces with renameSync, the new code always renames.
  const save = () => writeFileSync(f.target, erased);
  const seen = [await interrupt(t, 'unlinkSync', vaultFile(f), save), await interrupt(t, 'renameSync', vaultFile(f), save)];
  const [entry] = runPDFSync(f.profile, f.dependencies).entries;
  assert.equal(seen[0].count + seen[1].count, 1);
  assert.equal(entry.action, 'hold');
  assert.deepEqual(readFileSync(f.target), erased);
  assert.match(runPDFSync(loadSync(f.profile.directory), f.dependencies).entries[0].reason, /different vault PDF/);
  assert.deepEqual(readFileSync(f.target), erased);
  assert.deepEqual(readdirSync(join(f.profile.state.vault, 'BIO')), ['Script.pdf']);
});

// Leaves the state that a crash leaves on disk while the old PDF is displaced.
function crashedProfile(f, operation) {
  f.link(); f.upload(annotated);
  if (operation === 'delete') f.documents()[0].state = 'deleted';
  runPDFSync(f.profile, f.dependencies); f.advance();
  const aside = '.goodnotes-00000000-0000-4000-8000-000000000000.previous';
  f.profile.state.pending = { operation, documentId, before: digest(original), ...(operation === 'publish' && { after: digest(annotated) }), recovery: null, aside };
  saveSync(f.profile.directory, f.profile.state);
  writeFileSync(join(f.target, '..', aside), original);
  rmSync(f.target);
  return loadSync(f.profile.directory);
}

for (const operation of ['publish', 'delete']) test(`restores the vault PDF after a crash inside the ${operation}`, context => {
  const f = fixture(context), resumed = crashedProfile(f, operation);
  assert.equal(runPDFSync(resumed, f.dependencies).entries[0].action, operation === 'publish' ? 'published' : 'deleted');
  assert.deepEqual(readdirSync(join(f.profile.state.vault, 'BIO')), operation === 'publish' ? ['Script.pdf'] : []);
  if (operation === 'publish') assert.deepEqual(readFileSync(f.target), annotated);
});

test('restores a displaced PDF although Goodnotes cannot be read', async context => {
  const { syncCommand } = await import('../lib/sync-commands.mjs');
  const f = fixture(context); crashedProfile(f, 'publish');
  await assert.rejects(syncCommand(['run', f.profile.directory], {}, { store: join(f.profile.directory, 'missing'), app: '/nonexistent' }), /No Goodnotes database/);
  assert.deepEqual(readFileSync(f.target), original);
  assert.deepEqual(readdirSync(join(f.profile.state.vault, 'BIO')), ['Script.pdf']);
});

for (const [step, method] of [['write', 'writeFileSync'], ['link', 'linkSync']]) test(`the old PDF stays visible when the ${step} of the new one fails`, async t => {
  const f = fixture(t); f.link(); f.upload(annotated);
  runPDFSync(f.profile, f.dependencies); f.advance();
  const { default: fs } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const real = fs[method];
  let failures = 0;
  // Fails for the new vault PDF only. The link case also covers a file system without hard links.
  t.mock.method(fs, method, (...args) => {
    if (method === 'writeFileSync' ? Buffer.isBuffer(args[1]) && args[1].equals(annotated) : String(args[1]).endsWith('Script.pdf')) {
      failures++;
      throw Object.assign(new Error('Simulated failure'), { code: method === 'linkSync' ? 'ENOTSUP' : 'ENOSPC' });
    }
    return real(...args);
  });
  syncBuiltinESMExports();
  const restore = () => { t.mock.restoreAll(); syncBuiltinESMExports(); };
  t.after(restore);
  for (let cycle = 0; cycle < 5; cycle++) {
    assert.equal(runPDFSync(loadSync(f.profile.directory), f.dependencies).entries[0].action, 'hold');
    assert.deepEqual(readFileSync(f.target), original);
    assert.deepEqual(readdirSync(join(f.profile.state.vault, 'BIO')), ['Script.pdf']);
  }
  assert(failures >= 5);
  restore();
  assert.equal(runPDFSync(loadSync(f.profile.directory), f.dependencies).entries[0].action, 'published');
  assert.deepEqual(readFileSync(f.target), annotated);
});

test('a held notebook does not erase the crash record of another notebook', context => {
  const f = fixture(context), profile = crashedProfile(f, 'publish');
  // The held notebook comes first in the list. Its file has an unexplained local edit.
  const held = { path: 'BIO/Held.pdf', documentId: otherId, goodnotesPath: '/Courses/BIO/Held', backup: 'Courses/BIO/Held.pdf', hash: digest(original), status: 'active',
    interrupted: { operation: 'publish', documentId: otherId, before: digest(original), after: digest(annotated), recovery: null, reason: 'Held earlier.' } };
  writeFileSync(join(profile.state.vault, held.path), erased);
  profile.state.bindings.unshift(held);
  f.documents().push({ ...f.documents()[0], id: otherId, name: 'Held', path: held.goodnotesPath });
  const entries = runPDFSync(profile, f.dependencies).entries;
  assert.deepEqual(entries.map(entry => [entry.path, entry.action]), [[held.path, 'hold'], [f.path, 'published']]);
  assert.deepEqual(readFileSync(f.target), annotated);
  assert.deepEqual(readFileSync(join(profile.state.vault, held.path)), erased);
  assert.deepEqual(readdirSync(join(profile.state.vault, 'BIO')), ['Held.pdf', 'Script.pdf']);
});

test('relink refuses while a hidden second version exists', context => {
  const f = fixture(context), profile = crashedProfile(f, 'publish');
  const hidden = join(profile.state.vault, 'BIO', profile.state.pending.aside);
  writeFileSync(hidden, annotated.subarray(0, 30)); writeFileSync(f.target, erased);
  assert.match(runPDFSync(profile, f.dependencies).entries[0].reason, /Both versions are kept/);
  f.documents()[0].backgroundHash = digest(erased);
  const relink = () => relinkPDF(profile, { path: f.path, documentId, backup: f.backup }, f.dependencies);
  assert.throws(relink, error => error.message.includes(hidden));
  assert(profile.state.bindings[0].interrupted);
  rmSync(hidden);
  assert.equal(relink().hash, digest(erased));
});

test('keeps both versions when a new file appears while the old one is displaced', async t => {
  const f = fixture(t); f.link(); f.upload(annotated);
  runPDFSync(f.profile, f.dependencies); f.advance();
  await interrupt(t, 'renameSync', vaultFile(f), () => writeFileSync(f.target, erased), { afterCall: true });
  assert.equal(runPDFSync(f.profile, f.dependencies).entries[0].action, 'hold');
  const resumed = loadSync(f.profile.directory);
  assert.match(runPDFSync(resumed, f.dependencies).entries[0].reason, /Both versions are kept/);
  assert.deepEqual(readFileSync(f.target), erased);
  assert.deepEqual(readFileSync(join(f.profile.state.vault, 'BIO', resumed.state.bindings[0].interrupted.aside)), original);
});

test('keeps a save that an editor wrote into the displaced file', async t => {
  const f = fixture(t); f.link(); f.upload(annotated);
  runPDFSync(f.profile, f.dependencies); f.advance();
  const folder = join(f.profile.state.vault, 'BIO');
  // The editor still has the old file open. Its save lands after the new PDF is in place.
  await interrupt(t, 'linkSync', vaultFile(f), () => {
    writeFileSync(join(folder, readdirSync(folder).find(name => name.endsWith('.previous'))), erased);
  }, { afterCall: true });
  assert.match(runPDFSync(f.profile, f.dependencies).entries[0].reason, /Both versions are kept/);
  assert.deepEqual(readFileSync(f.target), annotated);
  assert.deepEqual(readFileSync(join(folder, loadSync(f.profile.directory).state.bindings[0].interrupted.aside)), erased);
});

// Leaves the state that a crash directly before the file change leaves on disk.
function interruptedProfile(f, operation) {
  f.link(); f.upload(annotated);
  if (operation === 'delete') f.documents()[0].state = 'deleted';
  runPDFSync(f.profile, f.dependencies); f.advance();
  f.profile.state.pending = { operation, documentId, before: digest(original), ...(operation === 'publish' && { after: digest(annotated) }), recovery: null };
  saveSync(f.profile.directory, f.profile.state);
  return loadSync(f.profile.directory);
}

test('an interrupted publication does not publish a backup that has changed since', context => {
  const f = fixture(context), profile = interruptedProfile(f, 'publish');
  f.upload(erased);
  assert.deepEqual(runPDFSync(profile, f.dependencies).entries.map(entry => entry.action), ['waiting-stable']);
  assert.deepEqual(readFileSync(f.target), original);
  f.advance();
  assert.equal(runPDFSync(profile, f.dependencies).entries[0].action, 'published');
  assert.deepEqual(readFileSync(f.target), erased);
});

test('an interrupted deletion expires when Goodnotes restores the notebook', context => {
  const f = fixture(context), profile = interruptedProfile(f, 'delete');
  f.documents()[0].state = 'active'; f.upload(original);
  assert.equal(runPDFSync(profile, f.dependencies).entries[0].action, 'unchanged');
  assert.deepEqual(readFileSync(f.target), original);
  assert.equal(loadSync(f.profile.directory).state.pending, undefined);
});

test('an unexplained local edit holds only its own notebook', context => {
  const f = fixture(context), profile = interruptedProfile(f, 'publish');
  f.documents().push({ ...f.documents()[0], id: otherId, name: 'New', path: '/Courses/BIO/New' });
  writeFileSync(join(profile.state.inbox, 'Courses/BIO/New.pdf'), erased);
  writeFileSync(f.target, erased);
  profile.state.bindings.push({ path: 'BIO/New.pdf', documentId: otherId, goodnotesPath: '/Courses/BIO/New', backup: 'Courses/BIO/New.pdf', hash: null, status: 'new' });
  const actions = () => Object.fromEntries(runPDFSync(profile, f.dependencies).entries.map(entry => [entry.path, entry.action]));
  assert.deepEqual(actions(), { [f.path]: 'hold', 'BIO/New.pdf': 'waiting-stable' });
  f.advance();
  assert.deepEqual(actions(), { [f.path]: 'hold', 'BIO/New.pdf': 'created' });
  assert.deepEqual(readFileSync(f.target), erased);
  assert.equal(loadSync(f.profile.directory).state.bindings[0].interrupted.operation, 'publish');
});

test('checks Git index changes and never commits or stages on behalf of sync', context => {
  const f = fixture(context); f.link(); f.upload(annotated);
  writeFileSync(f.target, erased); f.git('add', '--', f.path); writeFileSync(f.target, original);
  runPDFSync(f.profile, f.dependencies); f.advance();
  assert.match(runPDFSync(f.profile, f.dependencies).entries[0].reason, /staged changes/);
  assert.equal(fileHash(f.target), digest(original));
});

test('rejects symlinks, path traversal, overlapping roots, and duplicate bindings', context => {
  const f = fixture(context); f.link();
  assert.throws(f.link, /already linked/);
  assert.throws(() => bindPDF(f.profile, { path: '../outside.pdf', documentId, backup: 'x.pdf' }, f.dependencies), /relative path/);
  symlinkSync(f.target, join(f.profile.state.vault, 'BIO/link.pdf'));
  assert.throws(() => planPDFSync(f.profile, f.dependencies), /symbolic link/);
  assert.throws(() => initSync(join(f.profile.state.vault, 'state'), f.profile.state,
    { kind: 'folder', id: parentId, rootId }), /separate directories/);
});

test('profile lock excludes a second writer until the first writer finishes', async context => {
  const f = fixture(context);
  await withSync(f.profile.directory, async () => {
    await assert.rejects(withSync(f.profile.directory, () => {}), /Another sync/);
  });
  await withSync(f.profile.directory, () => assert(true));
});

test('profile lock from a crashed process is replaced, a live or unknown owner still blocks', async context => {
  const f = fixture(context);
  const lock = join(f.profile.directory, 'lock');
  const leaveLock = owner => {
    mkdirSync(lock, { mode: 0o700 });
    if (owner !== undefined) writeFileSync(join(lock, 'owner.json'), JSON.stringify(owner));
  };
  const finished = execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  leaveLock({ pid: Number(finished), started: '2026-11-29T14:15:38.114Z' });
  let ran = false;
  await withSync(f.profile.directory, () => { ran = true; });
  assert.equal(ran, true);
  assert.equal(existsSync(lock), false);
  assert.deepEqual(readdirSync(f.profile.directory).filter(name => name.startsWith('lock')), []);

  leaveLock({ pid: process.pid, started: new Date().toISOString() });
  await assert.rejects(withSync(f.profile.directory, () => {}), /Another sync/);
  rmSync(lock, { recursive: true });

  leaveLock(undefined);
  await assert.rejects(withSync(f.profile.directory, () => {}), /Another sync/);
});

test('two processes cannot reclaim the same stale lock', async context => {
  const { default: fs } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const f = fixture(context), directory = f.profile.directory;
  const finished = execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  mkdirSync(join(directory, 'lock'));
  writeFileSync(join(directory, 'lock/owner.json'), JSON.stringify({ pid: Number(finished) }));
  let active = 0, peak = 0, second;
  const hold = async () => { peak = Math.max(peak, ++active); await new Promise(resolve => setTimeout(resolve, 30)); active--; };
  // The second sync starts after the first one has checked the dead owner and before it moves the lock.
  const real = fs.renameSync;
  context.mock.method(fs, 'renameSync', (from, to) => {
    if (!second && from === join(directory, 'lock')) second = withSync(directory, hold).catch(error => error);
    return real(from, to);
  });
  syncBuiltinESMExports();
  context.after(() => { context.mock.restoreAll(); syncBuiltinESMExports(); });
  await withSync(directory, hold);
  const result = await second;
  assert.equal(peak, 1);
  assert.match(result.message, /Another sync/);
});

test('a killed owner releases the profile, also when its PID is in use again', async context => {
  const f = fixture(context), directory = f.profile.directory;
  const code = `import { withSync } from ${JSON.stringify(new URL('../lib/sync-store.mjs', import.meta.url).href)};
    await withSync(${JSON.stringify(directory)}, () => new Promise(() => { process.stdout.write('ready'); setInterval(() => {}, 1000); }));`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  context.after(() => child.kill('SIGKILL'));
  await new Promise(resolve => child.stdout.once('data', resolve));
  await assert.rejects(withSync(directory, () => {}), /Another sync/);
  child.kill('SIGKILL');
  await new Promise(resolve => child.once('exit', resolve));
  const owner = join(directory, 'lock/owner.json');
  writeFileSync(owner, JSON.stringify({ ...JSON.parse(readFileSync(owner, 'utf8')), pid: process.pid }));
  assert.equal(await withSync(directory, () => 'ran'), 'ran');
});

test('an older version that takes the lock at the last moment wins with a clear message', async context => {
  const { default: fs } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const f = fixture(context), lock = join(f.profile.directory, 'lock');
  const real = fs.renameSync;
  context.mock.method(fs, 'renameSync', (from, to) => {
    if (to === lock) { mkdirSync(lock); writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid })); }
    return real(from, to);
  });
  syncBuiltinESMExports();
  context.after(() => { context.mock.restoreAll(); syncBuiltinESMExports(); });
  await assert.rejects(withSync(f.profile.directory, () => assert.fail('Both versions run.')), /Another sync/);
  assert.deepEqual(readdirSync(f.profile.directory).filter(name => name.startsWith('lock')), ['lock']);
  assert.deepEqual(readdirSync(lock), ['owner.json']);
});

test('a crash while the lock owner is written does not block the profile', async context => {
  const { default: fs } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const f = fixture(context), directory = f.profile.directory;
  const real = fs.writeFileSync;
  context.mock.method(fs, 'writeFileSync', (path, ...rest) => {
    if (String(path).endsWith('owner.json')) throw new Error('Simulated crash');
    return real(path, ...rest);
  });
  syncBuiltinESMExports();
  await assert.rejects(withSync(directory, () => {}), /Simulated crash/);
  context.mock.restoreAll(); syncBuiltinESMExports();
  assert.equal(await withSync(directory, () => 'ran'), 'ran');
  assert.deepEqual(readdirSync(directory).filter(name => name.startsWith('lock')), []);
});

test('pending imports prevent duplicate requests and require a new ID and exact PDF background', context => {
  const f = fixture(context); f.documents([]);
  assert.equal(startPDFImport(f.profile, f.path, f.dependencies).unattended, false);
  assert.equal(f.openCount(), 1);
  assert.throws(() => startPDFImport(f.profile, f.path, f.dependencies), /pending import/);
  f.documents([{ id: otherId, rootId, parentId, state: 'active', kind: 'document', documentType: 0,
    name: 'Script', path: '/Courses/BIO/Script', pageCount: 1, backgroundHash: digest(annotated) }]);
  assert.equal(reconcilePDFImports(f.profile, f.dependencies)[0].action, 'waiting-import-confirmation');
  f.documents()[0].backgroundHash = digest(original);
  assert.equal(reconcilePDFImports(f.profile, f.dependencies)[0].action, 'import-verified');
  assert.equal(loadSync(f.profile.directory).state.imports.length, 0);
  assert.equal(f.profile.state.bindings[0].documentId, otherId);
});

test('direct import records the written notebook and links only that document', context => {
  const f = fixture(context); f.documents([]);
  let call;
  f.dependencies.directImport = notebooks => { [call] = notebooks; return [{ documentId: otherId }]; };
  const result = startPDFImport(f.profile, f.path, f.dependencies);
  assert.equal(result.action, 'direct-import-written');
  assert.equal(f.openCount(), 0);
  assert.equal(call.name, 'Script');
  assert.equal(call.parent.id, parentId);
  assert.equal(call.pages.length, 1);
  const [request] = loadSync(f.profile.directory).state.imports;
  assert.equal(request.status, 'written');
  assert.equal(request.documentId, otherId);
  const imported = { id: otherId, rootId, parentId, state: 'active', kind: 'document', documentType: 0,
    name: 'Script', path: '/Courses/BIO/Script', pageCount: 1, backgroundHash: digest(original) };
  f.documents([{ ...imported, id: documentId }]);
  assert.equal(reconcilePDFImports(f.profile, f.dependencies)[0].action, 'waiting-import-confirmation');
  f.documents([imported]);
  assert.equal(reconcilePDFImports(f.profile, f.dependencies)[0].action, 'import-verified');
  assert.equal(f.profile.state.bindings[0].documentId, otherId);
});

test('direct import drops a request that was never written and keeps an uncertain one', context => {
  const f = fixture(context); f.documents([]);
  f.dependencies.directImport = () => { throw Object.assign(new Error('Goodnotes is using the library.'), { notWritten: true }); };
  assert.throws(() => startPDFImport(f.profile, f.path, f.dependencies), /using the library/);
  assert.equal(loadSync(f.profile.directory).state.imports.length, 0);
  f.dependencies.directImport = () => { throw new Error('Post-write check failed.'); };
  assert.throws(() => startPDFImport(f.profile, f.path, f.dependencies), /Post-write/);
  assert.equal(loadSync(f.profile.directory).state.imports[0].status, 'delivery-uncertain');
  assert.throws(() => startPDFImport(f.profile, f.path, f.dependencies), /pending import/);
});

test('matching existing notebooks and uncertain delivery are never blindly imported again', context => {
  const f = fixture(context);
  assert.throws(() => startPDFImport(f.profile, f.path, f.dependencies), /already exists/);
  f.documents([]);
  f.dependencies.requestImport = () => { throw new Error('Delivery uncertain'); };
  assert.throws(() => startPDFImport(f.profile, f.path, f.dependencies), /Delivery uncertain/);
  assert.equal(loadSync(f.profile.directory).state.imports[0].status, 'delivery-uncertain');
  assert.throws(() => startPDFImport(f.profile, f.path, f.dependencies), /pending import/);
});

test('WebDAV transfer encodes names, checks PDF bytes, and never leaks credentials in errors', async context => {
  const f = fixture(context); f.link();
  const connection = { server: new URL('https://example.invalid/'), username: 'goodnotes', password: 'private-test-secret', destination: 'Goodnotes' };
  const request = async (url, options) => {
    assert.equal(url.pathname, '/Goodnotes/Courses/BIO/Script.pdf');
    assert.equal(options.redirect, 'error');
    return new Response(annotated, { status: 200, headers: { 'content-length': String(annotated.length) } });
  };
  const result = await fetchPDFBackups(f.profile, connection, { validate, request });
  assert.equal(result[0].action, 'downloaded');
  assert.equal(fileHash(join(f.profile.state.inbox, f.backup)), digest(annotated));
  const failed = await fetchPDFBackups(f.profile, connection, { validate, request: () => { throw new Error(connection.password); } });
  assert.equal(failed[0].action, 'waiting-server');
  assert(!JSON.stringify(failed).includes(connection.password));
  const invalid = await fetchPDFBackups(f.profile, connection, { validate, request: async () => new Response('bad PDF') });
  assert.equal(invalid[0].action, 'invalid-backup');
  assert.equal(fileHash(join(f.profile.state.inbox, f.backup)), digest(annotated));
  const missing = await fetchPDFBackups(f.profile, connection, { validate, request: async () => new Response(null, { status: 404 }) });
  assert.equal(missing[0].action, 'waiting-backup');
});

test('WebDAV transfer encodes every special character of a backup name', async context => {
  const f = fixture(context);
  // Goodnotes writes a slash inside a title as ~1. It must stay one path segment.
  const backup = 'Courses/BIO/Übung 50% #1 😀~1Teil?.pdf';
  bindPDF(f.profile, { path: f.path, documentId, backup }, f.dependencies);
  const connection = { server: new URL('https://example.invalid/dav/'), username: 'user', password: 'secret', destination: 'My Backup' };
  const [result] = await fetchPDFBackups(f.profile, connection, { validate, request: async url => {
    assert.equal(url.href, 'https://example.invalid/dav/My%20Backup/Courses/BIO/%C3%9Cbung%2050%25%20%231%20%F0%9F%98%80~1Teil%3F.pdf');
    return new Response(annotated);
  } });
  assert.equal(result.action, 'downloaded');
  assert.equal(fileHash(join(f.profile.state.inbox, backup)), digest(annotated));
});

test('reuses a verified mirror on HTTP 304 and persists its server tag', async context => {
  const f = fixture(context); f.link();
  const connection = { server: new URL('https://example.invalid/'), username: 'user', password: 'secret', destination: 'Goodnotes' };
  await fetchPDFBackups(f.profile, connection, { validate,
    request: async () => new Response(annotated, { headers: { etag: '"version-one"' } }) });
  const reloaded = loadSync(f.profile.directory);
  assert.deepEqual(reloaded.state.bindings[0].remote, { etag: '"version-one"', hash: digest(annotated) });
  const result = await fetchPDFBackups(reloaded, connection, { validate, request: async (_url, options) => {
    assert.equal(options.headers['If-None-Match'], '"version-one"');
    return new Response(null, { status: 304 });
  } });
  assert.equal(result[0].cached, true);
  assert.equal(result[0].sha256, digest(annotated));
});

test('a partial cache entry is repaired from the next complete download', async context => {
  const f = fixture(context); f.link();
  const connection = { server: new URL('https://example.invalid/'), username: 'user', password: 'secret', destination: 'Goodnotes' };
  const cache = join(f.profile.directory, 'cache'), entry = join(cache, digest(annotated) + '.pdf');
  mkdirSync(cache); writeFileSync(entry, annotated.subarray(0, 20));
  const fetch = response => fetchPDFBackups(f.profile, connection, { validate, request: async () => response });
  assert.equal((await fetch(new Response(annotated, { headers: { etag: '"one"' } })))[0].action, 'downloaded');
  assert.equal(fileHash(entry), digest(annotated));
  assert.equal((await fetch(new Response(null, { status: 304 })))[0].cached, true);
  assert.deepEqual(readdirSync(cache), [digest(annotated) + '.pdf']);
});

test('downloads a changed server version after a conditional request', async context => {
  const f = fixture(context); f.link(); f.upload(annotated);
  f.profile.state.bindings[0].remote = { etag: '"old"', hash: digest(annotated) };
  const connection = { server: new URL('https://example.invalid/'), username: 'user', password: 'secret', destination: 'Goodnotes' };
  const result = await fetchPDFBackups(f.profile, connection, { validate, request: async (_url, options) => {
    assert.equal(options.headers['If-None-Match'], '"old"');
    return new Response(erased, { headers: { etag: '"new"' } });
  } });
  assert.equal(result[0].sha256, digest(erased));
  assert.equal(fileHash(join(f.profile.state.inbox, f.backup)), digest(erased));
  assert.equal(loadSync(f.profile.directory).state.bindings[0].remote.etag, '"new"');
});

test('refuses HTTP 304 when the mirror is missing or altered', async context => {
  const f = fixture(context); f.link();
  f.profile.state.bindings[0].remote = { etag: '"old"', hash: digest(annotated) };
  const connection = { server: new URL('https://example.invalid/'), username: 'user', password: 'secret', destination: 'Goodnotes' };
  const request = async (_url, options) => {
    assert.equal(options.headers['If-None-Match'], undefined);
    return new Response(null, { status: 304 });
  };
  assert.equal((await fetchPDFBackups(f.profile, connection, { validate, request }))[0].action, 'webdav-error');
  f.upload(erased);
  assert.equal((await fetchPDFBackups(f.profile, connection, { validate, request }))[0].action, 'webdav-error');
  assert.equal(fileHash(join(f.profile.state.inbox, f.backup)), digest(erased));
});

test('refuses a mirror changed while a conditional request is in progress', async context => {
  const f = fixture(context); f.link(); f.upload(annotated);
  f.profile.state.bindings[0].remote = { etag: '"old"', hash: digest(annotated) };
  const connection = { server: new URL('https://example.invalid/'), username: 'user', password: 'secret', destination: 'Goodnotes' };
  const result = await fetchPDFBackups(f.profile, connection, { validate, request: async () => {
    f.upload(erased);
    return new Response(null, { status: 304 });
  } });
  assert.equal(result[0].action, 'invalid-backup');
});

test('status shows the saved automatic import rule and an explicit off state', async context => {
  const { syncCommand } = await import('../lib/sync-commands.mjs');
  const f = fixture(context), directory = f.profile.directory;
  const status = async () => (await syncCommand(['status', directory], {}, {})).autoImport;
  assert.equal(await status(), null);
  await syncCommand(['auto-import', directory], { include: ['U01'], exclude: ['Abgabe'] }, {});
  assert.deepEqual(await status(), { include: ['U01'], exclude: ['Abgabe'] });
  await syncCommand(['auto-import', directory], { off: true }, {});
  assert.equal(await status(), null);
});

test('connection file must be private and use HTTPS without URL credentials', context => {
  const f = fixture(context);
  const path = join(f.profile.directory, 'connection.json');
  const connection = { server: 'https://example.invalid/', username: 'user', password: 'secret', destination: 'Goodnotes' };
  writeFileSync(path, JSON.stringify(connection), { mode: 0o600 });
  assert.equal(readConnection(path).server.protocol, 'https:');
  chmodSync(path, 0o644); assert.throws(() => readConnection(path), /private file/);
  chmodSync(path, 0o600); connection.server = 'http://example.invalid/'; writeFileSync(path, JSON.stringify(connection));
  assert.throws(() => readConnection(path), /HTTPS/);
});

test('rejects instead of crashing when the pinned WebDAV address is unreachable', async () => {
  // 0.0.0.1 cannot be reached. Before the fix this escaped as an unhandled socket error.
  const request = webdavRequest({ address: '0.0.0.1' });
  await assert.rejects(request(new URL('https://webdav.invalid/file.pdf'), { signal: AbortSignal.timeout(5000) }));
});

test('direct import falls back to the nearest Goodnotes folder and batches several PDFs', context => {
  const f = fixture(context); f.documents([]);
  const nested = join(f.profile.state.vault, 'BIO/Blatt 1'), second = 'BIO/Blatt 1/Blatt 1.pdf';
  mkdirSync(nested); writeFileSync(join(f.profile.state.vault, second), annotated);
  f.dependencies.folder = path => {
    if (path !== '/Courses/BIO') throw Object.assign(new Error(`Goodnotes item not found: ${path}`), { code: ITEM_NOT_FOUND });
    return { kind: 'folder', id: parentId, rootId, path };
  };
  let batch;
  f.dependencies.directImport = notebooks => { batch = notebooks; return notebooks.map((_, index) => ({ documentId: [documentId, otherId][index] })); };
  const results = startDirectImports(f.profile, [f.path, second], f.dependencies);
  assert.equal(batch.length, 2);
  assert.deepEqual(results.map(result => result.destination), ['/Courses/BIO', '/Courses/BIO']);
  assert.deepEqual(loadSync(f.profile.directory).state.imports.map(request => request.documentId), [documentId, otherId]);
  delete f.dependencies.directImport;
  writeFileSync(join(nested, 'Blatt 2.pdf'), erased);
  assert.throws(() => startPDFImport(f.profile, 'BIO/Blatt 1/Blatt 2.pdf', f.dependencies), /not found/);
});

test('a batch never writes two copies of one title or one content into a folder', context => {
  const f = fixture(context); f.documents([]);
  const add = (path, bytes) => { mkdirSync(join(f.profile.state.vault, path, '..'), { recursive: true }); writeFileSync(join(f.profile.state.vault, path), bytes); return path; };
  const twin = add('BIO/Copy.pdf', original);
  const first = add('BIO/A/Blatt.pdf', annotated), second = add('BIO/B/blatt.pdf', erased);
  const control = add('BIO/Unique.pdf', pdf('Unique'));
  f.dependencies.folder = path => {
    if (path !== '/Courses/BIO') throw Object.assign(new Error(`Goodnotes item not found: ${path}`), { code: ITEM_NOT_FOUND });
    return { kind: 'folder', id: parentId, rootId, path };
  };
  const written = [];
  f.dependencies.directImport = notebooks => { written.push(...notebooks.map(item => item.name)); return notebooks.map(() => ({ documentId: otherId })); };
  const results = startDirectImports(f.profile, [f.path, twin, first, second, control], f.dependencies);
  assert.deepEqual(written, ['Unique']);
  assert.deepEqual(results.filter(item => item.action === 'import-hold').map(item => item.path), [f.path, twin, first, second]);
  assert.match(results.find(item => item.path === first).reason, /BIO\/B\/blatt\.pdf/);
  assert.deepEqual(loadSync(f.profile.directory).state.imports.map(item => item.path), [control]);
  // The same check covers a request that waits from an earlier run.
  const late = add('BIO/Late.pdf', pdf('Unique'));
  assert.match(startDirectImports(f.profile, [late], f.dependencies)[0].reason, /Unique\.pdf/);
  delete f.dependencies.directImport;
  assert.throws(() => startPDFImport(f.profile, late, f.dependencies), /pending import of BIO\/Unique\.pdf/);
});

test('direct import finds an existing notebook by any of its source PDFs', context => {
  const f = fixture(context);
  Object.assign(f.documents()[0], { name: 'Other title', backgroundHash: null, backgroundHashes: [digest(annotated), digest(original)] });
  f.dependencies.directImport = () => assert.fail('The writer must not run.');
  assert.match(startDirectImports(f.profile, [f.path], f.dependencies)[0].reason, /already exists/);
});

test('direct import never redirects to a parent folder when the right folder is unclear', context => {
  const f = fixture(context); f.documents([]);
  const path = 'BIO/Ü😀/Script.pdf';
  mkdirSync(join(f.profile.state.vault, 'BIO/Ü😀')); writeFileSync(join(f.profile.state.vault, path), annotated);
  const parent = { kind: 'folder', id: parentId, rootId, path: '/Courses/BIO' };
  f.dependencies.directImport = () => assert.fail('The writer must not run.');
  const cases = [
    [() => { throw new Error('Ambiguous Goodnotes path: /Courses/BIO/Ü😀.'); }, /Ambiguous/],
    [() => { throw new Error('unable to open database file'); }, /unable to open/],
    [() => ({ ...parent, kind: 'document' }), /not a folder/],
    [() => ({ ...parent, rootId: otherId }), /not a folder in the synced/],
  ];
  for (const [child, reason] of cases) {
    f.dependencies.folder = selector => selector === '/Courses/BIO' ? parent : child();
    const [result] = startDirectImports(f.profile, [path], f.dependencies);
    assert.equal(result.action, 'import-hold');
    assert.match(result.reason, reason);
  }
  assert.deepEqual(loadSync(f.profile.directory).state.imports, []);
});

test('direct import writes the checked bytes when a source changes while the batch is prepared', async context => {
  const { autoImport } = await import('../lib/sync-commands.mjs');
  const f = fixture(context); f.documents([]);
  const second = 'BIO/Second.pdf';
  writeFileSync(join(f.profile.state.vault, second), annotated);
  const lookup = f.dependencies.documents;
  let calls = 0, sent;
  // The first PDF changes while the second one is checked.
  f.dependencies.documents = id => { if (++calls === 2) writeFileSync(f.target, erased); return lookup(id); };
  f.dependencies.directImport = notebooks => {
    sent = notebooks.map(item => [digest(readFileSync(item.pdf)), item.hash]);
    return [{ documentId }, { documentId: otherId }];
  };
  startDirectImports(f.profile, [f.path, second], f.dependencies);
  assert.deepEqual(sent, [[digest(original), digest(original)], [digest(annotated), digest(annotated)]]);

  // Goodnotes applies both. The changed file needs a review, but later automatic imports go on.
  f.dependencies.documents = lookup;
  const imported = { rootId, parentId, state: 'active', kind: 'document', documentType: 0, pageCount: 1 };
  f.documents([{ ...imported, id: documentId, name: 'Script', path: '/Courses/BIO/Script', backgroundHash: digest(original) },
    { ...imported, id: otherId, name: 'Second', path: '/Courses/BIO/Second', backgroundHash: digest(annotated) }]);
  const [held, linked] = reconcilePDFImports(f.profile, f.dependencies);
  assert.match(held.reason, new RegExp(`changed after its import request.*${documentId}`));
  assert.equal(linked.action, 'import-verified');
  const later = 'BIO/Later.pdf';
  writeFileSync(join(f.profile.state.vault, later), pdf('Later'));
  const reloaded = loadSync(f.profile.directory);
  reloaded.state.autoImport = { include: [''], exclude: [] };
  const [result] = autoImport(reloaded, f.dependencies, { inUse: () => false, writer: () => [{ documentId: '55555555-5555-4555-8555-555555555555' }] });
  assert.deepEqual([result.action, result.path], ['direct-import-written', later]);
});

test('direct import waits while an existing notebook cannot be compared', context => {
  const f = fixture(context);
  const missing = { path: 'cloud.pdf', available: 0, firstSourcePage: 1, lastSourcePage: 1 };
  Object.assign(f.documents()[0], { name: 'Other title', backgroundHash: null, backgroundHashes: [], uncheckedBackgrounds: [missing] });
  let writes = 0;
  f.dependencies.directImport = () => { writes++; return [{ documentId: otherId }]; };
  const attempt = () => startDirectImports(f.profile, [f.path], f.dependencies)[0];
  assert.match(attempt().reason, /Other title may already contain this PDF/);
  // Goodnotes downloads the source. It is the same PDF.
  Object.assign(f.documents()[0], { backgroundHashes: [digest(original)], uncheckedBackgrounds: [] });
  assert.match(attempt().reason, /already exists/);
  assert.equal(writes, 0);
  // A notebook that uses page 2 of its source cannot contain this one-page PDF.
  Object.assign(f.documents()[0], { backgroundHashes: [], uncheckedBackgrounds: [{ ...missing, lastSourcePage: 2 }] });
  assert.equal(attempt().action, 'direct-import-written');
});

test('a binding can move to another vault file of the same notebook', context => {
  const f = fixture(context); f.link();
  const better = 'BIO/BIO.S01 Script.pdf';
  writeFileSync(join(f.profile.state.vault, better), original);
  relinkPDF(f.profile, { path: better, documentId, backup: f.backup }, f.dependencies);
  assert.deepEqual(loadSync(f.profile.directory).state.bindings.map(binding => binding.path), [better]);
});

test('follows a notebook moved inside the Goodnotes folder and ignores moves outside it', async context => {
  const { followGoodnotesMoves } = await import('../lib/sync-renames.mjs');
  const f = fixture(context); f.link();
  f.dependencies.itemInfo = () => ({ kind: 'document', path: '/Courses/BIO/Wiederholung/Script', rootId });
  assert.deepEqual(followGoodnotesMoves(f.profile, f.dependencies).map(result => result.to), ['/Courses/BIO/Wiederholung/Script']);
  const [binding] = loadSync(f.profile.directory).state.bindings;
  assert.equal(binding.backup, 'Courses/BIO/Wiederholung/Script.pdf');
  f.dependencies.itemInfo = () => ({ kind: 'document', path: '/Elsewhere/Script', rootId });
  assert.deepEqual(followGoodnotesMoves(f.profile, f.dependencies), []);
  assert.equal(f.profile.state.bindings[0].goodnotesPath, '/Courses/BIO/Wiederholung/Script');
});

for (const discover of [true, false]) test(`a move onto another notebook's path publishes nothing (discovery ${discover ? 'on' : 'off'})`, async context => {
  const { followGoodnotesMoves } = await import('../lib/sync-renames.mjs');
  const f = fixture(context); f.link(); f.upload(original);
  const other = { ...f.documents()[0], id: otherId, name: 'Other', path: '/Courses/BIO/Other', backgroundHash: digest(erased) };
  f.documents().push(other);
  f.documents()[0].path = other.path;
  f.dependencies.itemInfo = id => f.documents().find(document => document.id === id);
  writeFileSync(join(f.profile.state.inbox, 'Courses/BIO/Other.pdf'), annotated);
  assert.deepEqual(followGoodnotesMoves(f.profile, f.dependencies).map(entry => entry.action), ['goodnotes-move-hold']);
  for (let cycle = 0; cycle < 3; cycle++) {
    if (discover) assert(discoverPDFs(f.profile, f.dependencies).every(entry => entry.action === 'discovery-hold'));
    assert.equal(runPDFSync(f.profile, f.dependencies).entries[0].action, 'hold');
    f.advance();
  }
  assert.deepEqual(readFileSync(f.target), original);
  assert.equal(f.profile.state.bindings.length, 1);
});

test('a second notebook at a linked backup path stops the publication', context => {
  const f = fixture(context); f.link(); f.upload(annotated);
  runPDFSync(f.profile, f.dependencies); f.advance();
  f.documents().push({ ...f.documents()[0], id: otherId });
  assert.match(runPDFSync(f.profile, f.dependencies).entries[0].reason, /Two Goodnotes notebooks use the backup path/);
  assert.deepEqual(readFileSync(f.target), original);
  assert.match(runPDFSync(f.profile, f.dependencies).entries[0].reason, /Rename both/);
});

for (const other of ['never linked', 'linked elsewhere']) for (const end of ['renamed', 'deleted'])
  test(`the hold for a shared path stays after the other notebook (${other}) is ${end}`, async context => {
    const { followGoodnotesMoves } = await import('../lib/sync-renames.mjs');
    const f = fixture(context); f.link(); f.upload(original);
    // This link was reviewed earlier. The review must not excuse a later conflict.
    f.profile.state.bindings[0].reviewedBackup = f.backup;
    const [linked] = f.documents(), second = { ...linked, id: otherId, name: 'Second', path: '/Courses/BIO/Second' };
    f.documents().push(second);
    f.dependencies.itemInfo = id => f.documents().find(document => document.id === id);
    if (other === 'linked elsewhere') {
      writeFileSync(join(f.profile.state.vault, 'BIO/Second.pdf'), original);
      bindPDF(f.profile, { path: 'BIO/Second.pdf', documentId: otherId, backup: 'Courses/BIO/Second.pdf' }, f.dependencies);
    }
    const cycle = () => {
      const profile = loadSync(f.profile.directory);
      const moves = followGoodnotesMoves(profile, f.dependencies);
      f.advance();
      return { moves, entry: runPDFSync(profile, f.dependencies).entries.find(item => item.path === f.path) };
    };
    saveSync(f.profile.directory, f.profile.state);
    second.path = linked.path; // Both use one path, and Goodnotes backs up the other notebook there.
    f.upload(annotated);
    assert.match(cycle().entry.reason, /Two Goodnotes notebooks/);
    if (end === 'renamed') second.path = '/Courses/BIO/Elsewhere'; else second.state = 'deleted';
    for (let run = 0; run < 3; run++) assert.match(cycle().entry.reason, /used the backup path .* before/);
    assert.deepEqual(readFileSync(f.target), original);
    // A new path of its own ends the hold.
    linked.path = '/Courses/BIO/Renamed';
    writeFileSync(join(f.profile.state.inbox, 'Courses/BIO/Renamed.pdf'), erased);
    assert.equal(cycle().moves.find(item => item.path === f.path).action, 'goodnotes-moved');
    assert.equal(cycle().entry.action, 'published');
    assert.deepEqual(readFileSync(f.target), erased);
  });

test('a review after the conflict frees the shared path', context => {
  const f = fixture(context); f.link(); f.upload(original);
  f.documents().push({ ...f.documents()[0], id: otherId });
  planPDFSync(f.profile, f.dependencies);
  f.documents().pop();
  assert.equal(planPDFSync(f.profile, f.dependencies).entries[0].action, 'hold');
  relinkPDF(f.profile, { path: f.path, documentId, backup: f.backup, reviewedBackup: true }, f.dependencies);
  assert.equal(planPDFSync(loadSync(f.profile.directory), f.dependencies).entries[0].action, 'unchanged');
});

test('a backup path that another notebook used before needs a review', async context => {
  const { followGoodnotesMoves } = await import('../lib/sync-renames.mjs');
  const f = fixture(context); f.link(); f.upload(original);
  f.dependencies.itemInfo = id => f.documents().find(document => document.id === id);
  f.documents()[0].path = '/Courses/BIO/Renamed';
  assert.equal(followGoodnotesMoves(f.profile, f.dependencies)[0].action, 'goodnotes-moved');
  // The old backup of the first notebook is still at the path that the new notebook now uses.
  f.documents().push({ ...f.documents()[0], id: otherId, name: 'New', path: '/Courses/BIO/Script' });
  const second = 'BIO/Second.pdf';
  writeFileSync(join(f.profile.state.vault, second), original);
  const request = { path: second, documentId: otherId, backup: f.backup };
  bindPDF(f.profile, request, f.dependencies);
  const reloaded = loadSync(f.profile.directory);
  assert.match(planPDFSync(reloaded, f.dependencies).entries[1].reason, /used the backup path .* before/);
  relinkPDF(reloaded, { ...request, reviewedBackup: true }, f.dependencies);
  assert.equal(planPDFSync(reloaded, f.dependencies).entries.find(entry => entry.path === second).action, 'unchanged');
});

for (const relinked of ['after a followed move', 'to another backup path', 'to another notebook']) test(`relink ${relinked} keeps the history of backup paths`, async context => {
  const { followGoodnotesMoves } = await import('../lib/sync-renames.mjs');
  const f = fixture(context); f.link(); f.upload(annotated); // The old PDF of the first notebook stays on the server.
  const [first] = f.documents(), second = { ...first, id: otherId, name: 'Second', path: '/Courses/BIO/Second' };
  const moved = { path: f.path, documentId, backup: 'Courses/BIO/Moved.pdf', reviewedBackup: true };
  if (relinked === 'to another notebook') {
    f.documents().push(second);
    relinkPDF(f.profile, { ...moved, documentId: otherId, backup: 'Courses/BIO/Second.pdf' }, f.dependencies);
    f.documents([{ ...second, id: parentId, path: '/Courses/BIO/Script' }, second]);
  } else {
    first.path = '/Courses/BIO/Moved';
    if (relinked === 'after a followed move') {
      f.dependencies.itemInfo = () => first;
      followGoodnotesMoves(f.profile, f.dependencies);
    }
    relinkPDF(f.profile, moved, f.dependencies);
    f.documents().push({ ...second, id: parentId, path: '/Courses/BIO/Script' });
  }
  // Another notebook takes the old path.
  const target = 'BIO/Other.pdf';
  writeFileSync(join(f.profile.state.vault, target), original);
  f.git('add', '--', target); f.git('commit', '--quiet', '-m', 'Add other PDF');
  bindPDF(f.profile, { path: target, documentId: parentId, backup: f.backup }, f.dependencies);
  for (let cycle = 0; cycle < 3; cycle++) {
    const entry = runPDFSync(loadSync(f.profile.directory), f.dependencies).entries.find(item => item.path === target);
    assert.match(entry.reason, /used the backup path .* before/);
    f.advance();
  }
  assert.deepEqual(readFileSync(join(f.profile.state.vault, target)), original);
});

test('a failed relink leaves the profile unchanged', context => {
  const f = fixture(context); f.link();
  const before = structuredClone(f.profile.state);
  f.dependencies.validate = () => { throw new Error('Invalid PDF'); };
  assert.throws(() => relinkPDF(f.profile, { path: f.path, documentId, backup: 'Courses/BIO/Other.pdf' }, f.dependencies), /Invalid PDF/);
  assert.equal(JSON.stringify(f.profile.state), JSON.stringify(before));
});

test('a new notebook without a vault PDF is told only to rename', context => {
  const f = fixture(context); f.link();
  f.profile.state.formerBackups = [{ backup: 'Courses/BIO/New.pdf', documentId }];
  f.documents().push({ ...f.documents()[0], id: otherId, name: 'New', path: '/Courses/BIO/New' });
  const [hold] = discoverPDFs(f.profile, f.dependencies);
  assert.match(hold.reason, /Rename this notebook in Goodnotes\.$/);
});

test('auto import writes matching PDFs only while Goodnotes is closed and remembers held files', async context => {
  const { autoImport } = await import('../lib/sync-commands.mjs');
  const f = fixture(context); f.documents([]);
  f.profile.state.autoImport = { include: [''], exclude: [] };
  let writes = 0;
  const io = { inUse: () => true, writer: notebooks => { writes++; return notebooks.map(() => ({ documentId: otherId })); } };
  assert.equal(autoImport(f.profile, f.dependencies, io)[0].action, 'auto-import-deferred');
  io.inUse = () => false;
  assert.equal(autoImport(f.profile, f.dependencies, io)[0].action, 'direct-import-written');
  assert.equal(autoImport(f.profile, f.dependencies, io)[0].action, 'auto-import-waiting');
  assert.equal(writes, 1);
  f.profile.state.imports = [];
  f.documents([{ id: documentId, rootId, parentId, state: 'active', kind: 'document', documentType: 0, name: 'Other',
    path: '/Courses/BIO/Other', pageCount: 1, backgroundHash: digest(original) }]);
  assert.match(autoImport(f.profile, f.dependencies, io)[0].reason, /already exists/);
  // The hold stays visible and is not checked again at once.
  f.dependencies.documents = () => assert.fail('The held PDF must wait.');
  assert.match(autoImport(f.profile, f.dependencies, io)[0].reason, /already exists/);
  assert.equal(writes, 1);
});

test('auto import retries a hold whose reason can go away and keeps a hold inside the file', async context => {
  const { autoImport } = await import('../lib/sync-commands.mjs');
  const f = fixture(context); f.documents([]);
  f.profile.state.autoImport = { include: [''], exclude: [] };
  let written = [];
  const io = { inUse: () => false, writer: notebooks => { written = notebooks.map(item => item.name); return notebooks.map(() => ({ documentId: otherId })); } };
  const rotated = 'BIO/Rotated.pdf';
  writeFileSync(join(f.profile.state.vault, rotated), annotated);
  f.dependencies.validate = path => ({ pageCount: 1, pages: [{ width: 1, height: 1, rotation: path.endsWith('Rotated.pdf') ? 45 : 0 }] });
  const folder = f.dependencies.folder;
  f.dependencies.folder = () => { throw new Error('database is locked'); };
  const reasons = results => results.map(result => result.reason).sort();
  const expected = [/rotation/, /database is locked/];
  for (let cycle = 0; cycle < 2; cycle++) {
    const seen = reasons(autoImport(f.profile, f.dependencies, io));
    assert.equal(seen.length, 2);
    assert(expected.every(pattern => seen.some(reason => pattern.test(reason))));
  }
  f.dependencies.folder = folder;
  for (let step = 0; step < 60; step++) f.advance();
  const profile = loadSync(f.profile.directory);
  assert.deepEqual(autoImport(profile, f.dependencies, io).map(result => [result.action, result.path]),
    [['direct-import-written', f.path], ['import-hold', rotated]]);
  assert.deepEqual(written, ['Script']);
});

test('auto import checks a new copy together with the copies it already holds', async context => {
  const { autoImport } = await import('../lib/sync-commands.mjs');
  const f = fixture(context); f.documents([]);
  f.profile.state.autoImport = { include: [''], exclude: [] };
  const io = { inUse: () => false, writer: () => assert.fail('The writer must not run.') };
  writeFileSync(join(f.profile.state.vault, 'BIO/Copy.pdf'), original);
  assert.equal(autoImport(f.profile, f.dependencies, io).length, 2);
  writeFileSync(join(f.profile.state.vault, 'BIO/Third.pdf'), original);
  assert.deepEqual(autoImport(f.profile, f.dependencies, io).map(result => result.action), Array(3).fill('import-hold'));
});

test('retires a new binding whose notebook was deleted before it reached the vault', context => {
  const f = fixture(context), n = newDocument(f);
  assert.equal(discoverPDFs(f.profile, f.dependencies)[0].action, 'registered-new');
  f.documents()[0].state = 'deleted';
  assert.equal(runPDFSync(f.profile, f.dependencies).entries[0].action, 'retired');
  assert.equal(loadSync(f.profile.directory).state.bindings[0].status, 'deleted');
  assert.equal(existsSync(n.target), false);
  assert.equal(runPDFSync(f.profile, f.dependencies).entries[0].action, 'deleted');
});

test('lost append reply keeps the attachment and the exact request across restart', async context => {
  const { directImport, directItemPlan, hasDocumentEvents, UNSUPPORTED_FORMAT, unsupportedReason } = await import('../lib/direct-import.mjs');
  const { DatabaseSync } = await import('node:sqlite');
  const { bytesField, integerField } = await import('../lib/protobuf.mjs');
  const { default: child } = await import('node:child_process');
  const { syncBuiltinESMExports } = await import('node:module');
  const f = fixture(context); f.documents([]);
  const library = f.profile.directory;
  mkdirSync(join(library, 'Databases')); mkdirSync(join(library, 'Attachments'));
  const db = new DatabaseSync(join(library, 'Databases/projection.sqlite'));
  db.exec('CREATE TABLE settings(processedVersionNormalPriority, processedVersionLowPriority); INSERT INTO settings VALUES(1,20)');
  db.exec(`CREATE TABLE user_identity(identity TEXT, isMe INTEGER, isGlobal INTEGER); INSERT INTO user_identity VALUES ('actor',1,1);
    CREATE TABLE folders(id TEXT, name TEXT, position TEXT, deleted INTEGER DEFAULT 0, favourited INTEGER DEFAULT 0, color TEXT DEFAULT 'blue',
      symbol TEXT DEFAULT 'none', folder_type INTEGER DEFAULT 0, lww_name BLOB, lww_position BLOB, lww_deleted BLOB, lww_favourited BLOB, lww_color BLOB, lww_symbol BLOB);
    CREATE TABLE documents(id TEXT);
    CREATE TABLE folder_to_folder_items(item_id TEXT, item_type INTEGER, parent_folder_id TEXT, root_folder_id TEXT, item_position TEXT,
      deleted INTEGER DEFAULT 0, lww_parent_folder_id BLOB, lww_root_folder_id BLOB);
    CREATE TABLE user_to_document_favourited(userIdentity TEXT, documentId TEXT, favourited INTEGER, lwwFavourited BLOB);
    INSERT INTO folders(id,name,position) VALUES ('${parentId}','Courses','K');
    INSERT INTO folder_to_folder_items(item_id,item_type,parent_folder_id,root_folder_id) VALUES ('${parentId}',0,'${rootId}','${rootId}');`);
  db.close();
  const packet = (key, value) => {
    const header = Buffer.alloc(8);
    header.writeUInt32LE(key.length); header.writeUInt32LE(value.length, 4);
    return Buffer.concat([header, Buffer.from(key), value]);
  };
  const page = schema => bytesField(54, Buffer.concat([bytesField(12, 'actor'), integerField(13, 1n), schema ? integerField(15, schema) : Buffer.alloc(0)]));
  // The library has older events and one event from the installed app version.
  const snapshotWith = (newest, event = page(newest)) => Buffer.concat([packet('globalVersion', Buffer.of(20)), packet('normalPriorityVersion', Buffer.of(1)),
    packet('lowPriorityVersion', Buffer.of(20)), packet('agg', page(23n)), packet('newest', event),
    ...Array.from({ length: 20 }, (_, i) => packet('local!' + (i + 1).toString(16).padStart(2, '0'), Buffer.from(i === 19 ? 'newest' : 'agg')))]);
  let snapshot = snapshotWith(24n);
  let buildFails = false, writes = 0, journal, accepted, stoppedChecks = 0, openAt = 0, events = [], failure = new Error('lost reply');
  f.dependencies.validate = () => ({ pageCount: 1, pages: [{ width: 200, height: 100 }] });
  f.dependencies.directImport = (notebooks, onPlan) => directImport({ library, rocks: 'fake', notebooks, onPlan });
  const exec = child.execFileSync;
  context.mock.method(child, 'execFileSync', (file, args, options) => {
    if (file === '/usr/bin/xcrun') { if (buildFails) throw new Error('invalid active developer path'); return Buffer.from('fake'); }
    if (!file.endsWith('/rocks-tool')) return exec(file, args, options);
    if (!options.input) return args[2] ? Buffer.concat(events.filter(([key]) => key.startsWith(args[2])).map(([key, value]) => packet(key, value))) : snapshot;
    assert.equal(args[2], '14');
    assert.deepEqual([options.timeout, options.killSignal], [300000, 'SIGKILL']);
    writes++;
    accepted = options.input;
    journal = loadSync(library).state.imports[0] ?? journal;
    throw failure;
  });
  // Every call is one check that Goodnotes is stopped. Call number `openAt` finds it running.
  context.mock.method(child, 'spawnSync', () => ({ status: 1, stdout: ++stoppedChecks === openAt ? 'p1\n' : '' }));
  syncBuiltinESMExports();
  context.after(() => { context.mock.restoreAll(); syncBuiltinESMExports(); });
  // A copy that differs from the checked PDF never reaches the writer.
  assert.throws(() => directImport({ library, rocks: 'fake', notebooks: [{ pdf: f.target, hash: digest(erased), name: 'Script',
    parent: { id: parentId, rootId }, pages: [{ width: 200, height: 100 }] }] }), error => error.notWritten && /differs from the checked/.test(error.message));
  assert.equal(writes, 0);
  assert.deepEqual(readdirSync(join(library, 'Attachments')), []);
  const attempt = () => startDirectImports(f.profile, [f.path], f.dependencies);
  const attachments = () => readdirSync(join(library, 'Attachments'));
  writeFileSync(join(library, 'Attachments/existing.pdf'), 'keep');
  // Repeated refusals before the write leave no copy, no request and no change to other attachments.
  for (let run = 0; run < 3; run++) {
    stoppedChecks = 0; openAt = 2; // Goodnotes opens after the copy.
    assert.throws(attempt, error => error.notWritten && /using the library/.test(error.message));
    openAt = 0;
    failure = Object.assign(new Error('database is locked'), { status: 3 });
    assert.throws(attempt, error => error.notWritten && /database is locked/.test(error.message));
    assert.deepEqual(attachments(), ['existing.pdf']);
    assert.deepEqual(loadSync(library).state.imports, []);
  }
  assert.equal(writes, 3);
  rmSync(join(library, 'Attachments/existing.pdf'));
  // Unknown event schemas stop before any copy or write.
  snapshot = snapshotWith(99n);
  assert.throws(attempt, /event schema 99, and direct writes support 24/);
  assert.match(unsupportedReason({ library, rocks: 'fake' }), /event schema 99/);
  assert.throws(attempt, error => error.code === UNSUPPORTED_FORMAT);
  snapshot = snapshotWith(23n);
  assert.throws(attempt, /event schema 23/);
  snapshot = snapshotWith(undefined);
  assert.throws(attempt, /unknown layout/);
  // Every event type of an import carries its schema in its own field.
  for (const [type, field] of [[2, 21], [6, 16], [10, 15], [30, 20], [54, 15]]) {
    snapshot = snapshotWith(0n, bytesField(type, integerField(field, 99n)));
    assert.throws(attempt, /event schema 99/, `type ${type}`);
    snapshot = snapshotWith(0n, bytesField(type, integerField(field + 1, 24n)));
    assert.throws(attempt, new RegExp(`type ${type} has an unknown layout`));
  }
  assert.equal(writes, 3);
  assert.deepEqual(readdirSync(join(library, 'Attachments')), []);
  assert.deepEqual(loadSync(library).state.imports, []);
  snapshot = snapshotWith(24n);
  // A failed helper build is also a sure refusal.
  buildFails = true;
  assert.throws(attempt, error => error.notWritten && /developer path/.test(error.message));
  assert.deepEqual(loadSync(library).state.imports, []);
  buildFails = false;
  // At the first change to the library, the saved request already names the document and the attachment.
  const { default: fs } = await import('node:fs');
  const copy = fs.copyFileSync;
  let atCopy;
  context.mock.method(fs, 'copyFileSync', (source, target, ...rest) => {
    atCopy = [loadSync(library).state.imports[0], target];
    return copy(source, target, ...rest);
  });
  syncBuiltinESMExports();
  writes = 0;
  failure = Object.assign(new Error('lost reply'), { code: 'ETIMEDOUT', signal: 'SIGKILL', status: null });
  assert.throws(attempt, error => !error.notWritten && /sync status lists .*Stopped after 300 seconds/.test(error.message));
  assert.equal(writes, 1);
  assert.equal(attachments().length, 1);
  assert.equal(atCopy[0].documentId, journal.documentId);
  assert.ok(atCopy[1].endsWith(atCopy[0].attachmentFile));
  assert.ok(accepted.includes(journal.documentId) && accepted.includes(journal.attachmentFile));
  assert.deepEqual(readFileSync(join(library, 'Attachments', journal.attachmentFile)), original);
  const resumed = loadSync(library);
  assert.equal(resumed.state.imports[0].status, 'delivery-uncertain');
  startDirectImports(resumed, [f.path], f.dependencies);
  assert.equal(writes, 1);

  // Only proof that the library has no event of this document frees the request.
  const release = () => releaseImport(loadSync(library), f.path, { ...f.dependencies,
    hasDocumentEvents: documentId => hasDocumentEvents({ library, rocks: 'fake', documentId }) });
  assert.throws(release, /Cannot read the Goodnotes events/);
  events = [['globalVersion', Buffer.of(20)], [`agg!${journal.documentId}!15`, Buffer.of(1)]];
  assert.throws(release, /Goodnotes received the notebook .* not visible/);
  events.pop();
  stoppedChecks = 0; openAt = 2;
  assert.throws(release, /using the library/);
  assert.equal(loadSync(library).state.imports.length, 1);
  openAt = 0;
  assert.equal(release().unusedAttachment, journal.attachmentFile);
  assert.deepEqual(loadSync(library).state.imports, []);
  assert.deepEqual(attachments(), [journal.attachmentFile]);

  // An item command has no saved request, so its error must name the planned IDs.
  assert.throws(() => directItemPlan({ library, rocks: 'fake', plan: { operations: [{ action: 'create-folder', name: 'New folder', parent: parentId }] } }), error => {
    const id = /"id":"([0-9A-F-]{36})"/.exec(error.message)?.[1];
    return !error.notWritten && Boolean(id) && accepted.includes(id);
  });
});

test('release keeps an import that Goodnotes knows or that cannot be checked', context => {
  const f = fixture(context);
  const hasDocumentEvents = () => false;
  const release = request => {
    f.profile.state.imports = request ? [{ path: f.path, hash: digest(original), parentId, beforeIds: [], ...request }] : [];
    return releaseImport(f.profile, f.path, { ...f.dependencies, hasDocumentEvents });
  };
  assert.throws(() => release(), /no pending import/);
  assert.throws(() => release({ status: 'written', direct: true, documentId: otherId }), /was written. Open Goodnotes once/);
  assert.throws(() => release({ status: 'delivery-uncertain' }), /no saved document ID/);
  assert.throws(() => release({ status: 'requested' }), /import the PDF there by hand/);
  assert.throws(() => release({ status: 'delivery-uncertain', direct: true, documentId }), /Goodnotes has the notebook/);
  assert.equal(f.profile.state.imports.length, 1);
});

test('confirmed preflight refusal releases only the new request', context => {
  const f = fixture(context); f.documents([]);
  f.dependencies.directImport = () => { throw Object.assign(new Error('stopped check'), { notWritten: true }); };
  assert.throws(() => startDirectImports(f.profile, [f.path], f.dependencies), /stopped check/);
  assert.deepEqual(loadSync(f.profile.directory).state.imports, []);
});

test('a direct request is saved only with its planned IDs', context => {
  const f = fixture(context); f.documents([]);
  const saved = () => loadSync(f.profile.directory).state.imports;
  f.dependencies.directImport = (_notebooks, onPlan) => {
    assert.deepEqual(saved(), []); // A crash here leaves nothing to release.
    onPlan([{ documentId: otherId, attachmentFile: 'file' }]);
    assert.deepEqual(saved().map(item => [item.status, item.documentId, item.attachmentFile]), [['delivery-uncertain', otherId, 'file']]);
    return [{ documentId: otherId }];
  };
  startDirectImports(f.profile, [f.path], f.dependencies);
  assert.equal(saved()[0].status, 'written');
});

test('a failed state save before the write leaves no request behind', context => {
  const f = fixture(context); f.documents([]);
  f.dependencies.directImport = (_notebooks, onPlan) => {
    chmodSync(f.profile.directory, 0o500);
    try { onPlan([{ documentId: otherId, attachmentFile: 'file' }]); }
    catch (error) { throw Object.assign(error, { notWritten: true }); }
  };
  try { assert.throws(() => startDirectImports(f.profile, [f.path], f.dependencies), /EACCES.*state could not be saved/); }
  finally { chmodSync(f.profile.directory, 0o700); }
  assert.deepEqual(loadSync(f.profile.directory).state.imports, []);
});

for (const status of ['delivery-uncertain', 'written']) test(`a deleted notebook with a ${status} import does not block other imports`, async context => {
  const { autoImport } = await import('../lib/sync-commands.mjs');
  const f = fixture(context); f.documents([]);
  f.dependencies.directImport = (_notebooks, onPlan) => { onPlan([{ documentId: otherId, attachmentFile: 'file' }]); return [{ documentId: otherId }]; };
  startDirectImports(f.profile, [f.path], f.dependencies);
  delete f.dependencies.directImport;
  f.profile.state.imports[0].status = status;
  f.documents([{ id: otherId, rootId, parentId, state: 'deleted' }]);
  f.dependencies.documents = () => []; // The folder lists only visible notebooks.
  f.profile.state.autoImport = { include: [''], exclude: [] };
  const later = 'BIO/Later.pdf', written = [];
  writeFileSync(join(f.profile.state.vault, later), annotated);
  const io = { inUse: () => false, writer: notebooks => { written.push(...notebooks.map(item => item.name)); return notebooks.map(() => ({ documentId })); } };
  assert.match(reconcilePDFImports(f.profile, f.dependencies)[0].reason, /You deleted this imported notebook/);
  autoImport(f.profile, f.dependencies, io);
  assert.deepEqual(written, ['Later']); // The deleted one does not come back by itself.
  const release = () => releaseImport(loadSync(f.profile.directory), f.path, { ...f.dependencies, hasDocumentEvents: () => true });
  assert.match(release().detail, /deleted in Goodnotes/);
  assert.deepEqual(loadSync(f.profile.directory).state.imports.map(item => item.path), [later]);
});

test('backup paths use the names that Goodnotes Auto Backup writes', async () => {
  const { backupPath } = await import('../lib/sync-backup-paths.mjs');
  assert.equal(backupPath('/Courses/Notes/Report on energy & AI'), 'Courses/Notes/Report on energy - AI.pdf');
  assert.equal(backupPath('/Courses/Tests (12~11)/a|b?c:d+e%f'), 'Courses/Tests (12-1)/a-b-c-d-e-f.pdf');
  assert.equal(backupPath("/Courses/Übung, Teil 1 – it's/x_y.pdf"), "Courses/Übung, Teil 1 – it's/x_y.pdf.pdf");
});

test('an old binding with a replaced character gets the real backup path once', context => {
  const f = fixture(context); f.link();
  const [document] = f.documents(), [binding] = f.profile.state.bindings;
  Object.assign(document, { name: 'A & B', path: '/Courses/BIO/A & B' });
  Object.assign(binding, { goodnotesPath: document.path, backup: 'Courses/BIO/A & B.pdf' });
  f.dependencies.itemInfo = () => document;
  assert.deepEqual(followGoodnotesMoves(f.profile, f.dependencies),
    [{ action: 'backup-path-corrected', path: binding.path, from: 'Courses/BIO/A & B.pdf', to: 'Courses/BIO/A - B.pdf' }]);
  assert.equal(loadSync(f.profile.directory).state.bindings[0].backup, 'Courses/BIO/A - B.pdf');
  assert.deepEqual(followGoodnotesMoves(f.profile, f.dependencies), []);
  // A path that the user linked by hand stays.
  binding.backup = 'Courses/BIO/Chosen.pdf';
  assert.deepEqual(followGoodnotesMoves(f.profile, f.dependencies), []);
});

test('auto import checks the data format once per Goodnotes session and stops without a waiting PDF', async context => {
  const { autoImport } = await import('../lib/sync-commands.mjs');
  const f = fixture(context); f.documents([]);
  f.profile.state.autoImport = { include: ['Nothing here'], exclude: [] };
  let key = 'one', reason = null, checks = 0, open = false;
  const io = { inUse: () => open, writer: () => assert.fail('The writer must not run.'),
    format: { version: '8.0', key: () => key, reason: () => { checks++; if (reason instanceof Error) throw reason; return reason; } } };
  const run = () => autoImport(f.profile, f.dependencies, io);
  assert.deepEqual(run(), []); assert.deepEqual(run(), []);
  assert.equal(checks, 1);
  assert.equal(f.profile.state.importFormat.supported, true);
  // While Goodnotes is open, nothing is read and the last answer stays.
  key = 'two'; reason = 'schema 99'; open = true;
  assert.deepEqual(run(), []); assert.equal(checks, 1);
  open = false;
  assert.deepEqual(run(), [{ action: 'import-hold', reason: 'schema 99', unsupportedFormat: true }]);
  // A failed check keeps the stop. A later supported format ends it.
  key = 'three'; reason = new Error('locked');
  assert.equal(run()[0].reason, 'schema 99');
  reason = null;
  assert.deepEqual(run(), []);
  assert.equal('reason' in f.profile.state.importFormat, false);
});
