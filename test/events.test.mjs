import assert from 'node:assert/strict';
import { test } from 'node:test';
import { auditEventRecords, indexEvent } from '../lib/event-indexes.mjs';
import { decodeAggregate } from '../lib/events.mjs';
import { bytesField, integerField, fields } from '../lib/protobuf.mjs';
import { records } from '../lib/native.mjs';
import { versioned } from '../lib/lww.mjs';

const itemId = '89AFD1F8-7AAB-481D-BA96-02813B8B8023';

test('reads a rename from a lower-case aggregate key', () => {
  const name = 'Zentralübung';
  const stamp = bytesField(2, integerField(1, 2));
  const title = bytesField(2, Buffer.concat([bytesField(1, name), stamp]));
  const body = Buffer.concat([bytesField(1, itemId), title]);
  const value = Buffer.concat([bytesField(1, itemId), bytesField(22, body)]);
  const event = decodeAggregate({ key: `agg!${itemId.toLowerCase()}!a0`, value });
  assert.equal(event.type, 'folderRenamed');
  assert.equal(event.name, name);
  assert.equal(event.sequence, 'a0');
});

test('rejects a truncated record or Protobuf payload', () => {
  const header = Buffer.alloc(8);
  header.writeUInt32LE(10);
  assert.throws(() => [...records(header)], /Truncated RocksDB record/);
  assert.throws(() => fields(Buffer.from([0x0a, 0x04, 0x00])), /Invalid Protobuf field length/);
});

test('reads page restoration IDs and zero rotation from versioned defaults', () => {
  const document = '6A3CED10-5B52-47FA-8385-3D370171CF13';
  const event = (tag, value) => decodeAggregate({ key: `agg!${itemId}!a0`, value: Buffer.concat([
    bytesField(1, itemId), bytesField(tag, Buffer.concat([
      bytesField(1, document), bytesField(2, itemId), bytesField(3, value),
    ])),
  ]) });
  const empty = versioned({ counters: { value: 1n } }, 'value', false);
  const restored = event(59, empty);
  assert.equal(restored.documentId, document);
  assert.equal(restored.pageId, itemId);
  assert.equal(restored.deleted, false);
  assert.equal(event(63, empty).rotationDegrees, 0);
  assert.equal(event(64, empty).label, '');
});

test('preserves different binary note keys with the same UTF-8 replacement text', () => {
  const packets = [0x80, 0x81].map(byte => {
    const header = Buffer.alloc(8);
    header.writeUInt32LE(1);
    header.writeUInt32LE(1, 4);
    return Buffer.concat([header, Buffer.from([byte, 1])]);
  });
  const [first, second] = [...records(Buffer.concat(packets))];
  assert.equal(first.key, second.key);
  assert.notDeepEqual(first.keyBytes, second.keyBytes);
});

test('reports missing, mismatched, and orphaned event index entries', () => {
  const eventId = '9754304F-EA71-407C-BFF2-8CE073687F96';
  const aggregate = { key: `agg!${itemId}!a0`, value: Buffer.alloc(0) };
  const [sequence, reverseId, id, presence] = indexEvent(aggregate, eventId);
  assert.equal(auditEventRecords([aggregate, sequence, reverseId, id, presence]).consistent, true);

  const audit = auditEventRecords([
    aggregate, reverseId, id, { ...presence, value: Buffer.from([2]) },
    { key: 'local!a1', value: Buffer.from(aggregate.key) },
  ]);
  assert.equal(audit.consistent, false);
  assert.equal(audit.indexes.all.missing, 1);
  assert.equal(audit.indexes.event.mismatches, 1);
  assert.equal(audit.indexes.local.orphans, 1);
});
