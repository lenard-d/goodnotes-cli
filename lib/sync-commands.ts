import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, truncateSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { warnAboutOldNotes } from './sync-freshness.ts';
import { requestImport } from './app.ts';
import { directImport, formatKey, hasDocumentEvents, libraryInUse, UNSUPPORTED_FORMAT, unsupportedReason } from './direct-import.ts';
import { Library, type Background, type TreeItem } from './library.ts';
import { bindPDF, planPDFSync, reconcilePDFImports, releaseImport, relinkPDF, runPDFSync, startDirectImports, startPDFImport } from './pdf-sync.ts';
import { discoverPDFs } from './sync-discovery.ts';
import { followGoodnotesMoves, followVaultRenames } from './sync-renames.ts';
import { atomicWrite, childPath, digest, fileHash, listPDFs, pdfValidator } from './sync-files.ts';
import { failureAlert, formatAlert, syncFailure } from './sync-alerts.ts';
import { initSync, saveSync, withSync } from './sync-store.ts';
import { settleOperations } from './pdf-sync.ts';
import { fetchPDFBackups, readConnection } from './sync-webdav.ts';
import { refreshTextNotes, textNotesCommand } from './text-notes.ts';
import type { ActiveDocument, ImportFormat, Profile, SyncContext, SyncDependencies, SyncDocument, SyncOptions, SyncResult, Validate, WatchReport } from './sync-types.ts';

type DirectImport = NonNullable<SyncDependencies['directImport']>;
/** What an automatic import needs from the installed app. Tests replace it. */
export interface ImportAccess { inUse(): boolean; writer: DirectImport; format?: { version: string; key(): string; reason(): string | null } }

function readLibrary<Result>(store: string, callback: (library: Library) => Result): Result {
  const library = new Library(join(store, 'Databases/projection.sqlite'));
  try { return callback(library); } finally { library.close(); }
}

export function syncDependencies(profile: Profile, context: SyncContext): SyncDependencies {
  const { store, app } = context;
  const describe = (library: Library, id: string): SyncDocument => {
    const document = library.documentState(id);
    if (document.state !== 'active') return document;
    const sources = [...new Set(document.backgrounds.map(background => background.path))];
    // Only new imports and links compare source bytes. The files can be large, so they are read on first use.
    let compared: { hashes: string[]; unchecked: Background[] } | undefined;
    const compare = () => {
      if (compared) return compared;
      compared = { hashes: [], unchecked: [] };
      for (const background of document.backgrounds) {
        try {
          if (!background.available) throw new Error('This attachment is not on this Mac.');
          const hash = digest(readFileSync(childPath(join(store, 'Attachments'), background.path)));
          if (!compared.hashes.includes(hash)) compared.hashes.push(hash);
        } catch { compared.unchecked.push(background); }
      }
      return compared;
    };
    return Object.defineProperties(document, {
      backgroundHashes: { get: () => compare().hashes },
      uncheckedBackgrounds: { get: () => compare().unchecked },
      backgroundHash: { get: () => sources.length === 1 && compare().hashes.length === 1 ? compared!.hashes[0] : null },
    });
  };
  let validate: Validate | undefined;
  return {
    validate: path => (validate ??= pdfValidator(profile.directory))(path),
    // Milliseconds of the system's monotonic clock. All processes share it and nobody can set it. It starts
    // again at a reboot, so a saved time can only make the measured wait shorter than the real one.
    now: () => Number(process.hrtime.bigint() / 1_000_000n),
    document: id => readLibrary(store, library => describe(library, id)),
    folder: selector => readLibrary(store, library => library.folder(selector)),
    documents: parentId => readLibrary(store, library => library.list(parentId).filter(item => item.kind === 'document' && item.documentType === 0)
      .map(item => describe(library, item.id) as ActiveDocument)),
    descendants: parentId => readLibrary(store, library => {
      const walk = (id: string): ActiveDocument[] => library.list(id).flatMap(item => item.kind === 'folder' ? walk(item.id) :
        item.documentType === 0 ? [describe(library, item.id) as ActiveDocument] : []);
      return walk(parentId);
    }),
    // Every PDF notebook in the library with its ID and path. Reads no attachments.
    notebooks: () => readLibrary(store, library => {
      const walk = (items: TreeItem[]): TreeItem[] => items.flatMap(item => item.kind === 'folder' ? walk(item.children ?? []) : item.documentType === 0 ? [item] : []);
      return walk(library.tree('/', Infinity)).filter(item => item.rootId?.toUpperCase() === profile.state.rootId.toUpperCase());
    }),
    checkParent(state) {
      const parent = readLibrary(store, library => library.info(state.parentId));
      if (parent.kind !== 'folder' || parent.path !== state.parentPath || parent.rootId.toUpperCase() !== state.rootId.toUpperCase()) {
        throw new Error('The configured Goodnotes folder is unavailable, moved, or in a different library root.');
      }
    },
    requestImport: file => requestImport(app, file),
    itemInfo: id => readLibrary(store, library => library.info(id)),
    // First page texts of every local PDF attachment that a notebook uses from its page 1.
    notebookText(document) {
      const paths = new Set((document.backgrounds ?? []).filter(background => background.available && background.firstSourcePage === 1)
        .map(background => background.path));
      return [...paths].flatMap(path => {
        try { return [(validate ??= pdfValidator(profile.directory))(childPath(join(store, 'Attachments'), path)).firstPageText ?? '']; }
        catch { return []; }
      });
    },
  };
}

const rocksPath = (context: SyncContext) => join(context.app, 'Contents/Frameworks/RocksDB.framework/Versions/A/RocksDB');

// Direct writes need the app's RocksDB library and a stopped Goodnotes.
function directDependency(context: SyncContext): DirectImport {
  const rocks = rocksPath(context);
  return (notebooks, onPlan) => directImport({ library: context.store, rocks, notebooks, onPlan });
}

/** Selects unlinked vault PDFs below one of the include prefixes, skipping names that contain an exclude word. */
export function selectPendingImports(paths: string[], scope: string, include: string[] = [], exclude: string[] = []): string[] {
  const lower = (value: string) => value.normalize('NFC').toLowerCase();
  const prefixes = include.map(prefix => prefix.replace(/^\/+|\/+$/g, '')).map(prefix => lower(scope + '/' + (prefix ? prefix + '/' : '')));
  return paths.filter(path => (!prefixes.length || prefixes.some(prefix => lower(path).startsWith(prefix))) &&
    !exclude.some(word => lower(path.split('/').at(-1)!).includes(lower(word))));
}

// The version of the installed app, and a check whether direct writes support its data format.
function formatDependency(context: SyncContext) {
  let version = 'unknown';
  try { version = execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', join(context.app, 'Contents/Info.plist')], { encoding: 'utf8' }).trim(); } catch {}
  return { version, key: () => formatKey(context.store, version), reason: () => unsupportedReason({ library: context.store, rocks: rocksPath(context) }) };
}

/**
 * Checks the data format after each Goodnotes session, also when no PDF waits, so that the user hears about a stop
 * soon after an update and not only with the next PDF. Returns the reason for a stop, or null. An error in the check
 * keeps the last answer. Every write checks the format again by itself.
 */
function checkFormat(profile: Profile, io: ImportAccess): string | null {
  const { state } = profile;
  if (!io.format) return null;
  try {
    const key = io.format.key();
    if (state.importFormat?.key !== key && !io.inUse()) {
      const reason = io.format.reason();
      state.importFormat = { key, goodnotes: io.format.version, supported: !reason, ...(reason && { reason }) };
      saveSync(profile.directory, state);
    }
  } catch {}
  return state.importFormat?.reason ?? null;
}

const HOLD_RETRY = 10 * 60 * 1000;

/**
 * Imports new vault PDFs that match the saved rule while Goodnotes is closed.
 * A held PDF stays in every report. A reason inside the file, such as an unsupported page rotation, holds it until the file changes.
 * Every other reason can go away, so the PDF is checked again after ten minutes or together with the next new PDF.
 */
export function autoImport(profile: Profile, dependencies: SyncDependencies, io: ImportAccess): SyncResult[] {
  const { state } = profile;
  const rule = state.autoImport;
  if (!rule || state.pending) return [];
  const unsupported = checkFormat(profile, io);
  if (unsupported) return [{ action: 'import-hold', reason: unsupported, unsupportedFormat: true }];
  if (state.imports.some(request => request.direct && request.status === 'delivery-uncertain')) {
    return [{ action: 'auto-import-waiting', reason: 'An import is unconfirmed. Open and close Goodnotes, then run sync run. If the notebook is missing, use sync release.' }];
  }
  if (state.imports.some(request => request.direct && request.status === 'written')) {
    return [{ action: 'auto-import-waiting', reason: 'Open Goodnotes once so it applies the previous direct imports.' }];
  }
  const lower = (value: string) => value.normalize('NFC').toLowerCase();
  const managed = new Set([...state.bindings, ...state.imports].map(entry => lower(entry.path)));
  const holds = state.importHolds ?? {};
  const unmanaged = listPDFs(state.vault, state.scope).filter(path => !managed.has(lower(path)));
  const selected = selectPendingImports(unmanaged, state.scope, rule.include, rule.exclude);
  const now = dependencies.now();
  const held = selected.filter(path => holds[path]?.hash && holds[path].hash === fileHash(childPath(state.vault, path)));
  const waiting = held.filter(path => holds[path].untilChanged || now >= holds[path].since && now - holds[path].since < HOLD_RETRY);
  const report = (paths: string[]): SyncResult[] => paths.map(path => ({ action: 'import-hold', path, reason: holds[path].reason }));
  if (waiting.length === selected.length) return report(waiting);
  // A new PDF can be a copy of a held one, so all of them are checked together.
  const fixed = waiting.filter(path => holds[path].untilChanged);
  const candidates = selected.filter(path => !fixed.includes(path));
  if (io.inUse()) return [{ action: 'auto-import-deferred', count: candidates.length, reason: 'Goodnotes is open.' }, ...report(waiting)];
  dependencies.directImport = io.writer;
  let results: SyncResult[];
  try { results = startDirectImports(profile, candidates, dependencies); }
  catch (error) { results = [...(error.results ?? []), { action: 'import-hold', reason: error.message, ...(error.code === UNSUPPORTED_FORMAT && { unsupportedFormat: true }) }]; }
  finally { delete dependencies.directImport; }
  state.importHolds = Object.fromEntries([...fixed.map(path => [path, holds[path]]),
    ...results.filter(result => result.action === 'import-hold' && result.path).map(({ path, reason, untilChanged }) =>
      [path!, { hash: fileHash(childPath(state.vault, path!)), reason: reason!, since: now, ...(untilChanged && { untilChanged }) }])]);
  saveSync(profile.directory, state);
  return [...results, ...report(fixed)];
}

/**
 * Saves the report of a watch cycle and returns it. If it cannot be saved, for example on a full disk, the cycle
 * counts as failed. The report of an earlier cycle is then removed, because it could still show a success.
 */
function saveReport(file: string, report: WatchReport): WatchReport {
  try { atomicWrite(file, JSON.stringify(report, null, 2) + '\n'); return report; }
  catch (error) {
    let stale = '';
    // Neither step needs free space for new contents. An empty file also shows no success.
    try { rmSync(file, { force: true }); }
    catch { try { truncateSync(file); } catch { stale = ' It still has the report of an earlier cycle.'; } }
    return { ...report, ok: false, error: [report.error, `Cannot save last-run.json: ${error.message}.${stale}`].filter(Boolean).join(' ') };
  }
}

export async function syncCommand(args: string[], options: SyncOptions, context: SyncContext): Promise<any> {
  if (args[0] === 'notes') return textNotesCommand(args, options, context);
  const [action, path, file] = args;
  const counts: Record<string, number> = { init: 2, status: 2, plan: 2, run: 2, watch: 2, fetch: 2, discover: 2, link: 3, relink: 3, import: 3, release: 3, 'import-pending': 2, 'auto-import': 2 };
  if (!(action in counts) || args.length !== counts[action]) throw new Error('Use sync init|status|plan|run|watch|fetch|discover|link|relink|import|release|import-pending|auto-import. Run --help.');
  if (action === 'import-pending' && !options.direct) throw new Error('sync import-pending requires --direct.');
  if (options.runtime || options.root || options.identity) throw new Error('Sync reads the selected local library. Omit --runtime, --root and --identity.');
  if (action === 'init') {
    if (![options.vault, options.scope, options.inbox, options.parent].every(Boolean)) throw new Error('sync init requires --vault, --scope, --inbox and --parent.');
    const parent = readLibrary(context.store, library => library.info(options.parent!));
    return initSync(path, options, parent);
  }
  // Adds the failure summary to commands that transfer or import. The caller turns it into an exit code or an alert.
  const withFailure = (profile: Profile, result: Parameters<typeof syncFailure>[0] & Record<string, unknown>) => {
    const uncertainImports = profile.state.imports.filter(request => request.status === 'delivery-uncertain').length;
    const failure = syncFailure({ ...result, uncertainImports });
    return failure ? { ...result, failure } : result;
  };
  const cycle = () => withSync(path, async (profile): Promise<any> => {
    const dependencies = syncDependencies(profile, context);
    if (action === 'status') return { directory: profile.directory, scope: profile.state.scope, autoImport: profile.state.autoImport ?? null,
      bindings: profile.state.bindings, imports: profile.state.imports, pending: profile.state.pending ?? null };
    if (action === 'plan') return planPDFSync(profile, dependencies);
    if (action === 'discover') return { discovery: discoverPDFs(profile, dependencies) };
    if (action === 'link' || action === 'relink') {
      if (!options.document || !options.backup) throw new Error('sync link requires --document UUID and --backup RELATIVE.pdf.');
      return (action === 'link' ? bindPDF : relinkPDF)(profile, { path: file, documentId: options.document,
        backup: options.backup, reviewedBackup: true, acceptGoodnotes: options['accept-goodnotes'] ?? false }, dependencies);
    }
    if (action === 'release') return releaseImport(profile, file, { ...dependencies,
      hasDocumentEvents: documentId => hasDocumentEvents({ library: context.store, rocks: rocksPath(context), documentId }) });
    if (action === 'auto-import') {
      if (options.off) delete profile.state.autoImport;
      else if (!options.include?.length) throw new Error('sync auto-import needs at least one --include folder, or --off.');
      else profile.state.autoImport = { include: options.include, exclude: options.exclude ?? [] };
      delete profile.state.importHolds;
      saveSync(profile.directory, profile.state);
      return { autoImport: profile.state.autoImport ?? null };
    }
    if (options.direct) dependencies.directImport = directDependency(context);
    if (action === 'import') return startPDFImport(profile, file, dependencies);
    if (action === 'import-pending') {
      const pending = planPDFSync(profile, dependencies).entries.filter(entry => entry.action === 'needs-import-or-link').map(entry => entry.path!);
      const selected = selectPendingImports(pending, profile.state.scope, options.include, options.exclude);
      try { return withFailure(profile, { imports: startDirectImports(profile, selected, dependencies) }); }
      catch (error) { return withFailure(profile, { imports: [...(error.results ?? []), { action: 'import-hold', reason: error.message, written: !error.notWritten }] }); }
    }
    // Before any Goodnotes or network access, so that no error there keeps a PDF hidden.
    dependencies.settled = settleOperations(profile);
    dependencies.checkParent(profile.state);
    const imports = reconcilePDFImports(profile, dependencies);
    const renames = [...followVaultRenames(profile), ...followGoodnotesMoves(profile, dependencies)];
    const discovery = profile.state.autoDiscover ? discoverPDFs(profile, dependencies) : [];
    const automatic = action === 'fetch' ? [] : autoImport(profile, dependencies,
      { inUse: () => libraryInUse(context.store), writer: directDependency(context), format: formatDependency(context) });
    const { key, ...importFormat } = profile.state.autoImport && profile.state.importFormat || {} as Partial<ImportFormat>;
    let transfers: SyncResult[] = [];
    if (options.connection) {
      transfers = await fetchPDFBackups(profile, readConnection(resolve(options.connection)), { validate: dependencies.validate });
      dependencies.availableBackups = new Set(transfers.filter(entry => entry.action === 'downloaded').map(entry => entry.path));
    }
    else if (action === 'fetch') throw new Error('sync fetch requires --connection with the private WebDAV login file.');
    if (action === 'fetch') return withFailure(profile, { imports, renames, discovery, transfers });
    return withFailure(profile, { imports, renames, discovery, autoImports: automatic, ...(key && { importFormat }), transfers, ...runPDFSync(profile, dependencies) });
  });
  if (action === 'run') {
    const result = await cycle(), textNotes = await refreshTextNotes(path, context);
    return textNotes ? { ...result, textNotes } : result;
  }
  if (action !== 'watch') return cycle();
  const interval = Number(options.interval ?? 60);
  if (!Number.isSafeInteger(interval) || interval < 10 || interval > 3600) throw new Error('Use an interval of 10 to 3600 seconds.');
  let stopped = false, wake: (() => void) | undefined;
  const stop = () => { stopped = true; wake?.(); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  try {
    const alert = context.alert ?? failureAlert(), importAlert = context.importAlert ?? formatAlert();
    do {
      const started = Date.now();
      let report: WatchReport;
      try {
        const { failure, ...result } = await cycle();
        report = { at: new Date().toISOString(), ok: !failure, ...(failure && { error: failure }), ...result, durationMs: Date.now() - started };
      }
      catch (error) { report = { at: new Date().toISOString(), ok: false, error: error.message, durationMs: Date.now() - started }; }
      report = saveReport(join(resolve(path), 'last-run.json'), report);
      console.log(JSON.stringify(report));
      const freshness = await warnAboutOldNotes(path, report, context);
      if (freshness) console.log(JSON.stringify({ freshness }));
      alert(report);
      importAlert(report);
      const textNotes = stopped ? null : await refreshTextNotes(path, context);
      if (textNotes) console.log(JSON.stringify({ textNotes }));
      if (!stopped) await new Promise<void>(resolveWait => {
        const timer = setTimeout(resolveWait, Math.max(0, interval * 1000 - (Date.now() - started)));
        wake = () => { clearTimeout(timer); resolveWait(); };
      });
    } while (!stopped);
  } finally { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
  return { stopped: true };
}
