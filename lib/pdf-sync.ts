import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { backupConflict, rememberBackup, rememberSharedBackups } from './sync-backup-paths.ts';
import { atomicCreate, cachePDF, childPath, digest, fileHash, gitNewPath, gitRecovery, listPDFs, putBack, within } from './sync-files.ts';
import { saveSync } from './sync-store.ts';
import { supportedRotation } from './direct-import.ts';
import { ITEM_NOT_FOUND, type ItemView } from './library.ts';
import type { DirectImportResult } from './direct-import.ts';
import type { ActiveDocument, Binding, ImportRequest, PendingOperation, Profile, Recovery, SyncDependencies, SyncDocument, SyncResult, SyncState } from './sync-types.ts';

export interface BindRequest { path: string; documentId: string; backup: string; reviewedBackup?: boolean; acceptGoodnotes?: boolean }

const normalized = (value: string) => value.normalize('NFC').toLowerCase();
const sameId = (left?: string | null, right?: string | null) => left?.toUpperCase() === right?.toUpperCase();

function checkDocument(state: SyncState, document: SyncDocument): asserts document is ActiveDocument {
  if (!sameId(document.rootId, state.rootId)) throw new Error('The document belongs to a different library root.');
  if (document.state !== 'active' || document.kind !== 'document' || document.documentType !== 0 || document.passwordProtected) {
    throw new Error('Select an active PDF notebook without password protection.');
  }
  if (!document.path.startsWith(state.parentPath + '/')) throw new Error('The document is outside the configured Goodnotes folder.');
}

export function bindPDF(profile: Profile, request: BindRequest, dependencies: SyncDependencies): Binding {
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
  const binding: Binding = { path, documentId: document.id, goodnotesPath: document.path, backup, hash, status: 'active', linked: new Date().toISOString() };
  if (recovery) binding.initialRecovery = recovery;
  if (request.reviewedBackup) binding.reviewedBackup = backup;
  state.bindings.push(binding);
  state.imports = state.imports.filter(request => normalized(request.path) !== normalized(path));
  saveSync(directory, state);
  return binding;
}

// Relinking changes the private record only. Restore a deleted vault PDF from Git first.
export function relinkPDF(profile: Profile, request: BindRequest, dependencies: SyncDependencies): Binding {
  // A binding can also move to another vault file of the same Goodnotes document, for example a better named copy.
  let index = profile.state.bindings.findIndex(binding => normalized(binding.path) === normalized(request.path));
  if (index < 0 && request.documentId) index = profile.state.bindings.findIndex(binding => sameId(binding.documentId, request.documentId));
  if (index < 0) throw new Error('This PDF has no binding. Use sync link first.');
  if (profile.state.pending) throw new Error('Finish the pending sync operation before relinking.');
  const bindings = profile.state.bindings;
  const { path, interrupted } = bindings[index];
  const aside = interrupted?.aside && join(dirname(childPath(profile.state.vault, path)), interrupted.aside);
  if (aside && existsSync(aside)) throw new Error(`A second version of this PDF is in the hidden file ${aside}. Compare both, keep the version you need, and move the other away. Then relink.`);
  const formerBackups = profile.state.formerBackups;
  profile.state.bindings = bindings.filter((_, position) => position !== index);
  const { documentId, backup } = bindings[index];
  if (!sameId(documentId, request.documentId) || normalized(backup) !== normalized(request.backup)) {
    profile.state.formerBackups = [...formerBackups ?? []];
    rememberBackup(profile.state, { documentId, backup });
  }
  try { return bindPDF(profile, request, dependencies); }
  catch (error) { Object.assign(profile.state, { bindings, formerBackups }); throw error; }
}

function entryPlan(profile: Profile, binding: Binding, dependencies: SyncDependencies, notebooks: ItemView[]): SyncResult {
  const { directory, state } = profile;
  if (binding.interrupted) throw new Error(binding.interrupted.reason);
  const document = dependencies.document(binding.documentId);
  const localHash = fileHash(childPath(state.vault, binding.path));
  if (binding.status === 'deleted') return { action: 'deleted', path: binding.path, documentId: binding.documentId,
    detail: document.state === 'active' ? 'Goodnotes restored this document. Explicit relinking is required.' :
      localHash ? 'A local file exists at a deleted binding. It is kept and will not be imported.' : 'Old backup copies are ignored.' };
  if (!sameId(document.rootId, state.rootId) || document.state === 'unavailable') throw new Error('Goodnotes has no reliable state for this document.');
  const creating = binding.status === 'new';
  if (localHash === null && !creating) throw new Error('The vault PDF is missing. Missing local files do not delete Goodnotes documents.');
  if (localHash !== binding.hash) throw new Error('The vault PDF changed outside this sync. Keep it as a new revision before continuing.');
  // A notebook deleted before its first PDF reached the vault leaves nothing to delete; the binding is retired.
  if (document.state === 'deleted' && creating) return { action: 'retire', path: binding.path, documentId: binding.documentId,
    detail: 'Goodnotes deleted this notebook before it reached the vault.' };
  if (document.state === 'deleted') return { action: state.mirrorDeletes ? 'delete' : 'hold', path: binding.path, documentId: binding.documentId,
    ...(!state.mirrorDeletes && { reason: 'Goodnotes deleted this notebook. Deletion mirroring is off.' }) };
  checkDocument(state, document);
  if (document.path !== binding.goodnotesPath) throw new Error('Goodnotes renamed or moved this document. Verify and update its backup path first.');
  const conflict = backupConflict({ backup: binding.backup, documentId: binding.documentId, notebooks, state,
    reviewed: binding.reviewedBackup, inVault: !creating });
  if (conflict) throw new Error(conflict);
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

export function planPDFSync(profile: Profile, dependencies: SyncDependencies): { entries: SyncResult[]; pending: PendingOperation | null } {
  const { state } = profile;
  dependencies.checkParent(state);
  const notebooks = dependencies.notebooks();
  if (rememberSharedBackups(state, notebooks)) saveSync(profile.directory, state);
  const entries = state.bindings.map(binding => {
    try { return entryPlan(profile, binding, dependencies, notebooks); }
    catch (error) { return { action: 'hold', path: binding.path, documentId: binding.documentId, reason: error.message }; }
  });
  const managed = new Set([...state.bindings, ...state.imports].map(entry => normalized(entry.path)));
  for (const path of listPDFs(state.vault, state.scope)) {
    if (!managed.has(normalized(path))) entries.push({ action: 'needs-import-or-link', path });
  }
  for (const request of state.imports) entries.push({ action: 'waiting-import-confirmation', path: request.path });
  return { entries, pending: state.pending ?? null };
}

// Settles a displaced vault PDF after an interruption or a publication. It is removed only when the
// same bytes are at the target, or when it is the committed old version and the new one is in place.
function settleAside(target: string, aside: string, pending: PendingOperation): void {
  const kept = fileHash(aside);
  if (kept === null) return;
  const current = fileHash(target);
  if (current === null) putBack(target, aside);
  else if (kept === current || kept === pending.before && current === pending.after) rmSync(aside);
  else throw new Error(`The vault PDF changed during the sync. Both versions are kept. Compare it with ${aside}.`);
}

// Moves the current vault PDF aside and checks the bytes that were really displaced. An editor can save
// at any moment, so a hash check before a replacement cannot protect that save.
function displace(target: string, aside: string, expected: string | null): void {
  if (existsSync(aside)) throw new Error(`Check the earlier displaced version first: ${aside}.`);
  renameSync(target, aside);
  if (fileHash(aside) === expected) return;
  putBack(target, aside);
  throw new Error('The vault PDF changed during the sync. The changed file is kept.');
}

// A profile has one running operation. Only the notebook that owns the record may remove it.
function clearPending(state: SyncState, documentId: string): void {
  if (state.pending?.documentId === documentId) delete state.pending;
}

// Records the finished operation in the binding.
function completePending(profile: Profile, pending: PendingOperation, binding: Binding): SyncResult {
  if (pending.operation === 'delete') {
    binding.status = 'deleted'; binding.deleted = new Date().toISOString();
  } else {
    binding.hash = pending.after!; binding.status = 'active'; binding.published = new Date().toISOString();
  }
  binding.recovery = pending.recovery;
  delete binding.observed;
  delete binding.interrupted;
  clearPending(profile.state, binding.documentId);
  saveSync(profile.directory, profile.state);
  return { action: pending.operation === 'delete' ? 'deleted' : pending.operation === 'create' ? 'created' : 'published', path: binding.path, recoveredInterruptedOperation: true };
}

// Moves a stopped operation to its own binding, so that it holds one notebook and not the whole profile.
function holdPending(profile: Profile, binding: Binding, pending: PendingOperation, reason: string): void {
  binding.interrupted = { ...pending, reason };
  clearPending(profile.state, binding.documentId);
  saveSync(profile.directory, profile.state);
}

// Settles an operation that a crash or an error stopped. A finished replacement is recorded. If the vault
// still has the old PDF, nothing happened, so the record expires and planning checks the current backup and
// document again. An unexplained local file keeps the record.
function settleInterrupted(profile: Profile, binding: Binding, pending: PendingOperation): SyncResult | null {
  const { directory, state } = profile;
  try {
    const target = childPath(state.vault, binding.path);
    if (pending.aside) settleAside(target, join(dirname(target), pending.aside), pending);
    const hash = fileHash(target);
    if (hash === (pending.operation === 'delete' ? null : pending.after)) return completePending(profile, pending, binding);
    if (hash !== pending.before) throw new Error('A pending sync operation found a different vault PDF. The file is kept.');
    delete binding.interrupted;
    clearPending(state, binding.documentId);
    saveSync(directory, state);
  } catch (error) { holdPending(profile, binding, pending, error.message); }
  return null;
}

function executePending(profile: Profile, dependencies: SyncDependencies): SyncResult {
  const { directory, state } = profile, pending = state.pending!;
  const binding = state.bindings.find(entry => entry.documentId === pending.documentId)!;
  const target = childPath(state.vault, binding.path);
  const aside = join(dirname(target), pending.aside!);
  dependencies.checkParent(state);
  const document = dependencies.document(binding.documentId);
  if (pending.operation === 'delete') {
    if (document.state !== 'deleted' || !sameId(document.rootId, state.rootId)) throw new Error('Goodnotes no longer confirms this deletion.');
  } else {
    if (dependencies.availableBackups && !dependencies.availableBackups.has(binding.path)) throw new Error('Wait for a fresh backup before completing the pending publication.');
    checkDocument(state, document);
    if (document.path !== binding.goodnotesPath) throw new Error('Goodnotes moved during publication.');
    if (fileHash(childPath(state.inbox, binding.backup)) !== pending.after) throw new Error('The backup changed during publication.');
    const candidate = join(directory, 'cache', pending.after + '.pdf');
    if (fileHash(candidate) !== pending.after || dependencies.validate(candidate).pageCount !== document.pageCount) throw new Error('The pending PDF is invalid.');
  }
  if (pending.operation === 'create') gitNewPath(state.vault, binding.path);
  else gitRecovery(state.vault, binding.path, pending.before);
  if (fileHash(target) !== pending.before) throw new Error('The vault PDF changed before replacement.');
  try {
    if (pending.operation === 'delete') {
      displace(target, aside, pending.before);
      rmSync(aside);
    } else {
      const bytes = readFileSync(join(directory, 'cache', pending.after + '.pdf'));
      if (pending.operation === 'create') {
        mkdirSync(dirname(target), { recursive: true });
        childPath(state.vault, binding.path);
        atomicCreate(target, bytes);
      } else atomicCreate(target, bytes, () => displace(target, aside, pending.before));
      settleAside(target, aside, pending);
    }
  } catch (error) {
    // The old PDF must not stay hidden until the next run.
    if (fileHash(target) === null && existsSync(aside)) putBack(target, aside);
    throw error;
  }
  return completePending(profile, pending, binding);
}

/**
 * Settles every operation that an earlier run could not finish and puts displaced vault PDFs back.
 * It needs only the state and the vault. Call it before any Goodnotes or network access, because an
 * error there must not keep a PDF hidden.
 */
export function settleOperations(profile: Profile): SyncResult[] {
  const { state } = profile, results: SyncResult[] = [];
  // The running operation comes first: a crash can have left its PDF displaced.
  const owner = state.bindings.find(binding => binding.documentId === state.pending?.documentId);
  for (const binding of new Set([owner, ...state.bindings].filter(Boolean) as Binding[])) {
    const pending = binding === owner ? state.pending : binding.interrupted;
    const settled = pending && settleInterrupted(profile, binding, pending);
    if (settled) results.push(settled);
  }
  return results;
}

// Two separate observations reduce the chance of taking a PDF during an upload.
export function runPDFSync(profile: Profile, dependencies: SyncDependencies): { entries: SyncResult[] } {
  const { directory, state } = profile;
  const results = dependencies.settled ?? settleOperations(profile);
  delete dependencies.settled;
  dependencies.checkParent(state);
  const plan = planPDFSync(profile, dependencies);
  for (const entry of plan.entries) {
    const binding = state.bindings.find(item => item.documentId === entry.documentId)!;
    if (entry.action === 'retire') {
      Object.assign(binding, { status: 'deleted', deleted: new Date().toISOString() });
      delete binding.observed;
      saveSync(directory, state);
      results.push({ ...entry, action: 'retired' }); continue;
    }
    if (!['publish', 'delete', 'create'].includes(entry.action)) {
      if (binding?.observed) { delete binding.observed; saveSync(directory, state); }
      results.push(entry); continue;
    }
    try {
      const signature = entry.action === 'delete' ? 'deleted' : entry.hash!;
      const now = dependencies.now();
      if (binding.observed?.signature !== signature || now < binding.observed.since) {
        binding.observed = { signature, since: now };
        saveSync(directory, state);
        results.push({ ...entry, action: 'waiting-stable' }); continue;
      }
      if (now - binding.observed.since < 10000) { results.push({ ...entry, action: 'waiting-stable' }); continue; }
      const recovery = entry.action === 'create' ? (gitNewPath(state.vault, binding.path), null) : gitRecovery(state.vault, binding.path, binding.hash);
      state.pending = { operation: entry.action as PendingOperation['operation'], documentId: binding.documentId, before: binding.hash,
        ...(entry.action !== 'delete' && { after: entry.hash }), recovery, aside: `.goodnotes-${randomUUID()}.previous` };
      saveSync(directory, state);
      results.push(executePending(profile, dependencies));
    } catch (error) {
      if (state.pending) holdPending(profile, binding, state.pending, error.message);
      results.push({ action: 'hold', path: entry.path, reason: error.message });
    }
  }
  return { entries: results };
}

const ignoredTitleWords = new Set(['pdf', 'stand', 'blatt', 'sheet', 'script', 'skript', 'lösung', 'losung', 'solution', 'with', 'from', 'into']);
const titleWords = (title: string) => new Set((title.normalize('NFC').toLowerCase().match(/\p{L}{4,}/gu) ?? []).filter(word => !ignoredTitleWords.has(word)));
const pageText = (text?: string) => text?.normalize('NFC').replace(/\s+/g, ' ').trim() ?? '';

/**
 * A notebook that probably holds the same material under another name, such as an annotated lecture copy.
 * Compares the first page text when both sides have one; scanned PDFs without text fall back to the title.
 */
export function similarNotebook<Notebook extends { name: string }>(title: string, firstPageText: string | undefined, notebooks: Notebook[],
  notebookText: (notebook: Notebook) => string | string[] | undefined): Notebook | undefined {
  const own = pageText(firstPageText);
  if (own.length >= 20) return notebooks.find(doc => [notebookText(doc) ?? []].flat().some(text => pageText(text) === own));
  const words = titleWords(title);
  return notebooks.find(doc => [...titleWords(doc.name)].filter(word => words.has(word)).length >= 2);
}

// Checks one vault PDF and finds its Goodnotes folder. Direct imports fall back to the nearest existing
// parent folder, because the vault often nests sheets one level deeper than Goodnotes. Only a missing folder
// allows this. An ambiguous path or a read error stops the import, because the right folder may exist.
function prepareImport(profile: Profile, path: string, dependencies: SyncDependencies) {
  const { directory, state } = profile;
  const target = childPath(state.vault, path);
  if (!within(childPath(state.vault, state.scope), target) || !path.toLowerCase().endsWith('.pdf')) throw new Error('Select a PDF inside the sync scope.');
  if ([...state.bindings, ...state.imports].some(item => normalized(item.path) === normalized(path))) throw new Error('This PDF is already linked or has a pending import. Do not send it again.');
  const hash = fileHash(target), pdf = dependencies.validate(target);
  if (fileHash(target) !== hash) throw new Error('The PDF changed before import.');
  if (dependencies.directImport && pdf.pages?.some(page => !supportedRotation(page.rotation))) throw Object.assign(new Error('Direct import does not support the rotation of a PDF page.'), { untilChanged: true });
  const suffix = relative(childPath(state.vault, state.scope), dirname(target));
  const segments = suffix ? suffix.split('/').map(segment => segment.replaceAll('~', '~0').replaceAll('/', '~1')) : [];
  let parent!: ItemView, parentPath!: string;
  for (let length = segments.length; length >= 0; length--) {
    parentPath = [state.parentPath, ...segments.slice(0, length)].join('/');
    try { parent = dependencies.folder(parentPath); break; }
    catch (error) { if (!dependencies.directImport || length === 0 || error.code !== ITEM_NOT_FOUND) throw error; }
  }
  if (parent.kind !== 'folder' || !sameId(parent.rootId, state.rootId)) throw new Error(`${parentPath} is not a folder in the synced Goodnotes library.`);
  const candidates = dependencies.documents(parent.id);
  const title = importTitle(path);
  if (candidates.some(doc => normalized(doc.name) === normalized(title) || doc.backgroundHash === hash || doc.backgroundHashes?.includes(hash!))) {
    throw new Error('A matching notebook already exists. Link it instead of importing another copy.');
  }
  const similar = dependencies.directImport && similarNotebook(title, pdf.firstPageText, candidates, doc => dependencies.notebookText?.(doc));
  if (similar) throw new Error(`The folder already has a similar notebook (${similar.name}). Import or link it by hand.`);
  // Goodnotes can still keep a source PDF in iCloud. It cannot be this PDF if the notebook uses a later page.
  const unchecked = dependencies.directImport && candidates.find(doc =>
    doc.uncheckedBackgrounds?.some(background => background.lastSourcePage! <= pdf.pageCount));
  if (unchecked) throw new Error(`The notebook ${unchecked.name} may already contain this PDF, but its source is not on this Mac. Open that notebook in Goodnotes to download it.`);
  const request: ImportRequest = { path, hash: hash!, pageCount: pdf.pageCount, parentId: parent.id, beforeIds: candidates.map(doc => doc.id),
    requested: new Date().toISOString(), status: 'requested' };
  // The vault file can change until the batch is written. A direct import reads only this checked copy.
  let source = target;
  if (dependencies.directImport) {
    const bytes = readFileSync(target);
    if (digest(bytes) !== hash) throw new Error('The PDF changed before import.');
    source = cachePDF(directory, bytes, () => pdf).path;
  }
  return { request, source, title, parent, parentPath, pages: pdf.pages };
}

const importTitle = (path: string) => basename(path).slice(0, -4).normalize('NFC');

// Two imports into one folder must differ in title and in content. Goodnotes backups are named by title,
// and handwriting in two copies of one PDF cannot be combined later.
const sameImport = (left: ImportRequest, right: ImportRequest) => sameId(left.parentId, right.parentId) &&
  (left.hash === right.hash || normalized(importTitle(left.path)) === normalized(importTitle(right.path)));

/**
 * Writes several vault PDFs into the stopped library in one batch. Goodnotes applies all of them on its next start,
 * so a batch avoids waiting for an app start between notebooks. Returns one result per path.
 */
export function startDirectImports(profile: Profile, paths: string[], dependencies: SyncDependencies): SyncResult[] {
  const { directory, state } = profile;
  dependencies.checkParent(state);
  const results: SyncResult[] = [], checked: ReturnType<typeof prepareImport>[] = [];
  for (const path of paths) {
    try {
      const item = prepareImport(profile, path, dependencies);
      if (checked.some(other => normalized(other.request.path) === normalized(path))) continue;
      checked.push(item);
    } catch (error) {
      results.push({ action: 'import-hold', path, reason: error.message, ...(error.untilChanged && { untilChanged: true }) });
    }
  }
  // Hold every copy of a conflict. The user decides which one to keep.
  const requests = [...state.imports, ...checked.map(item => item.request)];
  const prepared = checked.filter(({ request }) => {
    const other = requests.find(item => item !== request && sameImport(item, request));
    if (other) results.push({ action: 'import-hold', path: request.path,
      reason: `${other.path} has the same title or content and goes to the same Goodnotes folder. Rename or remove one of them.` });
    return !other;
  });
  if (!prepared.length) return results;
  // A request reaches the disk only together with its planned IDs. Without a saved request, nothing was sent.
  const record = () => {
    for (const { request } of prepared) if (!state.imports.includes(request)) state.imports.push(request);
    saveSync(directory, state);
  };
  let written: DirectImportResult[];
  try {
    const notebooks = prepared.map(({ request, source, title, parent, pages }) => ({ pdf: source, hash: request.hash, name: title, parent, pages: pages! }));
    written = dependencies.directImport!(notebooks, plans => {
      prepared.forEach(({ request }, index) => Object.assign(request, {
        direct: true, status: 'delivery-uncertain', documentId: plans[index].documentId, attachmentFile: plans[index].attachmentFile,
      }));
      record();
    });
  } catch (error) {
    const requests = new Set(prepared.map(item => item.request));
    try {
      if (error.notWritten) {
        state.imports = state.imports.filter(item => !requests.has(item));
        saveSync(directory, state);
      } else {
        for (const request of requests) request.status = 'delivery-uncertain';
        record();
      }
    } catch (failure) { error.message += ` The sync state could not be saved: ${failure.message} If sync status still lists the import, use sync release.`; }
    error.results = results;
    throw error;
  }
  prepared.forEach(({ request, parentPath }, index) => {
    Object.assign(request, { status: 'written', direct: true, documentId: written[index].documentId });
    results.push({ action: 'direct-import-written', path: request.path, destination: parentPath, documentId: written[index].documentId });
  });
  record();
  return results;
}

export function startPDFImport(profile: Profile, path: string, dependencies: SyncDependencies): SyncResult {
  const { directory, state } = profile;
  if (dependencies.directImport) {
    const [result] = startDirectImports(profile, [path], dependencies);
    if (result.action === 'import-hold') throw new Error(result.reason);
    return { ...result, unattended: true,
      detail: 'Goodnotes applies and uploads the notebook on its next start. sync run then verifies and links it.' };
  }
  dependencies.checkParent(state);
  const { request, source, parentPath } = prepareImport(profile, path, dependencies);
  const other = state.imports.find(item => sameImport(item, request));
  if (other) throw new Error(`The pending import of ${other.path} has the same title or content and goes to the same Goodnotes folder.`);
  state.imports.push(request);
  saveSync(directory, state);
  try { dependencies.requestImport(source); }
  catch (error) { request.status = 'delivery-uncertain'; saveSync(directory, state); throw error; }
  return { action: 'import-dialog-requested', path, destination: parentPath, unattended: false,
    detail: 'Complete the normal Goodnotes import dialog. sync run verifies the new ID and exact background before linking. Never blindly retry an uncertain request.' };
}

/**
 * Ends a direct import that sync cannot finish by itself: the library has no trace of it, or the user deleted
 * the notebook in Goodnotes. It never deletes a file. An import that was written stays pending: Goodnotes
 * applies it on its next start, and a later run links it.
 */
export function releaseImport(profile: Profile, path: string, dependencies: SyncDependencies): SyncResult {
  const { directory, state } = profile;
  const request = state.imports.find(item => normalized(item.path) === normalized(path));
  if (!request) throw new Error('This PDF has no pending import.');
  const { documentId } = request;
  if (!request.direct || !documentId) throw new Error('This request has no saved document ID, so the CLI cannot prove that Goodnotes did not receive it. Look for the notebook in Goodnotes. If it is missing, import the PDF there by hand. Then sync run links it.');
  const release = (action: string, detail: string) => {
    state.imports = state.imports.filter(item => item !== request);
    saveSync(directory, state);
    return { action, path: request.path, documentId, detail };
  };
  const { state: known } = dependencies.document(documentId);
  if (known === 'deleted') {
    return release('deleted-import-closed', 'The notebook was deleted in Goodnotes, so the PDF can be imported again. An automatic import rule does this in its next cycle. Move the PDF out of the rule first if you do not want this.');
  }
  if (known !== 'unavailable') throw new Error(`Goodnotes has the notebook ${documentId}. Use sync run to link it. If its vault PDF has changed, use sync link.`);
  if (request.status !== 'delivery-uncertain') throw new Error('This import was written. Open Goodnotes once, then use sync run.');
  if (dependencies.hasDocumentEvents!(documentId)) {
    throw new Error(`Goodnotes received the notebook ${documentId}, but it is not visible. Open Goodnotes once, then use sync run to link it. If its folder is in the trash, restore the folder or delete the notebook itself.`);
  }
  return { ...release('import-released', 'The library has no event of this notebook, so the PDF can be imported again. An unused attachment copy was kept if it exists.'),
    unusedAttachment: request.attachmentFile };
}

export function reconcilePDFImports(profile: Profile, dependencies: SyncDependencies): SyncResult[] {
  const { directory, state } = profile;
  const results: SyncResult[] = [];
  for (const request of [...state.imports]) {
    if (request.direct && request.documentId && dependencies.document(request.documentId).state === 'deleted') {
      // The write is known to have arrived, so it no longer blocks other imports. This PDF is not imported again by itself.
      if (request.status !== 'deleted') { request.status = 'deleted'; saveSync(directory, state); }
      results.push({ action: 'hold', path: request.path, reason: 'You deleted this imported notebook in Goodnotes. Use sync release if you want to import the PDF again.' });
      continue;
    }
    const changed = fileHash(childPath(state.vault, request.path)) !== request.hash;
    const known = new Set(request.beforeIds.map(id => id.toUpperCase()));
    const candidates = dependencies.documents(request.parentId).filter(doc => !known.has(doc.id.toUpperCase()) &&
      (!request.documentId || sameId(doc.id, request.documentId)) &&
      doc.backgroundHash === request.hash && doc.pageCount === request.pageCount && !state.bindings.some(binding => sameId(binding.documentId, doc.id)));
    if (changed) {
      const applied = request.direct && candidates.length === 1;
      // Goodnotes has this import, so it no longer blocks other imports. The user links it after a review.
      if (applied && request.status !== 'applied') { request.status = 'applied'; saveSync(directory, state); }
      results.push({ action: 'hold', path: request.path, reason: 'The source PDF changed after its import request.' +
        (applied ? ` Goodnotes has the earlier version as ${candidates[0].id}. Compare both, then use sync link.` : '') });
      continue;
    }
    if (candidates.length !== 1) { results.push({ action: 'waiting-import-confirmation', path: request.path, matches: candidates.length }); continue; }
    const [document] = candidates;
    bindPDF(profile, { path: request.path, documentId: document.id, backup: document.path.slice(1) + '.pdf' }, dependencies);
    results.push({ action: 'import-verified', path: request.path, documentId: document.id });
  }
  return results;
}
