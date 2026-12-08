import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeSequence, encodeSequence } from '../lib/sequence.mjs';

test('matches native sequence keys and crosses compact encoding limits', () => {
  const examples = [
    [0n, '00'], [247n, 'f7'], [248n, 'f800'], [500n, 'f8fc'],
    [503n, 'f8ff'], [504n, 'f90100'], [1000n, 'f902f0'], [1474n, 'f904ca'],
    [65783n, 'f9ffff'], [65784n, 'fa010000'],
    [0xffffffffffffffffn, 'ffffffffffffffff07'],
  ];
  for (const [number, hex] of examples) {
    assert.equal(encodeSequence(number).toString('hex'), hex);
    assert.equal(decodeSequence(Buffer.from(hex, 'hex')), number);
  }
});

test('rejects malformed and overflowing sequence values', () => {
  for (const hex of ['', '0000', 'f9', 'f90001', 'ffffffffffffffffff']) {
    assert.throws(() => decodeSequence(Buffer.from(hex, 'hex')), /sequence/i);
  }
  assert.throws(() => encodeSequence(-1n), /64 bits/);
  assert.throws(() => encodeSequence(1n << 64n), /64 bits/);
});
