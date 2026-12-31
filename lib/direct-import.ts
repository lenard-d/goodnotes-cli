// Direct PDF import into a stopped Goodnotes library.
//
// Goodnotes stores every change as an event in events_main.db (RocksDB). On its next start the app
// applies new events, and its CloudKit sync uploads events in the `local!` index to iCloud.
// This module appends the same five event kinds that a PDF import produces: document, attachment,
// one template and one page per PDF page, and the current page. Tested with Goodnotes 7.1.30 on
// 19 December 2026: the Mac app applied the events, uploaded them, and the iPad showed the notebook.
import { spawnSync } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { closeSync, constants, copyFileSync, existsSync, fsyncSync, openSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { auditEventRecords, indexEvent } from './event-indexes.ts';
import { buildItemPlan, type ItemPlan } from './items.ts';
import type { Destination } from './item-state.ts';
import type { PlannedEvent } from './lab-store.ts';
import { openReadOnly } from './library.ts';
import { appendInput, HELPER_LIMIT, readRocks, run, withRocksTool, type Entry } from './native.ts';
import { bytesField, fields, integerField, varint } from './protobuf.ts';
import { decodeSequence, encodeSequence } from './sequence.ts';
import { digest, fileHash } from './sync-files.ts';

/** A PDF page: the unrotated size in points and /Rotate in degrees. */
export interface PageSize { width: number; height: number; rotation?: number }
/** The identity that Goodnotes on this Mac writes into its events. */
export interface Writer { actor: string; replica: bigint }
export interface ImportEvent { aggregate: string; type: number; eventId: string; body: Buffer }
export interface DirectNotebook { pdf: string; hash: string; name: string; parent: Pick<Destination, 'id' | 'rootId'>; pages: PageSize[] }
export interface DirectImportResult { documentId: string; attachmentFile: string; pages: number; events: number }
interface EventStamp { time: Buffer; id: Buffer; trailer: (first: number) => Buffer[] }
interface Store { all: (Entry & { keyBytes?: Buffer })[]; map: Map<string, Buffer> }
interface Location { library: string; rocks: string }
interface DirectPlan<Result> { events: ImportEvent[]; attachments?: { source: string; hash: string; file: string }[]; result: Result }

const SCHEMA = 24n;
// Goodnotes stores template sizes in PDF points times 11/6 (checked on eight imported PDFs).
const TEMPLATE_SCALE = 11 / 6;
// Fields that hold the schema version in the five event types of an import, as buildImportEvents writes them:
// template, attachment, current page, document and page. Checked on Goodnotes 7.1.30.
const SCHEMA_FIELDS = new Map([[2, 21], [6, 16], [10, 15], [30, 20], [54, 15]]);
// Exit code of rocks-append.c when it certainly stopped before the write, for example on a locked
// database or because another writer was faster.
const WRITER_REFUSED = 3;
// Event types whose trailer places the actor in field 12 and the replica in field 13.
const ACTOR_LAYOUT = new Set([10, 30, 33, 54, 110]);

const uuid = () => randomUUID().toUpperCase();
const double = (number: number, value: number) => { const bytes = Buffer.alloc(8); bytes.writeDoubleLE(value); return Buffer.concat([varint(number * 8 + 1), bytes]); };
const float = (number: number, value: number) => { const bytes = Buffer.alloc(4); bytes.writeFloatLE(value); return Buffer.concat([varint(number * 8 + 5), bytes]); };
const message = (number: number, ...parts: Buffer[]) => bytesField(number, Buffer.concat(parts));
// A last-writer-wins stamp: counter 1 and a random tie breaker, as Goodnotes writes for new values.
const stamp = () => message(2, integerField(1, 1n), integerField(2, BigInt(randomInt(1, 2 ** 32 - 1))));
const versioned = (number: number, value: string) => message(number, bytesField(1, value), stamp());
const emptyVersioned = (number: number) => message(number, stamp());
// Default page colours copied from a Goodnotes PDF import.
const pageColors = message(1, message(2,
  bytesField(1, Buffer.from('0ddedd5d3f15dedd5d3f1ddedd5d3f250000803f', 'hex')),
  bytesField(2, Buffer.from('0d0000803f150000803f1d0000803f250000803f', 'hex'))));

/** Sortable page positions in the format Goodnotes uses for imports, such as U01, U02. */
export function pagePositions(count: number): string[] {
  const width = Math.max(2, String(count).length);
  return Array.from({ length: count }, (_, index) => 'U' + String(index + 1).padStart(width, '0'));
}

/** True when a direct import supports the /Rotate value of a PDF page. */
export const supportedRotation = (rotation = 0) => Number.isInteger(rotation) && rotation % 90 === 0;

// Goodnotes stores the size of a page as shown and applies /Rotate itself when it draws the PDF. A quarter turn
// swaps width and height, and the page gets no rotation of its own. Checked on 66 pages that Goodnotes imported.
function shownSize({ width, height, rotation = 0 }: PageSize): number[] {
  return rotation % 180 === 0 ? [width, height] : [height, width];
}

/**
 * Builds the events for one PDF notebook. `pages` holds the unrotated PDF page sizes in points and /Rotate in degrees.
 * The result is pure data, so tests can inspect it without a library.
 */
export function buildImportEvents({ name, parentId, rootId, actor, replica, pages, fileSize, now = Date.now() }:
  { name: string; parentId: string; rootId: string; pages: PageSize[]; fileSize: number; now?: number } & Writer) {
  if (!name || !pages.length) throw new Error('A direct import needs a title and at least one page.');
  if (!pages.every(page => supportedRotation(page.rotation))) throw new Error('A PDF page has an unsupported rotation.');
  const ids = { document: uuid(), attachment: uuid(), file: uuid(),
    templates: pages.map(uuid), pages: pages.map(uuid) };
  let clock = BigInt(now);
  const events: ImportEvent[] = [];
  const add = (aggregate: string, type: number, body: (stamp: EventStamp) => Buffer) => {
    const eventId = uuid();
    clock += 1n;
    const trailer = (first: number) => [bytesField(first, actor), integerField(first + 1, replica), integerField(first + 2, clock)];
    events.push({ aggregate, type, eventId, body: body({ time: double(10, now), id: bytesField(11, eventId), trailer }) });
  };
  add(ids.document, 30, m => Buffer.concat([
    bytesField(1, ids.document), versioned(2, name), versioned(3, parentId), versioned(6, 'P'), versioned(7, rootId),
    bytesField(9, 'de_DE'), m.time, m.id, ...m.trailer(12), bytesField(17, ''), bytesField(18, ''),
    message(19, stamp()), integerField(20, SCHEMA),
  ]));
  add(ids.attachment, 6, m => Buffer.concat([
    bytesField(1, ids.attachment), bytesField(2, ids.file), integerField(5, BigInt(fileSize)), bytesField(6, ids.document),
    m.time, m.id, message(12, integerField(1, 1n), integerField(2, 1n)), ...m.trailer(13), integerField(16, SCHEMA),
  ]));
  pages.forEach((page, index) => add(ids.templates[index], 2, m => Buffer.concat([
    bytesField(1, ids.document), bytesField(2, ids.templates[index]), bytesField(4, ids.attachment), integerField(5, BigInt(index + 1)),
    message(8, ...shownSize(page).map((value, side) => float(side + 1, value * TEMPLATE_SCALE))), m.time, m.id,
    emptyVersioned(12), emptyVersioned(13), ...m.trailer(14), emptyVersioned(17), emptyVersioned(19), integerField(21, SCHEMA),
  ])));
  const positions = pagePositions(pages.length);
  pages.forEach((_, index) => add(ids.pages[index], 54, m => Buffer.concat([
    bytesField(1, ids.document), bytesField(2, ids.pages[index]), versioned(3, ids.templates[index]), versioned(4, positions[index]),
    m.time, m.id, ...m.trailer(12), integerField(15, SCHEMA), message(17, pageColors, stamp()),
  ])));
  add(ids.document, 10, m => Buffer.concat([
    bytesField(1, ids.document), bytesField(2, ids.pages[0]), m.time, m.id, ...m.trailer(12), integerField(15, SCHEMA),
  ]));
  return { ids, events };
}

/** Turns events into RocksDB records after `base`, with the indexes the app expects for local, low-priority events. */
export function eventRecords(events: ImportEvent[], base: bigint): Entry[] {
  let sequence = base;
  const records: Entry[] = [];
  for (const event of events) {
    const suffix = encodeSequence(++sequence).toString('hex');
    const record = { key: `agg!${event.aggregate}!${suffix}`,
      value: Buffer.concat([bytesField(1, event.aggregate), bytesField(event.type, event.body)]) };
    const reference = Buffer.from(record.key);
    records.push(record, ...indexEvent(record, event.eventId),
      { key: `local!${suffix}`, value: reference }, { key: `p3!${suffix}`, value: reference });
  }
  records.push({ key: 'globalVersion', value: encodeSequence(sequence) }, { key: 'lowPriorityVersion', value: encodeSequence(sequence) });
  return records;
}

function assertStopped(library: string): void {
  const result = spawnSync('/usr/sbin/lsof', ['-nP', '-Fp', '+D', join(library, 'Databases')], { encoding: 'utf8', timeout: 30000 });
  if (result.error || ![0, 1].includes(result.status!)) throw new Error('Cannot verify that Goodnotes is stopped.');
  const others = [...result.stdout.matchAll(/^p(\d+)$/gm)].map(match => Number(match[1])).filter(pid => pid !== process.pid);
  if (others.length) throw new Error('Goodnotes or another process is using the library. Direct import waits until Goodnotes is closed.');
}

function readStore(reader: string, rocks: string, database: string): Store {
  const all = [...readRocks(reader, rocks, database, '')];
  return { all, map: new Map(all.map(record => [record.key, record.value])) };
}

const unsupported = 'Nothing was written. Make this change in the Goodnotes app until the new version is checked in a lab.';

/** Marks a refusal because the installed Goodnotes writes a data format that this tool does not know. */
export const UNSUPPORTED_FORMAT = 'UNSUPPORTED_GOODNOTES_FORMAT';
const unsupportedFormat = (reason: string) => Object.assign(new Error(`${reason} ${unsupported}`), { code: UNSUPPORTED_FORMAT });

/** The actor and replica of this Mac: the pair used by most recent local events. Refuses an unknown event schema. */
function localWriter(store: Store): Writer {
  const counts = new Map<string, number>();
  const schemas = new Map<number, bigint | undefined>(); // The last local event of each written type.
  let newestSchema: bigint | undefined;
  const locals = store.all.filter(record => record.key.startsWith('local!')).slice(-2000);
  for (const { value } of locals) {
    const aggregate = store.map.get(value.toString());
    if (!aggregate) continue;
    const event = fields(aggregate).find(entry => entry.number !== 1);
    const written = SCHEMA_FIELDS.has(event?.number!);
    if (!written && !ACTOR_LAYOUT.has(event?.number!)) continue;
    const body = fields(event!.value as Buffer);
    if (written) {
      const schema = body.find(entry => entry.number === SCHEMA_FIELDS.get(event!.number) && entry.wire === 0)?.value as bigint | undefined;
      schemas.set(event!.number, schema);
      if (schema !== undefined && (newestSchema === undefined || schema > newestSchema)) newestSchema = schema;
    }
    if (!ACTOR_LAYOUT.has(event!.number)) continue;
    const actor = body.find(entry => entry.number === 12 && entry.wire === 2)?.value.toString();
    const replica = body.find(entry => entry.number === 13 && entry.wire === 0)?.value;
    if (actor && replica) counts.set(`${actor}\n${replica}`, (counts.get(`${actor}\n${replica}`) ?? 0) + 1);
  }
  const unknown = [...schemas].find(([, schema]) => schema === undefined);
  if (unknown) throw unsupportedFormat(`Event type ${unknown[0]} has an unknown layout.`);
  // Older events keep their older schema, so only the newest one shows what the installed app writes.
  if (newestSchema !== SCHEMA) throw unsupportedFormat(`Goodnotes writes event schema ${newestSchema ?? 'unknown'}, and direct writes support ${SCHEMA}.`);
  const ranked = [...counts].sort((a, b) => b[1] - a[1]);
  const total = ranked.reduce((sum, [, count]) => sum + count, 0);
  if (!ranked.length || ranked[0][1] < 20 || ranked[0][1] / total < 0.8) throw new Error('Cannot identify this Mac\'s Goodnotes identity from recent local events.');
  const [actor, replica] = ranked[0][0].split('\n');
  return { actor, replica: BigInt(replica) };
}

function assertReplayed(library: string, map: Map<string, Buffer>): void {
  const db = openReadOnly(join(library, 'Databases/projection.sqlite'));
  try {
    const statement = db.prepare('SELECT processedVersionNormalPriority AS normal, processedVersionLowPriority AS low FROM settings');
    statement.setReadBigInts(true);
    const [row] = statement.all();
    if (row?.normal !== decodeSequence(map.get('normalPriorityVersion')!) || row?.low !== decodeSequence(map.get('lowPriorityVersion')!)) {
      throw new Error('Goodnotes has not applied all events yet. Open and close Goodnotes before a direct import.');
    }
  } finally { db.close(); }
}

/** True when Goodnotes or another process has the library databases open. */
export function libraryInUse(library: string): boolean {
  try { assertStopped(library); return false; } catch { return true; }
}

/**
 * A value that changes when the event database, the Goodnotes version or the supported schema changes. RocksDB writes
 * its LOG files also when somebody only reads, so they do not count.
 */
export function formatKey(library: string, version: string): string {
  const database = join(library, 'Databases/events_main.db');
  const files = readdirSync(database).filter(name => !/^(LOG|LOCK)/.test(name)).sort()
    .map(name => { const entry = statSync(join(database, name)); return `${name} ${entry.size} ${entry.mtimeMs}`; });
  return digest(Buffer.from([version, SCHEMA, ...files].join('\n')));
}

/** Returns why direct writes do not support the installed Goodnotes, or null. Only reads. Goodnotes must be closed. */
export function unsupportedReason({ library, rocks }: Location): string | null {
  return withRocksTool('./rocks-reader.c', reader => {
    assertStopped(library);
    const store = readStore(reader, rocks, join(library, 'Databases/events_main.db'));
    assertStopped(library);
    try { localWriter(store); return null; }
    catch (error) { if (error.code === UNSUPPORTED_FORMAT) return error.message; throw error; }
  });
}

/**
 * True when the event database has events of this document. Throws when it cannot be sure, for example
 * while Goodnotes or an interrupted writer has the library open.
 */
export function hasDocumentEvents({ library, rocks, documentId }: Location & { documentId: string }): boolean {
  assertStopped(library);
  const database = join(library, 'Databases/events_main.db');
  return withRocksTool('./rocks-reader.c', reader => {
    // A database without a version is not a readable Goodnotes library, so an empty answer would prove nothing.
    if (![...readRocks(reader, rocks, database, 'globalVersion')].length) throw new Error('Cannot read the Goodnotes events.');
    const found = [...readRocks(reader, rocks, database, `agg!${documentId}!`)].length > 0;
    assertStopped(library);
    return found;
  });
}

// The batch is flushed to disk, so the attachment must be there first. Otherwise a power failure could leave
// a notebook without its background.
function copyDurably(source: string, target: string, onCreated: () => void): void {
  copyFileSync(source, target, constants.COPYFILE_EXCL);
  onCreated();
  const descriptor = openSync(target, 'r+');
  try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
}

// Shared write path: checks, saved plan, attachment copies, one RocksDB batch, read-back and index audit.
// `plan(identity)` returns { events, attachments: [{ source, file }], result }. `onPlan(result)` saves the
// planned IDs before the first change, so even a crash during the copies leaves nothing unknown behind.
function writeDirectEvents<Result>({ library, rocks, plan, onPlan }:
  Location & { plan: (identity: Writer) => DirectPlan<Result>; onPlan?: (result: Result) => void }): Result {
  const copied: string[] = [];
  let dispatched = false;
  // Use only when nothing was sent. The library then has no reference to the copies of this run.
  const refuse = (error: any) => {
    for (const target of copied) try { rmSync(target); } catch (cleanup) { error.message += ` Remove the unused copy ${target}. ${cleanup.message}`; }
    error.notWritten = true;
    return error;
  };
  const write = (reader: string, writer: string) => {
    const database = join(library, 'Databases/events_main.db');
    assertStopped(library);
    const before = readStore(reader, rocks, database);
    assertReplayed(library, before.map);
    const planned = plan(localWriter(before));
    const records = eventRecords(planned.events, decodeSequence(before.map.get('globalVersion')!));
    for (const { key } of records) if (before.map.has(key) && !key.endsWith('Version')) throw new Error(`Event key collision: ${key}`);
    const attachments = (planned.attachments ?? []).map(item => ({ ...item, target: join(library, 'Attachments', item.file) }));
    if (attachments.some(item => existsSync(item.target))) throw new Error('A new attachment file already exists.');
    const input = appendInput(records);
    onPlan?.(planned.result);
    for (const item of attachments) {
      copyDurably(item.source, item.target, () => copied.push(item.target));
      if (fileHash(item.target) !== item.hash) throw new Error('An attachment differs from the checked PDF.');
    }
    assertStopped(library);

    // A missing reply can follow a committed batch. Keep every attachment until verified.
    const unconfirmed = (cause: Error) => new Error('Write unconfirmed. Do not repeat it. ' + (onPlan
      ? 'sync status lists the document IDs and attachment files. sync release checks the library and frees a request that was not written.'
      : `Open Goodnotes and check this planned change first: ${JSON.stringify(planned.result)}.`) + ` ${cause.message}`, { cause });
    // The limit ends the writer with SIGKILL, so it cannot write later. It may have written before, so the result is uncertain.
    dispatched = true;
    try { run(writer, [rocks, database, before.map.get('globalVersion')!.toString('hex')], { ...HELPER_LIMIT, input, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (error) { throw error.cause?.status === WRITER_REFUSED ? refuse(error) : unconfirmed(error); }
    try {
      const after = readStore(reader, rocks, database);
      for (const { key, value } of records) if (!after.map.get(key)?.equals(value)) throw new Error(`Post-write check failed for ${key}.`);
      if (!auditEventRecords(after.all).consistent) throw new Error('Event indexes are inconsistent after the write.');
    } catch (error) { throw unconfirmed(error); }
    return planned.result;
  };
  try { return withRocksTool('./rocks-reader.c', reader => withRocksTool('./rocks-append.c', writer => write(reader, writer))); }
  catch (error) {
    // Everything before the dispatch is a sure refusal, also a failed build of the helpers.
    throw dispatched ? error : refuse(error);
  }
}

/**
 * Writes PDFs as new notebooks into a stopped library in one atomic batch.
 * `notebooks` holds { pdf, hash, name, parent, pages }. `hash` is the SHA-256 of the PDF that `pages` describes. Returns the new IDs in the same order.
 * Goodnotes shows the notebooks and uploads them on its next start.
 */
export function directImport({ library, rocks, notebooks, onPlan }:
  Location & { notebooks: DirectNotebook[]; onPlan?: (plans: DirectImportResult[]) => void }): DirectImportResult[] {
  return writeDirectEvents({ library, rocks, onPlan, plan: ({ actor, replica }) => {
    const built = notebooks.map(({ pdf, name, parent, pages }) => buildImportEvents({ name, parentId: parent.id, rootId: parent.rootId,
      actor, replica, pages, fileSize: statSync(pdf).size }));
    return { events: built.flatMap(item => item.events),
      attachments: built.map(({ ids }, index) => ({ source: notebooks[index].pdf, hash: notebooks[index].hash, file: ids.file })),
      result: built.map(({ ids, events }, index) => ({ documentId: ids.document, attachmentFile: ids.file,
        pages: notebooks[index].pages.length, events: events.length })) };
  } });
}

/** Turns item planner events ({ aggregate, tag, attributes }) into events with this Mac's trailer. */
export function itemEvents(planned: PlannedEvent[], { actor, replica }: Writer, now = Date.now()): ImportEvent[] {
  let clock = BigInt(now);
  return planned.map(({ aggregate, tag, attributes }) => {
    const eventId = uuid();
    clock += 1n;
    return { aggregate, type: tag, eventId, body: Buffer.concat([...attributes, double(10, now), bytesField(11, eventId),
      bytesField(12, actor), integerField(13, replica), integerField(14, clock), integerField(15, SCHEMA)]) };
  });
}

/**
 * Applies a folder and notebook item plan (create folder, rename, move, favorite, style, trash, restore)
 * to the stopped real library. Several operations in one plan land in one batch.
 */
export function directItemPlan({ library, rocks, plan }: Location & { plan: ItemPlan }) {
  return writeDirectEvents({ library, rocks, plan: identity => {
    const db = openReadOnly(join(library, 'Databases/projection.sqlite'));
    try {
      const planned = buildItemPlan(db, { ...plan, identity: identity.actor });
      return { events: itemEvents(planned.events, identity), result: planned.result };
    } finally { db.close(); }
  } });
}
