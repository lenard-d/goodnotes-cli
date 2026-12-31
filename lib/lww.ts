/** A row with the logical counter of each versioned property. */
export interface Versioned<Property extends string = string> { counters: Record<Property, bigint> }

import { bytesField, fields, integerField } from './protobuf.ts';

export function lwwCounter(bytes: Uint8Array | null | undefined): bigint {
  if (!bytes) return 0n;
  const version = fields(Buffer.from(bytes)).find(field => field.number === 2 && field.wire === 2)?.value as Buffer | undefined;
  return version ? (fields(version).find(field => field.number === 1 && field.wire === 0)?.value as bigint | undefined) ?? 0n : 0n;
}

// Increase the field's logical counter before assigning a value.
export function versioned<Property extends string>(row: Versioned<Property>, property: Property, value: string | number | boolean | Uint8Array | null | undefined): Buffer {
  if (typeof value === 'number' && (!Number.isSafeInteger(value) || value < 0)) throw new Error('Use a nonnegative safe integer for a versioned number.');
  const revision = ++row.counters[property];
  const stamp = bytesField(2, Buffer.concat([integerField(1, revision), integerField(2, 1)]));
  const data = typeof value === 'boolean' ? (value ? integerField(1, 1) : Buffer.alloc(0))
    : typeof value === 'number' ? (value ? integerField(1, value) : Buffer.alloc(0))
    : value ? bytesField(1, value) : Buffer.alloc(0);
  return Buffer.concat([data, stamp]);
}
