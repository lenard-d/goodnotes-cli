import { backupConflict, backupPath, rememberSharedBackups } from './sync-backup-paths.ts';
import { bindPDF } from './pdf-sync.ts';
import { childPath, fileHash, gitNewPath, listPDFs } from './sync-files.ts';
import { saveSync } from './sync-store.ts';
import type { Profile, SyncDependencies, SyncResult } from './sync-types.ts';

const key = (value: string) => value.normalize('NFC').toLowerCase();

// Match paths, not titles elsewhere in the library. Existing revisions need byte proof.
export function discoverPDFs(profile: Profile, dependencies: SyncDependencies): SyncResult[] {
  const { directory, state } = profile;
  dependencies.checkParent(state);
  if (state.pending) return [{ action: 'discovery-deferred', reason: 'Finish the pending operation first.' }];
  const documents = dependencies.descendants(state.parentId);
  const paths = new Map(listPDFs(state.vault, state.scope).map(path => [key(path), path]));
  const candidates = documents.filter(doc => doc.documentType === 0 && !doc.passwordProtected).map(doc => {
    const suffix = doc.path.slice(state.parentPath.length + 1);
    const normal = state.scope + '/' + suffix + '.pdf';
    const alternate = doc.name.toLowerCase().endsWith('.pdf') ? state.scope + '/' + suffix : normal;
    return { doc, path: paths.get(key(normal)) ?? paths.get(key(alternate)) ?? normal, backup: backupPath(doc.path) };
  });
  const counts = new Map<string, number>();
  for (const candidate of candidates) counts.set(key(candidate.path), (counts.get(key(candidate.path)) ?? 0) + 1);
  const notebooks = dependencies.notebooks();
  if (rememberSharedBackups(state, notebooks)) saveSync(directory, state);
  const results: SyncResult[] = [];
  for (const { doc, path, backup } of candidates) {
    if (state.bindings.some(binding => binding.documentId.toUpperCase() === doc.id.toUpperCase())) continue;
    try {
      if (counts.get(key(path)) !== 1 || [...state.bindings, ...state.imports].some(binding => key(binding.path) === key(path)) ||
          state.bindings.some(binding => key(binding.backup) === key(backup))) throw new Error('The document path is ambiguous or already managed.');
      const target = childPath(state.vault, path), hash = fileHash(target);
      const conflict = backupConflict({ backup, documentId: doc.id, notebooks, state, inVault: hash !== null });
      if (conflict) throw new Error(conflict);
      if (hash !== null) {
        const original = doc.backgroundHash === hash || doc.backgroundHashes?.includes(hash);
        const mirror = fileHash(childPath(state.inbox, backup)) === hash;
        if (!original && !mirror) throw new Error('The local PDF is a different revision. Review it before linking.');
        bindPDF(profile, { path, documentId: doc.id, backup }, dependencies);
        results.push({ action: 'linked', path });
      } else {
        gitNewPath(state.vault, path);
        state.bindings.push({ path, documentId: doc.id, goodnotesPath: doc.path, backup, hash: null,
          status: 'new', linked: new Date().toISOString() });
        saveSync(directory, state);
        results.push({ action: 'registered-new', path });
      }
    } catch (error) { results.push({ action: 'discovery-hold', path, reason: error.message }); }
  }
  return results;
}
