import { homedir } from 'node:os';
import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { appInfo, requestImport } from './lib/app.ts';
import { extractArchiveAttachments, inspectArchive, renameArchive } from './lib/archive.ts';
import { auditEvents } from './lib/event-indexes.ts';
import { eventSchema, eventTypes, history } from './lib/events.ts';
import { exportInk } from './lib/ink.ts';
import { itemCommandPlan } from './lib/item-commands.ts';
import { inspectItem, writeItemPlan } from './lib/items.ts';
import { directItemPlan } from './lib/direct-import.ts';
import { testFolder } from './lib/lab.ts';
import { cloneLabLibrary, labStatus } from './lib/lab-store.ts';
import { prepareNativeLab, replayNativeLab } from './lib/lab-native.ts';
import { Library, type TreeItem } from './lib/library.ts';
import { exportNativePDF } from './lib/native-files.ts';
import { importNativeFile } from './lib/native-import.ts';
import { writeOutlinePlan } from './lib/outlines.ts';
import { inspectPages } from './lib/page-state.ts';
import { writePagePlan } from './lib/pages.ts';
import { syncCommand } from './lib/sync-commands.ts';
import { backupWarningCommand } from './lib/sync-freshness.ts';
import { documentText, searchText, textMarkdown } from './lib/text.ts';
import { serveMCP } from './lib/mcp.ts';
import { testWebLibrary } from './lib/web-lab.ts';

const usage = `Usage: goodnotes <command> [arguments] [options]

Library commands
  roots                             List library roots
  identities                        List local user identities for test setup
  list [FOLDER]                     List children of a folder
  tree [FOLDER] [--depth N]          List items in nested folders
  find QUERY [--limit N]            Search item names
  search QUERY [--in FOLDER]        Find pages with all words in handwriting and text boxes; quote a "phrase"
                                    --candidates 3 also matches other readings of unclear handwriting
  text DOCUMENT [--markdown]        Read recognized handwriting per page; --candidates N shows alternatives
  info ITEM                         Show item and background details
  item-state ITEM                   Read metadata, local favorites, and trash state
  pages DOCUMENT                    List pages and source page numbers
  page-state DOCUMENT               Read page labels, order, rotation, favorites, and trash
  outlines DOCUMENT                 Read outline titles, hierarchy, and page links
  export-original DOCUMENT OUTPUT   Copy the stored PDF background
  export-ink DOCUMENT OUTPUT        Rebuild a PDF with strokes, images, text boxes and shapes; --skip-unsupported omits unknown items
  history ITEM [--raw]              Read events by item path or UUID
  event-types                       Count event tags in the local store
  event-schema                      Show the recovered event field names
  audit-events                      Check event index references

Test library writes
  folder create NAME --parent FOLDER Create a folder
  rename ITEM NAME                  Rename a folder or notebook
  move ITEM --parent FOLDER          Move a folder or notebook
  These commands require --library. Run lab replay to apply the saved events.
  With --direct they write the real library instead; Goodnotes must be closed and applies them on its next start.
  items PLAN.json --direct          Apply a JSON item plan (see lab items) to the real library in one batch

Native test runtime
  export-pdf DOCUMENT OUTPUT.pdf    Export all pages and notes with --runtime DIR
  import FILE --parent FOLDER        Import PDF or .goodnotes with --runtime DIR
  document create NAME --parent FOLDER Create one blank A4 notebook with --runtime DIR

Archive commands
  archive inspect FILE              Read .goodnotes title and contents
  archive rename FILE OUTPUT NAME   Change the title in a new archive
  archive extract FILE DIRECTORY    Copy the original attachments

MCP server
  mcp                               Serve read-only tools over stdio for AI assistants

App commands
  app-info                          Read installed app metadata
  open-import FILE                  Send an import request to macOS

PDF sync
  sync init DIRECTORY               Create private state with --vault --scope --inbox --parent
  sync discover DIRECTORY           Find exact matches and register new Goodnotes PDFs
  sync link DIRECTORY VAULT_FILE    Link an existing PDF with --document UUID --backup RELATIVE.pdf
  sync relink DIRECTORY VAULT_FILE  Verify and replace a binding after a move or Git restoration
  sync plan DIRECTORY               Show proposed work without changing vault files
  sync status DIRECTORY             Read bindings, import requests, and interrupted work
  sync import DIRECTORY VAULT_FILE  Request normal app import; its dialog still needs completion
                                    --direct writes the notebook into the stopped library instead
  sync release DIRECTORY VAULT_FILE  Free an unconfirmed direct import after proof that nothing was written
  sync import-pending DIRECTORY --direct [--include FOLDER]... [--exclude WORD]...
                                    Directly import unlinked vault PDFs; Goodnotes must be closed
  sync auto-import DIRECTORY --include FOLDER... [--exclude WORD]... | --off
                                    Let run and watch import matching new PDFs while Goodnotes is closed
  sync notes DIRECTORY [--folder RELATIVE | --off]
                                    Write recognized handwriting as searchable Markdown notes into the vault
  sync fetch DIRECTORY              Download linked backups with --connection PRIVATE.json
  sync run DIRECTORY                Verify imports and apply stable backups and explicit deletions
  sync watch DIRECTORY              Repeat run; default --interval 60 seconds
  sync backup-warning DIRECTORY [--on | --off]
                                    Let watch warn when handwriting has no backup; off by default
  Files are relative to the vault. Only linked PDFs within --scope can be changed.
  --connection PRIVATE.json adds WebDAV downloads to run/watch. No background job is installed.

Lab commands
  lab prepare DIRECTORY             Copy the app and a stopped library into a native lab
  lab replay DIRECTORY              Start the test app, verify replay, then stop it
  lab clone DIRECTORY               Copy a stopped library into a new test library
  lab status                        Check the test library and app replay counters
  lab outlines PLAN.json            Apply an outline plan to a stopped test library
  lab items PLAN.json               Change folders and documents in a stopped test library
  lab pages PLAN.json               Change pages in a stopped test library
  lab folder DIRECTORY NAME NEWNAME Write and verify test folder events
  lab web DIRECTORY NAME NEWNAME    Run Goodnotes web in an offline test profile

Options
  --json             Return JSON
  --root UUID        Select a library root for reads or a write destination at /
  --library DIR      Goodnotes Data/Library directory
  --parent FOLDER    Destination path, UUID, or / for creation, move, and import
  --position VALUE   Optional sort position for folder create and move
  --runtime DIR      Guarded native test runtime from lab prepare
  --identity VALUE   Local user identity for lab prepare, item writes, or state reads
  --app PATH         Goodnotes.app path
  --chromium PATH    Chromium executable for lab web
  --vault DIR        Git vault for sync init
  --scope RELATIVE   Managed PDF folder relative to the vault
  --discover         Discover Goodnotes PDFs on each run; use with sync init
  --accept-goodnotes  Link a reviewed local revision; requires its exact bytes in Git HEAD
  --inbox DIR        Separate local WebDAV mirror, outside the vault and state directory
  --document UUID    Existing Goodnotes notebook for sync link
  --backup RELATIVE  Backup PDF path relative to the inbox / WebDAV destination
  --connection FILE  Private JSON with server, username, password, and destination
  --interval N       Seconds between sync watch cycles
  --folder RELATIVE  Vault folder for the notes of sync notes
  --help             Show this help
  --include-deleted  Include deleted outlines or pages in page-state
  --markdown         Print text as Markdown
  --in FOLDER        Limit search to a folder or notebook
  --candidates N     Show or search up to N recognition alternatives per word, separated by |

ITEM, FOLDER and DOCUMENT accept a Goodnotes path or item UUID.
Encode / in a name as ~1 and ~ as ~0. Put paths with spaces in quotes.`;

const options = {
  app: { type: 'string' }, library: { type: 'string' }, root: { type: 'string' }, chromium: { type: 'string' },
  parent: { type: 'string' }, position: { type: 'string' },
  runtime: { type: 'string' }, identity: { type: 'string' }, folder: { type: 'string' },
  vault: { type: 'string' }, scope: { type: 'string' }, inbox: { type: 'string' },
  document: { type: 'string' }, backup: { type: 'string' }, connection: { type: 'string' }, interval: { type: 'string' },
  discover: { type: 'boolean' }, 'accept-goodnotes': { type: 'boolean' }, direct: { type: 'boolean' },
  include: { type: 'string', multiple: true }, exclude: { type: 'string', multiple: true }, off: { type: 'boolean' }, on: { type: 'boolean' },
  json: { type: 'boolean' }, raw: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  'include-deleted': { type: 'boolean' },
  depth: { type: 'string' }, limit: { type: 'string' }, in: { type: 'string' },
  markdown: { type: 'boolean' }, candidates: { type: 'string' }, 'skip-unsupported': { type: 'boolean' },
} as const;

function requireCount(args: string[], minimum: number, maximum = minimum): void {
  if (args.length < minimum || args.length > maximum) throw new Error('Incorrect number of arguments. Run goodnotes --help.');
}

function positiveInteger(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1) throw new Error('Use a positive integer.');
  return number;
}

function printItems(items: TreeItem[], prefix = ''): void {
  for (const item of items) {
    console.log(`${prefix}${item.name}${item.kind === 'folder' ? '/' : ''}\t${item.id}`);
    if (item.children) printItems(item.children, prefix + '  ');
  }
}

async function main() {
  const { values, positionals: [command, ...args] } = parseArgs({ options, allowPositionals: true });
  if (values.help || !command) return console.log(usage);
  const app = resolve(values.app ?? '/Applications/Goodnotes.app');
  const store = resolve(values.library ?? join(homedir(), 'Library/Containers/com.goodnotesapp.x/Data/Library'));
  const databases = join(store, 'Databases');
  const rocks = join(app, 'Contents/Frameworks/RocksDB.framework/Versions/A/RocksDB');
  const eventDatabase = join(databases, 'events_main.db');
  const textDatabase = join(databases, 'fts.sqlite');
  let library: Library | undefined;
  const db = () => library ??= new Library(join(databases, 'projection.sqlite'));

  if (command === 'mcp') {
    requireCount(args, 0);
    return serveMCP({ projection: join(databases, 'projection.sqlite'), text: join(databases, 'fts.sqlite'),
      ink: { rocks, notes: join(databases, 'notes_main.db'), attachments: join(store, 'Attachments') } });
  }

  // Each command returns its own data. The end of this function prints it.
  let result: any;
  try {
    switch (command) {
      case 'sync':
        if (args[0] === 'backup-warning') { result = await backupWarningCommand(args, values); break; }
        result = await syncCommand(args, values, { app, store });
        if (result?.failure) process.exitCode = 1;
        break;
      case 'roots':
        requireCount(args, 0);
        result = db().roots();
        break;
      case 'identities':
        requireCount(args, 0);
        result = db().identities();
        break;
      case 'list':
        requireCount(args, 0, 1);
        result = db().list(args[0], values.root);
        break;
      case 'tree':
        requireCount(args, 0, 1);
        result = db().tree(args[0], positiveInteger(values.depth, 3), values.root);
        break;
      case 'find':
        requireCount(args, 1);
        result = db().find(args[0], positiveInteger(values.limit, 50));
        break;
      case 'search':
        requireCount(args, 1, Infinity);
        result = searchText(db(), textDatabase, args.join(' '), positiveInteger(values.limit, 50),
          { folder: values.in, candidates: positiveInteger(values.candidates, 1) });
        break;
      case 'text':
        requireCount(args, 1);
        result = documentText(db(), textDatabase, args[0], positiveInteger(values.candidates, 1));
        break;
      case 'info':
        requireCount(args, 1);
        result = db().info(args[0]);
        break;
      case 'item-state':
        requireCount(args, 1);
        result = inspectItem(store, args[0], values.identity);
        break;
      case 'folder':
      case 'rename':
      case 'move':
        result = values.direct ? directItemPlan({ library: store, rocks, plan: itemCommandPlan(command, args, values) })
          : writeItemPlan(rocks, store, itemCommandPlan(command, args, values));
        break;
      case 'items': {
        requireCount(args, 1);
        if (!values.direct) throw new Error('items writes the real library and requires --direct. Use lab items for test libraries.');
        const file = resolve(args[0]);
        if (statSync(file).size > 1024 * 1024) throw new Error('Use a plan smaller than 1 MiB.');
        result = directItemPlan({ library: store, rocks, plan: JSON.parse(readFileSync(file, 'utf8')) });
        break;
      }
      case 'pages':
        requireCount(args, 1);
        result = db().pages(args[0]);
        break;
      case 'page-state':
        requireCount(args, 1);
        result = inspectPages(store, args[0], values['include-deleted'], values.identity);
        break;
      case 'outlines':
        requireCount(args, 1);
        result = db().outlines(args[0], values['include-deleted']);
        break;
      case 'export-original':
        requireCount(args, 2);
        result = db().extractOriginal(args[0], resolve(args[1]), join(store, 'Attachments'));
        break;
      case 'export-ink':
        requireCount(args, 2);
        result = exportInk(db(), {
          rocks, notes: join(databases, 'notes_main.db'), attachments: join(store, 'Attachments'),
        }, args[0], args[1], { skipUnsupported: values['skip-unsupported'] });
        break;
      case 'export-pdf':
        requireCount(args, 2);
        if (!values.runtime) throw new Error('Native export requires --runtime from lab prepare.');
        if (values.app || values.library) throw new Error('Native export uses the app and library in --runtime. Omit --app and --library.');
        result = await exportNativePDF(values.runtime, args[0], args[1]);
        break;
      case 'import':
      case 'document': {
        if (command === 'document') {
          requireCount(args, 2);
          if (args[0] !== 'create') throw new Error('Use: document create NAME --parent FOLDER --runtime DIR');
        } else requireCount(args, 1);
        if (!values.runtime) throw new Error('Native writes require --runtime from lab prepare.');
        if (values.app || values.library || values.position || values.identity) throw new Error('Native writes use their marked runtime. Omit --app, --library, --position, and --identity.');
        result = await importNativeFile(values.runtime, command === 'import' ? args[0] : undefined,
          { parent: values.parent, root: values.root, ...(command === 'document' && { blankName: args[1] }) });
        break;
      }
      case 'history': {
        requireCount(args, 1);
        const id = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(args[0])
          ? args[0] : db().info(args[0]).id;
        result = history(rocks, eventDatabase, id, values.raw);
        break;
      }
      case 'event-types':
        requireCount(args, 0);
        result = eventTypes(rocks, eventDatabase);
        break;
      case 'event-schema':
        requireCount(args, 0);
        result = eventSchema;
        break;
      case 'audit-events':
        requireCount(args, 0);
        result = auditEvents(rocks, eventDatabase);
        if (!result.consistent) process.exitCode = 1;
        break;
      case 'archive': {
        const [action, ...files] = args;
        if (action === 'inspect') {
          requireCount(files, 1);
          result = inspectArchive(files[0]);
        } else if (action === 'rename') {
          requireCount(files, 3);
          result = renameArchive(...files as [string, string, string]);
        } else if (action === 'extract') {
          requireCount(files, 2);
          result = extractArchiveAttachments(...files as [string, string]);
        } else throw new Error('Use archive inspect, archive rename, or archive extract.');
        break;
      }
      case 'app-info':
        requireCount(args, 0);
        result = appInfo(app);
        break;
      case 'lab': {
        const [action, ...parameters] = args;
        if (action === 'prepare') {
          requireCount(parameters, 1);
          result = prepareNativeLab(app, store, parameters[0], values.identity);
          break;
        }
        if (action === 'replay') {
          requireCount(parameters, 1);
          if (values.app || values.library) throw new Error('lab replay uses the app and library in its runtime marker. Omit --app and --library.');
          result = await replayNativeLab(parameters[0]);
          break;
        }
        if (action === 'clone') {
          requireCount(parameters, 1);
          result = cloneLabLibrary(rocks, store, resolve(parameters[0]));
          break;
        }
        if (action === 'status') {
          requireCount(parameters, 0);
          result = labStatus(rocks, store);
          break;
        }
        if (['outlines', 'items', 'pages'].includes(action)) {
          requireCount(parameters, 1);
          const file = resolve(parameters[0]);
          if (statSync(file).size > 1024 * 1024) throw new Error('Use a plan smaller than 1 MiB.');
          const plan = JSON.parse(readFileSync(file, 'utf8'));
          const writers: Record<string, (rocks: string, library: string, plan: any) => unknown> = { outlines: writeOutlinePlan, items: writeItemPlan, pages: writePagePlan };
          result = writers[action](rocks, store, plan);
          break;
        }
        requireCount(parameters, 3);
        const [path, name, newName] = parameters;
        const directory = resolve(path);
        if ([name, newName].some(value => !value.trim() || /[\u0000-\u001f\u007f]/u.test(value) || Buffer.byteLength(value) > 4096)) {
          throw new Error('Use nonempty folder names of at most 4096 UTF-8 bytes with no control characters.');
        }
        if (action === 'folder') result = testFolder(rocks, directory, name, newName);
        else if (action === 'web') result = testWebLibrary(directory, name, newName, values.chromium && resolve(values.chromium));
        else throw new Error('Unknown lab command. Run goodnotes --help.');
        break;
      }
      case 'open-import':
        requireCount(args, 1);
        result = requestImport(app, args[0]);
        break;
      default:
        throw new Error(`Unknown command: ${command}. Run goodnotes --help.`);
    }
  } finally {
    library?.close();
  }

  if (!values.json && ['list', 'tree', 'find'].includes(command)) printItems(result);
  else if (command === 'text' && values.markdown) process.stdout.write(textMarkdown(result));
  else if (command === 'search' && !values.json) {
    for (const hit of result) console.log(`${hit.document.path}\tSeite ${hit.page}\t${hit.uncertain ? '(unsicher) ' : ''}${hit.excerpt}`);
    if (!result.length) console.error(values.candidates ? 'No page found.' : 'No page found. Try --candidates 3 to include other readings of unclear handwriting.');
    else if (result.length === positiveInteger(values.limit, 50)) console.error(`Showing the first ${result.length} pages. Use --limit N or --in FOLDER to change this.`);
  }
  else console.log(JSON.stringify(result, null, 2));
}

try {
  await main();
} catch (error) {
  console.error(`goodnotes: ${error.message}`);
  process.exitCode = 1;
}
