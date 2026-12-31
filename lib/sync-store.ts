import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { ItemInfo } from './library.ts';
import { atomicWrite, childPath, relativePath, within } from './sync-files.ts';
import type { PendingOperation, Profile, SyncOptions, SyncState } from './sync-types.ts';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const hash = /^[0-9a-f]{64}$/;

export function saveSync(directory: string, state: SyncState): void {
  atomicWrite(join(directory, 'state.json'), JSON.stringify(state, null, 2) + '\n');
}

export function loadSync(path: string): Profile {
  const directory = realpathSync(path);
  const state: SyncState = JSON.parse(readFileSync(join(directory, 'state.json'), 'utf8'));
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
        !uuid.test(binding.documentId) || !(hash.test(binding.hash!) || ['new', 'deleted'].includes(binding.status) && binding.hash === null) || !['active', 'deleted', 'new'].includes(binding.status) ||
        paths.has(binding.path.normalize('NFC').toLowerCase()) || documents.has(binding.documentId.toUpperCase()) ||
        backups.has(binding.backup.normalize('NFC').toLowerCase())) throw new Error('Invalid or duplicate sync binding.');
    paths.add(binding.path.normalize('NFC').toLowerCase()); documents.add(binding.documentId.toUpperCase()); backups.add(binding.backup.normalize('NFC').toLowerCase());
  }
  const validOperation = (pending: PendingOperation) => ['publish', 'delete', 'create'].includes(pending.operation) &&
    (hash.test(pending.before!) || pending.operation === 'create' && pending.before === null) &&
    (pending.operation === 'delete' || hash.test(pending.after!)) &&
    (pending.aside === undefined || /^\.goodnotes-[0-9a-f-]{36}\.previous$/.test(pending.aside));
  if (state.pending && !(state.bindings.some(binding => binding.documentId === state.pending!.documentId) && validOperation(state.pending)) ||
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

const busy = 'Another sync owns this profile. If it crashed, check its PID in lock/owner.json before removing the lock.';

// Takes a kernel lock on a file that is never removed. `lockf` locks the open file that both processes
// share, so the lock stays until this process closes the descriptor or dies, also after SIGKILL.
function kernelLock(path: string): number {
  const descriptor = openSync(path, 'a', 0o600);
  const result = spawnSync('/usr/bin/lockf', ['-s', '-t', '0', '3'], { stdio: ['ignore', 'ignore', 'pipe', descriptor], encoding: 'utf8' });
  if (result.status === 0) return descriptor;
  closeSync(descriptor);
  if (result.status === 75) throw new Error(busy);
  throw new Error(`Cannot lock the sync profile: ${result.error?.message ?? result.stderr?.trim()}`);
}

// True when the recorded owner is certainly gone. Call it only with the kernel lock: an owner that
// recorded the kernel lock has lost it, so its PID may already belong to another process.
// A missing or unreadable owner file counts as live. Older versions create the directory first.
function ownerIsGone(lock: string): boolean {
  let owner: any;
  try { owner = JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8')); }
  catch { return false; }
  if (owner.kernelLock === true) return true;
  if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) return false;
  try { process.kill(owner.pid, 0); return false; }
  catch (error) { return error.code === 'ESRCH'; }
}

// Publishes the owner directory. It tells the user who holds the profile, and it stops older versions
// that know only this directory. It appears complete, so a crash cannot leave a lock without an owner.
function publishOwner(directory: string, lock: string): void {
  if (existsSync(lock)) {
    if (!ownerIsGone(lock)) throw new Error(busy);
    renameSync(lock, `${lock}.stale-${randomUUID()}`);
  }
  const next = `${lock}.new-${randomUUID()}`;
  mkdirSync(next, { mode: 0o700 });
  writeFileSync(join(next, 'owner.json'), JSON.stringify({ pid: process.pid, started: new Date().toISOString(), kernelLock: true }), { mode: 0o600 });
  try { renameSync(next, lock); }
  catch (error) {
    rmSync(next, { recursive: true, force: true });
    // An older version took the profile after the check above.
    throw ['ENOTEMPTY', 'EEXIST'].includes(error.code) ? new Error(busy) : error;
  }
  for (const name of readdirSync(directory)) {
    if (/^lock\.(?:new|stale)-/.test(name)) rmSync(join(directory, name), { recursive: true, force: true });
  }
}

export async function withSync<Result>(path: string, callback: (profile: Profile) => Result | Promise<Result>): Promise<Result> {
  const directory = realpathSync(path);
  const lock = join(directory, 'lock');
  const descriptor = kernelLock(join(directory, 'profile.flock'));
  try {
    publishOwner(directory, lock);
    try { return await callback(loadSync(directory)); }
    finally { rmSync(lock, { recursive: true, force: true }); }
  } finally { closeSync(descriptor); }
}

export function initSync(path: string, options: SyncOptions, parent: ItemInfo): Profile {
  if (parent.kind !== 'folder' || !uuid.test(parent.id) || !uuid.test(parent.rootId)) throw new Error('Select an active Goodnotes folder.');
  const vault = realpathSync(options.vault!), inbox = realpathSync(options.inbox!);
  const directory = join(realpathSync(dirname(resolve(path))), basename(resolve(path)));
  relativePath(options.scope!);
  if (!lstatSync(childPath(vault, options.scope!)).isDirectory()) throw new Error('The sync scope must be an existing folder.');
  if (existsSync(directory)) throw new Error('Choose a new sync directory outside the vault and inbox.');
  if ([vault, inbox].some(root => directory === root || within(root, directory)) || vault === inbox ||
      within(vault, inbox) || within(inbox, vault) || within(directory, vault) || within(directory, inbox)) {
    throw new Error('Keep the vault, inbox, and sync state in separate directories.');
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const state: SyncState = { schema: 1, profileId: randomUUID(), vault, inbox, scope: options.scope!,
    parentId: parent.id, rootId: parent.rootId, parentPath: parent.path, mirrorDeletes: true,
    bindings: [], imports: [], autoDiscover: options.discover ?? false, created: new Date().toISOString() };
  saveSync(directory, state);
  return { directory, state };
}
