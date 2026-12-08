import assert from 'node:assert/strict';
import { test } from 'node:test';
import { patchNativeIdentity, patchOfflineLibraryEntry } from '../lib/native-identity.mjs';

const original = Buffer.from('e40b0094e10300aa80d604f000801891020080d2030080529dc7ce95f40300aa88008052287c00a93f7c01a9', 'hex');
const base = 0x1036e8000n;
function executable() {
  const bytes = Buffer.alloc(0x2000);
  bytes.writeUInt32LE(0xfeedfacf); bytes.writeUInt32LE(0x100000c, 4);
  bytes.writeUInt32LE(1, 16); bytes.writeUInt32LE(152, 20);
  bytes.writeUInt32LE(0x19, 32); bytes.writeUInt32LE(152, 36);
  bytes.writeBigUInt64LE(base, 56); bytes.writeBigUInt64LE(0x2000n, 64);
  bytes.writeBigUInt64LE(0x2000n, 80); bytes.writeUInt32LE(1, 96);
  bytes.writeUInt32LE(0x400, 152);
  original.copy(bytes, 0xac0);
  return bytes;
}

test('writes a local identity literal and a relative fallback without changing the input', () => {
  for (const identity of ['DFPGNXCPUM', 'account-identity-with-33-characters', 'x'.repeat(256)]) {
    const input = executable(), copy = Buffer.from(input);
    const result = patchNativeIdentity(input, identity), bytes = result.bytes;
    assert.ok(input.equals(copy));
    assert.equal(bytes.readUInt32LE(16), 2);
    assert.equal(bytes.readUInt32LE(20), 192);
    assert.equal(bytes.readUInt32LE(184), 0x31);
    const literal = Number(bytes.readBigUInt64LE(208));
    assert.equal(literal, 224);
    assert.equal(bytes.readBigUInt64LE(216), BigInt(identity.length + 1));
    assert.equal(bytes.toString('ascii', literal, literal + identity.length + 1), identity + '\0');
    let first = 0n;
    for (let part = 0; part < 4; part++) first |= BigInt((bytes.readUInt32LE(0xac0 + part * 4) >>> 5) & 0xffff) << BigInt(part * 16);
    assert.equal(first, 0xd000000000000000n | BigInt(identity.length));
    const adrp = bytes.readUInt32LE(0xad0);
    const delta = BigInt.asIntN(21, (BigInt((adrp >>> 5) & 0x7ffff) << 2n) | BigInt((adrp >>> 29) & 3));
    const page = ((base + 0xad0n) & ~0xfffn) + (delta << 12n);
    const pointer = page + BigInt((bytes.readUInt32LE(0xad4) >>> 10) & 0xfff);
    assert.equal(pointer + 32n, BigInt(result.literalAddress));
    assert.equal(pointer + 32n, base + BigInt(literal));
    assert.equal(bytes.readUInt32LE(0xad8), 0xb2410273);
    assert.equal(bytes.readUInt32LE(0xae4), 0x1400000c);
    assert.ok(bytes.subarray(0x400, 0xac0).equals(input.subarray(0x400, 0xac0)));
    assert.ok(bytes.subarray(0xaec).equals(input.subarray(0xaec)));
  }
});

test('rejects an unknown branch, invalid identity, and occupied header space', () => {
  const changed = executable(); changed[0xac0] = 0;
  assert.throws(() => patchNativeIdentity(changed, 'local-id'), /instructions differ/);
  for (const identity of ['', 'x'.repeat(257), 'not ascii\u00e4', 'line\nbreak']) {
    assert.throws(() => patchNativeIdentity(executable(), identity), /visible ASCII/);
  }
  const occupied = executable(); occupied[224] = 1;
  assert.throws(() => patchNativeIdentity(occupied, 'local-id'), /header space/);
  const full = executable(); full.writeUInt32LE(230, 152);
  assert.throws(() => patchNativeIdentity(full, 'local-id'), /header space/);
});

test('enters the offline library only when the original entry instructions match', () => {
  const input = executable();
  input.writeBigUInt64LE(0x1004df30cn - 0x400n, 56);
  Buffer.from('000100368102001200008052', 'hex').copy(input, 0x400);
  const copy = Buffer.from(input), result = patchOfflineLibraryEntry(input);
  assert.ok(input.equals(copy));
  assert.equal(result.readUInt32LE(0x400), 0x14000008);
  assert.ok(result.subarray(0, 0x400).equals(input.subarray(0, 0x400)));
  assert.ok(result.subarray(0x404).equals(input.subarray(0x404)));
  input[0x408] = 1;
  assert.throws(() => patchOfflineLibraryEntry(input), /differs from the verified build/);
  assert.throws(() => patchOfflineLibraryEntry(executable()), /outside the executable/);
});
