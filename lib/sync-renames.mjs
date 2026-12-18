import { childPath, fileHash, listPDFs } from './sync-files.mjs';
import { saveSync } from './sync-store.mjs';

const key = value => value.normalize('NFC').toLowerCase();

// Follows a linked PDF that was renamed or moved inside the vault scope.
// A binding moves only when its file is missing and exactly one unmanaged PDF has the
// exact bytes it last published. Anything less certain stays on hold for `sync relink`.
export function followVaultRenames(profile) {
  const { directory, state } = profile;
  if (state.pending) return [];
  const missing = state.bindings.filter(binding => binding.status === 'active' && binding.hash &&
    fileHash(childPath(state.vault, binding.path)) === null);
  if (missing.length === 0) return [];

  const managed = new Set([...state.bindings, ...state.imports].map(entry => key(entry.path)));
  const byHash = new Map();
  for (const path of listPDFs(state.vault, state.scope)) {
    if (managed.has(key(path))) continue;
    const hash = fileHash(childPath(state.vault, path));
    byHash.set(hash, [...(byHash.get(hash) ?? []), path]);
  }
  const wanted = new Map();
  for (const binding of missing) wanted.set(binding.hash, (wanted.get(binding.hash) ?? 0) + 1);

  const results = [];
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
