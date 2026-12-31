import { readRocks, withRocksTool, type Entry } from './native.ts';

const requiredIndexes = ['all', 'e!a', 'eid', 'event'];
const extraIndexes = ['local', 'cloud', 'system', 'p2p', 'p3', 'p5'];
const aggregateKey = /^agg!([^!]+)!([a-f0-9]+)$/;
const eventIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function indexEvent(record: { key: string }, eventId: string): Entry[] {
  const match = aggregateKey.exec(record.key);
  if (!match || !eventIdPattern.test(eventId)) throw new Error('Invalid event index key');
  const [, aggregate, sequence] = match;
  const ref = Buffer.from(record.key);
  return [
    { key: `all!${sequence}`, value: ref },
    { key: `e!a!${aggregate}!${sequence}`, value: Buffer.from(eventId) },
    { key: `eid!${eventId}`, value: ref },
    { key: `event!${eventId}`, value: Buffer.from([1]) },
  ];
}

interface IndexStats { entries: number; missing: number; mismatches: number; orphans: number }

export function auditEventRecords(records: Iterable<Entry>) {
  const entries = new Map<string, Buffer>();
  const byIndex = new Map<string, IndexStats>();
  for (const prefix of [...requiredIndexes, ...extraIndexes]) {
    byIndex.set(prefix, { entries: 0, missing: 0, mismatches: 0, orphans: 0 });
  }
  for (const { key, value } of records) entries.set(key, value);
  let aggregates = 0;
  let invalidAggregateKeys = 0;
  const linked = new Set<string>();
  for (const key of entries.keys()) {
    const match = aggregateKey.exec(key);
    if (!match) {
      if (key.startsWith('agg!')) invalidAggregateKeys++;
      continue;
    }
    aggregates++;
    const [, aggregate, sequence] = match;
    const reverseKey = `e!a!${aggregate}!${sequence}`;
    const reverseValue = entries.get(reverseKey);
    const eventId = reverseValue?.toString();
    const validId = eventIdPattern.test(eventId!);
    const refs: [string, string | false, Buffer | undefined][] = [
      ['all', `all!${sequence}`, Buffer.from(key)],
      ['e!a', reverseKey, validId ? reverseValue : undefined],
      ['eid', validId && `eid!${eventId}`, Buffer.from(key)],
      ['event', validId && `event!${eventId}`, Buffer.from([1])],
      ...extraIndexes.map((prefix): [string, string, Buffer] => [prefix, `${prefix}!${sequence}`, Buffer.from(key)]),
    ];
    for (const [prefix, reference, expected] of refs) {
      const stats = byIndex.get(prefix)!;
      const value = reference && entries.get(reference);
      if (!value) {
        if (requiredIndexes.includes(prefix)) stats.missing++;
        continue;
      }
      linked.add(reference as string);
      if (!expected?.equals(value)) stats.mismatches++;
    }
  }
  for (const key of entries.keys()) {
    const prefix = key.startsWith('e!a!') ? 'e!a' : key.slice(0, key.indexOf('!'));
    const stats = byIndex.get(prefix);
    if (stats) {
      stats.entries++;
      if (!linked.has(key)) stats.orphans++;
    }
  }
  const indexes = Object.fromEntries(byIndex);
  const consistent = !invalidAggregateKeys && Object.values(indexes).every(
    stats => !stats.missing && !stats.mismatches && !stats.orphans,
  );
  return { aggregates, invalidAggregateKeys, consistent, indexes };
}

export function auditEvents(rocks: string, database: string) {
  return withRocksTool('./rocks-reader.c', binary => auditEventRecords(
    readRocks(binary, rocks, database, 'agg!', ...[...requiredIndexes, ...extraIndexes].map(prefix => `${prefix}!`)),
  ));
}
