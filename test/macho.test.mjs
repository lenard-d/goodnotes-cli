import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addGuardLoadCommand } from '../lib/macho.mjs';

function executable() {
  const binary = Buffer.alloc(1024);
  binary.writeUInt32LE(0xfeedfacf);
  binary.writeUInt32LE(0x100000c, 4);
  binary.writeUInt32LE(1, 16);
  binary.writeUInt32LE(152, 20);
  binary.writeUInt32LE(0x19, 32);
  binary.writeUInt32LE(152, 36);
  binary.writeUInt32LE(1, 96);
  binary.writeUInt32LE(512, 152);
  binary.fill(0xa5, 512);
  return binary;
}

const guard = '@executable_path/../Frameworks/GNCLIStartGuard.dylib';

test('adds a guard dependency without changing existing commands or code', () => {
  const source = executable();
  const original = Buffer.from(source);
  const saved = addGuardLoadCommand(source, guard);
  assert.deepEqual(source, original);
  assert.equal(saved.readUInt32LE(16), 2);
  assert.deepEqual(saved.subarray(32, 184), source.subarray(32, 184));
  assert.equal(saved.readUInt32LE(184), 0xc);
  assert.equal(saved.toString('utf8', 208, 208 + guard.length), guard);
  assert.deepEqual(saved.subarray(512), source.subarray(512));
});

test('refuses malformed, encrypted, and full Mach-O headers before modifying bytes', () => {
  assert.throws(() => addGuardLoadCommand(Buffer.alloc(32), guard), /thin arm64/);
  const full = executable();
  full.writeUInt32LE(190, 152);
  assert.throws(() => addGuardLoadCommand(full, guard), /no empty space/);
  const occupied = executable();
  occupied[184] = 1;
  assert.throws(() => addGuardLoadCommand(occupied, guard), /no empty space/);
  const malformed = executable();
  malformed.writeUInt32LE(2, 96);
  assert.throws(() => addGuardLoadCommand(malformed, guard), /Invalid Mach-O segment/);
  const encrypted = executable();
  encrypted.writeUInt32LE(2, 16);
  encrypted.writeUInt32LE(176, 20);
  encrypted.writeUInt32LE(0x2c, 184);
  encrypted.writeUInt32LE(24, 188);
  encrypted.writeUInt32LE(1, 200);
  assert.throws(() => addGuardLoadCommand(encrypted, guard), /encrypted/);
});
