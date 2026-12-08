import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { atomicCreate, atomicWrite, cachePDF, childPath, digest, fileHash, gitNewPath, gitRecovery, listPDFs, within } from './sync-files.mjs';
import { saveSync } from './sync-store.mjs';

const normalized = value => value.normalize('NFC').toLowerCase();
const sameId = (left, right) => left?.toUpperCase() === right?.toUpperCase();

function checkDocument(state, document) {
  if (!sameId(document.rootId, state.rootId)) throw new Error('The document belongs to a different library root.');
  if (document.state !== 'active' || document.kind !== 'document' || document.documentType !== 0 || document.passwordProtected) {
    throw new Error('Select an active PDF notebook without password protection.');
  }
  if (!document.path.startsWith(state.parentPath + '/')) throw new Error('The document is outside the configured Goodnotes folder.');
}

export function bindPDF(profile, request, dependencies) {
  const { directory, state } = profile;
  dependencies.checkParent(state);
  const path = request.path;
  const target = childPath(state.vault, path);
  if (!within(childPath(state.vault, state.scope), target) || !path.toLowerCase().endsWith('.pdf')) throw new Error('Select a PDF inside the sync scope.');
  const document = dependencies.document(request.documentId);
  checkDocument(state, document);
  const backup = request.backup;
  childPath(state.inbox, backup);
  if (!backup.toLowerCase().endsWith('.pdf')) throw new Error('The backup path must end in .pdf.');
  if (state.bindings.some(binding => normalized(binding.path) === normalized(path) || sameId(binding.documentId, document.id) ||
      normalized(binding.backup) === normalized(backup))) throw new Error('This path, document, or backup is already linked.');
  const bytes = readFileSync(target), hash = digest(bytes);
  const recovery = request.acceptGoodnotes ? gitRecovery(state.vault, path, hash) : null;
  const info = request.acceptGoodnotes ? null : dependencies.validate(target);
  const sourceMatches = document.backgroundHash === hash || document.backgroundHashes?.includes(hash);
  if (info && info.pageCount !== document.pageCount && !sourceMatches) {
    throw new Error('The page counts differ and the vault PDF is not an exact Goodnotes source. Keep this revision for review.');
  }
  if (fileHash(target) !== hash) throw new Error('The PDF changed while it was being linked.');
  const binding = { path, documentId: document.id, goodnotesPath: document.path, backup, hash, status: 'active', linked: new Date().toISOString() };
  if (recovery) binding.initialRecovery = recovery;
  state.bindings.push(binding);
  state.imports = state.imports.filter(request => normalized(request.path) !== normalized(path));
  saveSync(directory, state);
  return binding;
}

// Relinking changes the private record only. Restore a deleted vault PDF from Git first.
export function relinkPDF(profile, request, dependencies) {
  const index = profile.state.bindings.findIndex(binding => normalized(binding.path) === normalized(request.path));
  if (index < 0) throw new Error('This PDF has no binding. Use sync link first.');
  if (profile.state.pending) throw new Error('Finish the pending sync operation before relinking.');
  const bindings = profile.state.bindings;
  profile.state.bindings = bindings.filter((_, position) => position !== index);
  try { return bindPDF(profile, request, dependencies); }
  catch (error) { profile.state.bindings = bindings; throw error; }
}

function entryPlan(profile, binding, dependencies) {
  const { directory, state } = profile;
  const document = dependencies.document(binding.documentId);
  const localHash = fileHash(childPath(state.vault, binding.path));
  if (binding.status === 'deleted') return { action: 'deleted', path: binding.path, documentId: binding.documentId,
    detail: document.state === 'active' ? 'Goodnotes restored this document. Explicit relinking is required.' :
      localHash ? 'A local file exists at a deleted binding. It is kept and will not be imported.' : 'Old backup copies are ignored.' };
  if (!sameId(document.rootId, state.rootId) || document.state === 'unavailable') throw new Error('Goodnotes has no reliable state for this document.');
  const creating = binding.status === 'new';
  if (localHash === null && !creating) throw new Error('The vault PDF is missing. Missing local files do not delete Goodnotes documents.');
  if (localHash !== binding.hash) throw new Error('The vault PDF changed outside this sync. Keep it as a new revision before continuing.');
  if (document.state === 'deleted') return { action: creating ? 'hold' : state.mirrorDeletes ? 'delete' : 'hold', path: binding.path, documentId: binding.documentId };
  checkDocument(state, document);
  if (document.path !== binding.goodnotesPath) throw new Error('Goodnotes renamed or moved this document. Verify and update its backup path first.');
  if (dependencies.availableBackups && !dependencies.availableBackups.has(binding.path)) {
    return { action: 'waiting-backup', path: binding.path, documentId: binding.documentId };
  }
  const source = childPath(state.inbox, binding.backup);
  if (!existsSync(source)) return { action: 'waiting-backup', path: binding.path, documentId: binding.documentId };
  const bytes = readFileSync(source);
  if (digest(bytes) === binding.hash) return { action: 'unchanged', path: binding.path, documentId: binding.documentId };
  const candidate = cachePDF(directory, bytes, dependencies.validate);
  if (candidate.pageCount !== document.pageCount) throw new Error('The backup PDF page count differs from Goodnotes. Wait for a complete backup.');
  return { action: creating ? 'create' : 'publish', path: binding.path, documentId: binding.documentId, hash: candidate.hash };
}

export function planPDFSync(profile, dependencies) {
  const { state } = profile;
  dependencies.checkParent(state);
  const entries = state.bindings.map(binding => {
    try { return entryPlan(profile, binding, dependencies); }
    catch (error) { return { action: 'hold', path: binding.path, documentId: binding.documentId, reason: error.message }; }
  });
  const managed = new Set([...state.bindings, ...state.imports].map(entry => normalized(entry.path)));
  for (const path of listPDFs(state.vault, state.scope)) {
    if (!managed.has(normalized(path))) entries.push({ action: 'needs-import-or-link', path });
  }
  for (const request of state.imports) entries.push({ action: 'waiting-import-confirmation', path: request.path });
  return { entries, pending: state.pending ?? null };
}

function finishPending(profile, dependencies) {
  const { directory, state } = profile, pending = state.pending;
  if (!pending) return null;
  const binding = state.bindings.find(entry => entry.documentId === pending.documentId);
  const target = childPath(state.vault, binding.path);
  const hash = fileHash(target);
  const after = pending.operation === 'delete' ? null : pending.after;
  if (hash !== pending.before && hash !== after) throw new Error('A pending sync operation found a different vault PDF. The file is kept.');
  if (hash === pending.before) {
    dependencies.checkParent(state);
    const document = dependencies.document(binding.documentId);
    if (pending.operation === 'delete') {
      if (document.state !== 'deleted' || !sameId(document.rootId, state.rootId)) throw new Error('Goodnotes no longer confirms this deletion.');
    } else {
      if (dependencies.availableBackups && !dependencies.availableBackups.has(binding.path)) throw new Error('Wait for a fresh backup before completing the pending publication.');
      checkDocument(state, document);
      if (document.path !== binding.goodnotesPath) throw new Error('Goodnotes moved during publication.');
      const candidate = join(directory, 'cache', pending.after + '.pdf');
      if (fileHash(candidate) !== pending.after || dependencies.validate(candidate).pageCount !== document.pageCount) throw new Error('The pending PDF is invalid.');
    }
    if (pending.operation === 'create') gitNewPath(state.vault, binding.path);
    else gitRecovery(state.vault, binding.path, pending.before);
    if (fileHash(target) !== pending.before) throw new Error('The vault PDF changed before replacement.');
    if (pending.operation === 'delete') unlinkSync(target);
    else if (pending.operation === 'create') {
      mkdirSync(dirname(target), { recursive: true });
      childPath(state.vault, binding.path);
      atomicCreate(target, readFileSync(join(directory, 'cache', pending.after + '.pdf')));
    } else atomicWrite(target, readFileSync(join(directory, 'cache', pending.after + '.pdf')));
  }
  if (pending.operation === 'delete') {
    binding.status = 'deleted'; binding.deleted = new Date().toISOString();
  } else {
    binding.hash = pending.after; binding.status = 'active'; binding.published = new Date().toISOString();
  }
  binding.recovery = pending.recovery;
  delete binding.observed;
  delete state.pending;
  saveSync(directory, state);
  return { action: pending.operation === 'delete' ? 'deleted' : pending.operation === 'create' ? 'created' : 'published', path: binding.path, recoveredInterruptedOperation: true };
}

// Two separate observations reduce the chance of taking a PDF during an upload.
export function runPDFSync(profile, dependencies) {
  const { directory, state } = profile;
  dependencies.checkParent(state);
  const results = [];
  if (state.pending) results.push(finishPending(profile, dependencies));
  const plan = planPDFSync(profile, dependencies);
  for (const entry of plan.entries) {
    const binding = state.bindings.find(item => item.documentId === entry.documentId);
    if (!['publish', 'delete', 'create'].includes(entry.action)) {
      if (binding?.observed) { delete binding.observed; saveSync(directory, state); }
      results.push(entry); continue;
    }
    try {
      const signature = entry.action === 'delete' ? 'deleted' : entry.hash;
      const now = dependencies.now();
      if (binding.observed?.signature !== signature || now < binding.observed.since) {
        binding.observed = { signature, since: now };
        saveSync(directory, state);
        results.push({ ...entry, action: 'waiting-stable' }); continue;
      }
      if (now - binding.observed.since < 10000) { results.push({ ...entry, action: 'waiting-stable' }); continue; }
      const recovery = entry.action === 'create' ? (gitNewPath(state.vault, binding.path), null) : gitRecovery(state.vault, binding.path, binding.hash);
      state.pending = { operation: entry.action, documentId: binding.documentId, before: binding.hash,
        ...(entry.action !== 'delete' && { after: entry.hash }), recovery };
      saveSync(directory, state);
      results.push(finishPending(profile, dependencies));
    } catch (error) { results.push({ action: 'hold', path: entry.path, reason: error.message }); }
    if (state.pending) break;
  }
  return { entries: results };
}

export function startPDFImport(profile, path, dependencies) {
  const { directory, state } = profile;
  dependencies.checkParent(state);
  const target = childPath(state.vault, path);
  if (!within(childPath(state.vault, state.scope), target) || !path.toLowerCase().endsWith('.pdf')) throw new Error('Select a PDF inside the sync scope.');
  if ([...state.bindings, ...state.imports].some(item => normalized(item.path) === normalized(path))) throw new Error('This PDF is already linked or has a pending import. Do not send it again.');
  const hash = fileHash(target), pdf = dependencies.validate(target);
  if (fileHash(target) !== hash) throw new Error('The PDF changed before import.');
  const suffix = relative(childPath(state.vault, state.scope), dirname(target));
  const parentPath = state.parentPath + (suffix ? '/' + suffix.split('/').map(segment => segment.replaceAll('~', '~0').replaceAll('/', '~1')).join('/') : '');
  const parent = dependencies.folder(parentPath);
  const candidates = dependencies.documents(parent.id);
  const title = basename(path).slice(0, -4).normalize('NFC');
  if (candidates.some(doc => normalized(doc.name) === normalized(title) || doc.backgroundHash === hash)) {
    throw new Error('A matching notebook already exists. Link it instead of importing another copy.');
  }
  const request = { path, hash, pageCount: pdf.pageCount, parentId: parent.id, beforeIds: candidates.map(doc => doc.id),
    requested: new Date().toISOString(), status: 'requested' };
  state.imports.push(request);
  saveSync(directory, state);
  try { dependencies.requestImport(target); }
  catch (error) { request.status = 'delivery-uncertain'; saveSync(directory, state); throw error; }
  return { action: 'import-dialog-requested', path, destination: parentPath, unattended: false,
    detail: 'Complete the normal Goodnotes import dialog. sync run verifies the new ID and exact background before linking. Never blindly retry an uncertain request.' };
}

export function reconcilePDFImports(profile, dependencies) {
  const { directory, state } = profile;
  const results = [];
  for (const request of [...state.imports]) {
    if (fileHash(childPath(state.vault, request.path)) !== request.hash) { results.push({ action: 'hold', path: request.path, reason: 'The source PDF changed after its import request.' }); continue; }
    const known = new Set(request.beforeIds.map(id => id.toUpperCase()));
    const candidates = dependencies.documents(request.parentId).filter(doc => !known.has(doc.id.toUpperCase()) &&
      doc.backgroundHash === request.hash && doc.pageCount === request.pageCount && !state.bindings.some(binding => sameId(binding.documentId, doc.id)));
    if (candidates.length !== 1) { results.push({ action: 'waiting-import-confirmation', path: request.path, matches: candidates.length }); continue; }
    const [document] = candidates;
    bindPDF(profile, { path: request.path, documentId: document.id, backup: document.path.slice(1) + '.pdf' }, dependencies);
    results.push({ action: 'import-verified', path: request.path, documentId: document.id });
  }
  return results;
}
