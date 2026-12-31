import { backupConflict, backupPath, literalBackupPath, rememberBackup, rememberSharedBackups } from './sync-backup-paths.ts';
import { childPath, fileHash, listPDFs } from './sync-files.ts';
import type { ItemInfo, ItemView } from './library.ts';
import { saveSync } from './sync-store.ts';
import type { Profile, SyncDependencies, SyncResult } from './sync-types.ts';

const key = (value: string) => value.normalize('NFC').toLowerCase();

// Follows a linked PDF that was renamed or moved inside the vault scope.
// A binding moves only when its file is missing and exactly one unmanaged PDF has the
// exact bytes it last published. Anything less certain stays on hold for `sync relink`.
export function followVaultRenames(profile: Profile): SyncResult[] {
  const { directory, state } = profile;
  if (state.pending) return [];
  const missing = state.bindings.filter(binding => binding.status === 'active' && binding.hash && !binding.interrupted &&
    fileHash(childPath(state.vault, binding.path)) === null);
  if (missing.length === 0) return [];

  const managed = new Set([...state.bindings, ...state.imports].map(entry => key(entry.path)));
  const byHash = new Map<string | null, string[]>();
  for (const path of listPDFs(state.vault, state.scope)) {
    if (managed.has(key(path))) continue;
    const hash = fileHash(childPath(state.vault, path));
    byHash.set(hash, [...(byHash.get(hash) ?? []), path]);
  }
  const wanted = new Map<string | null, number>();
  for (const binding of missing) wanted.set(binding.hash, (wanted.get(binding.hash) ?? 0) + 1);

  const results: SyncResult[] = [];
  for (const binding of missing) {
    const matches = byHash.get(binding.hash) ?? [];
    if (matches.length !== 1 || wanted.get(binding.hash) !== 1) continue;
    const from = binding.path;
    binding.path = matches[0];
    binding.renamed = { from, at: new Date().toISOString() };
    delete binding.observed;
    results.push({ action: 'renamed', from, path: binding.path });
  }
  if (results.length > 0) saveSync(directory, state);
  return results;
}

/**
 * Follows a linked notebook that was renamed or moved inside the configured Goodnotes folder.
 * The binding keeps its vault file; only the Goodnotes path and the Auto Backup path change.
 * A move onto a backup path that another notebook uses or used stays on hold.
 * The next publication waits for a backup at the new path. Moves out of the folder stay on hold.
 */
export function followGoodnotesMoves(profile: Profile, dependencies: SyncDependencies): SyncResult[] {
  const { directory, state } = profile;
  if (state.pending) return [];
  const results: SyncResult[] = [];
  let changed = false, notebooks: ItemView[] | undefined;
  const backups = new Set(state.bindings.map(binding => key(binding.backup)));
  for (const binding of state.bindings) {
    if (binding.interrupted || !['active', 'new'].includes(binding.status)) continue;
    let item: ItemInfo & { deleted?: boolean };
    try { item = dependencies.itemInfo(binding.documentId); } catch { continue; }
    if (item.kind !== 'document' || item.deleted) continue;
    // Older versions stored a path that Goodnotes never uses when a name has a character such as "&".
    const corrected = item.path === binding.goodnotesPath;
    if (corrected && (binding.backup !== literalBackupPath(item.path) || binding.backup === backupPath(item.path))) continue;
    if (!item.path.startsWith(state.parentPath + '/') || item.rootId?.toUpperCase() !== state.rootId.toUpperCase()) continue;
    const backup = backupPath(item.path);
    if (backups.has(key(backup))) continue;
    if (!notebooks) {
      notebooks = dependencies.notebooks();
      if (rememberSharedBackups(state, notebooks)) changed = true;
    }
    const conflict = backupConflict({ backup, documentId: binding.documentId, notebooks, state,
      reviewed: binding.reviewedBackup, inVault: binding.status !== 'new' });
    if (conflict) { results.push({ action: 'goodnotes-move-hold', path: binding.path, reason: conflict }); continue; }
    backups.delete(key(binding.backup)); backups.add(key(backup));
    results.push(corrected ? { action: 'backup-path-corrected', path: binding.path, from: binding.backup, to: backup } :
      { action: 'goodnotes-moved', path: binding.path, from: binding.goodnotesPath, to: item.path });
    if (!corrected) rememberBackup(state, binding);
    binding.goodnotesPath = item.path;
    binding.backup = backup;
    changed = true;
    delete binding.remote;
    delete binding.observed;
  }
  if (changed) saveSync(directory, state);
  return results;
}
