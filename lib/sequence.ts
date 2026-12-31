const maximum = 0xffffffffffffffffn;

export function decodeSequence(bytes: Buffer | undefined): bigint {
  if (!Buffer.isBuffer(bytes) || !bytes.length) throw new Error('Missing Goodnotes sequence.');
  if (bytes[0] < 248) {
    if (bytes.length !== 1) throw new Error('Invalid Goodnotes sequence length.');
    return BigInt(bytes[0]);
  }
  const length = bytes[0] - 247;
  if (bytes.length !== length + 1) throw new Error('Invalid Goodnotes sequence length.');
  let value = 0n;
  for (const byte of bytes.subarray(1)) value = value * 256n + BigInt(byte);
  if (length > 1 && bytes[1] === 0) throw new Error('Noncanonical Goodnotes sequence.');
  value += 248n;
  if (value > maximum) throw new Error('Goodnotes sequence exceeds 64 bits.');
  return value;
}

export function encodeSequence(value: bigint | number): Buffer {
  const sequence = BigInt(value);
  if (sequence < 0n || sequence > maximum) throw new Error('Goodnotes sequence exceeds 64 bits.');
  if (sequence < 248n) return Buffer.from([Number(sequence)]);
  let remaining = sequence - 248n;
  const bytes: number[] = [];
  do {
    bytes.unshift(Number(remaining & 255n));
    remaining >>= 8n;
  } while (remaining);
  return Buffer.from([247 + bytes.length, ...bytes]);
}
