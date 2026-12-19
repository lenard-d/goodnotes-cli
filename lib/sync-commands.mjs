import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { requestImport } from './app.mjs';
import { directImport } from './direct-import.mjs';
import { Library } from './library.mjs';
import { bindPDF, planPDFSync, reconcilePDFImports, relinkPDF, runPDFSync, startDirectImports, startPDFImport } from './pdf-sync.mjs';
import { discoverPDFs } from './sync-discovery.mjs';
import { followVaultRenames } from './sync-renames.mjs';
import { atomicWrite, childPath, digest, pdfValidator } from './sync-files.mjs';
import { initSync, withSync } from './sync-store.mjs';
import { fetchPDFBackups, readConnection } from './sync-webdav.mjs';

function readLibrary(store, callback) {
  const library = new Library(join(store, 'Databases/projection.sqlite'));
  try { return callback(library); } finally { library.close(); }
}

export function syncDependencies(profile, context) {
  const { store, app } = context;
  const describe = (library, id) => {
    const document = library.documentState(id);
    if (document.state !== 'active') return document;
    const sources = [...new Set(document.backgrounds.map(background => background.path))];
    document.backgroundHashes = [...new Set(document.backgrounds.filter(background => background.available).flatMap(background => {
      try { return [digest(readFileSync(childPath(join(store, 'Attachments'), background.path)))]; }
      catch { return []; }
    }))];
    document.backgroundHash = sources.length === 1 && document.backgroundHashes.length === 1 ? document.backgroundHashes[0] : null;
    return document;
  };
  let validate;
  return {
    validate: path => (validate ??= pdfValidator(profile.directory))(path), now: Date.now,
    document: id => readLibrary(store, library => describe(library, id)),
    folder: selector => readLibrary(store, library => library.info(selector)),
    documents: parentId => readLibrary(store, library => library.list(parentId).filter(item => item.kind === 'document' && item.documentType === 0)
      .map(item => describe(library, item.id))),
    descendants: parentId => readLibrary(store, library => {
      const walk = id => library.list(id).flatMap(item => item.kind === 'folder' ? walk(item.id) :
        item.documentType === 0 ? [describe(library, item.id)] : []);
      return walk(parentId);
    }),
    checkParent(state) {
      const parent = readLibrary(store, library => library.info(state.parentId));
      if (parent.kind !== 'folder' || parent.path !== state.parentPath || parent.rootId.toUpperCase() !== state.rootId.toUpperCase()) {
        throw new Error('The configured Goodnotes folder is unavailable, moved, or in a different library root.');
      }
    },
    requestImport: file => requestImport(app, file),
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

// Direct writes need the app's RocksDB library and a stopped Goodnotes.
function directDependency(context) {
  const rocks = join(context.app, 'Contents/Frameworks/RocksDB.framework/Versions/A/RocksDB');
  return notebooks => directImport({ library: context.store, rocks, notebooks });
}

/** Selects unlinked vault PDFs below one of the include prefixes, skipping names that contain an exclude word. */
export function selectPendingImports(paths, scope, include = [], exclude = []) {
  const lower = value => value.normalize('NFC').toLowerCase();
  const prefixes = include.map(prefix => lower(scope + '/' + prefix.replace(/^\/+|\/+$/g, '') + '/'));
  return paths.filter(path => (!prefixes.length || prefixes.some(prefix => lower(path).startsWith(prefix))) &&
    !exclude.some(word => lower(path.split('/').at(-1)).includes(lower(word))));
}

export async function syncCommand(args, options, context) {
  const [action, path, file] = args;
  const counts = { init: 2, status: 2, plan: 2, run: 2, watch: 2, fetch: 2, discover: 2, link: 3, relink: 3, import: 3, 'import-pending': 2 };
  if (!(action in counts) || args.length !== counts[action]) throw new Error('Use sync init|status|plan|run|watch|fetch|discover|link|relink|import|import-pending. Run --help.');
  if (action === 'import-pending' && !options.direct) throw new Error('sync import-pending requires --direct.');
  if (options.runtime || options.root || options.identity) throw new Error('Sync reads the selected local library. Omit --runtime, --root and --identity.');
  if (action === 'init') {
    if (![options.vault, options.scope, options.inbox, options.parent].every(Boolean)) throw new Error('sync init requires --vault, --scope, --inbox and --parent.');
    const parent = readLibrary(context.store, library => library.info(options.parent));
    return initSync(path, options, parent);
  }
  const cycle = () => withSync(path, async profile => {
    const dependencies = syncDependencies(profile, context);
    if (action === 'status') return { directory: profile.directory, scope: profile.state.scope,
      bindings: profile.state.bindings, imports: profile.state.imports, pending: profile.state.pending ?? null };
    if (action === 'plan') return planPDFSync(profile, dependencies);
    if (action === 'discover') return { discovery: discoverPDFs(profile, dependencies) };
    if (action === 'link' || action === 'relink') {
      if (!options.document || !options.backup) throw new Error('sync link requires --document UUID and --backup RELATIVE.pdf.');
      return (action === 'link' ? bindPDF : relinkPDF)(profile, { path: file, documentId: options.document,
        backup: options.backup, acceptGoodnotes: options['accept-goodnotes'] ?? false }, dependencies);
    }
    if (options.direct) dependencies.directImport = directDependency(context);
    if (action === 'import') return startPDFImport(profile, file, dependencies);
    if (action === 'import-pending') {
      const pending = planPDFSync(profile, dependencies).entries.filter(entry => entry.action === 'needs-import-or-link').map(entry => entry.path);
      const selected = selectPendingImports(pending, profile.state.scope, options.include, options.exclude);
      try { return { imports: startDirectImports(profile, selected, dependencies) }; }
      catch (error) { return { imports: [...(error.results ?? []), { action: 'import-hold', reason: error.message, written: !error.notWritten }] }; }
    }
    dependencies.checkParent(profile.state);
    const imports = reconcilePDFImports(profile, dependencies);
    const renames = followVaultRenames(profile);
    const discovery = profile.state.autoDiscover ? discoverPDFs(profile, dependencies) : [];
    let transfers = [];
    if (options.connection) {
      transfers = await fetchPDFBackups(profile, readConnection(resolve(options.connection)), { validate: dependencies.validate });
      dependencies.availableBackups = new Set(transfers.filter(entry => entry.action === 'downloaded').map(entry => entry.path));
    }
    else if (action === 'fetch') throw new Error('sync fetch requires --connection with the private WebDAV login file.');
    if (action === 'fetch') return { imports, renames, discovery, transfers };
    return { imports, renames, discovery, transfers, ...runPDFSync(profile, dependencies) };
  });
  if (action !== 'watch') return cycle();
  const interval = Number(options.interval ?? 60);
  if (!Number.isSafeInteger(interval) || interval < 10 || interval > 3600) throw new Error('Use an interval of 10 to 3600 seconds.');
  let stopped = false, wake;
  const stop = () => { stopped = true; wake?.(); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  try {
    do {
      const started = Date.now();
      let report;
      try { report = { at: new Date().toISOString(), ok: true, ...await cycle(), durationMs: Date.now() - started }; }
      catch (error) { report = { at: new Date().toISOString(), ok: false, error: error.message, durationMs: Date.now() - started }; }
      atomicWrite(join(resolve(path), 'last-run.json'), JSON.stringify(report, null, 2) + '\n');
      console.log(JSON.stringify(report));
      if (!stopped) await new Promise(resolveWait => {
        const timer = setTimeout(resolveWait, Math.max(0, interval * 1000 - (Date.now() - started)));
        wake = () => { clearTimeout(timer); resolveWait(); };
      });
    } while (!stopped);
  } finally { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
  return { stopped: true };
}
