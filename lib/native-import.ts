import { createHash } from 'node:crypto';
import { constants, copyFileSync, lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, extname, isAbsolute, join, relative } from 'node:path';
import { openReadOnly } from './library.ts';
import { archiveImportInfo } from './archive.ts';
import { ItemState, type Destination } from './item-state.ts';
import { writeItemPlan } from './items.ts';
import { replayNativeLab, runNativeOperation, type NativeRuntime } from './lab-native.ts';
import { Library, type ItemInfo } from './library.ts';
import { pdfInfo } from './native-files.ts';
import { run } from './native.ts';
import { title } from './plan.ts';

type Snapshot = Record<string, Map<unknown, string>>;
interface Expected { pageCount: number; hashes: string[] }
interface Attachment { id: string; sha256: string }
interface Imported { item: ItemInfo; attachments: Attachment[] }

const hashFile = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const rocksPath = (runtime: NativeRuntime) => join(runtime.app, 'Contents/Frameworks/RocksDB.framework/Versions/A/RocksDB');
const queries = {
  folders: 'id,name,position,deleted,favourited,color,symbol,folder_type',
  documents: 'id,name,position,deleted,document_type,passwordProtected',
  folder_to_folder_items: 'id,item_id,item_type,parent_folder_id,root_folder_id,item_name,item_position,deleted',
  pages: 'id,document_id,template_id,position,deleted,lww_rotation',
  templates: 'id,document_id,attachment_id,page_number,size_width,size_height',
  attachments: 'id,document_id,path,available',
};

function projectionSnapshot(library: string): Snapshot {
  const db = openReadOnly(join(library, 'Databases/projection.sqlite'));
  try {
    db.exec('PRAGMA query_only = ON; PRAGMA trusted_schema = OFF; BEGIN');
    return Object.fromEntries(Object.entries(queries).map(([table, columns]) => {
      const statement = db.prepare(`SELECT ${columns} FROM ${table}`);
      statement.setReadBigInts(true);
      return [table, new Map(statement.all().map(row => [row.id, JSON.stringify(row,
        (_, value) => typeof value === 'bigint' ? value.toString() : value)]))];
    }));
  } finally { db.close(); }
}

function assertExistingRows(before: Snapshot, after: Snapshot): void {
  for (const [table, rows] of Object.entries(before)) {
    for (const [id, value] of rows) if (after[table].get(id) !== value) throw new Error(`Import changed existing ${table} content. Keep this test runtime for inspection.`);
  }
}

function attachmentHashes(library: string, document: string): Attachment[] {
  const root = realpathSync(join(library, 'Attachments'));
  const db = openReadOnly(join(library, 'Databases/projection.sqlite'));
  try {
    return db.prepare('SELECT id,path,available FROM attachments WHERE document_id = ?').all(document).map((row: any) => {
      if (!row.available || !row.path || isAbsolute(row.path)) throw new Error('An imported attachment is unavailable locally.');
      const path = realpathSync(join(root, row.path)), child = relative(root, path);
      if (!child || child === '..' || child.startsWith('../') || isAbsolute(child) || !lstatSync(path).isFile()) throw new Error('An imported attachment is outside the test attachment directory.');
      return { id: row.id, sha256: hashFile(path) };
    });
  } finally { db.close(); }
}

function importedNotebook(runtime: NativeRuntime, baseline: Snapshot, parent: Destination, expected: Expected): Imported {
  const after = projectionSnapshot(runtime.library);
  assertExistingRows(baseline, after);
  const added = [...after.documents.keys()].filter(id => !baseline.documents.has(id));
  if (added.length !== 1) throw new Error(`The native import created ${added.length} notebooks; expected one. Do not retry this import without checking the job.`);
  const library = new Library(join(runtime.library, 'Databases/projection.sqlite'));
  try {
    const item = library.info(added[0] as string);
    if (item.kind !== 'document' || item.documentType !== 0 || item.parentId !== parent.id || item.rootId !== parent.rootId || item.pageCount !== expected.pageCount) {
      throw new Error('The imported notebook kind, destination, or page count differs from the request.');
    }
    const actual = attachmentHashes(runtime.library, item.id);
    const hashes = actual.map(attachment => attachment.sha256).sort();
    if (JSON.stringify(hashes) !== JSON.stringify(expected.hashes.toSorted())) throw new Error('Imported attachment bytes differ from the input.');
    return { item, attachments: actual };
  } finally { library.close(); }
}

export async function importNativeFile(runtimePath: string, inputPath: string | undefined, options: { parent?: string; root?: string; blankName?: string } = {}) {
  if (typeof options.parent !== 'string' || !options.parent) throw new Error('Native import requires --parent with an active folder path, folder UUID, or /.');
  const blankName = options.blankName === undefined ? undefined : title(options.blankName);
  const source = blankName === undefined ? realpathSync(inputPath!) : undefined;
  const extension = source ? extname(source).toLowerCase() : '.pdf';
  if (source && (!lstatSync(source).isFile() || !['.pdf', '.goodnotes'].includes(extension))) throw new Error('Native import supports a PDF or a single .goodnotes notebook file.');
  const sourceHash = source && hashFile(source);
  let parent!: Destination, expected!: Expected, archiveSchema: string | undefined, baseline!: Snapshot, imported!: Imported, selectedRuntime!: NativeRuntime, completeSince: number | undefined;
  const result: any = await runNativeOperation(runtimePath, {
    mutation: true,
    prepare(runtime, job) {
      selectedRuntime = runtime;
      const db = openReadOnly(join(runtime.library, 'Databases/projection.sqlite'));
      try { parent = new ItemState(db, runtime.nativeHost!.identity, options.root).destination(options.parent); } finally { db.close(); }
      baseline = projectionSnapshot(runtime.library);
      const input = join(job, source ? basename(source) : 'Blank notebook.pdf');
      if (source) {
        copyFileSync(source, input, constants.COPYFILE_EXCL);
        if (hashFile(input) !== sourceHash || hashFile(source) !== sourceHash) throw new Error('The input changed while it was staged.');
      } else run(join(runtime.directory, 'pdf-tool'), ['blank', input]);
      if (extension === '.pdf') expected = { pageCount: pdfInfo(runtime, input).pageCount, hashes: [hashFile(input)] };
      else {
        const archive = archiveImportInfo(input);
        expected = { pageCount: archive.pageCount, hashes: archive.attachments.map(attachment => attachment.sha256) };
        archiveSchema = archive.schema;
      }
      return { operation: 'import', input, parent: parent.id };
    },
    poll(runtime, job) {
      if (!readFileSync(join(job, 'app.log'), 'utf8').includes('GN CLI submitted native import')) return false;
      const db = openReadOnly(join(runtime.library, 'Databases/projection.sqlite'));
      try {
        const added = db.prepare('SELECT id FROM documents').all().filter(row => !baseline.documents.has(row.id));
        if (!added.length) return false;
        if (added.length > 1) throw new Error('The native importer created more than one notebook. Do not retry without checking this job.');
        const pages = db.prepare('SELECT count(*) AS count FROM pages WHERE document_id = ? AND deleted = 0').get(added[0].id)!.count;
        const pending = db.prepare('SELECT count(*) AS count FROM imports').get()!.count;
        if (pages !== expected.pageCount || pending !== 0) { completeSince = undefined; return false; }
        completeSince ??= Date.now();
        return Date.now() - completeSince >= 2000;
      } finally { db.close(); }
    },
    finish(runtime) {
      imported = importedNotebook(runtime, baseline, parent, expected);
      return { source: source ?? 'one blank A4 PDF page', sourceSHA256: sourceHash, ...(archiveSchema && { archiveSchema }), ...imported,
        attachmentBytesVerified: true, normalAppVerified: false, nativeRestartVerified: false };
    },
  });
  try {
    // Apply a requested blank notebook title through the shared stopped-library writer.
    if (blankName !== undefined && imported.item.name !== blankName) {
      result.rename = writeItemPlan(rocksPath(selectedRuntime), selectedRuntime.library, { identity: selectedRuntime.nativeHost!.identity,
        operations: [{ action: 'rename', item: imported.item.id, name: blankName }] });
    }
    result.restart = await replayNativeLab(runtimePath);
    const library = new Library(join(selectedRuntime.library, 'Databases/projection.sqlite'));
    try {
      result.item = library.info(imported.item.id);
      if (result.item.parentId !== parent.id || result.item.pageCount !== expected.pageCount ||
          (blankName !== undefined && result.item.name !== blankName)) throw new Error('The imported notebook differs after native restart.');
      if (JSON.stringify(attachmentHashes(selectedRuntime.library, imported.item.id)) !== JSON.stringify(imported.attachments)) throw new Error('Imported attachments changed after native restart.');
    } finally { library.close(); }
    result.nativeRestartVerified = true;
    writeFileSync(join(result.job, 'result.json'), JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
    return result;
  } catch (error) {
    throw new Error(`Notebook ${imported.item.id} was imported, but the final check failed: ${error.message} Do not repeat the import. Check ${join(result.job, 'result.json')}.`, { cause: error });
  }
}
