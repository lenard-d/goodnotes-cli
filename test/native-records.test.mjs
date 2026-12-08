import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyExportContent, verifyPreservedContent } from '../lib/native-records.mjs';
import { bytesField } from '../lib/protobuf.mjs';

const clock = value => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64BE(BigInt(value)); return bytes; };
const clockKey = Buffer.from('logicalTimestamp').toString('hex');
const noteKey = Buffer.from([0xff, 0x00]).toString('hex');
function records() { return { events: new Map([['old-event', Buffer.from('saved')]]), notes: new Map([[clockKey, clock(8)], [noteKey, Buffer.from('ink')]]) }; }

test('permits new import records and an increasing clock while preserving old content', () => {
  const before = records(), after = records();
  after.notes.set(clockKey, clock(9)); after.notes.set('new-note', Buffer.from('new ink'));
  after.events.set('new-event', Buffer.from('created'));
  verifyPreservedContent(before, after);
  for (const value of [clock(7), Buffer.from([8])]) {
    after.notes.set(clockKey, value);
    assert.throws(() => verifyPreservedContent(before, after), /invalid notes clock/);
  }
  after.notes.set(clockKey, clock(9)); after.notes.set(noteKey, Buffer.from('changed ink'));
  assert.throws(() => verifyPreservedContent(before, after), /changed an existing notes record/);
  after.notes.set(noteKey, Buffer.from('ink')); after.events.delete('old-event');
  assert.throws(() => verifyPreservedContent(before, after), /changed an existing events record/);
});

test('export accepts only known metadata for the requested notebook and unchanged notes', () => {
  const before = records(), after = records();
  after.events.set('new-event', bytesField(109, Buffer.concat([bytesField(1, 'PAGE'), bytesField(2, 'DOCUMENT')])));
  verifyPreservedContent(before, after); verifyExportContent(before, after, 'document');
  assert.throws(() => verifyExportContent(before, after, 'other-document'), /another notebook/);
  after.events.set('new-event', bytesField(30, bytesField(1, 'DOCUMENT')));
  assert.throws(() => verifyExportContent(before, after, 'DOCUMENT'), /outside its verified/);
  after.events.delete('new-event'); after.notes.set(clockKey, clock(9));
  assert.throws(() => verifyExportContent(before, after, 'DOCUMENT'), /changed note records/);
  after.notes.set('new-note', Buffer.from('ink'));
  assert.throws(() => verifyExportContent(before, after, 'DOCUMENT'), /added note records/);
});
