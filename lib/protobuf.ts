export interface IntegerField { number: number; wire: 0; value: bigint }
export interface BytesField { number: number; wire: 1 | 2 | 5; value: Buffer }
/** One decoded field. Wire type 0 holds an integer, every other type holds bytes. */
export type Field = IntegerField | BytesField;
/** The field for one wire type, for searches that check the type. */
export type FieldOf<Wire extends number> = Wire extends 0 ? IntegerField : BytesField;

function readVarint(buffer: Buffer, cursor: { offset: number }): bigint {
  let value = 0n;
  for (let shift = 0n; shift <= 63n; shift += 7n) {
    if (cursor.offset >= buffer.length) throw new Error('Truncated Protobuf integer');
    const byte = buffer[cursor.offset++];
    if (shift === 63n && byte > 1) throw new Error('Protobuf integer exceeds 64 bits');
    value |= BigInt(byte & 0x7f) << shift;
    if (byte < 0x80) return value;
  }
  throw new Error('Invalid Protobuf integer');
}

export function fields(buffer: Buffer): Field[] {
  const result: Field[] = [];
  const cursor = { offset: 0 };
  while (cursor.offset < buffer.length) {
    const tag = readVarint(buffer, cursor);
    const number = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (number < 1 || number > 0x1fffffff) throw new Error('Invalid Protobuf field number');
    if (wire === 0) {
      result.push({ number, wire, value: readVarint(buffer, cursor) });
      continue;
    }
    const length = wire === 2 ? Number(readVarint(buffer, cursor)) : ({ 1: 8, 5: 4 } as Record<number, number | undefined>)[wire];
    if (length === undefined || length > buffer.length - cursor.offset) throw new Error('Invalid Protobuf field length');
    const start = cursor.offset;
    cursor.offset += length;
    result.push({ number, wire: wire as 1 | 2 | 5, value: buffer.subarray(start, cursor.offset) });
  }
  return result;
}

export function varint(value: bigint | number): Buffer {
  let remaining = BigInt(value);
  if (remaining < 0n || remaining > 0xffffffffffffffffn) throw new Error('Invalid unsigned Protobuf integer');
  const bytes: number[] = [];
  while (remaining >= 128n) {
    bytes.push(Number(remaining & 127n) | 128);
    remaining >>= 7n;
  }
  bytes.push(Number(remaining));
  return Buffer.from(bytes);
}

export function bytesField(number: number, value: string | Uint8Array): Buffer {
  const bytes = Buffer.from(value as string);
  return Buffer.concat([varint(number * 8 + 2), varint(bytes.length), bytes]);
}

export function integerField(number: number, value: bigint | number): Buffer {
  return Buffer.concat([varint(number * 8), varint(value)]);
}
