import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  constants, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openReadOnly } from './library.ts';
import { auditEventRecords, indexEvent } from './event-indexes.ts';
import { appendInput, readRocks, run, withRocksTool, type Entry } from './native.ts';
import { bytesField, integerField, varint } from './protobuf.ts';
import { decodeSequence, encodeSequence } from './sequence.ts';

/** One event that a planner wants to append. `tail` holds the fields after the common trailer. */
export interface PlannedEvent { aggregate: string; tag: number; attributes: Buffer[]; tail: Buffer; priority?: 'normal' | 'low' }
export interface EventPlan<Result = unknown> { actor?: string; events: PlannedEvent[]; result: Result }
type Row = Entry & { keyBytes?: Buffer };
type Priority = 'normal' | 'low';

const markerName = '.goodnotes-cli-lab.json';
const databasePath = (library: string, name: string) => join(library, 'Databases', name);
const priorities: Record<Priority, [string, string]> = { normal: ['p5', 'normalPriorityVersion'], low: ['p3', 'lowPriorityVersion'] };

function rejectLinks(directory: string): void {
  if (lstatSync(directory).isSymbolicLink()) throw new Error(`Lab data must not contain symbolic links: ${directory}`);
  if (!lstatSync(directory).isDirectory()) return;
  for (const name of readdirSync(directory)) rejectLinks(join(directory, name));
}

function assertStopped(library: string): void {
  const result = spawnSync('/usr/sbin/lsof', ['-nP', '-Fpn', '+D', join(library, 'Databases')], {
    encoding: 'utf8', timeout: 15000, maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error || result.stderr || ![0, 1].includes(result.status!)) {
    throw new Error('Cannot verify that the test library is stopped.');
  }
  const processes = [...result.stdout.matchAll(/^p(\d+)$/gm)].map(match => Number(match[1]));
  if (processes.some(pid => pid !== process.pid)) throw new Error('The library is in use. Stop its app before continuing.');
}

function openProjection(library: string): DatabaseSync {
  const db = openReadOnly(databasePath(library, 'projection.sqlite'));
  try {
    db.exec('PRAGMA query_only = ON; PRAGMA trusted_schema = OFF; BEGIN');
    if (db.prepare('PRAGMA quick_check').get()!.quick_check !== 'ok') throw new Error('SQLite integrity check failed.');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function projectionState(db: DatabaseSync, entries: Map<string, Buffer>) {
  const statement = db.prepare('SELECT processedVersionNormalPriority AS normal, processedVersionLowPriority AS low FROM settings');
  statement.setReadBigInts(true);
  const rows = statement.all() as unknown as Record<Priority, bigint | null>[];
  if (rows.length !== 1) throw new Error('Expected one Goodnotes replay settings row.');
  const state: Record<string, { stored: string; applied: string | null }> = {};
  for (const [priority, [, key]] of Object.entries(priorities)) {
    const stored = decodeSequence(entries.get(key));
    const applied = rows[0][priority as Priority];
    state[priority] = { stored: stored.toString(), applied: applied?.toString() ?? null };
  }
  return { current: Object.values(state).every(({ stored, applied }) => stored === applied), priorities: state };
}

function validateRecords(records: Entry[]) {
  const audit = auditEventRecords(records);
  if (!audit.consistent) throw new Error('The library has inconsistent event indexes.');
  const entries = new Map(records.map(({ key, value }) => [key, value]));
  const global = decodeSequence(entries.get('globalVersion'));
  let latest = -1n;
  for (const key of entries.keys()) {
    if (!key.startsWith('all!')) continue;
    const sequence = decodeSequence(Buffer.from(key.slice(4), 'hex'));
    if (sequence > latest) latest = sequence;
  }
  if (latest !== global) throw new Error('The global cursor does not match the latest event.');
  for (const [, cursor] of Object.values(priorities)) {
    if (decodeSequence(entries.get(cursor)) > global) throw new Error('A priority cursor exceeds the global sequence.');
  }
  return { entries, global, audit };
}

function sameRecords(actual: Row[], expected: Row[]): boolean {
  const identity = (row: Row) => (row.keyBytes ?? Buffer.from(row.key)).toString('hex');
  const entries = new Map(expected.map(row => [identity(row), row.value]));
  return actual.length === entries.size && actual.every(row => entries.get(identity(row))?.equals(row.value));
}

function checkedLab(path: string): { library: string; metadata: { format: number; library: string; replica: string } } {
  const library = realpathSync(path);
  const marker = join(library, markerName);
  if (!existsSync(marker) || !lstatSync(marker).isFile() || lstatSync(marker).isSymbolicLink()) throw new Error('Missing lab marker. Use lab clone first.');
  const metadata = JSON.parse(readFileSync(marker, 'utf8'));
  if (metadata.format !== 1 || metadata.library !== library || !/^[1-9][0-9]*$/.test(metadata.replica)) {
    throw new Error('This lab marker does not match the library. Use lab clone to make a new test copy.');
  }
  rejectLinks(join(library, 'Databases'));
  assertStopped(library);
  return { library, metadata };
}

export function cloneLabLibrary(rocks: string, sourcePath: string, outputPath: string) {
  const source = realpathSync(sourcePath);
  const destination = join(realpathSync(dirname(resolve(outputPath))), basename(resolve(outputPath)));
  const inside = relative(source, destination);
  if (!inside || (!inside.startsWith('..' + '/') && inside !== '..' && !isAbsolute(inside))) {
    throw new Error('The test copy must be outside its source library.');
  }
  rejectLinks(source);
  assertStopped(source);
  return withRocksTool('./rocks-reader.c', reader => {
    const read = (library: string, name: string) => [...readRocks(reader, rocks, databasePath(library, name), '')];
    const events = read(source, 'events_main.db');
    const notes = read(source, 'notes_main.db');
    validateRecords(events);
    mkdirSync(destination, { mode: 0o700 });
    try {
      cpSync(source, destination, {
        recursive: true, force: false, errorOnExist: true,
        mode: constants.COPYFILE_FICLONE, preserveTimestamps: true,
      });
      assertStopped(source);
      if (!sameRecords(read(source, 'events_main.db'), events) || !sameRecords(read(source, 'notes_main.db'), notes) ||
          !sameRecords(read(destination, 'events_main.db'), events) || !sameRecords(read(destination, 'notes_main.db'), notes)) {
        throw new Error('The source changed during copying, or the test copy differs.');
      }
      const projection = openProjection(destination);
      let replay;
      try { replay = projectionState(projection, validateRecords(events).entries); } finally { projection.close(); }
      const replica = (randomBytes(8).readBigUInt64BE() & 0x7fffffffffffffffn) || 1n;
      const marker = join(destination, markerName);
      rmSync(marker, { force: true });
      writeFileSync(marker, JSON.stringify({
        format: 1, library: destination, source, createdAt: new Date().toISOString(), replica: replica.toString(),
      }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      return { library: destination, source, events: events.filter(row => row.key.startsWith('agg!')).length, noteRecords: notes.length, replay };
    } catch (error) {
      rmSync(destination, { recursive: true, force: true });
      throw error;
    }
  });
}

export function labStatus(rocks: string, path: string) {
  const { library } = checkedLab(path);
  return withRocksTool('./rocks-reader.c', reader => {
    const records = [...readRocks(reader, rocks, databasePath(library, 'events_main.db'), '')];
    const { entries, audit } = validateRecords(records);
    const projection = openProjection(library);
    try { return { library, audit, replay: projectionState(projection, entries) }; } finally { projection.close(); }
  });
}

// Build the whole batch before the first write. SQLite remains the app's projection.
export function writeLabEvents<Result extends object>(rocks: string, path: string, build: (db: DatabaseSync) => EventPlan<Result>) {
  const { library, metadata } = checkedLab(path);
  return withRocksTool('./rocks-reader.c', reader => withRocksTool('./rocks-append.c', writer => {
    const read = (name: string) => [...readRocks(reader, rocks, databasePath(library, name), '')];
    const before = read('events_main.db');
    const notes = read('notes_main.db');
    const { entries, global } = validateRecords(before);
    const projection = openProjection(library);
    let planned: EventPlan<Result>;
    try {
      if (!projectionState(projection, entries).current) throw new Error('Goodnotes has unapplied events. Restart the test app before another write.');
      planned = build(projection);
    } finally { projection.close(); }
    if (!planned.events.length) throw new Error('The plan has no events.');
    const actor = planned.actor ?? 'goodnotes-cli-lab';
    if (typeof actor !== 'string' || !actor || /[\u0000-\u001f\u007f]/u.test(actor) || Buffer.byteLength(actor) > 4096) {
      throw new Error('Invalid local user identity.');
    }
    const now = Date.now();
    const timestamp = Buffer.alloc(8);
    timestamp.writeDoubleLE(now);
    let sequence = global;
    const cursors = new Map<string, Buffer>();
    const changes: Entry[] = [];
    for (const event of planned.events) {
      const priority = priorities[event.priority ?? 'normal'];
      if (!priority) throw new Error('Invalid event priority.');
      const encoded = encodeSequence(++sequence);
      const suffix = encoded.toString('hex');
      const eventId = randomUUID().toUpperCase();
      const body = Buffer.concat([
        ...event.attributes, varint(81), timestamp,
        bytesField(11, eventId), bytesField(12, actor),
        integerField(13, BigInt(metadata.replica)), integerField(14, BigInt(now) + sequence - global),
        event.tail,
      ]);
      const record = {
        key: `agg!${event.aggregate}!${suffix}`,
        value: Buffer.concat([bytesField(1, event.aggregate), bytesField(event.tag, body)]),
      };
      const ref = Buffer.from(record.key);
      changes.push(record, ...indexEvent(record, eventId),
        { key: `local!${suffix}`, value: ref }, { key: `${priority[0]}!${suffix}`, value: ref });
      cursors.set(priority[1], encoded);
    }
    for (const { key } of changes) if (entries.has(key)) throw new Error(`Event key collision: ${key}`);
    changes.push({ key: 'globalVersion', value: encodeSequence(sequence) },
      ...[...cursors].map(([key, value]) => ({ key, value })));
    const expected = new Map(entries);
    for (const { key, value } of changes) expected.set(key, value);
    validateRecords([...expected].map(([key, value]) => ({ key, value })));
    assertStopped(library);
    if (!sameRecords(read('events_main.db'), before)) throw new Error('The event store changed before the write.');
    run(writer, [rocks, databasePath(library, 'events_main.db')], {
      input: appendInput(changes), stdio: ['pipe', 'pipe', 'pipe'],
    });
    const saved = read('events_main.db');
    if (!sameRecords(saved, [...expected].map(([key, value]) => ({ key, value }))) || !sameRecords(read('notes_main.db'), notes)) {
      throw new Error('Post-write verification failed. Keep this test copy for inspection.');
    }
    const { audit } = validateRecords(saved);
    return { library, ...planned.result, eventsWritten: planned.events.length,
      sequence: sequence.toString(), audit, appReplayVerified: false,
      next: 'Restart the isolated Goodnotes app with this library, then run lab status.' };
  }));
}
