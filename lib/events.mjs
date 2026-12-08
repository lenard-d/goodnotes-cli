import { fields } from './protobuf.mjs';
import { readRocks, withRocksTool } from './native.mjs';
import schema from './event-schema.json' with { type: 'json' };

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export const eventSchema = schema;

function data(entries, number, wire) {
  return entries.find(entry => entry.number === number && entry.wire === wire)?.value;
}

function text(entries, number) {
  return data(entries, number, 2)?.toString('utf8');
}

function versionedText(entries, number) {
  const entry = data(entries, number, 2);
  return entry ? text(fields(entry), 1) : undefined;
}

function versionedBoolean(entries, number) {
  const entry = data(entries, number, 2);
  return entry ? (data(fields(entry), 1, 0) ?? 0n) !== 0n : undefined;
}

export function decodeAggregate(record, includeRaw = false) {
  const [, id, sequence] = record.key.split('!');
  const envelope = fields(record.value);
  const [event] = envelope.filter(entry => entry.number !== 1);
  if (text(envelope, 1)?.toUpperCase() !== id.toUpperCase() || envelope.length !== 2 || event?.wire !== 2) {
    throw new Error(`Unexpected Goodnotes event envelope at key ${record.key}`);
  }
  const body = fields(event.value);
  const result = {
    sequence,
    type: schema.fields[event.number] ?? 'unknown',
    field: event.number,
    bodyFields: body.map(entry => `${entry.number}:${entry.wire}`),
  };
  if ([21, 22, 30, 31].includes(event.number)) result.name = versionedText(body, 2);
  if (event.number === 21) {
    result.parentId = versionedText(body, 3);
    result.rootId = versionedText(body, 5);
    result.color = versionedText(body, 8);
    result.symbol = versionedText(body, 9);
  }
  if ([24, 33].includes(event.number)) {
    result.parentId = versionedText(body, 2);
    result.rootId = versionedText(body, 4);
  }
  if ([54, 55, 56, 57, 59, 63, 64].includes(event.number)) {
    result.documentId = text(body, 1);
    result.pageId = text(body, 2);
  }
  if ([23, 26, 32, 35].includes(event.number)) result.deleted = versionedBoolean(body, 2);
  if ([25, 34].includes(event.number)) result.favourite = versionedBoolean(body, 2);
  if (event.number === 28) {
    result.color = versionedText(body, 2);
    result.symbol = versionedText(body, 3);
  }
  if ([56, 59].includes(event.number)) result.deleted = versionedBoolean(body, 3);
  if (event.number === 57) result.favourite = versionedBoolean(body, 3);
  if (event.number === 54) {
    result.templateId = versionedText(body, 3);
    result.position = versionedText(body, 4);
  }
  if (event.number === 55) result.position = versionedText(body, 3);
  if (event.number === 64) result.label = versionedText(body, 3) ?? '';
  if (event.number === 63) {
    const rotation = data(body, 3, 2);
    result.rotationDegrees = Number(rotation ? data(fields(rotation), 1, 0) ?? 0n : 0n) * 90;
  }
  if (includeRaw) result.protobufHex = record.value.toString('hex');
  return result;
}

export function history(library, database, id, includeRaw = false) {
  if (!UUID.test(id)) throw new Error('Enter a Goodnotes item UUID for history');
  return withRocksTool('./rocks-reader.c', binary => {
    const events = [id.toUpperCase(), id.toLowerCase()]
      .flatMap(form => [...readRocks(binary, library, database, `agg!${form}!`)])
      .map(record => decodeAggregate(record, includeRaw));
    return events.sort((a, b) => {
      const first = BigInt(`0x${a.sequence}`);
      const second = BigInt(`0x${b.sequence}`);
      return first < second ? -1 : first > second ? 1 : 0;
    });
  });
}

export function eventTypes(library, database) {
  return withRocksTool('./rocks-reader.c', binary => {
    const counts = new Map();
    for (const record of readRocks(binary, library, database, 'agg!')) {
      const event = decodeAggregate(record);
      counts.set(event.field, (counts.get(event.field) ?? 0) + 1);
    }
    return [...counts].sort((a, b) => a[0] - b[0]).map(([field, count]) => ({
      field, count, type: schema.fields[field] ?? 'unknown',
    }));
  });
}
