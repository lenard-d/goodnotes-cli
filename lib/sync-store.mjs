import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { atomicWrite, childPath, relativePath, within } from './sync-files.mjs';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const hash = /^[0-9a-f]{64}$/;

export function saveSync(directory, state) {
  atomicWrite(join(directory, 'state.json'), JSON.stringify(state, null, 2) + '\n');
}

export function loadSync(path) {
  const directory = realpathSync(path);
  const state = JSON.parse(readFileSync(join(directory, 'state.json'), 'utf8'));
  if (state.schema !== 1 || !uuid.test(state.parentId) || !uuid.test(state.rootId) || !Array.isArray(state.bindings) ||
      !Array.isArray(state.imports) || realpathSync(state.vault) !== state.vault || realpathSync(state.inbox) !== state.inbox ||
      within(state.vault, directory) || directory === state.vault || within(state.vault, state.inbox) || state.inbox === state.vault ||
      within(state.inbox, state.vault) || within(state.inbox, directory) || directory === state.inbox ||
      within(directory, state.vault) || within(directory, state.inbox) || typeof state.parentPath !== 'string' ||
      !state.parentPath.startsWith('/') || typeof state.mirrorDeletes !== 'boolean') {
    throw new Error('Invalid sync state or overlapping vault, inbox, and state paths.');
  }
  const scope = childPath(state.vault, state.scope);
  if (!lstatSync(scope).isDirectory()) throw new Error('The sync scope must be an existing folder.');
  const paths = new Set(), documents = new Set(), backups = new Set();
  for (const binding of state.bindings) {
    const path = childPath(state.vault, binding.path);
    childPath(state.inbox, binding.backup);
    if (!within(scope, path) || !binding.path.toLowerCase().endsWith('.pdf') || !binding.backup.toLowerCase().endsWith('.pdf') ||
        !uuid.test(binding.documentId) || !(hash.test(binding.hash) || ['new', 'deleted'].includes(binding.status) && binding.hash === null) || !['active', 'deleted', 'new'].includes(binding.status) ||
        paths.has(binding.path.normalize('NFC').toLowerCase()) || documents.has(binding.documentId.toUpperCase()) ||
        backups.has(binding.backup.normalize('NFC').toLowerCase())) throw new Error('Invalid or duplicate sync binding.');
    paths.add(binding.path.normalize('NFC').toLowerCase()); documents.add(binding.documentId.toUpperCase()); backups.add(binding.backup.normalize('NFC').toLowerCase());
  }
  const validOperation = pending => ['publish', 'delete', 'create'].includes(pending.operation) &&
    (hash.test(pending.before) || pending.operation === 'create' && pending.before === null) &&
    (pending.operation === 'delete' || hash.test(pending.after)) &&
    (pending.aside === undefined || /^\.goodnotes-[0-9a-f-]{36}\.previous$/.test(pending.aside));
  if (state.pending && !(state.bindings.some(binding => binding.documentId === state.pending.documentId) && validOperation(state.pending)) ||
      state.bindings.some(binding => binding.interrupted && !validOperation(binding.interrupted))) throw new Error('Invalid pending sync operation.');
  if (state.formerBackups !== undefined && !(Array.isArray(state.formerBackups) &&
      state.formerBackups.every(entry => typeof entry?.backup === 'string' && uuid.test(entry.documentId)))) throw new Error('Invalid backup path history.');
  if (state.autoDiscover !== undefined && typeof state.autoDiscover !== 'boolean') throw new Error('Invalid discovery setting.');
  for (const request of state.imports) {
    if (!within(scope, childPath(state.vault, request.path)) || !hash.test(request.hash) ||
        !request.path.toLowerCase().endsWith('.pdf') || paths.has(request.path.normalize('NFC').toLowerCase()) ||
        !Array.isArray(request.beforeIds) || request.beforeIds.some(id => !uuid.test(id)) || !uuid.test(request.parentId)) throw new Error('Invalid import request.');
    paths.add(request.path.normalize('NFC').toLowerCase());
  }
  return { directory, state };
}

// Returns the lock owner's PID when that process no longer exists, otherwise null.
// A missing or unreadable owner file counts as live, because the owner may still be writing it.
function deadLockOwner(lock) {
  let pid;
  try { pid = JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8')).pid; }
  catch { return null; }
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try { process.kill(pid, 0); return null; }
  catch (error) { return error.code === 'ESRCH' ? pid : null; }
}

// Takes the profile lock. A lock left by a crashed process is moved aside once, so only one
// waiting process can claim it. A reused PID still blocks the sync, which is the safe failure.
function acquireLock(lock) {
  for (let attempt = 0; ; attempt++) {
    try { mkdirSync(lock, { mode: 0o700 }); return; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (attempt === 0 && deadLockOwner(lock) !== null) {
        const stale = `${lock}.stale-${randomUUID()}`;
        try { renameSync(lock, stale); }
        catch (renameError) { if (renameError.code !== 'ENOENT') throw renameError; }
        rmSync(stale, { recursive: true, force: true });
        continue;
      }
      throw new Error('Another sync owns this profile. If it crashed, check its PID in lock/owner.json before removing the lock.');
    }
  }
}

export async function withSync(path, callback) {
  const directory = realpathSync(path);
  const lock = join(directory, 'lock');
  acquireLock(lock);
  writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, started: new Date().toISOString() }), { mode: 0o600 });
  try { return await callback(loadSync(directory)); }
  finally { rmSync(lock, { recursive: true, force: true }); }
}

export function initSync(path, options, parent) {
  if (parent.kind !== 'folder' || !uuid.test(parent.id) || !uuid.test(parent.rootId)) throw new Error('Select an active Goodnotes folder.');
  const vault = realpathSync(options.vault), inbox = realpathSync(options.inbox);
  const directory = join(realpathSync(dirname(resolve(path))), basename(resolve(path)));
  relativePath(options.scope);
  if (!lstatSync(childPath(vault, options.scope)).isDirectory()) throw new Error('The sync scope must be an existing folder.');
  if (existsSync(directory)) throw new Error('Choose a new sync directory outside the vault and inbox.');
  if ([vault, inbox].some(root => directory === root || within(root, directory)) || vault === inbox ||
      within(vault, inbox) || within(inbox, vault) || within(directory, vault) || within(directory, inbox)) {
    throw new Error('Keep the vault, inbox, and sync state in separate directories.');
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const state = { schema: 1, profileId: randomUUID(), vault, inbox, scope: options.scope,
    parentId: parent.id, rootId: parent.rootId, parentPath: parent.path, mirrorDeletes: true,
    bindings: [], imports: [], autoDiscover: options.discover ?? false, created: new Date().toISOString() };
  saveSync(directory, state);
  return { directory, state };
}
