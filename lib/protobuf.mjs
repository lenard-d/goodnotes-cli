function readVarint(buffer, cursor) {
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

export function fields(buffer) {
  const result = [];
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
    const length = wire === 2 ? Number(readVarint(buffer, cursor)) : { 1: 8, 5: 4 }[wire];
    if (length === undefined || length > buffer.length - cursor.offset) throw new Error('Invalid Protobuf field length');
    const start = cursor.offset;
    cursor.offset += length;
    result.push({ number, wire, value: buffer.subarray(start, cursor.offset) });
  }
  return result;
}

export function varint(value) {
  let remaining = BigInt(value);
  if (remaining < 0n || remaining > 0xffffffffffffffffn) throw new Error('Invalid unsigned Protobuf integer');
  const bytes = [];
  while (remaining >= 128n) {
    bytes.push(Number(remaining & 127n) | 128);
    remaining >>= 7n;
  }
  bytes.push(Number(remaining));
  return Buffer.from(bytes);
}

export function bytesField(number, value) {
  const bytes = Buffer.from(value);
  return Buffer.concat([varint(number * 8 + 2), varint(bytes.length), bytes]);
}

export function integerField(number, value) {
  return Buffer.concat([varint(number * 8), varint(value)]);
}
