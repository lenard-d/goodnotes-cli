import { fields } from './protobuf.ts';

/** All events by key and all notes by hexadecimal key. */
export interface NativeRecords { events: Map<string, Buffer>; notes: Map<string, Buffer> }

export function verifyPreservedContent(before: NativeRecords, after: NativeRecords) {
  for (const name of ['events', 'notes'] as const) {
    for (const [key, value] of before[name]) {
      if (name === 'notes' && Buffer.from(key, 'hex').toString() === 'logicalTimestamp') {
        const saved = after[name].get(key);
        if (value.length !== 8 || saved?.length !== 8 || saved.readBigUInt64BE() < value.readBigUInt64BE()) throw new Error('The native write has an invalid notes clock.');
        continue;
      }
      if (!after[name].get(key)?.equals(value)) throw new Error(`The native write changed an existing ${name} record. Keep this test copy for inspection.`);
    }
  }
}

export function verifyExportContent(before: NativeRecords, after: NativeRecords, document: string) {
  if (before.notes.size !== after.notes.size) throw new Error('The native exporter added note records. Keep the job for inspection.');
  for (const [key, value] of before.notes) if (!after.notes.get(key)?.equals(value)) throw new Error('The native exporter changed note records. Keep the job for inspection.');
  const documentField = new Map([[10, 1], [104, 1], [105, 2], [109, 2], [110, 2]]);
  for (const [key, value] of after.events) {
    if (before.events.has(key)) continue;
    const events = fields(value).filter(field => field.number !== 1);
    if (events.length !== 1 || !documentField.has(events[0].number)) throw new Error('The native exporter wrote an event outside its verified editor metadata and snapshot types.');
    const payload = fields(events[0].value as Buffer);
    const actual = payload.find(field => field.number === documentField.get(events[0].number))?.value.toString();
    if (actual?.toUpperCase() !== document.toUpperCase()) throw new Error('The native exporter wrote an event for another notebook.');
  }
}
