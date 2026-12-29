import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { appendInput, HELPER_LIMIT, run } from '../lib/native.mjs';

function build(t) {
  const dir = mkdtempSync(join(tmpdir(), 'append-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'db'), rocks = join(dir, 'fake.dylib'), writer = join(dir, 'append');
  execFileSync('clang', ['-dynamiclib', 'test/fake-rocks.c', '-o', rocks]);
  execFileSync('clang', ['-Wall', '-Wextra', '-Werror', 'lib/rocks-append.c', '-o', writer]);
  return { db, rocks, writer };
}

test('a batch that ends early or continues too long writes nothing', t => {
  const { db, rocks, writer } = build(t);
  const input = appendInput([['a', 65], ['bc', 66], ['d', 67]].map(([key, value]) => ({ key, value: Buffer.of(value) })));
  const append = bytes => spawnSync(writer, [rocks, db, '0a'], { input: bytes }).status;
  writeFileSync(db, Buffer.of(10));
  // Every cut, also exactly between two records, as if the sender died at that moment.
  for (let length = 0; length < input.length; length++) assert.equal(append(input.subarray(0, length)), 3, `cut after ${length} bytes`);
  assert.equal(append(Buffer.concat([input, Buffer.of(0)])), 3);
  assert.deepEqual(readFileSync(db), Buffer.of(10));
  assert.equal(append(input), 0);
});

test('a stale second writer cannot change the first batch after exclusive open', t => {
  const { db, rocks, writer } = build(t);
  const append = (marker, base = []) => spawnSync(writer, [rocks, db, ...base], {
    input: appendInput([{ key: 'A', value: Buffer.of(marker) }]),
  }).status;
  writeFileSync(db, Buffer.of(10));
  assert.equal(append(65), 0); // Existing lab caller.
  assert.equal(append(66, ['0a']), 3); // Refused before the write.
  assert.deepEqual(readFileSync(db), Buffer.of(11, 65));
  assert.equal(append(67, ['0b']), 0);
  assert.deepEqual(readFileSync(db), Buffer.of(11, 65, 67));
  for (const bytes of [Buffer.alloc(0), Buffer.of(255)]) {
    writeFileSync(db, bytes);
    assert.equal(append(68, ['0b']), 3);
    assert.deepEqual(readFileSync(db), bytes);
  }
  rmSync(db);
  assert.equal(append(69, ['0b']), 3);
});

test('a hanging writer is killed at its time limit, before it can write later', t => {
  const { db, rocks, writer } = build(t);
  writeFileSync(db, Buffer.of(10));
  const input = appendInput([{ key: 'A', value: Buffer.of(65) }]);
  const started = Date.now();
  // The fake library waits inside the write, after the version check.
  assert.throws(() => run(writer, [rocks, db, '0a'], { ...HELPER_LIMIT, timeout: 1500, input, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, FAKE_ROCKS_DELAY: '4' } }), error => {
    assert.match(error.message, /Stopped after 1.5 seconds/);
    assert.equal(error.cause.signal, 'SIGKILL');
    assert.notEqual(error.cause.status, 3); // Not a sure refusal.
    return true;
  });
  execFileSync('/bin/sleep', [String(Math.max(0, 4.5 - (Date.now() - started) / 1000))]);
  assert.deepEqual(readFileSync(db), Buffer.of(10));
});
