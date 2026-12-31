import type { ItemView } from './library.ts';
import type { FormerBackup, SyncState } from './sync-types.ts';


const key = (value: string) => value.normalize('NFC').toLowerCase();
const sameId = (left?: string, right?: string) => left?.toUpperCase() === right?.toUpperCase();

// Goodnotes writes "-" for these characters in the names of backups. Checked on 29 December 2026 by comparing the
// names of a library with its WebDAV files. A notebook "A & B" has the backup "A - B.pdf".
const REPLACED = /[&|/?:+%]/g;

/** The path before 29 December 2026, which kept these characters. No backup exists there. Used to correct old bindings. */
export const literalBackupPath = (documentPath: string) => documentPath.slice(1) + '.pdf';

/** The path that Goodnotes Auto Backup uses for a notebook, relative to the backup destination. */
export const backupPath = (documentPath: string) => documentPath.slice(1).split('/')
  .map(name => name.replaceAll('~1', '/').replaceAll('~0', '~').replace(REPLACED, '-')).join('/') + '.pdf';

/**
 * Remembers that a notebook used a backup path. The history belongs to the profile and not to a binding,
 * so it survives when a binding is replaced or removed.
 */
export function rememberBackup(state: Pick<SyncState, 'formerBackups'>, { backup, documentId }: FormerBackup): void {
  state.formerBackups ??= [];
  if (!state.formerBackups.some(entry => sameId(entry.documentId, documentId) && key(entry.backup) === key(backup))) {
    state.formerBackups.push({ backup, documentId });
  }
}

/**
 * Remembers every backup path that has two owners now. The file there can show either of them, also after one
 * is renamed or deleted, so both need a review or a new path. An earlier review of such a path no longer counts.
 * Returns true if the state changed.
 */
export function rememberSharedBackups(state: SyncState, notebooks: Pick<ItemView, 'id' | 'path'>[]): boolean {
  const owners = new Map<string, Map<string, FormerBackup>>();
  const add = (backup: string, documentId: string) => {
    const path = key(backup);
    if (!owners.has(path)) owners.set(path, new Map());
    owners.get(path)!.set(documentId.toUpperCase(), { backup, documentId });
  };
  for (const item of notebooks) add(backupPath(item.path), item.id);
  const linked = state.bindings.filter(binding => binding.status !== 'deleted');
  for (const binding of linked) add(binding.backup, binding.documentId);
  const scope = key(state.parentPath.slice(1) + '/');
  const used = new Set(linked.map(binding => key(binding.backup)));
  const before = JSON.stringify([state.formerBackups, state.bindings]);
  for (const [path, entries] of owners) {
    if (entries.size < 2 || !(path.startsWith(scope) || used.has(path))) continue;
    for (const entry of entries.values()) rememberBackup(state, entry);
    for (const binding of linked) if (binding.reviewedBackup && key(binding.reviewedBackup) === path) delete binding.reviewedBackup;
  }
  return JSON.stringify([state.formerBackups, state.bindings]) !== before;
}

/**
 * Explains why the PDF at a backup path may belong to another notebook, or returns null.
 * Auto Backup names files by path only. Two notebooks at one path overwrite each other, and a file
 * at a path that another notebook used before can still show that notebook. Page counts prove nothing.
 * `reviewed` is a former path that the user linked explicitly. It does not excuse two current owners.
 * Set `inVault` if the notebook already has a vault PDF. Only then can the user confirm the path by a link.
 */
export function backupConflict({ backup, documentId, notebooks, state, reviewed, inVault }: { backup: string; documentId: string; notebooks: Pick<ItemView, 'id' | 'path'>[];
  state: Pick<SyncState, 'formerBackups'>; reviewed?: string; inVault?: boolean }): string | null {
  const wanted = key(backup);
  if (notebooks.some(item => !sameId(item.id, documentId) && key(backupPath(item.path)) === wanted)) {
    return `Two Goodnotes notebooks use the backup path ${backup}. Rename both in Goodnotes, because the PDF there can show either of them.`;
  }
  if ((!reviewed || key(reviewed) !== wanted) && state.formerBackups?.some(entry => !sameId(entry.documentId, documentId) && key(entry.backup) === wanted)) {
    return `Another notebook used the backup path ${backup} before. Rename this notebook in Goodnotes` +
      (inVault ? ', or check the backup and confirm it with sync link or sync relink.' : '.');
  }
  return null;
}
