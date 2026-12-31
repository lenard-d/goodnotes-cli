import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { auditEventRecords, indexEvent } from './event-indexes.ts';
import { decodeAggregate } from './events.ts';
import { readRocks, run, withRocksTool, type Entry } from './native.ts';
import { bytesField, integerField, varint } from './protobuf.ts';

const id = () => randomUUID().toUpperCase();

function versioned(value: string | boolean | null, revision: number): Buffer {
  const stamp = bytesField(2, Buffer.concat([integerField(1, revision), integerField(2, 1)]));
  if (value === true) return Buffer.concat([integerField(1, 1), stamp]);
  return Buffer.concat(value ? [bytesField(1, value as string), stamp] : [stamp]);
}

function eventRecord(folderId: string, sequence: number, field: number, attributes: Buffer[]) {
  const eventId = id();
  const wallClock = Date.now();
  const milliseconds = Buffer.alloc(8);
  milliseconds.writeDoubleLE(wallClock);
  const body = Buffer.concat([
    bytesField(1, folderId), ...attributes,
    varint(10 * 8 + 1), milliseconds,
    bytesField(11, eventId), bytesField(12, 'goodnotes-cli-lab'),
    integerField(13, 1), integerField(14, wallClock), integerField(15, 25),
  ]);
  return {
    eventId,
    key: `agg!${folderId}!${sequence.toString(16)}`,
    value: Buffer.concat([bytesField(1, folderId), bytesField(field, body)]),
  };
}

function folderCreated(folderId: string, sequence: number, name: string, parent: string, root: string) {
  return eventRecord(folderId, sequence, 21, [
    bytesField(2, versioned(name, 1)),
    bytesField(3, versioned(parent, 1)),
    bytesField(4, versioned(null, 1)),
    bytesField(5, versioned(root, 1)),
    bytesField(8, versioned('blue', 1)),
    bytesField(9, versioned('none', 1)),
    bytesField(16, versioned('', 1)),
  ]);
}

function packet({ key, value }: Entry): Buffer {
  const keyBytes = Buffer.from(key);
  const header = Buffer.alloc(8);
  header.writeUInt32LE(keyBytes.length);
  header.writeUInt32LE(value.length, 4);
  return Buffer.concat([header, keyBytes, value]);
}

export function testFolder(rocks: string, directory: string, name: string, newName: string) {
  const root = id();
  const firstParent = id();
  const secondParent = id();
  const folderId = id();
  const events = [
    folderCreated(firstParent, 1, 'Lab A', root, root),
    folderCreated(secondParent, 2, 'Lab B', root, root),
    folderCreated(folderId, 3, name, firstParent, root),
    eventRecord(folderId, 4, 22, [bytesField(2, versioned(newName, 2))]),
    eventRecord(folderId, 5, 24, [
      bytesField(2, versioned(secondParent, 3)),
      bytesField(3, versioned(null, 3)),
      bytesField(4, versioned(root, 3)),
    ]),
    eventRecord(folderId, 6, 25, [bytesField(2, versioned(true, 4))]),
    eventRecord(folderId, 7, 28, [
      bytesField(2, versioned('orange', 5)),
      bytesField(3, versioned('compass', 5)),
    ]),
    eventRecord(folderId, 8, 23, [bytesField(2, versioned(true, 6))]),
    eventRecord(folderId, 9, 26, [bytesField(2, versioned(false, 7))]),
  ];
  const indexes = events.flatMap(event => indexEvent(event, event.eventId));
  const records = [...events, ...indexes];
  return withRocksTool('./rocks-lab.c', writer => withRocksTool('./rocks-reader.c', reader => {
    // mkdir must fail for any existing path, including the real app library.
    mkdirSync(directory, { mode: 0o700 });
    const lab = realpathSync(directory);
    const databases = join(lab, 'Databases');
    mkdirSync(databases, { mode: 0o700 });
    const database = join(databases, 'events_main.db');
    run(writer, [rocks, database], {
      input: Buffer.concat(records.map(packet)), stdio: ['pipe', 'pipe', 'pipe'],
    });
    const expected = new Map(records.map(({ key, value }) => [key, value]));
    const reopened = [...readRocks(reader, rocks, database, '')];
    if (reopened.length !== records.length || reopened.some(({ key, value }) => !expected.get(key)?.equals(value))) {
      throw new Error('Lab verification failed after reopening the store.');
    }
    const audit = auditEventRecords(reopened);
    if (!audit.consistent) throw new Error('Lab event indexes are inconsistent.');
    return {
      database, folderId, recordsVerified: audit.aggregates,
      indexRecordsVerified: reopened.length - audit.aggregates, appReplayVerified: false,
      history: reopened.filter(record => record.key.startsWith(`agg!${folderId}!`)).map(record => decodeAggregate(record)),
    };
  }));
}
