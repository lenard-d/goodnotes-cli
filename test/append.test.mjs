import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('a stale second writer cannot change the first batch after exclusive open', t => {
  const dir = mkdtempSync(join(tmpdir(), 'append-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'db'), rocks = join(dir, 'fake.dylib'), writer = join(dir, 'append');
  execFileSync('clang', ['-dynamiclib', 'test/fake-rocks.c', '-o', rocks]);
  execFileSync('clang', ['-Wall', '-Wextra', '-Werror', 'lib/rocks-append.c', '-o', writer]);
  const append = (marker, base = []) => spawnSync(writer, [rocks, db, ...base], {
    input: Buffer.of(1, 0, 0, 0, 1, 0, 0, 0, 65, marker),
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
